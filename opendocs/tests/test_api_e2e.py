"""End-to-end HTTP API tests for OpenDocs server."""
from __future__ import annotations

import base64
import base64 as _b64
import hashlib
import hmac
import io
import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from opendocs.app import AppConfig, OpenDocsServer, create_context
from opendocs.common import chunk_bytes, sha256_hex

REPO_ROOT = Path(__file__).resolve().parents[2]


class HttpClient:
    def __init__(self, base: str):
        self.base = base.rstrip("/")

    def request(self, method: str, path: str, *, body=None, json_body=None, token: str | None = None,
                cookie: str | None = None, csrf: str | None = None, headers: dict | None = None,
                raw: bool = False):
        hdrs = dict(headers or {})
        data = None
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        elif body is not None:
            data = body if isinstance(body, bytes) else body.encode("utf-8")
        if token:
            hdrs["Authorization"] = f"Bearer {token}"
        if cookie:
            hdrs["Cookie"] = cookie
        if csrf:
            hdrs["X-CSRF-Token"] = csrf
        req = urllib.request.Request(self.base + path, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                status = resp.status
                rheaders = {k.lower(): v for k, v in resp.headers.items()}
                scs = resp.headers.get_all("set-cookie") or []
                if scs:
                    rheaders["set-cookies"] = scs
                    rheaders["set-cookie"] = next((x for x in scs if x.startswith("opendocs_session=")), scs[0])
                payload = resp.read()
        except urllib.error.HTTPError as exc:
            try:
                status = exc.code
                rheaders = {k.lower(): v for k, v in exc.headers.items()}
                scs = exc.headers.get_all("set-cookie") or []
                if scs:
                    rheaders["set-cookies"] = scs
                    rheaders["set-cookie"] = next((x for x in scs if x.startswith("opendocs_session=")), scs[0])
                payload = exc.read()
            finally:
                exc.close()
        if raw:
            return status, rheaders, payload
        parsed = None
        if payload:
            try:
                parsed = json.loads(payload.decode("utf-8"))
            except Exception:
                parsed = payload
        return status, rheaders, parsed


def _totp(secret: str, at: float | None = None) -> str:
    """RFC 6238 TOTP (SHA1/6 digits/30s), independent of server implementation."""
    import hmac as _hmac
    key = base64.b32decode(secret.upper() + "=" * ((8 - len(secret) % 8) % 8))
    counter = int((at if at is not None else time.time()) // 30)
    msg = struct.pack(">Q", counter)
    digest = _hmac.new(key, msg, hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF) % 1000000
    return f"{code:06d}"


def _cookie_from_headers(headers: dict, name: str = "opendocs_session") -> str:
    for sc in headers.get("set-cookies") or [headers.get("set-cookie", "")]:
        if sc.startswith(name + "="):
            return sc.split(";", 1)[0]
    return ""


def _cookie_value(headers: dict, name: str) -> str:
    pair = _cookie_from_headers(headers, name)
    return pair.split("=", 1)[1] if "=" in pair else ""


@unittest.skipUnless(Path(REPO_ROOT / "opendocs" / "store.py").exists(), "store.py not available")
class ApiE2ETest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="opendocs-e2e-")
        root = Path(cls.tmp.name)
        cls.cfg = AppConfig(
            data_root=str(root / "state"),
            storage_root=str(root / "storage"),
            host="127.0.0.1",
            port=0,
            web_dir=str(REPO_ROOT / "opendocs" / "web"),
            vendor_dir=str(REPO_ROOT / "opendocs" / "vendor" / "office2019"),
            office_enabled=True,
        )
        cls.ctx = create_context(cls.cfg)
        cls.server = OpenDocsServer(("127.0.0.1", 0), cls.ctx)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.http = HttpClient(cls.base)
        for name in ("alice", "bob", "carol", "cxuser", "refreshuser", "rluser", "notesuser"):
            try:
                cls.ctx.auth.create_user(name, f"password-{name}-1")
            except Exception:
                pass

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def login(self, username="alice", device="laptop", client="desktop", totp=None):
        body = {"username": username, "password": f"password-{username}-1",
                "device_name": device, "platform": "linux", "client": client}
        if totp:
            body["totp"] = totp
        status, headers, data = self.http.request("POST", "/api/v1/auth/login", json_body=body)
        self.assertEqual(status, 200, data)
        return data

    def test_01_health_config_and_auth_required(self):
        status, headers, data = self.http.request("GET", "/api/v1/health")
        self.assertEqual(status, 200, data)
        self.assertTrue(data["ok"])
        status, _, data = self.http.request("GET", "/api/v1/config")
        self.assertEqual(status, 200)
        self.assertIn("version", data)
        status, _, data = self.http.request("GET", "/api/v1/files")
        self.assertEqual(status, 401)
        self.assertEqual(data["error"], "unauthorized")
        status, _, data = self.http.request("POST", "/api/v1/auth/login",
                                            json_body={"username": "alice", "password": "wrong-password"})
        self.assertEqual(status, 401)
        self.assertEqual(data["error"], "invalid_credentials")
        s = self.login("alice")
        self.assertEqual(s["user"]["username"], "alice")
        status, _, me = self.http.request("GET", "/api/v1/auth/me", token=s["access_token"])
        self.assertEqual(status, 200)
        self.assertEqual(me["user"]["username"], "alice")

    def test_02_files_lifecycle_range_versions_export(self):
        s = self.login("alice", "files-device")
        tok = s["access_token"]
        payload = b"hello opendocs" * 100
        path = "docs/hello.txt"
        q = urllib.parse.quote(path, safe="")
        status, _, data = self.http.request("PUT", "/api/v1/files/upload?path=" + q, body=payload, token=tok)
        self.assertEqual(status, 201, data)
        self.assertEqual(data["status"], "committed")
        v1 = data["version"]["id"]
        # list root -> docs folder
        status, _, listing = self.http.request("GET", "/api/v1/files?path=", token=tok)
        self.assertEqual(status, 200, listing)
        self.assertIn("docs", [e["name"] for e in listing["entries"]])
        status, _, listing = self.http.request("GET", "/api/v1/files?path=docs", token=tok)
        self.assertEqual([e["name"] for e in listing["entries"]], ["hello.txt"])
        # download + range
        status, headers, body = self.http.request("GET", "/api/v1/files/download?path=" + q, token=tok, raw=True)
        self.assertEqual(status, 200)
        self.assertEqual(body, payload)
        self.assertEqual(headers.get("accept-ranges"), "bytes")
        self.assertEqual(headers.get("x-opendocs-version"), v1)
        status, headers, body = self.http.request("GET", "/api/v1/files/download?path=" + q, token=tok,
                                                   headers={"Range": "bytes=0-4"}, raw=True)
        self.assertEqual(status, 206)
        self.assertEqual(body, b"hello")
        self.assertEqual(headers.get("content-range"), f"bytes 0-4/{len(payload)}")
        status, headers, body = self.http.request("GET", "/api/v1/files/download?path=" + q, token=tok,
                                                   headers={"Range": "bytes=999999-"}, raw=True)
        self.assertEqual(status, 416)
        # HEAD
        status, headers, body = self.http.request("HEAD", "/api/v1/files/download?path=" + q, token=tok, raw=True)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-length"), str(len(payload)))
        self.assertEqual(body, b"")
        # new version with base
        payload2 = b"second version"
        status, _, data = self.http.request("PUT", "/api/v1/files/upload?path=" + q, body=payload2, token=tok,
                                             headers={"X-OpenDocs-Base-Version": v1})
        self.assertEqual(status, 201, data)
        v2 = data["version"]["id"]
        status, _, vers = self.http.request("GET", "/api/v1/files/versions?path=" + q, token=tok)
        self.assertEqual(status, 200)
        self.assertEqual(len(vers["versions"]), 2)
        self.assertEqual(vers["versions"][0]["id"], v2)
        # restore v1
        status, _, restored = self.http.request("POST", "/api/v1/files/restore",
                                                 json_body={"path": path, "version_id": v1}, token=tok)
        self.assertEqual(status, 201, restored)
        self.assertEqual(restored["version"]["seq"], 3)
        status, _, body = self.http.request("GET", "/api/v1/files/download?path=" + q, token=tok, raw=True)
        self.assertEqual(body, payload)
        # mkdir + move
        status, _, data = self.http.request("POST", "/api/v1/files/mkdir", json_body={"path": "empty/dir"}, token=tok)
        self.assertEqual(status, 201, data)
        status, _, data = self.http.request("POST", "/api/v1/files/move",
                                             json_body={"from": path, "to": "docs/moved.txt"}, token=tok)
        self.assertEqual(status, 200, data)
        status, _, data = self.http.request("GET", "/api/v1/files/meta?path=docs/moved.txt", token=tok)
        self.assertEqual(status, 200)
        # export zip contains current + history
        status, headers, blob = self.http.request("GET", "/api/v1/export", token=tok, raw=True)
        self.assertEqual(status, 200)
        z = zipfile.ZipFile(io.BytesIO(blob))
        names = z.namelist()
        self.assertIn("files/docs/moved.txt", names)
        self.assertIn("manifest.json", names)
        self.assertTrue(any(n.startswith("history/docs/moved.txt/") for n in names))
        self.assertEqual(z.read("files/docs/moved.txt"), payload)
        # delete + trash + restore + purge
        status, _, deleted = self.http.request("POST", "/api/v1/files/delete",
                                               json_body={"path": "docs/moved.txt"}, token=tok)
        self.assertEqual(status, 200, deleted)
        status, _, trash = self.http.request("GET", "/api/v1/trash", token=tok)
        self.assertTrue(any(i["path"] == "docs/moved.txt" for i in trash["items"]))
        status, _, restored = self.http.request("POST", "/api/v1/trash/restore",
                                                 json_body={"batch_id": deleted["batch_id"]}, token=tok)
        self.assertEqual(status, 200, restored)
        status, _, meta = self.http.request("GET", "/api/v1/files/meta?path=docs/moved.txt", token=tok)
        self.assertEqual(status, 200)
        status, _, deleted = self.http.request("POST", "/api/v1/files/delete",
                                               json_body={"path": "docs/moved.txt"}, token=tok)
        status, _, purged = self.http.request("POST", "/api/v1/trash/purge",
                                              json_body={"all": True}, token=tok)
        self.assertEqual(status, 200, purged)

    def test_03_sync_blocks_changes_conflict(self):
        s1 = self.login("alice", "sync-device-1")
        t1 = s1["access_token"]
        content = b"ABCD" * 200000 + b"tail"
        blocks = chunk_bytes(content)
        block_metas = []
        for b in blocks:
            h = sha256_hex(b)
            status, _, res = self.http.request("PUT", f"/api/v1/blocks/{h}", body=b, token=t1)
            self.assertEqual(status, 201, res)
            self.assertEqual(res["sha256"], h)
            block_metas.append({"sha256": h, "size": len(b)})
        total = sha256_hex(content)
        status, _, res = self.http.request("POST", "/api/v1/files/commit", token=t1, json_body={
            "path": "sync/a.bin", "blocks": block_metas, "size": len(content), "sha256": total,
            "device_id": s1["device"]["id"], "source": "sync",
        })
        self.assertEqual(status, 201, res)
        v1 = res["version"]["id"]
        status, _, changes = self.http.request("GET", "/api/v1/sync/changes?since=0", token=t1)
        self.assertGreater(changes["cursor"], 0)
        self.assertTrue(any(c["path"] == "sync/a.bin" and c["action"] == "upsert" for c in changes["changes"]))
        cursor = changes["cursor"]
        # second device sees the change and content
        s2 = self.login("alice", "sync-device-2")
        t2 = s2["access_token"]
        status, _, changes2 = self.http.request("GET", f"/api/v1/sync/changes?since={cursor - 1}", token=t2)
        self.assertTrue(any(c["path"] == "sync/a.bin" for c in changes2["changes"]))
        status, _, body = self.http.request("GET", "/api/v1/files/download?path=sync/a.bin", token=t2, raw=True)
        self.assertEqual(body, content)
        status, _, manifest = self.http.request("GET", "/api/v1/sync/manifest", token=t2)
        self.assertTrue(any(e["path"] == "sync/a.bin" and e["current_version_id"] == v1
                            for e in manifest["entries"]))
        # conflicting write without base version -> 409 + conflict copy
        content2 = b"conflicting content"
        h2 = sha256_hex(content2)
        status, _, _ = self.http.request("PUT", f"/api/v1/blocks/{h2}", body=content2, token=t2)
        self.assertEqual(status, 201)
        status, _, res = self.http.request("POST", "/api/v1/files/commit", token=t2, json_body={
            "path": "sync/a.bin", "blocks": [{"sha256": h2, "size": len(content2)}],
            "size": len(content2), "sha256": h2, "source": "sync",
        })
        self.assertEqual(status, 409, res)
        self.assertEqual(res["status"], "conflict")
        self.assertIn("conflict_path", res)
        status, _, body = self.http.request("GET", "/api/v1/files/download?path=sync/a.bin", token=t1, raw=True)
        self.assertEqual(body, content)  # original intact
        status, _, body = self.http.request("GET", "/api/v1/files/download?path=" +
                                            urllib.parse.quote(res["conflict_path"], safe=""), token=t1, raw=True)
        self.assertEqual(body, content2)

    def test_04_multi_user_acl_and_device_revocation(self):
        bob = self.login("bob", "bob-laptop")
        bt = bob["access_token"]
        # bob cannot access alice's file
        status, _, _ = self.http.request("GET", "/api/v1/files/download?path=sync/a.bin", token=bt)
        self.assertEqual(status, 404)
        status, _, listing = self.http.request("GET", "/api/v1/files?path=", token=bt)
        self.assertEqual(listing["entries"], [])
        # alice two devices, revoke one
        a1 = self.login("alice", "dev-a")
        a2 = self.login("alice", "dev-b")
        status, _, devs = self.http.request("GET", "/api/v1/devices", token=a1["access_token"])
        self.assertGreaterEqual(len(devs["devices"]), 2)
        status, _, res = self.http.request("DELETE", f"/api/v1/devices/{a2['device']['id']}", token=a1["access_token"])
        self.assertEqual(status, 200)
        self.assertTrue(res["revoked"])
        status, _, _ = self.http.request("GET", "/api/v1/auth/me", token=a2["access_token"])
        self.assertEqual(status, 401)
        status, _, _ = self.http.request("GET", "/api/v1/auth/me", token=a1["access_token"])
        self.assertEqual(status, 200)

    def test_05_cookie_csrf_and_logout(self):
        status, headers, data = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "alice", "password": "password-alice-1", "device_name": "browser", "client": "web",
        })
        self.assertEqual(status, 200, data)
        cookie = _cookie_from_headers(headers)
        csrf = data["csrf_token"]
        self.assertIn("httponly", headers.get("set-cookie", "").lower())
        # cookie auth without CSRF -> 403
        status, _, err = self.http.request("POST", "/api/v1/files/mkdir", cookie=cookie, json_body={"path": "webdir"})
        self.assertEqual(status, 403, err)
        self.assertEqual(err["error"], "csrf_failed")
        status, _, res = self.http.request("POST", "/api/v1/files/mkdir", cookie=cookie, csrf=csrf,
                                           json_body={"path": "webdir"})
        self.assertEqual(status, 201, res)
        status, _, me = self.http.request("GET", "/api/v1/auth/me", cookie=cookie)
        self.assertEqual(status, 200)
        self.assertEqual(me["csrf_token"], csrf)
        status, _, res = self.http.request("POST", "/api/v1/auth/logout", cookie=cookie, csrf=csrf)
        self.assertEqual(status, 200)
        status, _, _ = self.http.request("GET", "/api/v1/auth/me", cookie=cookie)
        self.assertEqual(status, 401)

    def test_06_totp_enable_and_login(self):
        s = self.login("carol", "totp-device")
        tok = s["access_token"]
        status, _, setup = self.http.request("POST", "/api/v1/auth/totp/setup", token=tok)
        self.assertEqual(status, 200, setup)
        self.assertIn("otpauth://totp/", setup["otpauth_uri"])
        code = _totp(setup["secret"])
        status, _, res = self.http.request("POST", "/api/v1/auth/totp/enable", token=tok, json_body={"code": code})
        self.assertEqual(status, 200, res)
        self.assertTrue(res["totp_enabled"])
        status, _, err = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "carol", "password": "password-carol-1",
        })
        self.assertEqual(status, 401)
        self.assertEqual(err["error"], "totp_required")
        status, _, err = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "carol", "password": "password-carol-1", "totp": "000000",
        })
        self.assertEqual(status, 401)
        self.assertEqual(err["error"], "totp_invalid")
        # use next-step code so replay protection never collides with enable code
        code2 = _totp(setup["secret"], time.time() + 30)
        status, _, ok = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "carol", "password": "password-carol-1", "totp": code2,
            "device_name": "totp-login",
        })
        self.assertEqual(status, 200, ok)

    def test_07_office_static_and_config(self):
        status, _, body = self.http.request("GET", "/office/", raw=True)
        self.assertEqual(status, 200)
        self.assertIn(b"Office 2019", body)
        status, _, cfg = self.http.request("GET", "/office-api/config")
        self.assertEqual(status, 200)
        self.assertIn("word", cfg["kinds"])
        # OpenDocs web shell served
        status, _, html = self.http.request("GET", "/", raw=True)
        self.assertEqual(status, 200)
        self.assertIn(b"OpenDocs", html)

    @unittest.skipUnless(shutil.which("soffice") or os.environ.get("OPEN_DOCS_SOFFICE"),
                         "LibreOffice/soffice not installed; run this test on a host with LibreOffice")
    def test_08_docx_open_new_edit_real_conversion(self):
        s = self.login("alice", "doc-device")
        tok = s["access_token"]
        status, _, data = self.http.request("POST", "/api/v1/docs/new",
                                            json_body={"path": "docs/newdoc.docx"}, token=tok)
        self.assertEqual(status, 201, data)
        doc_id = data["doc_id"]
        self.assertIn("/office/#/word/", data["office_url"])
        status, _, meta = self.http.request("GET", "/api/v1/files/meta?path=docs/newdoc.docx", token=tok)
        self.assertEqual(status, 200)
        status, _, doc = self.http.request("GET", f"/office-api/documents/{doc_id}", token=tok)
        self.assertEqual(status, 200, doc)
        wd = doc["document"]
        payload = wd["payload"]
        payload["pages"][0]["body"] = "<p>Hello OpenDocs docx</p>"
        status, _, updated = self.http.request("PUT", f"/office-api/documents/{doc_id}", token=tok,
                                               json_body={"name": wd["name"], "payload": payload})
        self.assertEqual(status, 200, updated)
        status, _, blob = self.http.request("GET", f"/office-api/documents/{doc_id}/export?format=docx",
                                            token=tok, raw=True)
        self.assertEqual(status, 200)
        self.assertTrue(blob.startswith(b"PK"))
        status, _, vers = self.http.request("GET", "/api/v1/files/versions?path=docs/newdoc.docx", token=tok)
        self.assertGreaterEqual(len(vers["versions"]), 2)
        status, _, opened = self.http.request("POST", "/api/v1/docs/open",
                                               json_body={"path": "docs/newdoc.docx"}, token=tok)
        self.assertEqual(status, 200, opened)
        self.assertIn("doc_id", opened)

    def _client(self, state_dir, *args, check=True):
        cmd = [sys.executable, str(REPO_ROOT / "client" / "opendocs_sync.py"),
               "--server", self.base, "--state-dir", str(state_dir), *args]
        env = dict(os.environ)
        env["PYTHONPATH"] = str(REPO_ROOT) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, timeout=90)
        if check and proc.returncode != 0:
            self.fail(f"client cmd failed rc={proc.returncode}: {' '.join(args)}\nstdout={proc.stdout}\nstderr={proc.stderr}")
        return proc

    def test_09_client_two_devices_sync_conflict_export(self):
        client_script = REPO_ROOT / "client" / "opendocs_sync.py"
        if not client_script.exists():
            self.skipTest("client not available")
        work = Path(tempfile.mkdtemp(prefix="opendocs-client-e2e-", dir=self.tmp.name))
        root_a, root_b = work / "rootA", work / "rootB"
        state_a, state_b = work / "stateA", work / "stateB"
        (root_a / "docs").mkdir(parents=True)
        root_b.mkdir(parents=True)
        (root_a / "docs" / "note.txt").write_text("hello from A", encoding="utf-8")
        (root_a / "~$note.docx").write_text("temp lock", encoding="utf-8")
        (root_a / ".hidden.txt").write_text("hidden", encoding="utf-8")
        # two different devices log in (multi-client login)
        self._client(state_a, "login", "--username", "alice", "--password", "password-alice-1",
                     "--device", "sync-a", check=True)
        self._client(state_b, "login", "--username", "alice", "--password", "password-alice-1",
                     "--device", "sync-b", check=True)
        self.assertEqual(os.stat(state_a / "config.json").st_mode & 0o777, 0o600)
        self._client(state_a, "sync", "--root", str(root_a))
        self._client(state_b, "sync", "--root", str(root_b))
        self.assertEqual((root_b / "docs" / "note.txt").read_text(encoding="utf-8"), "hello from A")
        self.assertFalse((root_b / "~$note.docx").exists())
        self.assertFalse((root_b / ".hidden.txt").exists())
        # server must not have temp/hidden files
        tok = self.login("alice", "verify-device")["access_token"]
        status, _, listing = self.http.request("GET", "/api/v1/files?path=docs", token=tok)
        self.assertEqual(status, 200, listing)
        names = [e["name"] for e in listing["entries"]]
        self.assertIn("note.txt", names)
        self.assertNotIn("~$note.docx", names)
        self.assertNotIn(".hidden.txt", names)
        # modify on B -> sync B -> sync A
        (root_b / "docs" / "note.txt").write_text("hello from B", encoding="utf-8")
        self._client(state_b, "sync", "--root", str(root_b))
        self._client(state_a, "sync", "--root", str(root_a))
        self.assertEqual((root_a / "docs" / "note.txt").read_text(encoding="utf-8"), "hello from B")
        # conflict: both modify from same base, B syncs first, A syncs second
        (root_a / "docs" / "note.txt").write_text("conflict from A", encoding="utf-8")
        (root_b / "docs" / "note.txt").write_text("conflict from B", encoding="utf-8")
        self._client(state_b, "sync", "--root", str(root_b))
        proc = self._client(state_a, "sync", "--root", str(root_a))
        self.assertIn("conflicts=1", proc.stdout)
        # both versions survive locally and on server; original path gets remote B, conflict copy keeps local A
        self.assertEqual((root_a / "docs" / "note.txt").read_text(encoding="utf-8"), "conflict from B")
        all_texts = [p.read_text(encoding="utf-8", errors="replace")
                     for p in root_a.rglob("*") if p.is_file() and ".opendocs" not in p.parts]
        self.assertIn("conflict from A", all_texts)
        self.assertIn("conflict from B", all_texts)
        self._client(state_b, "sync", "--root", str(root_b))
        all_b = [p.read_text(encoding="utf-8", errors="replace")
                 for p in root_b.rglob("*") if p.is_file() and ".opendocs" not in p.parts]
        self.assertIn("conflict from A", all_b)
        # add command: opened local file gets added to sync root and synced
        external = work / "external report.txt"
        external.write_text("from add command", encoding="utf-8")
        self._client(state_a, "add", str(external), "--root", str(root_a))
        self._client(state_b, "sync", "--root", str(root_b))
        self.assertEqual((root_b / "external report.txt").read_text(encoding="utf-8"), "from add command")
        # watch --once works
        w = self._client(state_b, "watch", "--root", str(root_b), "--interval", "0.1", "--once")
        self.assertIn("synced", w.stdout)
        # export zip from client
        out_zip = work / "export.zip"
        self._client(state_a, "export", "--out", str(out_zip))
        self.assertTrue(out_zip.exists() and out_zip.stat().st_size > 0)
        with zipfile.ZipFile(out_zip) as z:
            self.assertIn("files/docs/note.txt", z.namelist())
        # logout then request with saved token fails
        self._client(state_a, "logout")

    def test_10_office_cookie_auth_requires_and_sends_csrf(self):
        status, headers, data = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "cxuser", "password": "password-cxuser-1",
            "device_name": "office-browser", "client": "web",
        })
        self.assertEqual(status, 200, data)
        cookie = _cookie_from_headers(headers)
        csrf = _cookie_value(headers, "opendocs_csrf")
        self.assertTrue(csrf, "readable csrf cookie must be set for Office UI")
        self.assertIn("opendocs_csrf=", headers.get("set-cookie", "") + " ".join(headers.get("set-cookies", [])))
        # Office write without CSRF must be rejected for cookie auth
        status, _, err = self.http.request("POST", "/office-api/documents", cookie=cookie,
                                           json_body={"kind": "word", "name": "Cookie Doc"})
        self.assertEqual(status, 403, err)
        self.assertEqual(err["error"], "csrf_failed")
        # with X-CSRF-Token it succeeds
        status, _, created = self.http.request("POST", "/office-api/documents", cookie=cookie, csrf=csrf,
                                               json_body={"kind": "word", "name": "Cookie Doc"})
        self.assertEqual(status, 201, created)
        doc_id = created["document"]["id"]
        status, _, doc = self.http.request("GET", f"/office-api/documents/{doc_id}", cookie=cookie)
        self.assertEqual(status, 200)
        document = doc["document"]
        payload = document["payload"]
        payload["pages"][0]["body"] = "<p>cookie csrf save</p>"
        status, _, err = self.http.request("PUT", f"/office-api/documents/{doc_id}", cookie=cookie,
                                           json_body={"name": document["name"], "payload": payload})
        self.assertEqual(status, 403, err)
        status, _, updated = self.http.request("PUT", f"/office-api/documents/{doc_id}", cookie=cookie, csrf=csrf,
                                               json_body={"name": document["name"], "payload": payload})
        self.assertEqual(status, 200, updated)
        status, _, deleted = self.http.request("DELETE", f"/office-api/documents/{doc_id}", cookie=cookie, csrf=csrf)
        self.assertEqual(status, 200, deleted)
        # vendored Office UI must attach the CSRF header on writes
        api_js = (REPO_ROOT / "opendocs" / "vendor" / "office2019" / "web" / "js" / "core" / "api.js").read_text("utf-8")
        self.assertIn("X-CSRF-Token", api_js)
        self.assertIn("opendocs_csrf", api_js)

    def test_11_refresh_cookie_rotation_and_access_expiry(self):
        status, headers, data = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "refreshuser", "password": "password-refreshuser-1",
            "device_name": "refresh-browser", "client": "web",
        })
        self.assertEqual(status, 200, data)
        old_session = _cookie_value(headers, "opendocs_session")
        old_refresh = _cookie_value(headers, "opendocs_refresh")
        self.assertTrue(old_session and old_refresh)
        user_id = data["user"]["id"]
        # expire only the short-lived access token in DB (simulating 1h TTL elapsed)
        conn = sqlite3.connect(self.cfg.db_path)
        try:
            conn.execute("UPDATE sessions SET expires_at='2000-01-01T00:00:00Z' WHERE user_id=?", (user_id,))
            conn.commit()
        finally:
            conn.close()
        status, _, _ = self.http.request("GET", "/api/v1/auth/me",
                                         cookie=f"opendocs_session={old_session}")
        self.assertEqual(status, 401)
        # refresh using only the HttpOnly refresh cookie (what the browser does after reload)
        status, rheaders, refreshed = self.http.request(
            "POST", "/api/v1/auth/refresh", json_body={},
            cookie=f"opendocs_session={old_session}; opendocs_refresh={old_refresh}")
        self.assertEqual(status, 200, refreshed)
        new_session = _cookie_value(rheaders, "opendocs_session")
        new_refresh = _cookie_value(rheaders, "opendocs_refresh")
        self.assertTrue(new_session and new_refresh)
        self.assertNotEqual(new_session, old_session)
        self.assertNotEqual(new_refresh, old_refresh)
        status, _, me = self.http.request("GET", "/api/v1/auth/me", cookie=f"opendocs_session={new_session}")
        self.assertEqual(status, 200, me)
        # old refresh cookie is rotated out
        status, _, err = self.http.request("POST", "/api/v1/auth/refresh", json_body={},
                                           cookie=f"opendocs_refresh={old_refresh}")
        self.assertEqual(status, 401, err)

    def test_12_rate_limit_per_username_not_global_ip(self):
        for _ in range(5):
            status, _, _ = self.http.request("POST", "/api/v1/auth/login", json_body={
                "username": "rluser", "password": "wrong-password",
            })
            self.assertIn(status, (401, 429))
        status, _, err = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "rluser", "password": "password-rluser-1",
        })
        self.assertEqual(status, 429, err)
        # another account from the same source IP must still be able to log in
        status, _, ok = self.http.request("POST", "/api/v1/auth/login", json_body={
            "username": "bob", "password": "password-bob-1", "device_name": "bob-after-rl",
        })
        self.assertEqual(status, 200, ok)

    def test_13_delete_requires_matching_base_version(self):
        s = self.login("alice", "delete-conflict")
        tok = s["access_token"]
        q = urllib.parse.quote("del/base-conflict.txt", safe="")
        status, _, r1 = self.http.request("PUT", "/api/v1/files/upload?path=" + q, body=b"v1", token=tok)
        self.assertEqual(status, 201, r1)
        v1 = r1["version"]["id"]
        status, _, r2 = self.http.request("PUT", "/api/v1/files/upload?path=" + q, body=b"v2", token=tok,
                                          headers={"X-OpenDocs-Base-Version": v1})
        self.assertEqual(status, 201, r2)
        v2 = r2["version"]["id"]
        # stale base version cannot delete the remotely-updated file
        status, _, err = self.http.request("POST", "/api/v1/files/delete", token=tok,
                                           json_body={"path": "del/base-conflict.txt", "base_version_id": v1})
        self.assertEqual(status, 409, err)
        self.assertEqual(err["error"], "conflict")
        status, _, body = self.http.request("GET", "/api/v1/files/download?path=" + q, token=tok, raw=True)
        self.assertEqual(status, 200)
        self.assertEqual(body, b"v2")
        # matching base version deletes
        status, _, ok = self.http.request("POST", "/api/v1/files/delete", token=tok,
                                          json_body={"path": "del/base-conflict.txt", "base_version_id": v2})
        self.assertEqual(status, 200, ok)

    @unittest.skipUnless(shutil.which("soffice") or os.environ.get("OPEN_DOCS_SOFFICE"),
                         "LibreOffice/soffice not installed; run this test on a host with LibreOffice")
    def test_14_office_linked_file_move_and_trash(self):
        s = self.login("alice", "link-device")
        tok = s["access_token"]
        status, _, created = self.http.request("POST", "/api/v1/docs/new", token=tok,
                                               json_body={"path": "linked/original.docx"})
        self.assertEqual(status, 201, created)
        doc_id = created["doc_id"]
        # move file while office doc stays linked by file_id
        status, _, moved = self.http.request("POST", "/api/v1/files/move", token=tok,
                                             json_body={"from": "linked/original.docx",
                                                        "to": "linked/renamed.docx"})
        self.assertEqual(status, 200, moved)
        status, _, d = self.http.request("GET", f"/office-api/documents/{doc_id}", token=tok)
        self.assertEqual(status, 200, d)
        document = d["document"]
        payload = document["payload"]
        payload["pages"][0]["body"] = "<p>saved after move</p>"
        status, _, updated = self.http.request("PUT", f"/office-api/documents/{doc_id}", token=tok,
                                               json_body={"name": document["name"], "payload": payload})
        self.assertEqual(status, 200, updated)
        # new version exists at the new path, old path stays gone
        status, _, vers = self.http.request("GET", "/api/v1/files/versions?path=linked/renamed.docx", token=tok)
        self.assertEqual(status, 200, vers)
        self.assertGreaterEqual(len(vers["versions"]), 2)
        status, _, _ = self.http.request("GET", "/api/v1/files/meta?path=linked/original.docx", token=tok)
        self.assertEqual(status, 404)
        # move to trash: next save must not resurrect the linked path and must unlink
        status, _, deleted = self.http.request("POST", "/api/v1/files/delete", token=tok,
                                               json_body={"path": "linked/renamed.docx"})
        self.assertEqual(status, 200, deleted)
        payload["pages"][0]["body"] = "<p>saved after trash</p>"
        status, _, updated2 = self.http.request("PUT", f"/office-api/documents/{doc_id}", token=tok,
                                                json_body={"name": document["name"], "payload": payload})
        self.assertEqual(status, 200, updated2)
        status, _, _ = self.http.request("GET", "/api/v1/files/meta?path=linked/renamed.docx", token=tok)
        self.assertEqual(status, 404)
        doc_after = updated2["document"]
        self.assertFalse(doc_after.get("file_path"))
        self.assertFalse(doc_after.get("file_id"))

    def test_15_notes_index_wikilinks_backlinks_graph(self):
        s = self.login("notesuser", "notes-device")
        tok = s["access_token"]

        def put(rel, data: bytes):
            q = urllib.parse.quote(rel, safe="")
            status, _, res = self.http.request("PUT", "/api/v1/files/upload?path=" + q, body=data, token=tok)
            self.assertEqual(status, 201, res)
            return res

        alpha = """---
aliases: [A, Alpha One]
tags: [project, test]
---
# Alpha Note

See [[Beta|B note]] and [[missing note]].
Embed ![[pic.png]] and relative [Gamma](./Gamma.md#sec).
#inline-tag
`[[ignored-inline]]`
```
[[ignored-fence]]
```
"""
        beta = """# Beta

Back to [[Alpha#Intro]] and [[A]] and [ref](../kb/Alpha.md).
```js
// [[ignored-code]]
```
"""
        put("kb/Alpha.md", alpha.encode("utf-8"))
        put("kb/Beta.md", beta.encode("utf-8"))
        put("kb/Gamma.md", "# Gamma\n".encode("utf-8"))
        put("kb/pic.png", b"\x89PNG\r\n\x1a\nfake")
        put("kb/unlinked.bin", b"\x00\x01\x02")
        # auth required
        status, _, _ = self.http.request("GET", "/api/v1/notes/index")
        self.assertEqual(status, 401)
        status, _, idx = self.http.request("GET", "/api/v1/notes/index", token=tok)
        self.assertEqual(status, 200, idx)
        self.assertEqual(idx["stats"]["notes"], 3)
        self.assertEqual(idx["stats"]["attachments"], 2)  # stats counts all non-note files; graph only referenced attachments
        notes = {n["path"]: n for n in idx["notes"]}
        self.assertEqual(sorted(notes.keys()), ["kb/Alpha.md", "kb/Beta.md", "kb/Gamma.md"])
        a = notes["kb/Alpha.md"]
        self.assertTrue(a.get("created_at"), "note must expose created_at for list sorting")
        self.assertTrue(a.get("updated_at"), "note must expose updated_at for list sorting")
        self.assertEqual(a["title"], "Alpha Note")
        self.assertEqual(a["aliases"], ["A", "Alpha One"])
        self.assertEqual(sorted(a["tags"]), ["inline-tag", "project", "test"])
        outgoing = {o["raw"]: o for o in a["outgoing"]}
        self.assertEqual(outgoing["[[Beta|B note]]"]["resolved_path"], "kb/Beta.md")
        self.assertEqual(outgoing["[[Beta|B note]]"]["alias"], "B note")
        self.assertEqual(outgoing["![[pic.png]]"]["resolved_path"], "kb/pic.png")
        self.assertEqual(outgoing["![[pic.png]]"]["kind"], "attachment")
        self.assertTrue(outgoing["![[pic.png]]"]["embed"])
        self.assertEqual(outgoing["[Gamma](./Gamma.md#sec)"]["resolved_path"], "kb/Gamma.md")
        self.assertEqual(outgoing["[Gamma](./Gamma.md#sec)"]["heading"], "sec")
        self.assertEqual([u["target"] for u in a["unresolved"]], ["missing note"])
        # code spans/fences are ignored
        self.assertFalse(any("ignored" in o["raw"] for o in a["outgoing"]))
        b = notes["kb/Beta.md"]
        b_out = {o["raw"]: o for o in b["outgoing"]}
        self.assertEqual(b_out["[[Alpha#Intro]]"]["resolved_path"], "kb/Alpha.md")
        self.assertEqual(b_out["[[Alpha#Intro]]"]["heading"], "Intro")
        self.assertEqual(b_out["[[A]]"]["resolved_path"], "kb/Alpha.md")  # alias resolution
        self.assertEqual(b_out["[ref](../kb/Alpha.md)"]["resolved_path"], "kb/Alpha.md")
        # backlinks on Alpha from Beta (twice via Alpha#Intro and alias A, plus md ref)
        froms = {x["from"] for x in a["backlinks"]}
        self.assertEqual(froms, {"kb/Beta.md"})
        self.assertGreaterEqual(len(a["backlinks"]), 2)
        # graph nodes/edges/degrees
        nodes = {n["path"]: n for n in idx["graph"]["nodes"]}
        self.assertEqual(sorted(nodes.keys()), ["kb/Alpha.md", "kb/Beta.md", "kb/Gamma.md", "kb/pic.png"])
        self.assertEqual(nodes["kb/pic.png"]["kind"], "attachment")
        self.assertGreaterEqual(nodes["kb/Alpha.md"]["degree"], 4)
        edges = {(e["source"], e["target"]) for e in idx["graph"]["edges"]}
        self.assertIn(("kb/Alpha.md", "kb/Beta.md"), edges)
        self.assertIn(("kb/Alpha.md", "kb/Gamma.md"), edges)
        self.assertIn(("kb/Alpha.md", "kb/pic.png"), edges)
        self.assertIn(("kb/Beta.md", "kb/Alpha.md"), edges)
        self.assertNotIn("kb/unlinked.bin", nodes)
        self.assertEqual([(u["from"], u["target"]) for u in idx["unresolved"]],
                         [("kb/Alpha.md", "missing note")])
        # cache invalidation: rename Gamma -> Delta, Alpha's relative link becomes unresolved
        status, _, moved = self.http.request("POST", "/api/v1/files/move", token=tok,
                                             json_body={"from": "kb/Gamma.md", "to": "kb/Delta.md"})
        self.assertEqual(status, 200, moved)
        status, _, idx2 = self.http.request("GET", "/api/v1/notes/index", token=tok)
        notes2 = {n["path"]: n for n in idx2["notes"]}
        self.assertIn("kb/Delta.md", notes2)
        self.assertNotIn("kb/Gamma.md", notes2)
        a2 = notes2["kb/Alpha.md"]
        self.assertEqual(sorted(u["target"] for u in a2["unresolved"]), ["./Gamma.md", "missing note"])
        # another user's index is isolated
        b_login = self.login("bob", "bob-notes")
        status, _, bidx = self.http.request("GET", "/api/v1/notes/index", token=b_login["access_token"])
        self.assertEqual(status, 200, bidx)
        self.assertNotIn("kb/Alpha.md", {n["path"] for n in bidx["notes"]})

    def test_16_secure_cookie_follows_forwarded_proto(self):
        self.ctx.cfg.trust_forwarded_proto = True
        try:
            body = {"username": "cxuser", "password": "password-cxuser-1",
                    "device_name": "proto-https", "client": "web"}
            status, headers, data = self.http.request("POST", "/api/v1/auth/login", json_body=body,
                                                       headers={"X-Forwarded-Proto": "https"})
            self.assertEqual(status, 200, data)
            https_cookie = _cookie_from_headers(headers)
            scs = headers.get("set-cookies") or []
            self.assertTrue(any(sc.startswith("opendocs_session=") and "Secure" in sc for sc in scs), scs)
            self.assertTrue(any(sc.startswith("opendocs_refresh=") and "Secure" in sc for sc in scs), scs)
            status, headers2, data2 = self.http.request("POST", "/api/v1/auth/login", json_body=body)
            self.assertEqual(status, 200, data2)
            scs2 = headers2.get("set-cookies") or []
            self.assertTrue(any(sc.startswith("opendocs_session=") and "Secure" not in sc for sc in scs2), scs2)
            self.assertTrue(any(sc.startswith("opendocs_refresh=") and "Secure" not in sc for sc in scs2), scs2)
            # refresh through proxy also rotates Secure cookies
            refresh_cookie = _cookie_from_headers(headers, "opendocs_refresh")
            status, rheaders, refreshed = self.http.request(
                "POST", "/api/v1/auth/refresh", json_body={},
                cookie=f"opendocs_session={https_cookie.split('=', 1)[1]}; {refresh_cookie}",
                headers={"X-Forwarded-Proto": "https"})
            self.assertEqual(status, 200, refreshed)
            rscs = rheaders.get("set-cookies") or []
            self.assertTrue(any(sc.startswith("opendocs_session=") and "Secure" in sc for sc in rscs), rscs)
        finally:
            self.ctx.cfg.trust_forwarded_proto = False


if __name__ == "__main__":
    unittest.main()
