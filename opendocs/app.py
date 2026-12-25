"""OpenDocs HTTP server: auth, personal files, sync, docs bridge, web UI, static assets."""
from __future__ import annotations

import argparse
import base64
import json
import logging
import mimetypes
import os
import re
import secrets
import sys
import threading
import urllib.parse
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from . import __version__
from .common import (
    HashMismatch,
    PathError,
    is_sha256_hex,
    now_iso,
    safe_rel_path,
)
from .auth import AuthError, AuthService
from .notes import NotesError, NotesService
from .office_bridge import OfficeError, OfficeService
from .storage import StorageBackend, StorageError
from .store import FileStore, StoreError

log = logging.getLogger("opendocs")

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_WEB_DIR = BASE_DIR / "web"
DEFAULT_VENDOR_DIR = BASE_DIR / "vendor" / "office2019"
DEFAULT_SOFFICE = os.environ.get("OPEN_DOCS_SOFFICE") or None


class AppError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code


@dataclass
class AppConfig:
    data_root: str
    storage_root: str
    host: str = "127.0.0.1"
    port: int = 18100
    require_mount: bool = False
    expect_fstype: str | None = None
    expect_source: str | None = None
    secure_cookie: bool = False
    trust_forwarded_proto: bool = False
    max_upload_bytes: int = 64 * 1024 * 1024
    max_block_bytes: int = 8 * 1024 * 1024
    max_json_bytes: int = 8 * 1024 * 1024
    trash_retention_days: int = 30
    session_ttl: int = 7 * 86400
    access_ttl: int = 3600
    web_dir: str = str(DEFAULT_WEB_DIR)
    vendor_dir: str = str(DEFAULT_VENDOR_DIR)
    office_enabled: bool = True
    soffice: str | None = DEFAULT_SOFFICE

    @property
    def db_path(self) -> str:
        return os.path.join(self.data_root, "opendocs.sqlite3")


class AppContext:
    def __init__(self, cfg: AppConfig):
        self.cfg = cfg
        os.makedirs(cfg.data_root, exist_ok=True)
        # When a mount/filesystem identity check is configured (production 3FS),
        # never create the storage root on the local disk: a missing directory
        # must fail closed and surface as storage_unavailable, not be masked by
        # a shadow directory created before the mount check.
        if not (cfg.require_mount or cfg.expect_fstype or cfg.expect_source):
            os.makedirs(cfg.storage_root, exist_ok=True)
        self.auth = AuthService(
            cfg.db_path,
            session_ttl=cfg.session_ttl,
            access_ttl=cfg.access_ttl,
        )
        self.backend = StorageBackend(
            cfg.storage_root,
            require_mount=cfg.require_mount,
            expect_fstype=cfg.expect_fstype,
            expect_source=cfg.expect_source,
        )
        self.store = FileStore(
            cfg.db_path,
            self.backend,
            trash_retention_days=cfg.trash_retention_days,
        )
        self.notes = NotesService(self.store)
        self.office: OfficeService | None = None
        if cfg.office_enabled and os.path.isdir(cfg.vendor_dir):
            try:
                self.office = OfficeService(
                    cfg.db_path,
                    self.store,
                    cfg.vendor_dir,
                    soffice=cfg.soffice,
                )
            except Exception as exc:  # pragma: no cover - integration guard
                log.warning("office service disabled: %s", exc)
                self.office = None

    def health(self) -> dict:
        storage = self.backend.health()
        ok = bool(storage.get("ok"))
        return {
            "ok": ok,
            "version": __version__,
            "storage": {
                "ok": ok,
                "mounted": storage.get("mounted"),
                "reason": storage.get("reason"),
            },
            "time": now_iso(),
        }


# ---------------------------------------------------------------------------
# HTTP helpers


def _json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Return (start, end_exclusive) or None when no Range header supplied.

    Raises ValueError for malformed/unsatisfiable ranges.
    """
    if not header:
        return None
    m = re.fullmatch(r"\s*bytes=(\d*)-(\d*)\s*", header)
    if not m:
        raise ValueError("unsupported_range")
    s, e = m.group(1), m.group(2)
    if s == "" and e == "":
        raise ValueError("unsupported_range")
    if s == "":
        suffix = int(e)
        if suffix <= 0 or size <= 0:
            raise ValueError("unsatisfiable")
        start = max(0, size - suffix)
        end = size
    else:
        start = int(s)
        end = int(e) + 1 if e != "" else size
        if start >= size or start < 0:
            raise ValueError("unsatisfiable")
        end = min(end, size)
        if end <= start:
            raise ValueError("unsatisfiable")
    return start, end


def _cookie_header(token: str, *, secure: bool, max_age: int) -> str:
    parts = [f"opendocs_session={token}", "Path=/", "HttpOnly", "SameSite=Lax", f"Max-Age={max_age}"]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def _refresh_cookie_header(token: str, *, secure: bool, max_age: int) -> str:
    parts = [f"opendocs_refresh={token}", "Path=/", "HttpOnly", "SameSite=Lax", f"Max-Age={max_age}"]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def _csrf_cookie_header(csrf: str, *, secure: bool, max_age: int) -> str:
    # Readable by same-origin JavaScript (Office 2019 Word module / sync clients)
    # so it can attach X-CSRF-Token on cookie-authenticated mutations.
    parts = [f"opendocs_csrf={csrf}", "Path=/", "SameSite=Lax", f"Max-Age={max_age}"]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def _clear_cookie_header(secure: bool, name: str = "opendocs_session") -> str:
    parts = [f"{name}=", "Path=/", "SameSite=Lax", "Max-Age=0"]
    if name != "opendocs_csrf":
        parts.insert(2, "HttpOnly")
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def _auth_cookies(cfg: AppConfig, *, access_token: str, refresh_token: str, csrf_token: str,
                  secure: bool | None = None) -> list[str]:
    if secure is None:
        secure = cfg.secure_cookie
    return [
        _cookie_header(access_token, secure=secure, max_age=cfg.access_ttl),
        _refresh_cookie_header(refresh_token, secure=secure, max_age=cfg.session_ttl),
        _csrf_cookie_header(csrf_token, secure=secure, max_age=cfg.session_ttl),
    ]


def _clear_auth_cookies(secure: bool) -> list[str]:
    return [
        _clear_cookie_header(secure, "opendocs_session"),
        _clear_cookie_header(secure, "opendocs_refresh"),
        _clear_cookie_header(secure, "opendocs_csrf"),
    ]


def _attachment_header(filename: str) -> str:
    return "attachment; filename*=UTF-8''" + urllib.parse.quote(filename, safe="")


class OpenDocsHandler(BaseHTTPRequestHandler):
    server_version = "OpenDocs/" + __version__
    protocol_version = "HTTP/1.1"

    @property
    def ctx(self) -> AppContext:
        return self.server.ctx  # type: ignore[attr-defined]

    # -- low level ---------------------------------------------------------

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        log.info("%s - %s", self.address_string(), fmt % args)

    def _send(self, status: int, headers: dict[str, str] | None, body: bytes) -> None:
        headers = dict(headers or {})
        headers.setdefault("Content-Length", str(len(body)))
        headers.setdefault("X-Content-Type-Options", "nosniff")
        headers.setdefault("Referrer-Policy", "no-referrer")
        headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        if getattr(self, "close_connection", False):
            headers.setdefault("Connection", "close")
        self.send_response(status)
        for k, v in headers.items():
            if isinstance(v, (list, tuple)):
                for item in v:
                    self.send_header(k, str(item))
            else:
                self.send_header(k, str(v))
        self.end_headers()
        if self.command != "HEAD" and body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _error(self, status: int, code: str, message: str = "") -> None:
        body = _json_bytes({"error": code, "message": message or code})
        self._send(status, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}, body)

    def _read_body(self, max_bytes: int) -> bytes:
        raw = self.headers.get("Content-Length")
        if raw is None:
            return b""
        try:
            n = int(raw)
        except ValueError:
            self.close_connection = True
            raise AppError(400, "bad_content_length")
        if n < 0:
            self.close_connection = True
            raise AppError(400, "bad_content_length")
        if n > max_bytes:
            # Do not attempt to keep-alive on an unread request body.
            self.close_connection = True
            raise AppError(413, "payload_too_large", f"payload exceeds {max_bytes} bytes")
        data = self.rfile.read(n)
        if len(data) != n:
            raise AppError(400, "short_body")
        return data

    def _json_body(self, max_bytes: int | None = None) -> dict:
        raw = self._read_body(max_bytes if max_bytes is not None else self.ctx.cfg.max_json_bytes)
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise AppError(400, "bad_json", "request body is not valid JSON")
        if not isinstance(data, dict):
            raise AppError(400, "bad_json", "JSON body must be an object")
        return data

    def _cookie_secure(self) -> bool:
        """Secure cookies on HTTPS either directly or via a trusted reverse proxy.

        LAN HTTP access (<server-host>:18110) keeps working (no Secure flag), while
        requests through Caddy/HTTPS (X-Forwarded-Proto: https) get Secure cookies.
        """
        cfg = self.ctx.cfg
        if cfg.secure_cookie:
            return True
        if cfg.trust_forwarded_proto:
            proto = (self.headers.get("X-Forwarded-Proto") or "").split(",", 1)[0].strip().lower()
            return proto == "https"
        return False

    def _cookies(self) -> dict[str, str]:
        out: dict[str, str] = {}
        raw = self.headers.get("Cookie") or ""
        for part in raw.split(";"):
            if "=" in part:
                k, v = part.split("=", 1)
                out[k.strip()] = v.strip()
        return out

    def _authenticate(self, *, required: bool = True, csrf_exempt: bool = False) -> dict | None:
        ctx = self.ctx
        token = None
        via = None
        auth_header = self.headers.get("Authorization") or ""
        if auth_header.startswith("Bearer "):
            token = auth_header[7:].strip()
            via = "bearer"
        else:
            token = self._cookies().get("opendocs_session")
            via = "cookie" if token else None
        if not token:
            if required:
                raise AppError(401, "unauthorized", "authentication required")
            return None
        try:
            principal = ctx.auth.authenticate(token)
        except AuthError:
            if required:
                raise
            return None
        if via == "cookie" and self.command in ("POST", "PUT", "DELETE", "PATCH") and not csrf_exempt:
            sess = principal.get("session") or {}
            expected = sess.get("csrf_token") or ""
            got = self.headers.get("X-CSRF-Token") or ""
            if not expected or not got or not secrets.compare_digest(expected, got):
                raise AppError(403, "csrf_failed", "CSRF token missing or invalid")
        principal = dict(principal)
        principal["_via"] = via
        principal["_token"] = token
        return principal

    @staticmethod
    def _uid(principal: dict) -> str:
        user = principal.get("user") or {}
        return str(user.get("id") or "")

    # -- dispatch ----------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802
        self._wrapper("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._wrapper("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._wrapper("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._wrapper("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._wrapper("DELETE")

    def do_PATCH(self) -> None:  # noqa: N802
        self._wrapper("PATCH")

    def _wrapper(self, method: str) -> None:
        try:
            status, headers, body = self._route(method)
            self._send(status, headers, body)
        except AppError as exc:
            self._error(exc.status, exc.code, exc.message)
        except (AuthError, StorageError, StoreError, OfficeError, NotesError) as exc:
            self._error(int(getattr(exc, "status", 400)), str(getattr(exc, "code", "error")),
                        str(getattr(exc, "message", "") or str(exc)))
        except PathError as exc:
            self._error(400, "invalid_path", str(exc))
        except HashMismatch as exc:
            self._error(400, "hash_mismatch", str(exc))
        except (ValueError, TypeError) as exc:
            self._error(400, "bad_request", str(exc))
        except Exception:  # pragma: no cover - unexpected failures
            log.exception("unhandled error on %s %s", method, self.path)
            self._error(500, "internal_error", "internal server error")

    def _route(self, method: str) -> tuple[int, dict[str, str] | None, bytes]:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)

        def q(name: str, default: str | None = None) -> str | None:
            vals = query.get(name)
            return vals[0] if vals else default

        ctx = self.ctx
        cfg = ctx.cfg

        # ---------------- public endpoints ----------------
        if path == "/api/v1/health" and method in ("GET", "HEAD"):
            h = ctx.health()
            return (200 if h["ok"] else 503), self._json_headers(), _json_bytes(h)
        if path == "/api/v1/config" and method in ("GET", "HEAD"):
            return 200, self._json_headers(), _json_bytes({
                "version": __version__,
                "max_upload_bytes": cfg.max_upload_bytes,
                "max_block_bytes": cfg.max_block_bytes,
                "features": {"office": ctx.office is not None, "notes": True},
            })
        if path == "/api/v1/auth/login" and method == "POST":
            return self._handle_login()
        if path == "/api/v1/auth/refresh" and method == "POST":
            data = self._json_body()
            raw_refresh = str(data.get("refresh_token") or "")
            refresh_token = raw_refresh or self._cookies().get("opendocs_refresh") or ""
            res = ctx.auth.refresh(refresh_token)
            headers = self._json_headers({
                "Set-Cookie": _auth_cookies(cfg, access_token=res["access_token"],
                                            refresh_token=res["refresh_token"],
                                            csrf_token=res["csrf_token"],
                                            secure=self._cookie_secure())
            })
            return 200, headers, _json_bytes(res)

        # ---------------- office static / API ----------------
        if path == "/office" and method in ("GET", "HEAD"):
            return 302, {"Location": "/office/"}, b""
        if path.startswith("/office/") and method in ("GET", "HEAD"):
            return self._serve_static(Path(cfg.vendor_dir) / "web", path[len("/office/"):],
                                      cache=False)
        if path.startswith("/office-api/"):
            return self._handle_office_api(method, path, q)

        # ---------------- OpenDocs static ----------------
        if path == "/" or path.startswith("/assets/") or path.startswith("/static/"):
            rel = "index.html" if path == "/" else path.lstrip("/")
            return self._serve_static(Path(cfg.web_dir), rel, cache=False)
        if path == "/app.js" or path == "/style.css" or path == "/favicon.ico":
            return self._serve_static(Path(cfg.web_dir), path.lstrip("/"), cache=False)

        # ---------------- API v1 ----------------
        if path.startswith("/api/v1/"):
            return self._handle_api(method, path, q)

        # ---------------- fallback: SPA static aliases ----------------
        if method in ("GET", "HEAD") and not path.startswith("/api/"):
            return self._serve_static(Path(cfg.web_dir), path.lstrip("/") or "index.html", cache=False)
        raise AppError(404, "not_found", "route not found")

    @staticmethod
    def _json_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
        h = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}
        if extra:
            h.update(extra)
        return h

    def _serve_static(self, root: Path, rel: str, *, cache: bool) -> tuple[int, dict[str, str] | None, bytes]:
        root_real = os.path.realpath(str(root))
        rel = rel.replace("\\", "/").lstrip("/")
        if any(seg in ("..", "") for seg in rel.split("/") if seg) and ".." in rel.split("/"):
            raise AppError(400, "invalid_path")
        if any(seg.startswith(".") for seg in rel.split("/") if seg and seg != "."):
            raise AppError(404, "not_found")
        if rel in ("", "."):
            rel = "index.html"
        target = os.path.realpath(os.path.join(root_real, rel))
        if target != root_real and not target.startswith(root_real + os.sep):
            raise AppError(404, "not_found")
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not os.path.isfile(target):
            raise AppError(404, "not_found")
        ctype = mimetypes.guess_type(target)[0] or "application/octet-stream"
        if target.endswith(".js"):
            ctype = "text/javascript; charset=utf-8"
        elif target.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        elif target.endswith(".html"):
            ctype = "text/html; charset=utf-8"
        elif target.endswith(".webmanifest"):
            ctype = "application/manifest+json"
        elif target.endswith(".svg"):
            ctype = "image/svg+xml"
        with open(target, "rb") as f:
            body = f.read()
        headers = {
            "Content-Type": ctype,
            "Cache-Control": "no-cache" if cache else "no-store",
        }
        if target.endswith(".html"):
            headers["Content-Security-Policy"] = (
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' blob:; "
                "object-src 'none'; base-uri 'none'; form-action 'self'"
            )
        return 200, headers, body

    # ---------------- auth handlers ----------------

    def _handle_login(self) -> tuple[int, dict[str, str], bytes]:
        data = self._json_body()
        username = str(data.get("username") or "")
        password = str(data.get("password") or "")
        totp = data.get("totp")
        if totp is not None:
            totp = str(totp)
        res = self.ctx.auth.login(
            username,
            password,
            totp=totp,
            device_name=str(data.get("device_name") or ""),
            platform=str(data.get("platform") or ""),
            client=str(data.get("client") or "web"),
            ip=self.client_address[0] if self.client_address else "",
        )
        headers = self._json_headers({
            "Set-Cookie": _auth_cookies(self.ctx.cfg, access_token=res["access_token"],
                                        refresh_token=res["refresh_token"],
                                        csrf_token=res["csrf_token"],
                                        secure=self._cookie_secure())
        })
        return 200, headers, _json_bytes(res)

    def _handle_api(self, method: str, path: str, q) -> tuple[int, dict[str, str] | None, bytes]:
        ctx = self.ctx
        cfg = ctx.cfg

        # ---- auth / devices ----
        if path == "/api/v1/auth/me" and method == "GET":
            p = self._authenticate()
            csrf = (p.get("session") or {}).get("csrf_token")
            headers = self._json_headers()
            if p.get("_via") == "cookie" and csrf:
                # Refresh the readable CSRF cookie for pre-upgrade sessions.
                headers["Set-Cookie"] = _csrf_cookie_header(csrf, secure=self._cookie_secure(),
                                                            max_age=cfg.session_ttl)
            return 200, headers, _json_bytes({
                "user": p["user"], "device": p.get("device"),
                "csrf_token": csrf,
            })
        if path == "/api/v1/auth/logout" and method == "POST":
            p = self._authenticate()
            ctx.auth.logout(p["_token"])
            return 200, self._json_headers({
                "Set-Cookie": _clear_auth_cookies(self._cookie_secure())
            }), _json_bytes({"ok": True})
        if path == "/api/v1/auth/totp/setup" and method == "POST":
            p = self._authenticate()
            res = ctx.auth.setup_totp(self._uid(p))
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/auth/totp/enable" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            ctx.auth.enable_totp(self._uid(p), str(data.get("code") or ""))
            return 200, self._json_headers(), _json_bytes({"ok": True, "totp_enabled": True})
        if path == "/api/v1/auth/password" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            ctx.auth.change_password(self._uid(p), str(data.get("old_password") or ""),
                                     str(data.get("new_password") or ""))
            return 200, self._json_headers(), _json_bytes({"ok": True})
        if path == "/api/v1/devices" and method == "GET":
            p = self._authenticate()
            return 200, self._json_headers(), _json_bytes({"devices": ctx.auth.list_devices(self._uid(p))})
        m = re.fullmatch(r"/api/v1/devices/([A-Za-z0-9_-]{1,64})", path)
        if m and method == "DELETE":
            p = self._authenticate()
            revoked = ctx.auth.logout_device(self._uid(p), m.group(1))
            return 200, self._json_headers(), _json_bytes({"ok": True, "revoked": bool(revoked)})

        # ---- files / folders ----
        if path == "/api/v1/files" and method == "GET":
            p = self._authenticate()
            rel = safe_rel_path(q("path", "") or "")
            entries = ctx.store.list_dir(self._uid(p), rel)
            return 200, self._json_headers(), _json_bytes({"path": rel, "entries": entries})
        if path == "/api/v1/files/meta" and method == "GET":
            p = self._authenticate()
            rel = safe_rel_path(q("path", "") or "")
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            entry = ctx.store.stat(self._uid(p), rel)
            return 200, self._json_headers(), _json_bytes({"entry": entry})
        if path == "/api/v1/files/mkdir" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            entry = ctx.store.mkdir(self._uid(p), rel)
            return 201, self._json_headers(), _json_bytes({"entry": entry})
        if path == "/api/v1/files/upload" and method == "PUT":
            p = self._authenticate()
            rel = safe_rel_path(q("path", "") or "")
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            body = self._read_body(cfg.max_upload_bytes)
            base = self.headers.get("X-OpenDocs-Base-Version") or None
            res = ctx.store.upload_simple(
                self._uid(p), rel, body,
                device_id=str((p.get("device") or {}).get("id") or ""),
                source="web",
                base_version_id=base,
            )
            return self._file_write_response(res)
        if path.startswith("/api/v1/blocks/") and method == "PUT":
            p = self._authenticate()
            sha = path[len("/api/v1/blocks/"):]
            if not is_sha256_hex(sha):
                raise AppError(400, "invalid_sha256", "sha256 must be 64 lowercase hex")
            body = self._read_body(cfg.max_block_bytes)
            res = ctx.backend.write_block(self._uid(p), sha, body)
            return 201, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/files/commit" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            blocks = data.get("blocks")
            if not isinstance(blocks, list) or not blocks:
                raise AppError(400, "bad_blocks", "blocks must be a non-empty list")
            size = data.get("size")
            sha = data.get("sha256")
            if not isinstance(size, int) or size < 0:
                raise AppError(400, "bad_size")
            if not is_sha256_hex(sha):
                raise AppError(400, "invalid_sha256")
            res = ctx.store.create_file_version(
                self._uid(p), rel, blocks=blocks, size=size, sha256=sha,
                device_id=str(data.get("device_id") or (p.get("device") or {}).get("id") or ""),
                source=str(data.get("source") or "sync"),
                base_version_id=data.get("base_version_id") or None,
                allow_conflict=True,
            )
            return self._file_write_response(res)
        if path == "/api/v1/files/download" and method in ("GET", "HEAD"):
            p = self._authenticate()
            rel = safe_rel_path(q("path", "") or "")
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            version_id = q("version") or None
            meta = ctx.store.version_meta(self._uid(p), rel, version_id)
            size = int(meta["size"])
            version_id = str(meta["id"])
            sha = str(meta["sha256"])
            headers = {
                "Content-Type": "application/octet-stream",
                "Cache-Control": "no-store",
                "Accept-Ranges": "bytes",
                "X-OpenDocs-Version": version_id,
                "X-OpenDocs-Sha256": sha,
                "Content-Disposition": _attachment_header(rel.rsplit("/", 1)[-1]),
            }
            if method == "HEAD":
                headers["Content-Length"] = str(size)
                return 200, headers, b""
            rng = None
            try:
                rng = _parse_range(self.headers.get("Range"), size)
            except ValueError:
                headers["Content-Range"] = f"bytes */{size}"
                return 416, headers, _json_bytes({"error": "range_not_satisfiable", "message": "invalid range"})
            if rng is None:
                body = ctx.store.read_content(self._uid(p), rel, version_id=version_id)
                return 200, headers, body
            start, end = rng
            body = ctx.store.read_content(self._uid(p), rel, version_id=version_id, start=start, end=end)
            headers["Content-Range"] = f"bytes {start}-{end - 1}/{size}"
            return 206, headers, body
        if path == "/api/v1/files/versions" and method == "GET":
            p = self._authenticate()
            rel = safe_rel_path(q("path", "") or "")
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            versions = ctx.store.list_versions(self._uid(p), rel)
            file_meta = ctx.store.stat(self._uid(p), rel)
            return 200, self._json_headers(), _json_bytes({"file": file_meta, "versions": versions})
        if path == "/api/v1/files/restore" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            version_id = str(data.get("version_id") or "")
            res = ctx.store.restore_version(self._uid(p), rel, version_id,
                                            device_id=str((p.get("device") or {}).get("id") or ""))
            return self._file_write_response(res, success_status=201)
        if path == "/api/v1/files/move" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            src = safe_rel_path(data.get("from"))
            dst = safe_rel_path(data.get("to"))
            res = ctx.store.move(self._uid(p), src, dst)
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/files/delete" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            kwargs = {}
            if data.get("base_version_id"):
                kwargs["base_version_id"] = str(data.get("base_version_id"))
            res = ctx.store.delete_path(self._uid(p), rel, **kwargs)
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/trash" and method == "GET":
            p = self._authenticate()
            items = ctx.store.list_trash(self._uid(p))
            return 200, self._json_headers(), _json_bytes({"items": items})
        if path == "/api/v1/trash/restore" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            res = ctx.store.restore_trash(
                self._uid(p), batch_id=data.get("batch_id") or None, path=data.get("path") or None
            )
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/trash/purge" and method == "POST":
            p = self._authenticate()
            data = self._json_body()
            res = ctx.store.purge_trash(
                self._uid(p), batch_id=data.get("batch_id") or None, all=bool(data.get("all"))
            )
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/export" and method in ("GET", "HEAD"):
            p = self._authenticate()
            data = ctx.store.export_zip(self._uid(p))
            filename = f"opendocs-export-{p['user']['username']}-{now_iso().replace(':', '').replace('-', '')}.zip"
            headers = {
                "Content-Type": "application/zip",
                "Cache-Control": "no-store",
                "Content-Disposition": _attachment_header(filename),
            }
            return 200, headers, data
        if path == "/api/v1/sync/changes" and method == "GET":
            p = self._authenticate()
            try:
                since = int(q("since", "0") or "0")
            except ValueError:
                raise AppError(400, "bad_cursor", "since must be an integer")
            res = ctx.store.list_changes(self._uid(p), since)
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/sync/manifest" and method == "GET":
            p = self._authenticate()
            res = ctx.store.manifest(self._uid(p))
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/notes/index" and method == "GET":
            p = self._authenticate()
            return 200, self._json_headers(), _json_bytes(ctx.notes.build_index(self._uid(p)))
        if path == "/api/v1/docs/open" and method == "POST":
            p = self._authenticate()
            self._require_office()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            res = ctx.office.open_file_for_edit(self._uid(p), rel,
                                                device_id=str((p.get("device") or {}).get("id") or "web"))
            res.setdefault("office_url", f"/office/#/word/{res.get('doc_id')}")
            return 200, self._json_headers(), _json_bytes(res)
        if path == "/api/v1/docs/new" and method == "POST":
            p = self._authenticate()
            self._require_office()
            data = self._json_body()
            rel = safe_rel_path(data.get("path"))
            if not rel:
                raise AppError(400, "invalid_path", "path required")
            res = ctx.office.create_blank_docx(self._uid(p), rel,
                                               device_id=str((p.get("device") or {}).get("id") or "web"))
            res.setdefault("office_url", f"/office/#/word/{res.get('doc_id')}")
            return 201, self._json_headers(), _json_bytes(res)

        raise AppError(404, "not_found", "API route not found")

    def _require_office(self) -> OfficeService:
        if self.ctx.office is None:
            raise AppError(503, "office_unavailable", "office service is not configured")
        return self.ctx.office

    def _file_write_response(self, res: dict, *, success_status: int | None = None) -> tuple[int, dict[str, str], bytes]:
        status_name = res.get("status") or "committed"
        payload = dict(res)
        payload.setdefault("status", status_name)
        code = 200
        if status_name == "committed":
            code = success_status if success_status is not None else 201
        elif status_name == "unchanged":
            code = 200
        elif status_name == "conflict":
            code = 409
            payload.setdefault("error", "conflict")
        return code, self._json_headers(), _json_bytes(payload)

    # ---------------- office API ----------------

    def _handle_office_api(self, method: str, path: str, q) -> tuple[int, dict[str, str] | None, bytes]:
        ctx = self.ctx
        if path == "/office-api/health" and method in ("GET", "HEAD"):
            st = ctx.backend.health()
            return 200, self._json_headers(), _json_bytes({
                "status": "ok" if st.get("ok") else "degraded",
                "edition": "opendocs",
                "version": __version__,
                "build": __version__,
                "data_root_ready": bool(st.get("ok")),
                "office": ctx.office is not None,
            })
        if path == "/office-api/config" and method in ("GET", "HEAD"):
            return 200, self._json_headers(), _json_bytes({
                "edition": "opendocs",
                "version": __version__,
                "build": __version__,
                "kinds": ["word"],
                "limits": {"max_payload_bytes": 4 * 1024 * 1024, "max_docs_per_user": 500},
                "seed_documents": 0,
            })

        p = self._authenticate()
        office = self._require_office()
        uid = self._uid(p)

        if path == "/office-api/documents" and method == "GET":
            docs = office.list_docs(uid, q("kind"))
            return 200, self._json_headers(), _json_bytes({"documents": docs, "count": len(docs)})
        if path == "/office-api/documents" and method == "POST":
            data = self._json_body()
            res = office.create_doc(uid, str(data.get("kind") or "word"), str(data.get("name") or ""),
                                    data.get("payload") if isinstance(data.get("payload"), dict) else None)
            return 201, self._json_headers(), _json_bytes(res)
        m = re.fullmatch(r"/office-api/documents/([A-Za-z0-9_-]{1,64})", path)
        if m:
            doc_id = m.group(1)
            if method == "GET":
                res = office.get_doc(uid, doc_id)
                return 200, self._json_headers(), _json_bytes(res)
            if method == "PUT":
                data = self._json_body()
                res = office.update_doc(uid, doc_id, name=data.get("name"),
                                        payload=data.get("payload") if isinstance(data.get("payload"), dict) else None)
                return 200, self._json_headers(), _json_bytes(res)
            if method == "DELETE":
                office.delete_doc(uid, doc_id)
                return 200, self._json_headers(), _json_bytes({"deleted": True, "id": doc_id})
        m = re.fullmatch(r"/office-api/documents/([A-Za-z0-9_-]{1,64})/duplicate", path)
        if m and method == "POST":
            res = office.duplicate_doc(uid, m.group(1))
            return 201, self._json_headers(), _json_bytes(res)
        m = re.fullmatch(r"/office-api/documents/([A-Za-z0-9_-]{1,64})/export", path)
        if m and method in ("GET", "HEAD"):
            fmt = (q("format") or "docx").lower()
            if fmt != "docx":
                raise AppError(400, "bad_export_format", "only format=docx is supported")
            data = office.export_docx(uid, m.group(1))
            headers = {
                "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "Cache-Control": "no-store",
                "Content-Disposition": _attachment_header("document.docx"),
            }
            return 200, headers, data
        if path == "/office-api/import" and method == "POST":
            kind = (q("kind") or "word").lower()
            if kind != "word":
                raise AppError(400, "bad_kind", "only kind=word is supported")
            data = self._json_body()
            try:
                raw = base64.b64decode(str(data.get("data") or ""), validate=True)
            except Exception:
                raise AppError(400, "bad_base64", "data must be base64")
            res = office.import_docx_file(uid, str(data.get("filename") or "import.docx"), raw)
            return 201, self._json_headers(), _json_bytes(res)

        raise AppError(404, "not_found", "office API route not found")


class OpenDocsServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr: tuple[str, int], ctx: AppContext):
        self.ctx = ctx
        super().__init__(addr, OpenDocsHandler)


def create_context(cfg: AppConfig) -> AppContext:
    return AppContext(cfg)


def build_server(cfg: AppConfig) -> OpenDocsServer:
    ctx = create_context(cfg)
    return OpenDocsServer((cfg.host, cfg.port), ctx)


# ---------------------------------------------------------------------------
# CLI


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python3 -m opendocs.app", description="OpenDocs server")
    p.add_argument("--data-root", default=os.environ.get("OPENDOCS_DATA_ROOT", "./opendocs-data/state"),
                   help="server state dir (SQLite DB)")
    p.add_argument("--storage-root", default=os.environ.get("OPENDOCS_STORAGE_ROOT", "./opendocs-data/storage"),
                   help="user data storage root (3FS in production)")
    p.add_argument("--host", default=os.environ.get("OPENDOCS_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("OPENDOCS_PORT", "18100")))
    p.add_argument("--require-mount", action="store_true", default=os.environ.get("OPENDOCS_REQUIRE_MOUNT") == "1")
    p.add_argument("--expect-fstype", default=os.environ.get("OPENDOCS_EXPECT_FSTYPE"))
    p.add_argument("--expect-source", default=os.environ.get("OPENDOCS_EXPECT_SOURCE"))
    p.add_argument("--secure-cookie", action="store_true", default=os.environ.get("OPENDOCS_SECURE_COOKIE") == "1")
    p.add_argument("--trust-forwarded-proto", action="store_true",
                   default=os.environ.get("OPENDOCS_TRUST_FORWARDED_PROTO") == "1")
    p.add_argument("--web-dir", default=str(DEFAULT_WEB_DIR))
    p.add_argument("--vendor-dir", default=str(DEFAULT_VENDOR_DIR))
    p.add_argument("--soffice", default=DEFAULT_SOFFICE)
    p.add_argument("--no-office", action="store_true")
    p.add_argument("--log-level", default=os.environ.get("OPENDOCS_LOG_LEVEL", "INFO"))
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    logging.basicConfig(level=getattr(logging, str(args.log_level).upper(), logging.INFO),
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    cfg = AppConfig(
        data_root=args.data_root,
        storage_root=args.storage_root,
        host=args.host,
        port=args.port,
        require_mount=args.require_mount,
        expect_fstype=args.expect_fstype,
        expect_source=args.expect_source,
        secure_cookie=args.secure_cookie,
        trust_forwarded_proto=args.trust_forwarded_proto,
        web_dir=args.web_dir,
        vendor_dir=args.vendor_dir,
        office_enabled=not args.no_office,
        soffice=args.soffice,
    )
    server = build_server(cfg)
    host, port = server.server_address[:2]
    log.info("OpenDocs %s listening on http://%s:%s data=%s storage=%s", __version__, host, port,
             cfg.data_root, cfg.storage_root)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
