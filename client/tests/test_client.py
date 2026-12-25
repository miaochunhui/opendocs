import contextlib
import hashlib
import io
import json
import os
import posixpath
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from client import opendocs_sync as sync_mod
from client.opendocs_sync import (
    Client,
    ClientError,
    Response,
    StateStore,
    chunk_bytes,
    is_ignored,
    main,
    scan_local,
    sha256_hex,
)


class FakeBackend:
    """In-memory OpenDocs API stub implementing the subset used by the client."""

    def __init__(self):
        self.username = "alice"
        self.password = "correct-horse"
        self.user = {"id": "u" * 32, "username": self.username, "is_admin": False,
                     "totp_enabled": False}
        self.blocks = {}
        self.files = {}
        self.versions = {}
        self.events = []
        self.gen = 0
        self.counter = 0
        self.access_tokens = {}
        self.refresh_tokens = {}
        self.devices = {}
        self.commit_requests = []
        self.move_requests = []
        self.delete_requests = []
        self.before_delete = None
        self.requests = []
        self.export_bytes = b"PK\x03\x04fake-zip-content"
        self.block_uploads = 0
        self.fail_next = None

    # -- token helpers ------------------------------------------------------
    def _new_session(self):
        self.counter += 1
        n = self.counter
        access = f"access-token-{n}-secretvalue"
        refresh = f"refresh-token-{n}-secretvalue"
        device = {"id": f"dev{n:027d}", "name": "cli", "platform": "linux", "client": "cli"}
        self.devices[device["id"]] = device
        session = {"device": device, "csrf": "csrf-token-xyz"}
        self.access_tokens[access] = session
        self.refresh_tokens[refresh] = session
        return access, refresh, device, session["csrf"]

    def expire_access_tokens(self):
        self.access_tokens.clear()

    def _bearer(self, headers):
        auth = None
        for k, v in (headers or {}).items():
            if k.lower() == "authorization":
                auth = v
                break
        if auth and auth.startswith("Bearer "):
            token = auth[7:]
            session = self.access_tokens.get(token)
            if session is not None:
                return session
        return None

    # -- storage helpers ----------------------------------------------------
    def _put_block(self, data):
        sha = sha256_hex(data)
        existed = sha in self.blocks
        self.blocks[sha] = data
        return sha, len(data), existed

    def _add_version(self, path, data, *, device_id="remote", source="sync", base_seq_file=None):
        sha = sha256_hex(data)
        # Register blocks in fake storage for consistency checks.
        chunks = chunk_bytes(data)
        blocks = []
        for c in chunks:
            csha, csize, _ = self._put_block(c)
            blocks.append({"sha256": csha, "size": csize})
        if base_seq_file is None:
            existing = self.files.get(path)
            if existing is None:
                self.counter += 1
                fid = f"file{self.counter:028d}"
                seq = 1
            else:
                fid = existing["id"]
                seq = self.versions[existing["current_version_id"]]["seq"] + 1
        else:
            fid, seq = base_seq_file
        self.counter += 1
        vid = f"ver{self.counter:029d}"
        version = {
            "id": vid, "file_id": fid, "seq": seq, "sha256": sha, "size": len(data),
            "blocks": blocks, "source": source, "device_id": device_id,
            "created_at": "2026-12-25T00:00:00Z", "data": data,
        }
        self.versions[vid] = version
        file_meta = {
            "id": fid, "user_id": self.user["id"], "path": path, "kind": "file",
            "size": len(data), "sha256": sha, "current_version_id": vid,
            "created_at": "2026-12-25T00:00:00Z", "updated_at": "2026-12-25T00:00:00Z",
        }
        self.files[path] = file_meta
        self.gen += 1
        self.events.append({
            "gen": self.gen, "path": path, "action": "upsert", "kind": "file",
            "file_id": fid, "version_id": vid, "sha256": sha, "size": len(data),
            "created_at": "2026-12-25T00:00:00Z",
        })
        return file_meta, version

    def upsert_remote(self, path, data, device_id="remote"):
        return self._add_version(path, data, device_id=device_id, source="remote")

    def delete_remote(self, path):
        if path in self.files:
            meta = self.files.pop(path)
            self.gen += 1
            self.events.append({
                "gen": self.gen, "path": path, "action": "delete", "kind": "file",
                "file_id": meta["id"], "version_id": "", "sha256": "", "size": 0,
                "created_at": "2026-12-25T00:00:00Z",
            })
            return True
        return False

    # -- HTTP dispatch ------------------------------------------------------
    def _json_response(self, status, payload, headers=None):
        body = json.dumps(payload).encode("utf-8")
        hdrs = {"Content-Type": "application/json"}
        if headers:
            hdrs.update(headers)
        return Response(status, hdrs, body)

    def request(self, method, url, headers=None, body=None, timeout=30.0):
        parsed = urllib.parse.urlparse(url)
        path = parsed.path
        query = {k: v[-1] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        body = body or b""
        self.requests.append((method, path))
        if self.fail_next and self.fail_next[0] == (method, path):
            status, payload = self.fail_next[1], self.fail_next[2]
            self.fail_next = None
            return self._json_response(status, payload)

        if path == "/api/v1/health":
            return self._json_response(200, {"ok": True})
        if path == "/api/v1/auth/login" and method == "POST":
            data = json.loads(body.decode("utf-8") or "{}")
            if data.get("username") != self.username or data.get("password") != self.password:
                return self._json_response(401, {"error": "invalid_credentials", "message": "bad credentials"})
            access, refresh, device, csrf = self._new_session()
            return self._json_response(200, {
                "user": self.user, "device": device, "access_token": access,
                "refresh_token": refresh, "csrf_token": csrf,
                "expires_at": "2026-12-25T01:00:00Z",
            })
        if path == "/api/v1/auth/refresh" and method == "POST":
            data = json.loads(body.decode("utf-8") or "{}")
            rt = data.get("refresh_token")
            session = self.refresh_tokens.pop(rt, None)
            if session is None:
                return self._json_response(401, {"error": "invalid_token", "message": "bad refresh"})
            access, refresh, device, csrf = self._new_session()
            return self._json_response(200, {
                "access_token": access, "refresh_token": refresh,
                "csrf_token": csrf, "expires_at": "2026-12-25T01:00:00Z",
            })

        session = self._bearer(headers)
        if path not in ("/api/v1/auth/login", "/api/v1/auth/refresh") and session is None:
            return self._json_response(401, {"error": "invalid_token", "message": "not authenticated"})

        if path == "/api/v1/auth/me" and method == "GET":
            return self._json_response(200, {
                "user": self.user, "device": session["device"], "csrf_token": session["csrf"],
            })
        if path == "/api/v1/auth/logout" and method == "POST":
            for tok, sess in list(self.access_tokens.items()):
                if sess is session:
                    self.access_tokens.pop(tok, None)
            for tok, sess in list(self.refresh_tokens.items()):
                if sess is session:
                    self.refresh_tokens.pop(tok, None)
            return self._json_response(200, {"ok": True})

        if path.startswith("/api/v1/blocks/") and method == "PUT":
            sha = path.rsplit("/", 1)[-1]
            if not sync_mod.is_sha256_hex(sha) or sha256_hex(body) != sha:
                return self._json_response(400, {"error": "hash_mismatch", "message": "hash mismatch"})
            existed = sha in self.blocks
            self.blocks[sha] = bytes(body)
            self.block_uploads += 1
            return self._json_response(201 if not existed else 200,
                                       {"sha256": sha, "size": len(body), "existed": existed})

        if path == "/api/v1/files/commit" and method == "POST":
            data = json.loads(body.decode("utf-8") or "{}")
            return self._handle_commit(data, session)

        if path == "/api/v1/files/download" and method == "GET":
            p = query.get("path", "")
            vid = query.get("version")
            if vid:
                version = self.versions.get(vid)
                if version is None:
                    return self._json_response(404, {"error": "version_not_found",
                                                     "message": "no version"})
                data = version["data"]
                return Response(200, {
                    "Content-Type": "application/octet-stream",
                    "X-OpenDocs-Version": version["id"],
                    "X-OpenDocs-Sha256": version["sha256"],
                }, data)
            meta = self.files.get(p)
            if meta is None:
                return self._json_response(404, {"error": "not_found", "message": "no file"})
            version = self.versions[meta["current_version_id"]]
            return Response(200, {
                "Content-Type": "application/octet-stream",
                "X-OpenDocs-Version": version["id"],
                "X-OpenDocs-Sha256": version["sha256"],
            }, version["data"])

        if path == "/api/v1/files/delete" and method == "POST":
            data = json.loads(body.decode("utf-8") or "{}")
            if self.before_delete is not None:
                hook = self.before_delete
                self.before_delete = None
                hook()
            p = data.get("path", "")
            self.delete_requests.append(data)
            if p not in self.files:
                return self._json_response(404, {"error": "not_found", "message": "no file"})
            base = data.get("base_version_id")
            cur = self.files[p]
            if base is not None and base != cur["current_version_id"]:
                return self._json_response(409, {
                    "error": "conflict", "message": "delete base mismatch",
                    "current_version_id": cur["current_version_id"],
                })
            self.delete_remote(p)
            return self._json_response(200, {"deleted": [p], "batch_id": "batch1"})

        if path == "/api/v1/files/move" and method == "POST":
            data = json.loads(body.decode("utf-8") or "{}")
            self.move_requests.append(data)
            frm = data.get("from", "")
            to = data.get("to", "")
            if frm not in self.files:
                return self._json_response(404, {"error": "not_found", "message": "no source"})
            if to in self.files:
                return self._json_response(409, {"error": "destination_exists",
                                                 "message": "target exists"})
            meta = self.files.pop(frm)
            meta = dict(meta)
            meta["path"] = to
            meta["updated_at"] = "2026-12-25T00:00:00Z"
            self.files[to] = meta
            version = self.versions[meta["current_version_id"]]
            self.gen += 1
            self.events.append({
                "gen": self.gen, "path": frm, "action": "delete", "kind": "file",
                "file_id": meta["id"], "version_id": "", "sha256": "", "size": 0,
                "created_at": "2026-12-25T00:00:00Z",
            })
            self.gen += 1
            self.events.append({
                "gen": self.gen, "path": to, "action": "upsert", "kind": "file",
                "file_id": meta["id"], "version_id": meta["current_version_id"],
                "sha256": meta["sha256"], "size": meta["size"],
                "created_at": "2026-12-25T00:00:00Z",
            })
            return self._json_response(200, {"moved": [{"from": frm, "to": to}]})

        if path == "/api/v1/sync/changes" and method == "GET":
            since = int(query.get("since", "0") or 0)
            changes = [e for e in self.events if e["gen"] > since]
            return self._json_response(200, {"cursor": self.gen, "changes": changes})

        if path == "/api/v1/sync/manifest" and method == "GET":
            entries = []
            for p, meta in self.files.items():
                entries.append({
                    "file_id": meta["id"], "path": p, "name": posixpath.basename(p),
                    "kind": "file", "current_version_id": meta["current_version_id"],
                    "sha256": meta["sha256"], "size": meta["size"], "updated_at": meta["updated_at"],
                })
            return self._json_response(200, {"cursor": self.gen, "entries": entries})

        if path == "/api/v1/export" and method == "GET":
            return Response(200, {
                "Content-Type": "application/zip",
                "Content-Disposition": "attachment; filename=\"export.zip\"",
            }, self.export_bytes)

        return self._json_response(404, {"error": "not_found", "message": f"unknown {method} {path}"})

    def _handle_commit(self, data, session):
        self.commit_requests.append(data)
        path = data.get("path", "")
        blocks = data.get("blocks") or []
        try:
            path = sync_mod.safe_rel_path(path)
        except Exception:
            return self._json_response(400, {"error": "invalid_path", "message": "bad path"})
        pieces = []
        for b in blocks:
            sha = b.get("sha256")
            chunk = self.blocks.get(sha)
            if chunk is None or len(chunk) != b.get("size"):
                return self._json_response(400, {"error": "block_missing", "message": "missing block"})
            pieces.append(chunk)
        content = b"".join(pieces)
        if len(content) != data.get("size") or sha256_hex(content) != data.get("sha256"):
            return self._json_response(400, {"error": "hash_mismatch", "message": "content mismatch"})
        base = data.get("base_version_id")
        current = self.files.get(path)
        device_id = data.get("device_id", "")
        if current is None:
            file_meta, version = self._add_version(
                path, content, device_id=device_id, source=data.get("source", "sync"),
                base_seq_file=None)
            return self._json_response(201, {"status": "committed", "file": file_meta,
                                             "version": self._public_version(version)})
        if base == current["current_version_id"]:
            if data["sha256"] == current["sha256"]:
                return self._json_response(200, {
                    "status": "unchanged", "file": current,
                    "version": self._public_version(self.versions[current["current_version_id"]]),
                })
            fid = current["id"]
            seq = self.versions[current["current_version_id"]]["seq"] + 1
            file_meta, version = self._add_version(
                path, content, device_id=device_id, source=data.get("source", "sync"),
                base_seq_file=(fid, seq))
            return self._json_response(201, {"status": "committed", "file": file_meta,
                                             "version": self._public_version(version)})
        # base mismatch
        if data["sha256"] == current["sha256"]:
            return self._json_response(200, {
                "status": "unchanged", "file": current,
                "version": self._public_version(self.versions[current["current_version_id"]]),
            })
        parent = posixpath.dirname(path)
        name = posixpath.basename(path)
        stem, dot, ext = name.rpartition(".")
        if not dot or not stem:
            stem, ext, dot = name, "", ""
        dev = (device_id or "remote")[:8]
        stamp = "20261225-000000"
        base_name = f"{stem} (conflict {dev} {stamp})" + (f".{ext}" if dot else "")
        conflict_path = f"{parent}/{base_name}" if parent else base_name
        n = 2
        while conflict_path in self.files:
            alt = f"{stem} (conflict {dev} {stamp})-{n}" + (f".{ext}" if dot else "")
            conflict_path = f"{parent}/{alt}" if parent else alt
            n += 1
        cfile, cver = self._add_version(
            conflict_path, content, device_id=device_id, source=data.get("source", "sync"),
            base_seq_file=None)
        return self._json_response(409, {
            "error": "conflict", "message": "file changed on server",
            "conflict_path": conflict_path, "file": cfile,
            "version": self._public_version(cver),
            "current_version_id": current["current_version_id"],
        })

    def _public_version(self, version):
        return {k: v for k, v in version.items() if k != "data"}


class ClientTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = self.tmp.name
        self.state_dir = os.path.join(self.base, "state")
        self.root = os.path.join(self.base, "root")
        os.makedirs(self.root, exist_ok=True)
        self.backend = FakeBackend()
        self.client = Client(server="http://fake.test", state_dir=self.state_dir,
                             transport=self.backend)

    def tearDown(self):
        self.tmp.cleanup()

    def login(self):
        return self.client.login("alice", "correct-horse", device_name="testbox")

    def write(self, rel, data):
        full = os.path.join(self.root, *rel.split("/"))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as f:
            f.write(data)
        return full

    def read(self, rel):
        with open(os.path.join(self.root, *rel.split("/")), "rb") as f:
            return f.read()

    def state_path(self):
        return StateStore(self.state_dir, self.root).state_path

    def load_state(self):
        with open(self.state_path(), "r", encoding="utf-8") as f:
            return json.load(f)


class UtilsTest(unittest.TestCase):
    def test_chunk_bytes_deterministic_and_bounded(self):
        data = bytes((i * 37 + (i >> 3)) & 0xFF for i in range(300_000))
        chunks1 = chunk_bytes(data, min_size=1024, avg_size=4096, max_size=8192)
        chunks2 = chunk_bytes(data, min_size=1024, avg_size=4096, max_size=8192)
        self.assertEqual(chunks1, chunks2)
        self.assertGreater(len(chunks1), 3)
        self.assertEqual(b"".join(chunks1), data)
        for c in chunks1[:-1]:
            self.assertGreaterEqual(len(c), 1024)
            self.assertLessEqual(len(c), 8192)
        self.assertLessEqual(len(chunks1[-1]), 8192)
        # exact min_size boundary is a single chunk
        small = b"x" * 1024
        self.assertEqual(chunk_bytes(small, min_size=1024, avg_size=4096, max_size=8192), [small])
        self.assertEqual(chunk_bytes(b""), [])
        self.assertEqual(chunk_bytes(b"abc"), [b"abc"])

    def test_ignore_rules_and_scan_no_symlinks(self):
        self.assertTrue(is_ignored(".opendocs/state.json"))
        self.assertTrue(is_ignored(".hidden"))
        self.assertTrue(is_ignored("dir/.hidden/file.txt"))
        self.assertTrue(is_ignored("~$lock.docx"))
        self.assertTrue(is_ignored("draft.tmp"))
        self.assertTrue(is_ignored("notes.swp"))
        self.assertFalse(is_ignored("dir/normal.txt"))
        self.assertFalse(is_ignored("report.docx"))

        with tempfile.TemporaryDirectory() as root:
            for rel in ["a.txt", "sub/b.txt", ".hidden", "sub/.secret", "x.tmp", "y.swp",
                        "~$z.docx", ".opendocs/meta.json"]:
                full = os.path.join(root, *rel.split("/"))
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "w") as f:
                    f.write("x")
            os.symlink(os.path.join(root, "a.txt"), os.path.join(root, "link.txt"))
            os.makedirs(os.path.join(root, "realdir"))
            with open(os.path.join(root, "realdir", "c.txt"), "w") as f:
                f.write("c")
            os.symlink(os.path.join(root, "realdir"), os.path.join(root, "linkdir"))
            self.assertEqual(scan_local(root), ["a.txt", "realdir/c.txt", "sub/b.txt"])

    def test_config_and_state_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = os.path.join(tmp, "cfg")
            backend = FakeBackend()
            c = Client(server="http://fake.test", state_dir=state_dir, transport=backend)
            c.login("alice", "correct-horse")
            cfg_path = os.path.join(state_dir, "config.json")
            self.assertEqual(stat.S_IMODE(os.stat(cfg_path).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.stat(state_dir).st_mode), 0o700)
            with open(cfg_path) as f:
                cfg = json.load(f)
            self.assertEqual(cfg["username"], "alice")
            self.assertEqual(cfg["server"], "http://fake.test")
            self.assertTrue(cfg["access_token"])
            self.assertTrue(cfg["refresh_token"])
            self.assertNotIn("access_token", repr(c))
            root = os.path.join(tmp, "root")
            os.makedirs(root)
            with open(os.path.join(root, "a.txt"), "wb") as f:
                f.write(b"hello")
            c.sync(root)
            st = StateStore(state_dir, root)
            self.assertEqual(stat.S_IMODE(os.stat(st.state_path).st_mode), 0o600)


class AuthFlowTest(ClientTestBase):
    def test_login_status_export_manifest_logout(self):
        res = self.login()
        self.assertEqual(res["user"]["username"], "alice")
        self.assertTrue(self.client.config["device_id"])

        st = self.client.status()
        self.assertTrue(st["logged_in"])
        self.assertEqual(st["username"], "alice")
        self.assertEqual(st["device_id"], self.client.config["device_id"])

        out = os.path.join(self.base, "export.zip")
        self.client.export(out)
        with open(out, "rb") as f:
            self.assertEqual(f.read(), self.backend.export_bytes)
        self.assertEqual(stat.S_IMODE(os.stat(out).st_mode), 0o600)

        manifest = self.client.pull_manifest()
        self.assertEqual(manifest["cursor"], self.backend.gen)

        self.client.logout()
        self.assertFalse(os.path.exists(os.path.join(self.state_dir, "config.json")))
        self.assertFalse(self.client.status()["logged_in"])

    def test_401_refresh_retry_and_config_update(self):
        self.login()
        old_access = self.client.config["access_token"]
        old_refresh = self.client.config["refresh_token"]
        self.backend.expire_access_tokens()
        st = self.client.status()
        self.assertTrue(st["logged_in"])
        new_access = self.client.config["access_token"]
        new_refresh = self.client.config["refresh_token"]
        self.assertNotEqual(old_access, new_access)
        self.assertNotEqual(old_refresh, new_refresh)
        with open(os.path.join(self.state_dir, "config.json")) as f:
            cfg = json.load(f)
        self.assertEqual(cfg["access_token"], new_access)
        self.assertEqual(cfg["refresh_token"], new_refresh)
        # The retried request succeeded after a single refresh.
        self.assertGreaterEqual(self.backend.requests.count(("POST", "/api/v1/auth/refresh")), 1)

    def test_refresh_failure_raises_without_leaking_token(self):
        self.login()
        self.backend.expire_access_tokens()
        self.backend.refresh_tokens.clear()
        with self.assertRaises(ClientError) as ctx:
            self.client.pull_manifest()
        self.assertEqual(ctx.exception.status, 401)
        self.assertNotIn(self.client.config.get("refresh_token", ""), str(ctx.exception))

    def test_login_error_shape(self):
        with self.assertRaises(ClientError) as ctx:
            self.client.login("alice", "wrong-password")
        self.assertEqual(ctx.exception.status, 401)
        self.assertEqual(ctx.exception.code, "invalid_credentials")

    def test_cli_hides_tokens_and_works(self):
        # Real localhost HTTP server to exercise UrllibTransport + CLI.
        backend = self.backend
        state_dir = self.state_dir

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _handle(self):
                length = int(self.headers.get("Content-Length", "0") or 0)
                body = self.rfile.read(length) if length else b""
                url = f"http://127.0.0.1:{self.server.server_port}{self.path}"
                hdrs = {k: v for k, v in self.headers.items()}
                resp = backend.request(self.command, url, hdrs, body)
                self.send_response(resp.status)
                for k, v in (resp.headers or {}).items():
                    if k.lower() == "content-length":
                        continue
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(resp.body)))
                self.end_headers()
                self.wfile.write(resp.body)

            do_GET = _handle
            do_POST = _handle
            do_PUT = _handle
            do_DELETE = _handle

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            port = httpd.server_port
            env = dict(os.environ)
            env["PYTHONPATH"] = REPO_ROOT
            base = [sys.executable, "-m", "client.opendocs_sync",
                    "--server", f"http://127.0.0.1:{port}",
                    "--state-dir", state_dir]

            def run(args):
                return subprocess.run(base + args, cwd=REPO_ROOT, env=env,
                                      capture_output=True, text=True, timeout=20)

            r = run(["login", "--username", "alice", "--password", "correct-horse",
                     "--device", "clitest"])
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("logged in as alice", r.stdout)
            with open(os.path.join(state_dir, "config.json")) as f:
                cfg = json.load(f)
            self.assertNotIn(cfg["access_token"], r.stdout)
            self.assertNotIn(cfg["refresh_token"], r.stdout)

            r = run(["status"])
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("logged in as alice", r.stdout)
            self.assertNotIn(cfg["access_token"], r.stdout)
            self.assertNotIn(cfg["refresh_token"], r.stdout)

            r = run(["sync", "--root", self.root])
            self.assertEqual(r.returncode, 0, r.stderr)
            out = os.path.join(self.base, "out.zip")
            r = run(["export", "--out", out])
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(os.path.exists(out))

            r = run(["logout"])
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertNotIn(cfg["access_token"], r.stdout + r.stderr)
            self.assertFalse(os.path.exists(os.path.join(state_dir, "config.json")))
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)


class SyncTest(ClientTestBase):
    def test_initial_sync_multi_block_upload_and_idempotent(self):
        self.login()
        data = bytes((i * 131 + (i >> 5)) & 0xFF for i in range(1_100_000))
        self.write("dir/big.bin", data)
        self.write("hello.txt", b"hello world")
        self.write(".hidden", b"h")
        self.write("dir/ignore.tmp", b"t")
        self.write("~$lock.docx", b"l")
        self.write("real.txt", b"real")
        os.symlink(os.path.join(self.root, "real.txt"), os.path.join(self.root, "alias.txt"))

        res = self.client.sync(self.root)
        self.assertIn("dir/big.bin", res["uploaded"])
        self.assertIn("hello.txt", res["uploaded"])
        self.assertNotIn(".hidden", res["uploaded"])
        self.assertNotIn("dir/ignore.tmp", res["uploaded"])
        self.assertNotIn("alias.txt", res["uploaded"])
        self.assertEqual(self.backend.versions[self.backend.files["dir/big.bin"]["current_version_id"]]["data"], data)
        # Multi-chunk file produced more than one block.
        self.assertGreater(len(self.backend.versions[self.backend.files["dir/big.bin"]["current_version_id"]]["blocks"]), 1)
        self.assertEqual(len(res["conflicts"]), 0)
        state = self.load_state()
        self.assertEqual(state["cursor"], self.backend.gen)
        self.assertEqual(state["files"]["hello.txt"]["sha256"], sha256_hex(b"hello world"))
        self.assertEqual(state["files"]["dir/big.bin"]["version_id"],
                         self.backend.files["dir/big.bin"]["current_version_id"])
        commits = len(self.backend.commit_requests)
        uploads = self.backend.block_uploads

        # Second sync does nothing at all.
        res2 = self.client.sync(self.root)
        self.assertEqual(res2["uploaded"], [])
        self.assertEqual(res2["downloaded"], [])
        self.assertEqual(len(self.backend.commit_requests), commits)
        self.assertEqual(self.backend.block_uploads, uploads)

    def test_remote_upsert_download_and_remote_delete(self):
        self.login()
        self.write("docs/a.txt", b"one")
        self.client.sync(self.root)
        cursor_before = self.load_state()["cursor"]

        self.backend.upsert_remote("docs/a.txt", b"two-from-server")
        self.backend.upsert_remote("docs/new.txt", b"brand new")
        res = self.client.sync(self.root)
        self.assertIn("docs/a.txt", res["downloaded"])
        self.assertIn("docs/new.txt", res["downloaded"])
        self.assertEqual(self.read("docs/a.txt"), b"two-from-server")
        self.assertEqual(self.read("docs/new.txt"), b"brand new")
        self.assertGreater(self.load_state()["cursor"], cursor_before)

        self.backend.delete_remote("docs/a.txt")
        self.backend.delete_remote("docs/new.txt")
        res = self.client.sync(self.root)
        self.assertFalse(os.path.exists(os.path.join(self.root, "docs", "a.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "docs", "new.txt")))
        self.assertFalse(os.path.exists(os.path.join(self.root, "docs")))
        self.assertEqual(self.load_state()["files"], {})

    def test_local_modify_uses_base_version_and_local_delete(self):
        self.login()
        self.write("a.txt", b"v1")
        self.client.sync(self.root)
        v1 = self.load_state()["files"]["a.txt"]["version_id"]
        self.backend.commit_requests.clear()

        self.write("a.txt", b"v2-local")
        res = self.client.sync(self.root)
        self.assertIn("a.txt", res["uploaded"])
        self.assertEqual(self.backend.commit_requests[-1]["base_version_id"], v1)
        self.assertEqual(self.backend.files["a.txt"]["sha256"], sha256_hex(b"v2-local"))
        self.assertEqual(self.load_state()["files"]["a.txt"]["version_id"],
                         self.backend.files["a.txt"]["current_version_id"])

        os.unlink(os.path.join(self.root, "a.txt"))
        res = self.client.sync(self.root)
        self.assertIn("a.txt", res["deleted"])
        self.assertNotIn("a.txt", self.backend.files)
        self.assertEqual(self.load_state()["files"], {})

    def test_conflict_preserves_both_contents(self):
        self.login()
        self.write("report.txt", b"base")
        self.client.sync(self.root)
        base_vid = self.backend.files["report.txt"]["current_version_id"]
        # Remote changes first; local also edited before syncing.
        self.backend.upsert_remote("report.txt", b"remote edit")
        self.write("report.txt", b"local edit")
        res = self.client.sync(self.root)
        self.assertEqual(len(res["conflicts"]), 1)
        cpath = res["conflicts"][0]["conflict_path"]
        self.assertIn("(conflict", cpath)
        self.assertEqual(self.read("report.txt"), b"remote edit")
        self.assertEqual(self.read(cpath), b"local edit")
        state = self.load_state()
        self.assertEqual(state["files"]["report.txt"]["sha256"], sha256_hex(b"remote edit"))
        self.assertEqual(state["files"][cpath]["sha256"], sha256_hex(b"local edit"))
        self.assertEqual(state["files"][cpath]["version_id"],
                         self.backend.files[cpath]["current_version_id"])
        self.assertEqual(self.backend.files[cpath]["sha256"], sha256_hex(b"local edit"))
        cursor = state["cursor"]
        self.assertEqual(cursor, self.backend.gen)

        # Stable on next sync; no extra conflicts or uploads.
        res2 = self.client.sync(self.root)
        self.assertEqual(res2["conflicts"], [])
        self.assertEqual(res2["uploaded"], [])
        self.assertEqual(res2["downloaded"], [])
        self.assertEqual(self.read("report.txt"), b"remote edit")
        self.assertEqual(self.read(cpath), b"local edit")

    def test_conflict_when_local_new_collides_with_remote_new(self):
        self.login()
        self.backend.upsert_remote("same.txt", b"remote content")
        self.write("same.txt", b"local content")
        res = self.client.sync(self.root)
        # Pull skipped (untracked local), commit base None collided -> conflict.
        self.assertEqual(len(res["conflicts"]), 1)
        cpath = res["conflicts"][0]["conflict_path"]
        self.assertEqual(self.read("same.txt"), b"remote content")
        self.assertEqual(self.read(cpath), b"local content")

    def test_local_delete_with_remote_change_resurrects_remote(self):
        self.login()
        self.write("note.txt", b"v1")
        self.client.sync(self.root)
        os.unlink(os.path.join(self.root, "note.txt"))
        self.backend.upsert_remote("note.txt", b"v2-remote")
        self.client.sync(self.root)
        self.assertEqual(self.read("note.txt"), b"v2-remote")
        self.assertEqual(self.load_state()["files"]["note.txt"]["sha256"], sha256_hex(b"v2-remote"))

    def test_remote_delete_with_local_modify_reuploads_new(self):
        self.login()
        self.write("alive.txt", b"v1")
        self.client.sync(self.root)
        self.write("alive.txt", b"local-v2")
        self.backend.delete_remote("alive.txt")
        res = self.client.sync(self.root)
        self.assertEqual(self.read("alive.txt"), b"local-v2")
        self.assertEqual(self.backend.files["alive.txt"]["sha256"], sha256_hex(b"local-v2"))
        self.assertIn("alive.txt", res["uploaded"])

    def test_stale_upsert_404_is_skipped_without_losing_data(self):
        self.login()
        # Stale upsert events whose path/version no longer exists on the server
        # (created then purged in trash before this client ever synced):
        # one missing version (version_not_found), one missing path (not_found),
        # followed by a delete event and a fresh upsert.
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "gone.txt", "action": "upsert", "kind": "file",
            "file_id": "fmissing", "version_id": "vermissing", "sha256": "0" * 64,
            "size": 3, "created_at": "2026-12-25T00:00:00Z",
        })
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "gone2.txt", "action": "upsert", "kind": "file",
            "file_id": "fmissing2", "version_id": "", "sha256": "0" * 64,
            "size": 3, "created_at": "2026-12-25T00:00:00Z",
        })
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "gone.txt", "action": "delete", "kind": "file",
            "file_id": "fmissing", "version_id": "", "sha256": "", "size": 0,
            "created_at": "2026-12-25T00:00:00Z",
        })
        self.backend.upsert_remote("fresh.txt", b"fresh data")
        # Local untracked file at the stale path must be preserved.
        self.write("gone.txt", b"local keep")
        res = self.client.sync(self.root)
        self.assertEqual(res["downloaded"], ["fresh.txt"])
        self.assertEqual(self.read("fresh.txt"), b"fresh data")
        self.assertEqual(self.read("gone.txt"), b"local keep")
        state = self.load_state()
        self.assertIn("gone.txt", state["files"])  # uploaded by local scan
        self.assertEqual(state["files"]["gone.txt"]["sha256"], sha256_hex(b"local keep"))
        self.assertEqual(self.backend.files["gone.txt"]["sha256"], sha256_hex(b"local keep"))
        self.assertEqual(state["cursor"], self.backend.gen)

    def test_download_block_errors_abort_without_advancing_cursor(self):
        self.login()
        self.backend.upsert_remote("bad.txt", b"remote data")
        cursor_before = 0
        def current_cursor():
            if not os.path.exists(self.state_path()):
                return 0
            return self.load_state().get("cursor", 0)
        # 404 block_missing must NOT be treated as a stale event.
        self.backend.fail_next = (("GET", "/api/v1/files/download"), 404,
                                  {"error": "block_missing", "message": "missing block"})
        with self.assertRaises(ClientError) as ctx:
            self.client.sync(self.root)
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.code, "block_missing")
        self.assertFalse(os.path.exists(os.path.join(self.root, "bad.txt")))
        self.assertEqual(current_cursor(), cursor_before)

        # 500 block_corrupt must abort too.
        self.backend.fail_next = (("GET", "/api/v1/files/download"), 500,
                                  {"error": "block_corrupt", "message": "corrupt block"})
        with self.assertRaises(ClientError) as ctx:
            self.client.sync(self.root)
        self.assertEqual(ctx.exception.status, 500)
        self.assertEqual(ctx.exception.code, "block_corrupt")
        self.assertFalse(os.path.exists(os.path.join(self.root, "bad.txt")))
        self.assertEqual(current_cursor(), cursor_before)

        # Recovery sync retries from the unchanged cursor and succeeds.
        self.client.sync(self.root)
        self.assertEqual(self.read("bad.txt"), b"remote data")
        self.assertGreater(self.load_state()["cursor"], cursor_before)

    def test_local_rename_uses_server_move_and_keeps_version(self):
        self.login()
        self.write("old.txt", b"rename me")
        self.client.sync(self.root)
        old_vid = self.backend.files["old.txt"]["current_version_id"]
        commits = len(self.backend.commit_requests)
        deletes = len(self.backend.delete_requests)
        versions = len(self.backend.versions)
        os.makedirs(os.path.join(self.root, "docs"), exist_ok=True)
        os.rename(os.path.join(self.root, "old.txt"),
                  os.path.join(self.root, "docs", "new.txt"))
        res = self.client.sync(self.root)
        self.assertEqual(self.backend.move_requests,
                         [{"from": "old.txt", "to": "docs/new.txt"}])
        self.assertEqual(res["moved"], [{"from": "old.txt", "to": "docs/new.txt"}])
        self.assertNotIn("old.txt", self.backend.files)
        self.assertIn("docs/new.txt", self.backend.files)
        self.assertEqual(self.backend.files["docs/new.txt"]["current_version_id"], old_vid)
        self.assertEqual(len(self.backend.versions), versions)
        self.assertEqual(len(self.backend.commit_requests), commits)
        self.assertEqual(len(self.backend.delete_requests), deletes)
        state = self.load_state()
        self.assertEqual(state["files"]["docs/new.txt"]["version_id"], old_vid)
        self.assertNotIn("old.txt", state["files"])
        self.assertEqual(self.read("docs/new.txt"), b"rename me")
        # Stable afterwards.
        res2 = self.client.sync(self.root)
        self.assertEqual(res2["moved"], [])
        self.assertEqual(res2["uploaded"], [])
        self.assertEqual(res2["deleted"], [])
        self.assertEqual(len(self.backend.move_requests), 1)

    def test_local_rename_with_changed_content_not_moved(self):
        self.login()
        self.write("orig.txt", b"same")
        self.client.sync(self.root)
        os.rename(os.path.join(self.root, "orig.txt"), os.path.join(self.root, "moved.txt"))
        self.write("moved.txt", b"changed content")
        res = self.client.sync(self.root)
        self.assertEqual(self.backend.move_requests, [])
        self.assertIn("moved.txt", res["uploaded"])
        self.assertIn("orig.txt", res["deleted"])
        self.assertEqual(self.backend.files["moved.txt"]["sha256"],
                         sha256_hex(b"changed content"))
        self.assertNotIn("orig.txt", self.backend.files)

    def test_local_delete_sends_base_version_and_restores_on_409(self):
        self.login()
        self.write("d.txt", b"v1")
        self.client.sync(self.root)
        v1 = self.backend.files["d.txt"]["current_version_id"]
        os.unlink(os.path.join(self.root, "d.txt"))
        self.backend.before_delete = lambda: self.backend.upsert_remote("d.txt", b"remote v2")
        res = self.client.sync(self.root)
        self.assertEqual(self.backend.delete_requests[-1].get("base_version_id"), v1)
        self.assertIn("d.txt", res["downloaded"])
        self.assertEqual(self.read("d.txt"), b"remote v2")
        new_vid = self.backend.files["d.txt"]["current_version_id"]
        self.assertNotEqual(new_vid, v1)
        state = self.load_state()
        self.assertEqual(state["files"]["d.txt"]["version_id"], new_vid)
        self.assertEqual(state["files"]["d.txt"]["sha256"], sha256_hex(b"remote v2"))
        self.assertEqual(state["files"]["d.txt"]["ino"],
                         os.stat(os.path.join(self.root, "d.txt")).st_ino)
        # Stable afterwards.
        res2 = self.client.sync(self.root)
        self.assertEqual(res2["downloaded"], [])
        self.assertEqual(res2["deleted"], [])

    def test_watch_retries_nonfatal_error_with_backoff(self):
        self.login()
        self.write("retry.txt", b"retry me")
        self.backend.fail_next = (("GET", "/api/v1/sync/changes"), 500,
                                  {"error": "block_corrupt", "message": "temporary"})
        sleeps = []

        def fake_sleep(delay):
            sleeps.append(delay)
            if len(sleeps) >= 2:
                raise KeyboardInterrupt()

        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = self.client.watch(self.root, interval=0.2, once=False, sleep=fake_sleep)
        self.assertEqual(rc, 0)
        self.assertEqual(len(sleeps), 2)
        self.assertGreaterEqual(sleeps[0], 0.2)
        self.assertEqual(sleeps[1], 0.2)
        self.assertIn("block_corrupt", err.getvalue())
        self.assertEqual(self.backend.files["retry.txt"]["sha256"], sha256_hex(b"retry me"))

    def test_watch_fatal_401_exits(self):
        self.login()
        self.backend.expire_access_tokens()
        self.backend.refresh_tokens.clear()
        self.write("f.txt", b"x")
        with self.assertRaises(ClientError) as ctx:
            self.client.watch(self.root, interval=0.01, once=False, sleep=lambda _: None)
        self.assertEqual(ctx.exception.status, 401)

    def test_folder_events_reject_symlink_components(self):
        self.login()
        outside = os.path.join(self.base, "outside")
        os.makedirs(outside)
        with open(os.path.join(outside, "keep.txt"), "wb") as f:
            f.write(b"do not touch")
        os.symlink(outside, os.path.join(self.root, "linkdir"))
        # Remote folder upsert must not create directories outside root.
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "linkdir/newdir", "action": "upsert",
            "kind": "folder", "file_id": "", "version_id": "", "sha256": "", "size": 0,
            "created_at": "2026-12-25T00:00:00Z",
        })
        # Remote folder delete must not remove directories outside root.
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "linkdir", "action": "delete",
            "kind": "folder", "file_id": "", "version_id": "", "sha256": "", "size": 0,
            "created_at": "2026-12-25T00:00:00Z",
        })
        self.client.sync(self.root)
        self.assertFalse(os.path.exists(os.path.join(outside, "newdir")))
        self.assertTrue(os.path.isdir(outside))
        with open(os.path.join(outside, "keep.txt"), "rb") as f:
            self.assertEqual(f.read(), b"do not touch")

        # A safe empty folder delete inside root still works.
        empty = os.path.join(self.root, "emptydir")
        os.makedirs(empty)
        self.backend.gen += 1
        self.backend.events.append({
            "gen": self.backend.gen, "path": "emptydir", "action": "delete",
            "kind": "folder", "file_id": "", "version_id": "", "sha256": "", "size": 0,
            "created_at": "2026-12-25T00:00:00Z",
        })
        self.client.sync(self.root)
        self.assertFalse(os.path.exists(empty))

    def test_empty_files_and_unicode_names(self):
        self.login()
        self.write("空文件.txt", b"")
        self.write("目录/文件 名.txt", b"unicode data")
        self.client.sync(self.root)
        self.assertEqual(self.backend.files["空文件.txt"]["size"], 0)
        self.assertEqual(self.read("目录/文件 名.txt"), b"unicode data")
        # Remote update round trip preserves names.
        self.backend.upsert_remote("目录/文件 名.txt", b"updated")
        self.client.sync(self.root)
        self.assertEqual(self.read("目录/文件 名.txt"), b"updated")

    def test_watch_once_and_ctrl_c_graceful(self):
        self.login()
        self.write("w.txt", b"watch")
        self.assertEqual(self.client.watch(self.root, interval=0.01, once=True), 0)
        self.assertIn("w.txt", self.backend.files)

        calls = {"n": 0}

        def fake_sleep(_):
            calls["n"] += 1
            raise KeyboardInterrupt()

        self.write("w.txt", b"watch2")
        rc = self.client.watch(self.root, interval=0.01, once=False, sleep=fake_sleep)
        self.assertEqual(rc, 0)
        self.assertEqual(calls["n"], 1)
        self.assertEqual(self.backend.files["w.txt"]["sha256"], sha256_hex(b"watch2"))

    def test_add_copies_file_and_syncs(self):
        self.login()
        src = os.path.join(self.base, "outside.docx")
        with open(src, "wb") as f:
            f.write(b"docx-bytes")
        rel = self.client.add(src, self.root)
        self.assertEqual(rel, "outside.docx")
        self.assertEqual(self.read("outside.docx"), b"docx-bytes")
        self.assertEqual(self.backend.files["outside.docx"]["sha256"], sha256_hex(b"docx-bytes"))
        bad = os.path.join(self.base, "bad.tmp")
        with open(bad, "wb") as f:
            f.write(b"x")
        with self.assertRaises(ClientError) as ctx:
            self.client.add(bad, self.root)
        self.assertEqual(ctx.exception.code, "ignored_file")


if __name__ == "__main__":
    unittest.main()
