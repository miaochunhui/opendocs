#!/usr/bin/env python3
"""OpenDocs desktop sync CLI and library (stdlib only).

Usage:
  python3 -m client.opendocs_sync [--server URL] [--state-dir DIR] <command> ...
  python3 client/opendocs_sync.py [--server URL] [--state-dir DIR] <command> ...
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import socket
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from opendocs.common import (  # noqa: E402
    PathError,
    assert_within,
    atomic_write,
    chunk_bytes,
    is_sha256_hex,
    now_iso,
    read_json_file,
    safe_rel_path,
    sha256_hex,
    ts_iso,
)

DEFAULT_SERVER = "http://127.0.0.1:18100"
CONFIG_FILENAME = "config.json"
DEFAULT_STATE_DIR = "~/.config/opendocs"
SECRET_KEYS = ("access_token", "refresh_token", "csrf_token")


class ClientError(Exception):
    """Error carrying HTTP status, machine code and safe message."""

    def __init__(self, status: int, code: str, message: str = "", payload=None):
        super().__init__(message or code)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message or "")
        self.payload = payload


@dataclass
class Response:
    status: int
    headers: dict = field(default_factory=dict)
    body: bytes = b""

    def header(self, name: str, default=None):
        low = name.lower()
        for k, v in (self.headers or {}).items():
            if k.lower() == low:
                return v
        return default


class Transport:
    def request(self, method: str, url: str, headers: dict | None = None,
                body: bytes | None = None, timeout: float = 30.0) -> Response:
        raise NotImplementedError


class UrllibTransport(Transport):
    def request(self, method: str, url: str, headers: dict | None = None,
                body: bytes | None = None, timeout: float = 30.0) -> Response:
        req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return Response(resp.status, dict(resp.headers.items()), resp.read())
        except urllib.error.HTTPError as exc:
            try:
                data = exc.read()
            except Exception:
                data = b""
            hdrs = dict(exc.headers.items()) if exc.headers is not None else {}
            return Response(exc.code, hdrs, data)
        except (urllib.error.URLError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise ClientError(0, "network_error", f"request failed: {reason}")


# ---------------------------------------------------------------------------
# Paths / ignore rules / state
# ---------------------------------------------------------------------------

IGNORE_SUFFIXES = (".tmp", ".swp")


def is_ignored(rel: str) -> bool:
    """Return True when a relative path must not be synced."""
    if not rel:
        return False
    rel = rel.replace("\\", "/").strip("/")
    if not rel:
        return False
    parts = rel.split("/")
    for seg in parts:
        if not seg:
            continue
        if seg.startswith("."):
            return True
    base = parts[-1]
    if base.startswith("~$"):
        return True
    if base.endswith(IGNORE_SUFFIXES):
        return True
    return False


def _local_path(root: str, rel: str) -> str:
    """Resolve rel under root, rejecting symlink components and escapes."""
    rel = safe_rel_path(rel)
    root_abs = os.path.abspath(root)
    if not rel:
        assert_within(root_abs, root_abs)
        return root_abs
    parts = rel.split("/")
    cur = root_abs
    for seg in parts[:-1]:
        cur = os.path.join(cur, seg)
        if os.path.islink(cur):
            raise PathError("symlink path component not allowed")
    target = os.path.join(cur, parts[-1])
    if os.path.islink(target):
        raise PathError("symlink path not allowed")
    # Ensure resolved target stays inside root and no intermediate escape.
    assert_within(root_abs, target)
    return target


def scan_local(root: str) -> list[str]:
    """Scan root for syncable files, sorted, never following symlinks."""
    found: list[str] = []
    root = os.path.abspath(root)
    for cur, dirs, files in os.walk(root, topdown=True, followlinks=False):
        rel_cur = os.path.relpath(cur, root).replace(os.sep, "/")
        if rel_cur == ".":
            rel_cur = ""
        kept_dirs = []
        for d in sorted(dirs):
            rel = f"{rel_cur}/{d}" if rel_cur else d
            full = os.path.join(cur, d)
            if os.path.islink(full):
                continue
            if is_ignored(rel):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs
        for name in sorted(files):
            rel = f"{rel_cur}/{name}" if rel_cur else name
            full = os.path.join(cur, name)
            if os.path.islink(full):
                continue
            if not os.path.isfile(full):
                continue
            if is_ignored(rel):
                continue
            try:
                safe_rel_path(rel)
            except PathError:
                continue
            found.append(rel)
    found.sort()
    return found


def _root_hash(root: str) -> str:
    real = os.path.realpath(root)
    return sha256_hex(real.encode("utf-8"))[:16]


def _ensure_dir(path: str, mode: int = 0o700) -> None:
    os.makedirs(path, mode=mode, exist_ok=True)
    try:
        os.chmod(path, mode)
    except OSError:
        pass


class StateStore:
    def __init__(self, state_dir: str, root: str | None = None):
        self.state_dir = os.path.abspath(os.path.expanduser(state_dir))
        self.config_path = os.path.join(self.state_dir, CONFIG_FILENAME)
        self.root = os.path.abspath(root) if root else None
        self.state_path = None
        if self.root:
            rh = _root_hash(self.root)
            self.state_path = os.path.join(self.state_dir, f"sync-{rh}.json")

    def save_json(self, path: str, data) -> None:
        _ensure_dir(self.state_dir, 0o700)
        blob = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8") + b"\n"
        atomic_write(path, blob, mode=0o600)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    def load_config(self) -> dict:
        data = read_json_file(self.config_path, None)
        if data is None:
            return {}
        if not isinstance(data, dict):
            raise ClientError(500, "config_invalid", "config.json is not a JSON object")
        return data

    def save_config(self, data: dict) -> None:
        self.save_json(self.config_path, data)

    def delete_config(self) -> None:
        try:
            os.unlink(self.config_path)
        except FileNotFoundError:
            pass

    def load_state(self) -> dict:
        if not self.state_path:
            return {"cursor": 0, "files": {}}
        data = read_json_file(self.state_path, None)
        if data is None:
            return {"cursor": 0, "files": {}}
        if not isinstance(data, dict):
            raise ClientError(500, "state_invalid", "sync state is not a JSON object")
        cursor = data.get("cursor", 0)
        try:
            cursor = int(cursor)
        except (TypeError, ValueError):
            cursor = 0
        files = data.get("files") or {}
        if not isinstance(files, dict):
            files = {}
        return {"cursor": cursor, "files": files}

    def save_state(self, state: dict) -> None:
        if not self.state_path:
            raise ClientError(500, "state_unavailable", "no root configured")
        clean_files = {}
        for path, meta in (state.get("files") or {}).items():
            if isinstance(meta, dict):
                clean_files[path] = meta
        data = {"cursor": int(state.get("cursor", 0)), "files": clean_files}
        self.save_json(self.state_path, data)
        state["files"] = clean_files


# ---------------------------------------------------------------------------
# HTTP client
# ---------------------------------------------------------------------------

def watch_loop(client, root: str, *, interval: float = 1.0, once: bool = False,
               sleep=None, on_sync=None) -> int:
    """Run sync repeatedly; catch non-fatal ClientError and retry with backoff.

    Fatal auth errors (401/403, e.g. refresh failure) are re-raised so the
    caller exits non-zero. Network/server errors are printed and retried.
    """
    sleeper = sleep or client.sleep
    base = max(0.05, float(interval))
    delay = base
    try:
        while True:
            try:
                res = client.sync(root)
            except ClientError as exc:
                if exc.status in (401, 403):
                    raise
                print(f"sync error: {exc.code}: {exc.message}", file=sys.stderr, flush=True)
                if once:
                    return 1
                sleeper(delay)
                delay = min(max(delay * 2, base), 60.0)
                continue
            delay = base
            if on_sync is not None:
                on_sync(res)
            if once:
                return 0
            sleeper(base)
    except KeyboardInterrupt:
        return 0


class Client:
    def __init__(self, server: str | None = None, state_dir: str | None = None,
                 transport: Transport | None = None, timeout: float = 30.0,
                 sleep=None):
        self.state_dir = os.path.abspath(os.path.expanduser(state_dir or DEFAULT_STATE_DIR))
        self.stores = StateStore(self.state_dir)
        self.config = self.stores.load_config()
        self.explicit_server = server
        self.transport = transport or UrllibTransport()
        self.timeout = timeout
        self.sleep = sleep or time.sleep

    # -- config / server ----------------------------------------------------
    @property
    def server(self) -> str:
        raw = self.explicit_server or self.config.get("server") or DEFAULT_SERVER
        return str(raw).rstrip("/")

    def _config_value(self, key: str, default=None):
        return self.config.get(key, default)

    def save_config(self) -> None:
        self.stores.save_config(self.config)

    def __repr__(self) -> str:  # never show secrets
        return f"Client(server={self.server!r}, state_dir={self.state_dir!r})"

    # -- low level request --------------------------------------------------
    def _build_url(self, path: str, query: dict | None = None) -> str:
        if path.startswith("http://") or path.startswith("https://"):
            url = path
        else:
            if not path.startswith("/"):
                path = "/" + path
            url = self.server + path
        if query:
            q = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
            if q:
                url += ("&" if "?" in url else "?") + q
        return url

    def raw_request(self, method: str, path: str, *, query=None, json_body=None,
                    raw_body: bytes | None = None, auth: bool = True,
                    headers: dict | None = None, allow_status: set[int] | None = None,
                    timeout: float | None = None) -> Response:
        url = self._build_url(path, query)
        hdrs = {"Accept": "application/json"}
        body = None
        if json_body is not None:
            body = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        elif raw_body is not None:
            body = raw_body
            hdrs["Content-Type"] = "application/octet-stream"
        if headers:
            hdrs.update(headers)
        return self._send_with_refresh(method, url, hdrs, body, auth=auth,
                                       allow_status=allow_status, timeout=timeout)

    def _send_once(self, method: str, url: str, headers: dict, body: bytes | None,
                   timeout: float | None) -> Response:
        try:
            return self.transport.request(method, url, headers=headers, body=body,
                                          timeout=timeout or self.timeout)
        except ClientError:
            raise
        except Exception as exc:  # injected transports may raise arbitrary errors
            raise ClientError(0, "transport_error", f"transport failed: {exc}") from exc

    def _send_with_refresh(self, method: str, url: str, headers: dict, body: bytes | None,
                           *, auth: bool, allow_status: set[int] | None,
                           timeout: float | None) -> Response:
        attempt = 0
        refreshed = False
        while True:
            hdrs = dict(headers)
            if auth and self.config.get("access_token"):
                hdrs["Authorization"] = "Bearer " + str(self.config["access_token"])
            resp = self._send_once(method, url, hdrs, body, timeout)
            attempt += 1
            if resp.status == 401 and auth and not refreshed and self.config.get("refresh_token"):
                self._refresh()
                refreshed = True
                if attempt <= 2:
                    continue
            break
        allowed = allow_status or set()
        if resp.status >= 400 and resp.status not in allowed:
            raise self._error_from_response(resp)
        return resp

    def _error_from_response(self, resp: Response) -> ClientError:
        payload = None
        code = f"http_{resp.status}"
        message = ""
        try:
            data = json.loads(resp.body.decode("utf-8"))
            if isinstance(data, dict):
                payload = data
                if isinstance(data.get("error"), str):
                    code = data["error"]
                if isinstance(data.get("message"), str):
                    message = data["message"]
        except Exception:
            payload = None
        if not message:
            text = resp.body.decode("utf-8", "replace").strip()
            if text and not text.startswith("<"):
                message = text[:200]
            else:
                message = f"HTTP {resp.status}"
        return ClientError(resp.status, code, message, payload=payload)

    def _refresh(self) -> None:
        refresh_token = self.config.get("refresh_token")
        if not refresh_token:
            raise ClientError(401, "refresh_unavailable", "no refresh token")
        url = self._build_url("/api/v1/auth/refresh")
        body = json.dumps({"refresh_token": refresh_token}).encode("utf-8")
        resp = self._send_once("POST", url, {"Accept": "application/json",
                                              "Content-Type": "application/json"}, body, None)
        if resp.status >= 400:
            raise self._error_from_response(resp)
        try:
            data = json.loads(resp.body.decode("utf-8"))
        except Exception as exc:
            raise ClientError(502, "invalid_response", "refresh response is not JSON") from exc
        if not isinstance(data, dict) or not data.get("access_token"):
            raise ClientError(502, "invalid_response", "refresh response missing access_token")
        self.config["access_token"] = data["access_token"]
        if data.get("refresh_token"):
            self.config["refresh_token"] = data["refresh_token"]
        if "csrf_token" in data:
            self.config["csrf_token"] = data.get("csrf_token")
        if "expires_at" in data:
            self.config["expires_at"] = data.get("expires_at")
        self.save_config()

    def _json(self, method: str, path: str, **kwargs) -> tuple[int, dict]:
        resp = self.raw_request(method, path, **kwargs)
        try:
            data = json.loads(resp.body.decode("utf-8")) if resp.body else {}
        except Exception as exc:
            raise ClientError(502, "invalid_response", "server response is not JSON") from exc
        if not isinstance(data, dict):
            raise ClientError(502, "invalid_response", "server response is not a JSON object")
        return resp.status, data

    # -- auth ---------------------------------------------------------------
    def login(self, username: str, password: str, *, totp: str | None = None,
              device_name: str | None = None, platform: str | None = None) -> dict:
        payload = {
            "username": username,
            "password": password,
            "device_name": device_name or f"cli-{socket.gethostname()}",
            "platform": platform or sys.platform,
            "client": "cli",
        }
        if totp:
            payload["totp"] = totp
        _, data = self._json("POST", "/api/v1/auth/login", json_body=payload, auth=False)
        access = data.get("access_token")
        refresh = data.get("refresh_token")
        if not access or not refresh:
            raise ClientError(502, "invalid_response", "login response missing tokens")
        user = data.get("user") if isinstance(data.get("user"), dict) else {}
        device = data.get("device") if isinstance(data.get("device"), dict) else {}
        new_config = {
            "server": self.server,
            "access_token": access,
            "refresh_token": refresh,
            "csrf_token": data.get("csrf_token", ""),
            "device_id": device.get("id", ""),
            "username": user.get("username", username),
            "user": user,
            "device": device,
            "expires_at": data.get("expires_at", ""),
        }
        self.config = new_config
        self.save_config()
        return {"user": user, "device": device, "server": self.server}

    def status(self) -> dict:
        if not self.config.get("access_token") and not self.config.get("refresh_token"):
            return {"logged_in": False}
        try:
            _, data = self._json("GET", "/api/v1/auth/me")
        except ClientError as exc:
            if exc.status in (401, 403):
                return {"logged_in": False, "code": exc.code}
            raise
        user = data.get("user") if isinstance(data.get("user"), dict) else {}
        device = data.get("device") if isinstance(data.get("device"), dict) else {}
        if user:
            self.config["user"] = user
            if user.get("username"):
                self.config["username"] = user["username"]
        if device:
            self.config["device"] = device
            if device.get("id"):
                self.config["device_id"] = device["id"]
        self.save_config()
        return {
            "logged_in": True,
            "server": self.server,
            "username": self.config.get("username") or user.get("username", ""),
            "user": user,
            "device": device,
            "device_id": device.get("id", self.config.get("device_id", "")),
        }

    def logout(self) -> None:
        had_token = bool(self.config.get("access_token") or self.config.get("refresh_token"))
        try:
            if had_token:
                try:
                    self._json("POST", "/api/v1/auth/logout", json_body={})
                except ClientError:
                    # Local logout always succeeds even if the server is unreachable.
                    pass
        finally:
            self.config = {}
            self.stores.delete_config()

    # -- export -------------------------------------------------------------
    def export(self, out_path: str) -> str:
        resp = self.raw_request("GET", "/api/v1/export")
        out_path = os.path.abspath(os.path.expanduser(out_path))
        atomic_write(out_path, resp.body, mode=0o600)
        return out_path

    # -- manifest / changes -------------------------------------------------
    def pull_manifest(self) -> dict:
        _, data = self._json("GET", "/api/v1/sync/manifest")
        return data

    def _download_bytes(self, path: str, version_id: str | None = None) -> tuple[bytes, str | None, str | None]:
        query = {"path": path}
        if version_id:
            query["version"] = version_id
        resp = self.raw_request("GET", "/api/v1/files/download", query=query)
        hdr = resp.header("X-OpenDocs-Sha256")
        ver_hdr = resp.header("X-OpenDocs-Version")
        if hdr and is_sha256_hex(str(hdr)) and sha256_hex(resp.body) != str(hdr):
            raise ClientError(502, "hash_mismatch", f"downloaded content hash mismatch for {path}")
        return (resp.body,
                (str(hdr) if hdr else None),
                (str(ver_hdr) if ver_hdr else None))

    # -- sync ---------------------------------------------------------------
    def sync(self, root: str) -> dict:
        root = os.path.abspath(os.path.expanduser(root))
        os.makedirs(root, exist_ok=True)
        if not os.path.isdir(root):
            raise ClientError(400, "root_not_dir", f"sync root is not a directory: {root}")
        store = StateStore(self.state_dir, root)
        state = store.load_state()
        state.setdefault("cursor", 0)
        state.setdefault("files", {})
        summary = {"root": root, "uploaded": [], "downloaded": [], "deleted": [], "conflicts": [],
                   "moved": [], "cursor": state["cursor"]}

        def save():
            store.save_state(state)
            summary["cursor"] = state["cursor"]

        # 1. pull remote changes
        self._pull_changes(root, state, summary, save)
        save()

        # 2. scan local and push new/modified files
        uploaded_blocks: set[str] = set()
        local_files = scan_local(root)
        local_set = set(local_files)
        stat_cache: dict[str, os.stat_result] = {}

        # 2a. detect local renames: missing state path + untracked new file
        # matched by (inode, size, sha256) -> server move preserves history.
        missing_old = []
        for orel, ometa in state["files"].items():
            if orel in local_set or not isinstance(ometa, dict):
                continue
            if ometa.get("ino") is None:
                continue
            ofull = os.path.join(root, *orel.split("/"))
            if os.path.exists(ofull):
                continue
            missing_old.append((orel, ometa))
        if missing_old:
            used_old: set[str] = set()
            for nrel in local_files:
                if nrel in state["files"]:
                    continue
                nfull = os.path.join(root, *nrel.split("/"))
                try:
                    nst = os.stat(nfull)
                except OSError:
                    continue
                stat_cache[nrel] = nst
                candidates = [
                    (orel, om) for orel, om in missing_old
                    if orel not in used_old
                    and om.get("ino") == nst.st_ino
                    and om.get("size") == nst.st_size
                ]
                if not candidates:
                    continue
                try:
                    with open(nfull, "rb") as f:
                        ndata = f.read()
                except OSError:
                    continue
                local_sha = sha256_hex(ndata)
                match = None
                for orel, om in candidates:
                    old_sha = om.get("local_sha") or om.get("sha256")
                    if old_sha == local_sha:
                        match = (orel, om)
                        break
                if match is None:
                    continue
                orel, om = match
                try:
                    self._json("POST", "/api/v1/files/move",
                               json_body={"from": orel, "to": nrel})
                except ClientError as exc:
                    if exc.status in (404, 409):
                        continue
                    raise
                state["files"].pop(orel, None)
                used_old.add(orel)
                new_meta = dict(om)
                new_meta.update({
                    "path": nrel,
                    "mtime_ns": nst.st_mtime_ns,
                    "size": nst.st_size,
                    "ino": nst.st_ino,
                    "local_sha": local_sha,
                    "sha256": om.get("sha256") or local_sha,
                })
                state["files"][nrel] = new_meta
                summary["moved"].append({"from": orel, "to": nrel})
                save()

        for rel in local_files:
            full = os.path.join(root, *rel.split("/"))
            try:
                st = stat_cache.get(rel) or os.stat(full)
            except FileNotFoundError:
                continue
            meta = state["files"].get(rel)
            if meta and meta.get("ino") == st.st_ino \
                    and meta.get("mtime_ns") == st.st_mtime_ns \
                    and meta.get("size") == st.st_size \
                    and meta.get("local_sha") and meta.get("local_sha") == meta.get("sha256") \
                    and st.st_size == meta.get("size"):
                # Fast path: unchanged local file.
                continue
            try:
                with open(full, "rb") as f:
                    data = f.read()
            except FileNotFoundError:
                continue
            local_sha = sha256_hex(data)
            try:
                st = os.stat(full)
            except FileNotFoundError:
                continue
            if meta and local_sha == (meta.get("local_sha") or meta.get("sha256")):
                meta["mtime_ns"] = st.st_mtime_ns
                meta["size"] = st.st_size
                meta["local_sha"] = local_sha
                meta["ino"] = st.st_ino
                save()
                continue
            base_version = meta.get("version_id") if meta else None
            outcome = self._commit_local(root, rel, data, local_sha, base_version,
                                         state, updated_blocks=uploaded_blocks)
            if outcome["kind"] == "committed":
                meta_new = {
                    "path": rel,
                    "version_id": outcome.get("version_id") or "",
                    "sha256": outcome.get("sha256") or local_sha,
                    "size": outcome.get("size", len(data)),
                    "mtime_ns": st.st_mtime_ns,
                    "ino": st.st_ino,
                    "local_sha": local_sha,
                }
                state["files"][rel] = meta_new
                summary["uploaded"].append(rel)
                save()
            elif outcome["kind"] == "unchanged":
                state["files"][rel] = {
                    "path": rel,
                    "version_id": outcome.get("version_id") or (meta or {}).get("version_id", ""),
                    "sha256": outcome.get("sha256") or local_sha,
                    "size": outcome.get("size", len(data)),
                    "mtime_ns": st.st_mtime_ns,
                    "ino": st.st_ino,
                    "local_sha": local_sha,
                }
                save()
            elif outcome["kind"] == "conflict":
                self._handle_conflict(root, rel, data, local_sha, outcome, state, summary)
                save()

        # 3. local deletions (state entries whose files vanished)
        for rel in sorted(list(state["files"].keys())):
            if rel in local_set:
                continue
            full = os.path.join(root, *rel.split("/"))
            if os.path.exists(full):
                continue
            old_meta = state["files"].get(rel) or {}
            delete_body = {"path": rel}
            if old_meta.get("version_id"):
                delete_body["base_version_id"] = old_meta["version_id"]
            status, result = self._json("POST", "/api/v1/files/delete",
                                        json_body=delete_body,
                                        allow_status={404, 409, 412})
            if status in (409, 412):
                # Remote changed concurrently: restore remote content, never lose data.
                try:
                    data, hdr, ver_hdr = self._download_bytes(rel)
                    self._atomic_write_local(root, rel, data)
                    st = os.stat(full)
                    sha = hdr if hdr and is_sha256_hex(str(hdr)) else sha256_hex(data)
                    vid = ver_hdr or (result.get("current_version_id") if isinstance(result, dict) else None) \
                        or old_meta.get("version_id", "")
                    state["files"][rel] = {
                        "path": rel,
                        "version_id": vid or "",
                        "sha256": sha,
                        "size": len(data),
                        "mtime_ns": st.st_mtime_ns,
                        "ino": st.st_ino,
                        "local_sha": sha,
                    }
                    summary["downloaded"].append(rel)
                    save()
                    continue
                except ClientError as dexc:
                    if dexc.status == 404 and dexc.code in ("not_found", "version_not_found"):
                        pass
                    else:
                        raise
            state["files"].pop(rel, None)
            summary["deleted"].append(rel)
            save()

        # 4. consume our own events / any concurrent remote changes
        self._pull_changes(root, state, summary, save)
        save()
        return summary

    def _commit_local(self, root: str, rel: str, data: bytes, local_sha: str,
                      base_version: str | None, state: dict,
                      updated_blocks: set[str]) -> dict:
        chunks = chunk_bytes(data)
        blocks = []
        for chunk in chunks:
            csha = sha256_hex(chunk)
            csize = len(chunk)
            blocks.append({"sha256": csha, "size": csize})
            if csha not in updated_blocks:
                resp = self.raw_request("PUT", f"/api/v1/blocks/{csha}", raw_body=chunk)
                if resp.status not in (200, 201, 204):
                    raise self._error_from_response(resp)
                updated_blocks.add(csha)
        body = {
            "path": rel,
            "blocks": blocks,
            "size": len(data),
            "sha256": local_sha,
            "device_id": self.config.get("device_id", "") or "",
            "source": "sync",
        }
        if base_version:
            body["base_version_id"] = base_version
        resp = self.raw_request("POST", "/api/v1/files/commit", json_body=body,
                                allow_status={409})
        try:
            payload = json.loads(resp.body.decode("utf-8")) if resp.body else {}
        except Exception as exc:
            raise ClientError(502, "invalid_response", "commit response is not JSON") from exc
        if not isinstance(payload, dict):
            raise ClientError(502, "invalid_response", "commit response is invalid")
        if resp.status == 409:
            return {"kind": "conflict", "payload": payload}
        version = payload.get("version") if isinstance(payload.get("version"), dict) else {}
        file_meta = payload.get("file") if isinstance(payload.get("file"), dict) else {}
        status = payload.get("status") or ("unchanged" if resp.status == 200 else "committed")
        vid = version.get("id") or file_meta.get("current_version_id") or ""
        sha = version.get("sha256") or file_meta.get("sha256") or local_sha
        size = version.get("size", file_meta.get("size", len(data)))
        return {"kind": "unchanged" if status == "unchanged" else "committed",
                "version_id": vid, "sha256": sha, "size": size}

    def _handle_conflict(self, root: str, rel: str, data: bytes, local_sha: str,
                         outcome: dict, state: dict, summary: dict) -> None:
        payload = outcome.get("payload") or {}
        current_version_id = payload.get("current_version_id")
        conflict_path = payload.get("conflict_path")
        conflict_version = payload.get("version") if isinstance(payload.get("version"), dict) else {}
        conflict_file = payload.get("file") if isinstance(payload.get("file"), dict) else {}
        try:
            conflict_rel = safe_rel_path(conflict_path) if conflict_path else ""
        except PathError:
            conflict_rel = ""
        if not conflict_rel:
            conflict_rel = self._choose_conflict_path(root, rel)
            conflict_version = {}
            conflict_file = {}

        # Save local modified content under the conflict copy name.
        target = os.path.join(root, *conflict_rel.split("/"))
        target_writable = True
        if os.path.exists(target):
            try:
                with open(target, "rb") as f:
                    existing = f.read()
                if existing != data:
                    target_writable = False
            except OSError:
                target_writable = False
        if target_writable:
            self._atomic_write_local(root, conflict_rel, data)
            cst = os.stat(target)
            state["files"][conflict_rel] = {
                "path": conflict_rel,
                "version_id": conflict_version.get("id", ""),
                "sha256": conflict_version.get("sha256") or local_sha,
                "size": conflict_version.get("size", len(data)),
                "mtime_ns": cst.st_mtime_ns,
                "ino": cst.st_ino,
                "local_sha": local_sha,
            }
            summary["uploaded"].append(conflict_rel)
        else:
            # Extremely rare local name collision: keep both without overwriting.
            alt_rel = self._choose_conflict_path(root, conflict_rel)
            self._atomic_write_local(root, alt_rel, data)
            summary["uploaded"].append(alt_rel)
        summary["conflicts"].append({"path": rel, "conflict_path": conflict_rel})

        # Fetch the server's current version of the original path.
        old_meta = state["files"].get(rel) or {}
        vid = current_version_id or old_meta.get("version_id")
        try:
            remote_data, hdr, ver_hdr = self._download_bytes(rel, vid if vid else None)
        except ClientError as exc:
            if exc.status == 404 and exc.code in ("not_found", "version_not_found"):
                state["files"].pop(rel, None)
                return
            raise
        self._atomic_write_local(root, rel, remote_data)
        orig = os.path.join(root, *rel.split("/"))
        ost = os.stat(orig)
        remote_sha = hdr if hdr and is_sha256_hex(str(hdr)) else sha256_hex(remote_data)
        state["files"][rel] = {
            "path": rel,
            "version_id": ver_hdr or vid or "",
            "sha256": remote_sha,
            "size": len(remote_data),
            "mtime_ns": ost.st_mtime_ns,
            "ino": ost.st_ino,
            "local_sha": remote_sha,
        }
        summary["downloaded"].append(rel)

    def _choose_conflict_path(self, root: str, rel: str) -> str:
        parent = posixpath.dirname(rel)
        name = posixpath.basename(rel)
        stem, dot, ext = name.rpartition(".")
        if not dot or not stem:
            stem, ext, dot = name, "", ""
        dev = str(self.config.get("device_id") or "remote")[:8] or "remote"
        stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
        base = f"{stem} (conflict {dev} {stamp})" + (f".{ext}" if dot else "")
        candidate = f"{parent}/{base}" if parent else base
        n = 2
        while os.path.exists(os.path.join(root, *candidate.split("/"))):
            suffix = f"-{n}"
            alt_base = f"{stem} (conflict {dev} {stamp}){suffix}" + (f".{ext}" if dot else "")
            candidate = f"{parent}/{alt_base}" if parent else alt_base
            n += 1
        return safe_rel_path(candidate)

    def _atomic_write_local(self, root: str, rel: str, data: bytes) -> str:
        rel = safe_rel_path(rel)
        try:
            target = _local_path(root, rel)
        except PathError as exc:
            raise ClientError(409, "local_path_unsafe", str(exc)) from exc
        parent = os.path.dirname(target)
        os.makedirs(parent, exist_ok=True)
        atomic_write(target, data, mode=0o644)
        return target

    def _remove_empty_parents(self, root: str, rel: str) -> None:
        parent = posixpath.dirname(rel)
        root = os.path.abspath(root)
        while parent:
            try:
                d = _local_path(root, parent)
            except PathError:
                break
            try:
                os.rmdir(d)
            except OSError:
                break
            parent = posixpath.dirname(parent)

    def _pull_changes(self, root: str, state: dict, summary: dict, save) -> None:
        since = int(state.get("cursor", 0) or 0)
        _, data = self._json("GET", "/api/v1/sync/changes", query={"since": since})
        changes = data.get("changes") or []
        if not isinstance(changes, list):
            changes = []
        for change in changes:
            if not isinstance(change, dict):
                continue
            action = change.get("action")
            kind = change.get("kind", "file")
            raw_path = change.get("path", "")
            try:
                rel = safe_rel_path(raw_path)
            except PathError:
                continue
            if not rel or is_ignored(rel):
                continue
            if action == "upsert":
                if kind == "folder":
                    self._apply_folder_upsert(root, rel)
                else:
                    self._apply_file_upsert(root, rel, change, state, summary, save)
            elif action == "delete":
                if kind == "folder":
                    self._apply_folder_delete(root, rel, state)
                else:
                    self._apply_file_delete(root, rel, state, summary, save)
        cursor = data.get("cursor", since)
        try:
            if int(cursor) > since:
                state["cursor"] = int(cursor)
            else:
                state["cursor"] = max(since, int(cursor))
        except (TypeError, ValueError):
            pass
        save()

    def _apply_folder_upsert(self, root: str, rel: str) -> None:
        try:
            target = _local_path(root, rel)
        except PathError:
            return  # refuse symlink components / escapes
        if os.path.isdir(target):
            return
        if os.path.exists(target) or os.path.islink(target):
            return  # keep local file, do not destroy data
        os.makedirs(target, exist_ok=True)
        try:
            assert_within(root, target)
        except PathError:
            pass

    def _apply_folder_delete(self, root: str, rel: str, state: dict) -> None:
        try:
            target = _local_path(root, rel)
        except PathError:
            return  # refuse symlink components / escapes
        if os.path.isdir(target) and not os.path.islink(target):
            for cur, dirs, files in os.walk(target, topdown=False, followlinks=False):
                # only remove empty dirs, never files or symlinks
                try:
                    os.rmdir(cur)
                except OSError:
                    pass

    def _apply_file_upsert(self, root: str, rel: str, change: dict, state: dict,
                           summary: dict, save) -> None:
        change_ver = change.get("version_id") or ""
        change_sha = change.get("sha256") or ""
        meta = state["files"].get(rel)
        try:
            target = _local_path(root, rel)
        except PathError:
            return  # refuse symlink components / escapes
        if os.path.islink(target):
            return

        # Same version already tracked: nothing to do (do not resurrect a
        # locally-deleted file during a pull).
        if meta and change_ver and meta.get("version_id") == change_ver \
                and (not change_sha or meta.get("sha256") == change_sha):
            return

        if os.path.isdir(target) and not os.path.islink(target):
            return  # local directory occupies the path; keep local data

        disk_exists = os.path.exists(target)
        local_sha = None
        if disk_exists:
            if os.path.islink(target):
                return  # never follow/overwrite symlinks
            try:
                with open(target, "rb") as f:
                    existing_data = f.read()
                local_sha = sha256_hex(existing_data)
            except OSError:
                return

        if meta:
            if not disk_exists:
                # Local deletion pending. If remote advanced, resurrect the
                # remote file so remote data is not lost; otherwise keep local
                # deletion intent for the scan phase.
                if change_ver and meta.get("version_id") == change_ver:
                    return
            else:
                baseline = meta.get("local_sha") or meta.get("sha256")
                if local_sha == baseline:
                    # Local untouched: safe to overwrite with remote.
                    pass
                else:
                    # Local modified: do not overwrite. If content matches the
                    # remote change exactly, just advance the baseline.
                    if local_sha and change_sha and local_sha == change_sha:
                        st = os.stat(target)
                        state["files"][rel] = {
                            "path": rel,
                            "version_id": change_ver or meta.get("version_id", ""),
                            "sha256": change_sha,
                            "size": change.get("size", st.st_size),
                            "mtime_ns": st.st_mtime_ns,
                            "ino": st.st_ino,
                            "local_sha": local_sha,
                        }
                        save()
                    return
        else:
            if disk_exists:
                # Untracked local file at same path: preserve it; local scan
                # will commit and the server will make a conflict copy.
                return

        # Download and atomically place remote content.
        version = change_ver or None
        try:
            data, hdr, ver_hdr = self._download_bytes(rel, version)
        except ClientError as exc:
            if exc.status == 404 and exc.code in ("not_found", "version_not_found"):
                # Stale sync event for a path/version that has since been
                # deleted or purged (e.g. initial changes?since=0). Skip it;
                # following delete/upsert events are still processed. Other
                # failures (block_missing/block_corrupt/500/...) must abort
                # without advancing cursor.
                return
            raise
        if change_sha and is_sha256_hex(change_sha) and sha256_hex(data) != change_sha:
            raise ClientError(502, "hash_mismatch", f"downloaded content hash mismatch for {rel}")
        self._atomic_write_local(root, rel, data)
        st = os.stat(target)
        sha = hdr if hdr and is_sha256_hex(str(hdr)) else sha256_hex(data)
        state["files"][rel] = {
            "path": rel,
            "version_id": ver_hdr or change_ver,
            "sha256": sha,
            "size": change.get("size", len(data)),
            "mtime_ns": st.st_mtime_ns,
            "ino": st.st_ino,
            "local_sha": sha,
        }
        summary["downloaded"].append(rel)
        save()

    def _apply_file_delete(self, root: str, rel: str, state: dict, summary: dict, save) -> None:
        meta = state["files"].get(rel)
        try:
            target = _local_path(root, rel)
        except PathError:
            return  # refuse symlink components / escapes
        disk_exists = os.path.exists(target) and not os.path.islink(target)
        if meta:
            if disk_exists:
                try:
                    with open(target, "rb") as f:
                        existing = f.read()
                    local_sha = sha256_hex(existing)
                except OSError:
                    local_sha = None
                baseline = meta.get("local_sha") or meta.get("sha256")
                if local_sha == baseline:
                    try:
                        os.unlink(target)
                    except FileNotFoundError:
                        pass
                    state["files"].pop(rel, None)
                    self._remove_empty_parents(root, rel)
                    summary["deleted"].append(rel)
                    save()
                else:
                    # Local modified: keep local content, drop baseline so it
                    # re-uploads as a new file.
                    state["files"].pop(rel, None)
                    save()
            else:
                state["files"].pop(rel, None)
                save()
        else:
            if not disk_exists:
                return
            # Untracked local file with same name as a remote delete: preserve
            # local data; scan phase will upload it.

    # -- watch / add --------------------------------------------------------
    def watch(self, root: str, *, interval: float = 1.0, once: bool = False, sleep=None) -> int:
        return watch_loop(self, root, interval=interval, once=once, sleep=sleep)

    def add(self, src_file: str, root: str) -> str:
        src_file = os.path.abspath(os.path.expanduser(src_file))
        if not os.path.isfile(src_file) or os.path.islink(src_file):
            raise ClientError(400, "not_a_file", f"source is not a regular file: {src_file}")
        name = os.path.basename(src_file)
        try:
            rel = safe_rel_path(name)
        except PathError as exc:
            raise ClientError(400, "invalid_path", str(exc)) from exc
        if is_ignored(rel):
            raise ClientError(400, "ignored_file", f"file name is ignored by sync rules: {name}")
        root = os.path.abspath(os.path.expanduser(root))
        os.makedirs(root, exist_ok=True)
        dest = _local_path(root, rel)
        if os.path.abspath(dest) != src_file:
            with open(src_file, "rb") as f:
                data = f.read()
            target_dir = os.path.dirname(dest)
            os.makedirs(target_dir, exist_ok=True)
            atomic_write(dest, data, mode=0o644)
        self.sync(root)
        return rel


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _add_global_opts(parser: argparse.ArgumentParser, suppress: bool = False) -> None:
    default = argparse.SUPPRESS if suppress else None
    parser.add_argument("--server", default=default, help="OpenDocs server URL")
    parser.add_argument("--state-dir", default=default, help="state/config directory")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="opendocs_sync", description="OpenDocs desktop sync client")
    _add_global_opts(parser)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("login", help="log in and store session")
    _add_global_opts(p, suppress=True)
    p.add_argument("--username", required=True)
    p.add_argument("--password", required=True)
    p.add_argument("--totp", default=None)
    p.add_argument("--device", default=None)

    p = sub.add_parser("status", help="show login status")
    _add_global_opts(p, suppress=True)

    p = sub.add_parser("sync", help="sync once")
    _add_global_opts(p, suppress=True)
    p.add_argument("--root", required=True)

    p = sub.add_parser("watch", help="watch and sync periodically")
    _add_global_opts(p, suppress=True)
    p.add_argument("--root", required=True)
    p.add_argument("--interval", type=float, default=1.0)
    p.add_argument("--once", action="store_true")

    p = sub.add_parser("add", help="copy a file into the sync root and sync")
    _add_global_opts(p, suppress=True)
    p.add_argument("file")
    p.add_argument("--root", required=True)

    p = sub.add_parser("export", help="download zip export")
    _add_global_opts(p, suppress=True)
    p.add_argument("--out", required=True)

    p = sub.add_parser("logout", help="revoke current session locally")
    _add_global_opts(p, suppress=True)
    return parser


def main(argv: list[str] | None = None, client: Client | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if client is None:
        client = Client(server=args.server, state_dir=args.state_dir or DEFAULT_STATE_DIR)
    try:
        if args.command == "login":
            res = client.login(args.username, args.password, totp=args.totp,
                               device_name=args.device)
            user = res.get("user") or {}
            device = res.get("device") or {}
            print(f"logged in as {user.get('username', args.username)}")
            print(f"server: {res.get('server', client.server)}")
            if device.get("id"):
                print(f"device: {device.get('name', '')} ({device.get('id')})".rstrip())
            return 0
        if args.command == "status":
            st = client.status()
            if not st.get("logged_in"):
                print("not logged in")
                return 0
            print(f"logged in as {st.get('username', '')}")
            print(f"server: {st.get('server', client.server)}")
            dev = st.get("device") or {}
            print(f"device: {dev.get('name', '')} ({st.get('device_id', '')})".rstrip())
            return 0
        if args.command == "sync":
            res = client.sync(args.root)
            print(f"synced {res['root']}: uploaded={len(res['uploaded'])} "
                  f"downloaded={len(res['downloaded'])} deleted={len(res['deleted'])} "
                  f"conflicts={len(res['conflicts'])} cursor={res['cursor']}")
            return 0
        if args.command == "watch":
            def on_sync(res):
                print(f"synced {res['root']}: uploaded={len(res['uploaded'])} "
                      f"downloaded={len(res['downloaded'])} deleted={len(res['deleted'])} "
                      f"conflicts={len(res['conflicts'])} cursor={res['cursor']}", flush=True)
            rc = watch_loop(client, args.root, interval=args.interval, once=args.once,
                            on_sync=on_sync)
            if rc == 0 and not args.once:
                print("watch stopped")
            return rc
        if args.command == "add":
            rel = client.add(args.file, args.root)
            print(f"added {rel}")
            return 0
        if args.command == "export":
            out = client.export(args.out)
            print(f"exported to {out}")
            return 0
        if args.command == "logout":
            client.logout()
            print("logged out")
            return 0
        parser.error("unknown command")
        return 2
    except ClientError as exc:
        print(f"error: {exc.code}: {exc.message}", file=sys.stderr)
        return 1
    except PathError as exc:
        print(f"error: invalid_path: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
