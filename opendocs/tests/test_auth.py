"""Tests for opendocs.auth and opendocs.admin (stdlib only)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from opendocs.auth import AuthError, AuthService

REPO_ROOT = Path(__file__).resolve().parents[2]


class Clock:
    def __init__(self, start: float = 1_700_000_010.0):
        self.t = float(start)

    def __call__(self):
        return datetime.fromtimestamp(self.t, timezone.utc)

    def advance(self, seconds: float) -> None:
        self.t += float(seconds)


def totp_code(secret: str, at_ts: float) -> str:
    pad = "=" * ((8 - len(secret) % 8) % 8)
    key = base64.b32decode(secret + pad)
    counter = int(at_ts // 30)
    digest = hmac.new(key, counter.to_bytes(8, "big"), hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    num = (int.from_bytes(digest[off:off + 4], "big") & 0x7FFFFFFF) % 1_000_000
    return f"{num:06d}"


class AuthTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = os.path.join(self.tmp.name, "opendocs.sqlite3")
        self.clock = Clock()
        self.svc = self.make_service()

    def make_service(self, **kwargs):
        kwargs.setdefault("now", self.clock)
        return AuthService(self.db, **kwargs)


class TestUsers(AuthTestBase):
    def test_create_get_list(self):
        user = self.svc.create_user("alice", "password123")
        self.assertEqual(
            set(user.keys()),
            {"id", "username", "is_admin", "totp_enabled", "created_at"},
        )
        self.assertEqual(user["username"], "alice")
        self.assertFalse(user["is_admin"])
        self.assertFalse(user["totp_enabled"])
        self.assertEqual(self.svc.get_user(user["id"]), user)
        self.assertEqual(self.svc.get_user_by_name("ALICE"), user)
        self.assertIsNone(self.svc.get_user("missing"))
        self.assertIsNone(self.svc.get_user_by_name("missing"))
        admin = self.svc.create_user("root_1", "anotherpass", is_admin=True)
        self.assertTrue(admin["is_admin"])
        users = self.svc.list_users()
        self.assertEqual([u["username"] for u in users], ["alice", "root_1"])

    def test_duplicate_username_case_insensitive(self):
        self.svc.create_user("Alice", "password123")
        with self.assertRaises(AuthError) as cm:
            self.svc.create_user("alice", "password456")
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "user_exists"))

    def test_invalid_username_and_weak_password(self):
        for bad in ["", "ab", "a" * 33, "bad name", "bad/name", "用户", None, 123]:
            with self.assertRaises(AuthError) as cm:
                self.svc.create_user(bad, "password123")
            self.assertEqual((cm.exception.status, cm.exception.code), (400, "invalid_username"))
        for bad_pw in ["", "short", "1234567", None, 12345678]:
            with self.assertRaises(AuthError) as cm:
                self.svc.create_user("bob", bad_pw)
            self.assertEqual((cm.exception.status, cm.exception.code), (400, "weak_password"))
        user = self.svc.create_user("bob", "12345678")
        for bad_pw in ["", "short", None]:
            with self.assertRaises(AuthError) as cm:
                self.svc.set_password(user["id"], bad_pw)
            self.assertEqual(cm.exception.status, 400)
        with self.assertRaises(AuthError) as cm:
            self.svc.set_password("missing-id", "password123")
        self.assertEqual(cm.exception.status, 404)

    def test_password_hash_format_and_no_plaintext(self):
        password = "Sup3rSecretPw!"
        user = self.svc.create_user("alice", password)
        self.assertTrue(self.svc.verify_password(user["id"], password))
        self.assertFalse(self.svc.verify_password(user["id"], "wrongpassword"))
        self.assertFalse(self.svc.verify_password("nope", password))
        import sqlite3
        conn = sqlite3.connect(self.db)
        try:
            stored = conn.execute(
                "SELECT password_hash FROM users WHERE id = ?", (user["id"],)
            ).fetchone()[0]
        finally:
            conn.close()
        algo, iters, salt_hex, hash_hex = stored.split("$")
        self.assertEqual(algo, "pbkdf2_sha256")
        self.assertGreaterEqual(int(iters), 200_000)
        self.assertEqual(len(salt_hex), 32)
        self.assertEqual(len(hash_hex), 64)
        self.assertNotIn(password, stored)

    def test_set_password(self):
        user = self.svc.create_user("alice", "oldpassword")
        self.svc.set_password(user["id"], "newpassword")
        self.assertFalse(self.svc.verify_password(user["id"], "oldpassword"))
        self.assertTrue(self.svc.verify_password(user["id"], "newpassword"))


class TestLoginSessions(AuthTestBase):
    def setUp(self):
        super().setUp()
        self.user = self.svc.create_user("alice", "password123")

    def test_login_authenticate_logout(self):
        res = self.svc.login("Alice", "password123", device_name="Laptop",
                             platform="linux", client="cli", ip="10.0.0.1")
        self.assertEqual(
            set(res.keys()),
            {"user", "device", "access_token", "refresh_token", "csrf_token", "expires_at"},
        )
        self.assertEqual(res["user"]["id"], self.user["id"])
        self.assertEqual(res["device"]["name"], "Laptop")
        self.assertEqual(res["device"]["platform"], "linux")
        self.assertEqual(res["device"]["client"], "cli")
        self.assertNotEqual(res["access_token"], res["refresh_token"])
        self.assertGreater(len(res["access_token"]), 20)

        auth = self.svc.authenticate(res["access_token"])
        self.assertEqual(auth["user"]["id"], self.user["id"])
        self.assertEqual(auth["session"]["id"], auth["session"]["id"])
        self.assertEqual(auth["session"]["device_id"], res["device"]["id"])
        self.assertEqual(auth["session"]["csrf_token"], res["csrf_token"])
        self.assertEqual(auth["session"]["expires_at"], res["expires_at"])
        self.assertEqual(auth["device"]["id"], res["device"]["id"])

        # refresh token is not accepted as access token
        with self.assertRaises(AuthError) as cm:
            self.svc.authenticate(res["refresh_token"])
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "invalid_token"))

        # last_seen_at updated
        old_seen = auth["device"]["last_seen_at"]
        self.clock.advance(10)
        auth2 = self.svc.authenticate(res["access_token"])
        self.assertNotEqual(auth2["device"]["last_seen_at"], old_seen)

        self.svc.logout(res["access_token"])
        with self.assertRaises(AuthError) as cm:
            self.svc.authenticate(res["access_token"])
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "invalid_token"))
        # idempotent, unknown tokens are fine
        self.svc.logout(res["access_token"])
        self.svc.logout("unknown-token")

    def test_default_device_name(self):
        res = self.svc.login("alice", "password123")
        self.assertEqual(res["device"]["name"], "web")
        res2 = self.svc.login("alice", "password123", client="")
        self.assertEqual(res2["device"]["name"], "device")
        res3 = self.svc.login("alice", "password123", device_name="  ", client="desktop")
        self.assertEqual(res3["device"]["name"], "desktop")

    def test_login_errors_do_not_leak_secrets(self):
        password = "TopSecretPw99"
        self.svc.set_password(self.user["id"], password)
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", password + "x", ip="1.2.3.4")
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "invalid_credentials"))
        self.assertNotIn(password, str(cm.exception))
        self.assertNotIn(password, cm.exception.message)
        with self.assertRaises(AuthError) as cm:
            self.svc.login("ghost", password, ip="1.2.3.5")
        self.assertEqual(cm.exception.code, "invalid_credentials")
        self.assertNotIn(password, str(cm.exception))

    def test_refresh_rotation(self):
        res = self.svc.login("alice", "password123")
        old_access, old_refresh = res["access_token"], res["refresh_token"]
        rot = self.svc.refresh(old_refresh)
        self.assertEqual(
            set(rot.keys()),
            {"access_token", "refresh_token", "csrf_token", "expires_at"},
        )
        self.assertNotEqual(rot["access_token"], old_access)
        self.assertNotEqual(rot["refresh_token"], old_refresh)
        # old tokens are dead
        with self.assertRaises(AuthError):
            self.svc.authenticate(old_access)
        with self.assertRaises(AuthError):
            self.svc.refresh(old_refresh)
        with self.assertRaises(AuthError):
            self.svc.authenticate_refresh(old_refresh)
        # new pair works
        auth = self.svc.authenticate(rot["access_token"])
        self.assertEqual(auth["user"]["id"], self.user["id"])
        auth_ref = self.svc.authenticate_refresh(rot["refresh_token"])
        self.assertEqual(auth_ref["session"]["id"], auth["session"]["id"])
        self.assertEqual(auth_ref["session"]["csrf_token"], rot["csrf_token"])

    def test_expiry_and_cleanup(self):
        svc = self.make_service(access_ttl=100, session_ttl=1000)
        res = svc.login("alice", "password123")
        self.clock.advance(101)
        with self.assertRaises(AuthError) as cm:
            svc.authenticate(res["access_token"])
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "invalid_token"))
        # refresh still valid within session ttl
        rot = svc.refresh(res["refresh_token"])
        self.assertTrue(svc.authenticate(rot["access_token"]))
        self.clock.advance(1001)
        with self.assertRaises(AuthError):
            svc.authenticate_refresh(rot["refresh_token"])
        with self.assertRaises(AuthError):
            svc.refresh(rot["refresh_token"])
        removed = svc.cleanup_expired()
        self.assertGreaterEqual(removed, 1)
        self.assertEqual(svc.cleanup_expired(), 0)

    def test_rate_limit(self):
        for i in range(5):
            with self.assertRaises(AuthError) as cm:
                self.svc.login("alice", "wrongpass", ip="192.0.2.10")
            self.assertEqual((cm.exception.status, cm.exception.code),
                             (401, "invalid_credentials"))
        # even the correct password is now rate limited
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", "password123", ip="192.0.2.10")
        self.assertEqual((cm.exception.status, cm.exception.code), (429, "rate_limited"))
        # window expiry unblocks
        self.clock.advance(301)
        res = self.svc.login("alice", "password123", ip="192.0.2.10")
        self.assertTrue(res["access_token"])

    def test_success_clears_failures(self):
        for _ in range(4):
            with self.assertRaises(AuthError):
                self.svc.login("alice", "wrongpass", ip="192.0.2.11")
        self.svc.login("alice", "password123", ip="192.0.2.11")
        for _ in range(4):
            with self.assertRaises(AuthError):
                self.svc.login("alice", "wrongpass", ip="192.0.2.11")
        # 8 failures total would exceed 5 without clearing on success
        res = self.svc.login("alice", "password123", ip="192.0.2.11")
        self.assertTrue(res["access_token"])

    def test_tokens_not_stored_plaintext(self):
        res = self.svc.login("alice", "password123")
        import sqlite3
        conn = sqlite3.connect(self.db)
        try:
            rows = conn.execute(
                "SELECT token_hash, refresh_hash, csrf_token FROM sessions"
            ).fetchall()
        finally:
            conn.close()
        self.assertEqual(len(rows), 1)
        token_hash, refresh_hash, csrf = rows[0]
        self.assertEqual(token_hash, hashlib.sha256(res["access_token"].encode()).hexdigest())
        self.assertEqual(refresh_hash, hashlib.sha256(res["refresh_token"].encode()).hexdigest())
        self.assertNotEqual(token_hash, res["access_token"])
        self.assertNotEqual(refresh_hash, res["refresh_token"])
        # Scan raw DB files for plaintext credentials/tokens.
        secrets_to_hide = [res["access_token"], res["refresh_token"], "password123"]
        for name in os.listdir(self.tmp.name):
            path = os.path.join(self.tmp.name, name)
            if not os.path.isfile(path):
                continue
            data = Path(path).read_bytes()
            for secret in secrets_to_hide:
                self.assertNotIn(secret.encode(), data, f"plaintext {name} leaked {secret}")


class TestTotp(AuthTestBase):
    def setUp(self):
        super().setUp()
        self.user = self.svc.create_user("alice", "password123")

    def test_totp_flow_enable_login_replay(self):
        setup = self.svc.setup_totp(self.user["id"])
        secret = setup["secret"]
        self.assertEqual(secret, secret.upper())
        self.assertNotIn("=", secret)
        self.assertTrue(set(secret) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"))
        self.assertEqual(
            setup["otpauth_uri"],
            f"otpauth://totp/OpenDocs:alice?secret={secret}"
            "&issuer=OpenDocs&algorithm=SHA1&digits=6&period=30",
        )
        # login before enabling still works without totp
        self.assertTrue(self.svc.login("alice", "password123")["access_token"])

        now_ts = self.clock.t
        bad = "000000" if totp_code(secret, now_ts) != "000000" else "111111"
        with self.assertRaises(AuthError) as cm:
            self.svc.enable_totp(self.user["id"], bad)
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "totp_invalid"))
        # malformed codes are rejected, including unicode digits
        for bad_code in ["", "12345", "1234567", "abcdef", "¹²³⁴⁵⁶"]:
            with self.assertRaises(AuthError) as cm:
                self.svc.enable_totp(self.user["id"], bad_code)
            self.assertEqual(cm.exception.code, "totp_invalid")

        good = totp_code(secret, now_ts)
        self.assertTrue(self.svc.enable_totp(self.user["id"], good))
        self.assertTrue(self.svc.get_user(self.user["id"])["totp_enabled"])

        # login without totp -> totp_required (does not lock account)
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", "password123")
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "totp_required"))
        # wrong totp -> totp_invalid
        wrong = "000000" if good != "000000" else "111111"
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", "password123", totp=wrong)
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "totp_invalid"))

        # enabling consumed the current counter: same code is replay
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", "password123", totp=good)
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "totp_invalid"))

        # next step works
        self.clock.advance(30)
        code_next = totp_code(secret, self.clock.t)
        res = self.svc.login("alice", "password123", totp=code_next)
        self.assertTrue(res["access_token"])
        # replaying the same code fails
        with self.assertRaises(AuthError) as cm:
            self.svc.login("alice", "password123", totp=code_next)
        self.assertEqual(cm.exception.code, "totp_invalid")

        # disable -> login without totp works again
        self.assertTrue(self.svc.disable_totp(self.user["id"]))
        self.assertFalse(self.svc.get_user(self.user["id"])["totp_enabled"])
        self.assertTrue(self.svc.login("alice", "password123")["access_token"])

    def test_totp_disabled_user_code_ignored(self):
        res = self.svc.login("alice", "password123", totp="garbage")
        self.assertTrue(res["access_token"])

    def test_totp_edge_cases(self):
        with self.assertRaises(AuthError) as cm:
            self.svc.setup_totp("missing-user")
        self.assertEqual(cm.exception.status, 404)
        with self.assertRaises(AuthError) as cm:
            self.svc.enable_totp(self.user["id"], "123456")
        self.assertEqual(cm.exception.code, "totp_invalid")
        self.assertFalse(self.svc.disable_totp("missing-user"))
        setup = self.svc.setup_totp(self.user["id"], account_label="Alice Laptop")
        self.assertIn("OpenDocs:Alice%20Laptop?", setup["otpauth_uri"])
        # +/- 1 step tolerance
        self.clock.advance(-30)
        self.assertTrue(self.svc.enable_totp(self.user["id"], totp_code(setup["secret"], self.clock.t + 30)))


class TestDevices(AuthTestBase):
    def setUp(self):
        super().setUp()
        self.user = self.svc.create_user("alice", "password123")
        self.other = self.svc.create_user("bob", "password456")
        self.s1 = self.svc.login("alice", "password123", device_name="Web", client="web")
        self.clock.advance(1)
        self.s2 = self.svc.login("alice", "password123", device_name="Laptop", client="cli")

    def test_list_and_rename(self):
        devices = self.svc.list_devices(self.user["id"])
        self.assertEqual(len(devices), 2)
        for d in devices:
            self.assertEqual(
                set(d.keys()),
                {"id", "name", "platform", "client", "created_at",
                 "last_seen_at", "revoked_at", "active"},
            )
            self.assertTrue(d["active"])
            self.assertIsNone(d["revoked_at"])
        renamed = self.svc.rename_device(self.user["id"], self.s2["device"]["id"], "New Name")
        self.assertEqual(renamed["name"], "New Name")
        self.assertEqual(
            self.svc.rename_device(self.user["id"], self.s1["device"]["id"], "  X  ")["name"], "X"
        )
        for bad in ["", "   ", None, "x" * 101]:
            with self.assertRaises(AuthError) as cm:
                self.svc.rename_device(self.user["id"], self.s2["device"]["id"], bad)
            self.assertEqual(cm.exception.status, 400)
        with self.assertRaises(AuthError) as cm:
            self.svc.rename_device(self.user["id"], "missing", "Y")
        self.assertEqual(cm.exception.status, 404)
        # cannot touch another user's device
        with self.assertRaises(AuthError):
            self.svc.rename_device(self.other["id"], self.s2["device"]["id"], "Hacked")

    def test_logout_device_and_isolation(self):
        self.assertFalse(self.svc.logout_device(self.user["id"], "missing"))
        self.assertFalse(self.svc.logout_device(self.other["id"], self.s2["device"]["id"]))
        self.assertTrue(self.svc.logout_device(self.user["id"], self.s2["device"]["id"]))
        with self.assertRaises(AuthError):
            self.svc.authenticate(self.s2["access_token"])
        with self.assertRaises(AuthError):
            self.svc.authenticate_refresh(self.s2["refresh_token"])
        # first device still valid
        self.assertTrue(self.svc.authenticate(self.s1["access_token"]))
        devices = {d["id"]: d for d in self.svc.list_devices(self.user["id"])}
        self.assertIsNotNone(devices[self.s2["device"]["id"]]["revoked_at"])
        self.assertFalse(devices[self.s2["device"]["id"]]["active"])
        self.assertTrue(devices[self.s1["device"]["id"]]["active"])
        # idempotent still True (device exists)
        self.assertTrue(self.svc.logout_device(self.user["id"], self.s2["device"]["id"]))


class TestPasswordChange(AuthTestBase):
    def test_change_password_revokes_all_sessions(self):
        user = self.svc.create_user("alice", "oldpassword")
        s1 = self.svc.login("alice", "oldpassword")
        s2 = self.svc.login("alice", "oldpassword", client="cli")
        with self.assertRaises(AuthError) as cm:
            self.svc.change_password(user["id"], "wrongpassword", "newpassword")
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (401, "invalid_credentials"))
        self.assertNotIn("wrongpassword", str(cm.exception))
        with self.assertRaises(AuthError) as cm:
            self.svc.change_password(user["id"], "oldpassword", "short")
        self.assertEqual(cm.exception.status, 400)
        self.svc.change_password(user["id"], "oldpassword", "newpassword")
        with self.assertRaises(AuthError):
            self.svc.login("alice", "oldpassword")
        with self.assertRaises(AuthError):
            self.svc.authenticate(s1["access_token"])
        with self.assertRaises(AuthError):
            self.svc.authenticate(s2["access_token"])
        with self.assertRaises(AuthError):
            self.svc.refresh(s1["refresh_token"])
        self.assertTrue(self.svc.login("alice", "newpassword")["access_token"])
        with self.assertRaises(AuthError):
            self.svc.change_password("missing", "oldpassword", "newpassword")


class TestAdminCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = os.path.join(self.tmp.name, "opendocs.sqlite3")
        self.secret = os.path.join(self.tmp.name, "admin.secret")
        self.env = dict(os.environ)
        self.env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + self.env.get("PYTHONPATH", "")

    def run_cli(self, *args, stdin=None):
        return subprocess.run(
            [sys.executable, "-m", "opendocs.admin", "--db", self.db,
             "--secret", self.secret, *args],
            input=stdin, text=True, capture_output=True, cwd=str(REPO_ROOT),
            env=self.env, timeout=60,
        )

    def test_admin_commands(self):
        password = "AdminPass123!"
        proc = self.run_cli("create-user", "--username", "alice", "--password-stdin",
                            "--admin", stdin=password + "\n")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn(password, proc.stdout)
        self.assertNotIn(password, proc.stderr)
        user = json.loads(proc.stdout)
        self.assertTrue(user["is_admin"])
        self.assertEqual(user["username"], "alice")

        proc = self.run_cli("list-users")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        listed = json.loads(proc.stdout)
        self.assertEqual([u["username"] for u in listed], ["alice"])
        self.assertNotIn("password", proc.stdout.lower())

        # create second user using --password
        proc = self.run_cli("create-user", "--username", "bob", "--password", "BobPass1234")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("BobPass1234", proc.stdout)

        # duplicate user fails cleanly
        proc = self.run_cli("create-user", "--username", "ALICE", "--password", "OtherPass1")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("user_exists", proc.stderr)

        # set-password
        new_pw = "NewPass4567!"
        proc = self.run_cli("set-password", "--username", "alice", "--password-stdin",
                            stdin=new_pw + "\n")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn(new_pw, proc.stdout)
        svc = AuthService(self.db)
        alice = svc.get_user_by_name("alice")
        self.assertTrue(svc.verify_password(alice["id"], new_pw))
        self.assertTrue(svc.login("alice", new_pw)["access_token"])

        # setup-totp outputs secret + uri
        proc = self.run_cli("setup-totp", "--username", "alice")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(set(data.keys()), {"secret", "otpauth_uri"})
        self.assertTrue(data["otpauth_uri"].startswith("otpauth://totp/OpenDocs:alice?secret="))
        # enable with a real code then disable via CLI
        code = totp_code(data["secret"], datetime.now(timezone.utc).timestamp())
        self.assertTrue(svc.enable_totp(alice["id"], code))
        proc = self.run_cli("disable-totp", "--username", "alice")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertFalse(svc.get_user(alice["id"])["totp_enabled"])

        # options after subcommand also work
        proc = subprocess.run(
            [sys.executable, "-m", "opendocs.admin", "list-users", "--db", self.db],
            text=True, capture_output=True, cwd=str(REPO_ROOT), env=self.env, timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(json.loads(proc.stdout)), 2)

        # delete-user requires --yes
        proc = self.run_cli("delete-user", "--username", "alice")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIsNotNone(svc.get_user_by_name("alice"))
        proc = self.run_cli("delete-user", "--username", "alice", "--yes")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIsNone(svc.get_user_by_name("alice"))
        # unknown user
        proc = self.run_cli("set-password", "--username", "ghost", "--password", "Whatever123")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("user_not_found", proc.stderr)


if __name__ == "__main__":
    unittest.main()
