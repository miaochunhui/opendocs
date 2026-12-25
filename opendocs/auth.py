"""Authentication, sessions, devices and TOTP for OpenDocs (stdlib only)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from urllib.parse import quote

from .common import connect_db, new_id, now_iso, sha256_hex, ts_iso

PBKDF2_ITERATIONS = 200_000
_USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,32}$")
_TOTP_STEP = 30
_TOTP_DIGITS = 6


class AuthError(Exception):
    """Authentication/authorization error carrying HTTP status and code."""

    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message) if message is not None else ""


# ---------------------------------------------------------------------------
# Password hashing
# ---------------------------------------------------------------------------

def _hash_password(password: str, iterations: int = PBKDF2_ITERATIONS) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${dk.hex()}"


def _verify_password_hash(password: str, stored: str) -> bool:
    if not isinstance(password, str) or not isinstance(stored, str):
        return False
    try:
        algo, iters_s, salt_hex, hash_hex = stored.split("$")
        if algo != "pbkdf2_sha256":
            return False
        iters = int(iters_s)
        if iters < 200_000 or iters > 10_000_000:
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(hash_hex)
        if len(salt) < 8 or len(expected) < 16:
            return False
    except (ValueError, TypeError):
        return False
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters, dklen=len(expected))
    return hmac.compare_digest(dk, expected)


# Dummy hash used to equalize timing for unknown usernames.
_DUMMY_HASH = _hash_password("opendocs-dummy-password-0000", PBKDF2_ITERATIONS)


# ---------------------------------------------------------------------------
# TOTP helpers (RFC 6238, SHA1, 6 digits, 30s, +/- 1 step)
# ---------------------------------------------------------------------------

def _new_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _decode_totp_secret(secret: str) -> bytes | None:
    if not isinstance(secret, str) or not secret:
        return None
    s = secret.strip().upper()
    if not s or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567" for c in s):
        return None
    pad = "=" * ((8 - len(s) % 8) % 8)
    try:
        return base64.b32decode(s + pad, casefold=False)
    except Exception:
        return None


def _hotp(key: bytes, counter: int, digits: int = _TOTP_DIGITS) -> str:
    digest = hmac.new(key, counter.to_bytes(8, "big"), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = (int.from_bytes(digest[offset:offset + 4], "big") & 0x7FFFFFFF) % (10 ** digits)
    return str(code_int).zfill(digits)


def _valid_otp_format(code: object) -> bool:
    if not isinstance(code, str) or len(code) != _TOTP_DIGITS:
        return False
    return all("0" <= c <= "9" for c in code)


def _match_totp_counter(secret: str, code: str, at_ts: float, window: int = 1) -> int | None:
    key = _decode_totp_secret(secret)
    if key is None or not _valid_otp_format(code):
        return None
    step = int(at_ts // _TOTP_STEP)
    matched = None
    for counter in range(step - window, step + window + 1):
        if counter < 0:
            continue
        expected = _hotp(key, counter)
        if hmac.compare_digest(expected.encode("ascii"), code.encode("ascii")):
            # Prefer the highest matching counter (allows forward-step code).
            matched = counter if matched is None else max(matched, counter)
    return matched


def _totp_code_for(secret: str, at_ts: float) -> str:
    key = _decode_totp_secret(secret)
    if key is None:
        raise ValueError("invalid secret")
    return _hotp(key, int(at_ts // _TOTP_STEP))


# ---------------------------------------------------------------------------
# AuthService
# ---------------------------------------------------------------------------

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    is_admin INTEGER,
    totp_enabled INTEGER DEFAULT 0,
    totp_secret TEXT,
    totp_pending_secret TEXT,
    totp_last_counter INTEGER DEFAULT -1,
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT,
    platform TEXT,
    client TEXT,
    created_at TEXT,
    last_seen_at TEXT,
    revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    device_id TEXT,
    token_hash TEXT UNIQUE,
    refresh_hash TEXT UNIQUE,
    csrf_token TEXT,
    created_at TEXT,
    expires_at TEXT,
    refresh_expires_at TEXT,
    revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS login_failures (
    username TEXT,
    ip TEXT,
    at REAL
);
CREATE INDEX IF NOT EXISTS idx_login_failures_lookup ON login_failures(username, ip, at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
"""

_USER_COLUMNS = "id, username, is_admin, totp_enabled, created_at"
_DEVICE_COLUMNS = "id, user_id, name, platform, client, created_at, last_seen_at, revoked_at"


def _parse_iso(value: str | None) -> float:
    if not value:
        return 0.0
    try:
        dt = datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except (ValueError, TypeError):
        return 0.0


class AuthService:
    def __init__(self, db_path: str, *, session_ttl: int = 7 * 86400,
                 access_ttl: int = 3600, max_failures: int = 5,
                 failure_window: int = 300, now=None):
        self.db_path = str(db_path)
        self.session_ttl = int(session_ttl)
        self.access_ttl = int(access_ttl)
        self.max_failures = int(max_failures)
        self.failure_window = int(failure_window)
        self._now = now
        conn = connect_db(self.db_path)
        try:
            conn.executescript(SCHEMA)
        finally:
            conn.close()

    # -- time ---------------------------------------------------------------

    def _now_ts(self) -> float:
        value = self._now() if self._now is not None else time.time()
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return value.timestamp()
        return float(value)

    def _now_iso(self) -> str:
        return ts_iso(self._now_ts())

    # -- db helpers ---------------------------------------------------------

    @contextmanager
    def _conn(self):
        conn = connect_db(self.db_path)
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _tx(self):
        conn = connect_db(self.db_path)
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise
            else:
                conn.execute("COMMIT")
        finally:
            conn.close()

    # -- validation / mapping ----------------------------------------------

    @staticmethod
    def _validate_username(username: object) -> str:
        if not isinstance(username, str) or not _USERNAME_RE.fullmatch(username):
            raise AuthError(400, "invalid_username",
                            "username must be 3-32 characters of [A-Za-z0-9_.-]")
        return username

    @staticmethod
    def _validate_password(password: object) -> str:
        if not isinstance(password, str) or len(password) < 8:
            raise AuthError(400, "weak_password", "password must be at least 8 characters")
        return password

    @staticmethod
    def _user_dict(row) -> dict:
        return {
            "id": row["id"],
            "username": row["username"],
            "is_admin": bool(row["is_admin"]),
            "totp_enabled": bool(row["totp_enabled"]),
            "created_at": row["created_at"],
        }

    def _device_dict(self, row, active: bool | None = None) -> dict:
        revoked_at = row["revoked_at"]
        return {
            "id": row["id"],
            "name": row["name"],
            "platform": row["platform"],
            "client": row["client"],
            "created_at": row["created_at"],
            "last_seen_at": row["last_seen_at"],
            "revoked_at": revoked_at,
            "active": bool(active) if active is not None else revoked_at is None,
        }

    # -- users --------------------------------------------------------------

    def create_user(self, username: str, password: str, *, is_admin: bool = False) -> dict:
        username = self._validate_username(username)
        password = self._validate_password(password)
        pw_hash = _hash_password(password)
        uid = new_id()
        ts = self._now_iso()
        try:
            with self._tx() as conn:
                conn.execute(
                    "INSERT INTO users(id, username, password_hash, is_admin, totp_enabled,"
                    " totp_secret, totp_pending_secret, totp_last_counter, created_at, updated_at)"
                    " VALUES(?,?,?,?,0,NULL,NULL,-1,?,?)",
                    (uid, username, pw_hash, 1 if is_admin else 0, ts, ts),
                )
                row = conn.execute(
                    f"SELECT {_USER_COLUMNS} FROM users WHERE id = ?", (uid,)
                ).fetchone()
        except sqlite3.IntegrityError:
            raise AuthError(409, "user_exists", "username already exists") from None
        return self._user_dict(row)

    def get_user(self, user_id: str) -> dict | None:
        with self._conn() as conn:
            row = conn.execute(
                f"SELECT {_USER_COLUMNS} FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        return self._user_dict(row) if row else None

    def get_user_by_name(self, username: str) -> dict | None:
        if not isinstance(username, str):
            return None
        with self._conn() as conn:
            row = conn.execute(
                f"SELECT {_USER_COLUMNS} FROM users WHERE username = ? COLLATE NOCASE",
                (username,),
            ).fetchone()
        return self._user_dict(row) if row else None

    def list_users(self) -> list[dict]:
        with self._conn() as conn:
            rows = conn.execute(
                f"SELECT {_USER_COLUMNS} FROM users ORDER BY username COLLATE NOCASE"
            ).fetchall()
        return [self._user_dict(r) for r in rows]

    def _require_user_row(self, conn, user_id: str):
        row = conn.execute(
            "SELECT * FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        if row is None:
            raise AuthError(404, "user_not_found", "user not found")
        return row

    def set_password(self, user_id: str, password: str) -> None:
        password = self._validate_password(password)
        pw_hash = _hash_password(password)
        ts = self._now_iso()
        with self._tx() as conn:
            self._require_user_row(conn, user_id)
            conn.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (pw_hash, ts, user_id),
            )
            # Password reset invalidates all existing sessions.
            conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (ts, user_id),
            )

    def verify_password(self, user_id: str, password: str) -> bool:
        if not isinstance(password, str):
            return False
        with self._conn() as conn:
            row = conn.execute(
                "SELECT password_hash FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        if row is None:
            _verify_password_hash(password, _DUMMY_HASH)
            return False
        return _verify_password_hash(password, row["password_hash"])

    # -- TOTP management ----------------------------------------------------

    def setup_totp(self, user_id: str, account_label: str | None = None) -> dict:
        secret = _new_totp_secret()
        ts = self._now_iso()
        with self._tx() as conn:
            row = self._require_user_row(conn, user_id)
            conn.execute(
                "UPDATE users SET totp_pending_secret = ?, updated_at = ? WHERE id = ?",
                (secret, ts, user_id),
            )
            username = row["username"]
        label = account_label if account_label is not None else username
        if not isinstance(label, str) or not label:
            label = username
        safe_label = quote(label, safe="")
        uri = (
            f"otpauth://totp/OpenDocs:{safe_label}?secret={secret}"
            "&issuer=OpenDocs&algorithm=SHA1&digits=6&period=30"
        )
        return {"secret": secret, "otpauth_uri": uri}

    def enable_totp(self, user_id: str, code: str) -> bool:
        at = self._now_ts()
        ts = ts_iso(at)
        with self._tx() as conn:
            row = self._require_user_row(conn, user_id)
            pending = row["totp_pending_secret"]
            if not pending:
                raise AuthError(400, "totp_invalid", "no pending TOTP setup")
            counter = _match_totp_counter(pending, code, at)
            if counter is None:
                raise AuthError(400, "totp_invalid", "TOTP code is invalid")
            conn.execute(
                "UPDATE users SET totp_enabled = 1, totp_secret = ?,"
                " totp_pending_secret = NULL, totp_last_counter = ?, updated_at = ?"
                " WHERE id = ?",
                (pending, counter, ts, user_id),
            )
        return True

    def disable_totp(self, user_id: str) -> bool:
        ts = self._now_iso()
        with self._tx() as conn:
            row = conn.execute("SELECT id FROM users WHERE id = ?", (user_id,)).fetchone()
            if row is None:
                return False
            conn.execute(
                "UPDATE users SET totp_enabled = 0, totp_secret = NULL,"
                " totp_pending_secret = NULL, totp_last_counter = -1, updated_at = ?"
                " WHERE id = ?",
                (ts, user_id),
            )
        return True

    # -- login / sessions ---------------------------------------------------

    def _failure_count(self, conn, username: str, ip: str, now_ts: float) -> int:
        # Rate-limit per username, not per source IP: behind a reverse proxy all
        # clients share one socket address, and a global IP bucket would let one
        # attacker lock out every account. The IP is kept for audit/forensics only.
        since = now_ts - self.failure_window
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM login_failures WHERE at > ? AND lower(username) = lower(?)",
            (since, username),
        ).fetchone()
        return int(row["n"])

    def _record_failure(self, conn, username: str, ip: str, now_ts: float) -> None:
        conn.execute(
            "INSERT INTO login_failures(username, ip, at) VALUES(?,?,?)",
            (username.lower(), ip or "", now_ts),
        )
        # Keep at most the last hour of failure records.
        conn.execute("DELETE FROM login_failures WHERE at <= ?", (now_ts - 3600,))

    def _clear_failures(self, conn, username: str, ip: str) -> None:
        conn.execute(
            "DELETE FROM login_failures WHERE lower(username) = lower(?)",
            (username.lower(),),
        )

    def login(self, username: str, password: str, *, totp: str | None = None,
              device_name: str = "", platform: str = "", client: str = "web",
              ip: str = "") -> dict:
        if not isinstance(username, str):
            username = ""
        if not isinstance(password, str):
            password = ""
        ip = ip or ""
        raw_client = client if isinstance(client, str) and client else ""
        client = raw_client or "web"
        platform = platform or ""
        at = self._now_ts()
        ts = ts_iso(at)

        # Verify credentials and TOTP, maintaining rate limits and replay state.
        # Failure records are written in the transaction and must commit before
        # raising, so errors are collected and raised after the transaction.
        err: AuthError | None = None
        result: dict | None = None
        with self._tx() as conn:
            if self._failure_count(conn, username, ip, at) >= self.max_failures:
                err = AuthError(429, "rate_limited", "too many failed login attempts")
            else:
                row = conn.execute(
                    "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
                    (username,),
                ).fetchone()
                if row is None:
                    _verify_password_hash(password, _DUMMY_HASH)
                    self._record_failure(conn, username, ip, at)
                    err = AuthError(401, "invalid_credentials", "invalid username or password")
                elif not _verify_password_hash(password, row["password_hash"]):
                    self._record_failure(conn, username, ip, at)
                    err = AuthError(401, "invalid_credentials", "invalid username or password")
                else:
                    user_id = row["id"]
                    if row["totp_enabled"]:
                        if totp is None or totp == "":
                            err = AuthError(401, "totp_required", "TOTP code required")
                        else:
                            secret = row["totp_secret"]
                            counter = _match_totp_counter(secret or "", str(totp), at)
                            last = (int(row["totp_last_counter"])
                                    if row["totp_last_counter"] is not None else -1)
                            if counter is None or counter <= last:
                                self._record_failure(conn, username, ip, at)
                                err = AuthError(401, "totp_invalid",
                                                "TOTP code is invalid or replayed")
                            else:
                                conn.execute(
                                    "UPDATE users SET totp_last_counter = ?, updated_at = ?"
                                    " WHERE id = ?",
                                    (counter, ts, user_id),
                                )

                    if err is None:
                        self._clear_failures(conn, username, ip)

                        dv_name = ((device_name or "").strip()
                                   or raw_client or "device")
                        device_id = new_id()
                        conn.execute(
                            "INSERT INTO devices(id, user_id, name, platform, client,"
                            " created_at, last_seen_at, revoked_at) VALUES(?,?,?,?,?,?,?,NULL)",
                            (device_id, user_id, dv_name, platform, client, ts, ts),
                        )
                        access_token = secrets.token_urlsafe(32)
                        refresh_token = secrets.token_urlsafe(32)
                        csrf_token = secrets.token_urlsafe(32)
                        session_id = new_id()
                        expires_at = ts_iso(at + self.access_ttl)
                        refresh_expires_at = ts_iso(at + self.session_ttl)
                        conn.execute(
                            "INSERT INTO sessions(id, user_id, device_id, token_hash,"
                            " refresh_hash, csrf_token, created_at, expires_at,"
                            " refresh_expires_at, revoked_at) VALUES(?,?,?,?,?,?,?,?,?,NULL)",
                            (session_id, user_id, device_id,
                             sha256_hex(access_token.encode("utf-8")),
                             sha256_hex(refresh_token.encode("utf-8")), csrf_token,
                             ts, expires_at, refresh_expires_at),
                        )
                        user_row = conn.execute(
                            f"SELECT {_USER_COLUMNS} FROM users WHERE id = ?", (user_id,)
                        ).fetchone()
                        device_row = conn.execute(
                            f"SELECT {_DEVICE_COLUMNS} FROM devices WHERE id = ?", (device_id,)
                        ).fetchone()
                        result = {
                            "user": self._user_dict(user_row),
                            "device": self._device_dict(device_row, active=True),
                            "access_token": access_token,
                            "refresh_token": refresh_token,
                            "csrf_token": csrf_token,
                            "expires_at": expires_at,
                        }

        if err is not None:
            raise err
        assert result is not None
        return result

    def _session_result(self, conn, session_row, now_iso_value: str) -> dict | None:
        if session_row is None:
            return None
        if session_row["revoked_at"] is not None:
            return None
        user_row = conn.execute(
            f"SELECT {_USER_COLUMNS} FROM users WHERE id = ?", (session_row["user_id"],)
        ).fetchone()
        if user_row is None:
            return None
        device_row = conn.execute(
            f"SELECT {_DEVICE_COLUMNS} FROM devices WHERE id = ?", (session_row["device_id"],)
        ).fetchone()
        if device_row is None or device_row["revoked_at"] is not None:
            return None
        conn.execute(
            "UPDATE devices SET last_seen_at = ? WHERE id = ?",
            (now_iso_value, device_row["id"]),
        )
        device = self._device_dict(device_row, active=True)
        device["last_seen_at"] = now_iso_value
        return {
            "user": self._user_dict(user_row),
            "session": {
                "id": session_row["id"],
                "device_id": session_row["device_id"],
                "csrf_token": session_row["csrf_token"],
                "expires_at": session_row["expires_at"],
            },
            "device": device,
        }

    def authenticate(self, token: str) -> dict:
        if not isinstance(token, str) or not token:
            raise AuthError(401, "invalid_token", "invalid or expired token")
        at = self._now_ts()
        token_hash = sha256_hex(token.encode("utf-8"))
        with self._tx() as conn:
            row = conn.execute(
                "SELECT * FROM sessions WHERE token_hash = ?", (token_hash,)
            ).fetchone()
            if row is None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            if _parse_iso(row["expires_at"]) <= at:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            result = self._session_result(conn, row, ts_iso(at))
            if result is None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
        return result

    def authenticate_refresh(self, refresh_token: str) -> dict:
        if not isinstance(refresh_token, str) or not refresh_token:
            raise AuthError(401, "invalid_token", "invalid or expired token")
        at = self._now_ts()
        refresh_hash = sha256_hex(refresh_token.encode("utf-8"))
        with self._tx() as conn:
            row = conn.execute(
                "SELECT * FROM sessions WHERE refresh_hash = ?", (refresh_hash,)
            ).fetchone()
            if row is None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            if _parse_iso(row["refresh_expires_at"]) <= at:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            result = self._session_result(conn, row, ts_iso(at))
            if result is None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
        return result

    def refresh(self, refresh_token: str) -> dict:
        if not isinstance(refresh_token, str) or not refresh_token:
            raise AuthError(401, "invalid_token", "invalid or expired token")
        at = self._now_ts()
        ts = ts_iso(at)
        old_hash = sha256_hex(refresh_token.encode("utf-8"))
        new_access = secrets.token_urlsafe(32)
        new_refresh = secrets.token_urlsafe(32)
        new_csrf = secrets.token_urlsafe(32)
        expires_at = ts_iso(at + self.access_ttl)
        refresh_expires_at = ts_iso(at + self.session_ttl)
        with self._tx() as conn:
            row = conn.execute(
                "SELECT * FROM sessions WHERE refresh_hash = ?", (old_hash,)
            ).fetchone()
            if row is None or row["revoked_at"] is not None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            if _parse_iso(row["refresh_expires_at"]) <= at:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            device_row = conn.execute(
                "SELECT * FROM devices WHERE id = ?", (row["device_id"],)
            ).fetchone()
            if device_row is None or device_row["revoked_at"] is not None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            user_row = conn.execute(
                "SELECT id FROM users WHERE id = ?", (row["user_id"],)
            ).fetchone()
            if user_row is None:
                raise AuthError(401, "invalid_token", "invalid or expired token")
            conn.execute(
                "UPDATE sessions SET token_hash = ?, refresh_hash = ?, csrf_token = ?,"
                " created_at = ?, expires_at = ?, refresh_expires_at = ? WHERE id = ?",
                (sha256_hex(new_access.encode("utf-8")),
                 sha256_hex(new_refresh.encode("utf-8")),
                 new_csrf, ts, expires_at, refresh_expires_at, row["id"]),
            )
            conn.execute(
                "UPDATE devices SET last_seen_at = ? WHERE id = ?",
                (ts, row["device_id"]),
            )
        return {
            "access_token": new_access,
            "refresh_token": new_refresh,
            "csrf_token": new_csrf,
            "expires_at": expires_at,
        }

    def logout(self, token: str) -> None:
        if not isinstance(token, str) or not token:
            return
        ts = self._now_iso()
        token_hash = sha256_hex(token.encode("utf-8"))
        with self._tx() as conn:
            conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                (ts, token_hash),
            )

    # -- devices ------------------------------------------------------------

    def logout_device(self, user_id: str, device_id: str) -> bool:
        ts = self._now_iso()
        with self._tx() as conn:
            row = conn.execute(
                "SELECT id, revoked_at FROM devices WHERE id = ? AND user_id = ?",
                (device_id, user_id),
            ).fetchone()
            if row is None:
                return False
            if row["revoked_at"] is None:
                conn.execute(
                    "UPDATE devices SET revoked_at = ? WHERE id = ?", (ts, device_id)
                )
            conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE device_id = ? AND user_id = ?"
                " AND revoked_at IS NULL",
                (ts, device_id, user_id),
            )
        return True

    def list_devices(self, user_id: str) -> list[dict]:
        at = self._now_ts()
        with self._conn() as conn:
            rows = conn.execute(
                f"SELECT {_DEVICE_COLUMNS} FROM devices WHERE user_id = ?"
                " ORDER BY created_at DESC, id DESC",
                (user_id,),
            ).fetchall()
            sessions = conn.execute(
                "SELECT device_id, refresh_expires_at, revoked_at FROM sessions"
                " WHERE user_id = ?",
                (user_id,),
            ).fetchall()
        active_devices: set[str] = set()
        for s in sessions:
            if s["revoked_at"] is None and _parse_iso(s["refresh_expires_at"]) > at:
                active_devices.add(s["device_id"])
        result = []
        for r in rows:
            active = r["revoked_at"] is None and r["id"] in active_devices
            result.append(self._device_dict(r, active=active))
        return result

    def rename_device(self, user_id: str, device_id: str, name: str) -> dict:
        if not isinstance(name, str) or not name.strip():
            raise AuthError(400, "invalid_device_name", "device name must not be empty")
        name = name.strip()
        if len(name) > 100:
            raise AuthError(400, "invalid_device_name", "device name too long")
        with self._tx() as conn:
            row = conn.execute(
                f"SELECT {_DEVICE_COLUMNS} FROM devices WHERE id = ? AND user_id = ?",
                (device_id, user_id),
            ).fetchone()
            if row is None:
                raise AuthError(404, "device_not_found", "device not found")
            conn.execute("UPDATE devices SET name = ? WHERE id = ?", (name, device_id))
            row = conn.execute(
                f"SELECT {_DEVICE_COLUMNS} FROM devices WHERE id = ?", (device_id,)
            ).fetchone()
        active = self._device_is_active(user_id, device_id)
        return self._device_dict(row, active=active)

    def _device_is_active(self, user_id: str, device_id: str) -> bool:
        at = self._now_ts()
        with self._conn() as conn:
            row = conn.execute(
                "SELECT revoked_at FROM devices WHERE id = ? AND user_id = ?",
                (device_id, user_id),
            ).fetchone()
            if row is None or row["revoked_at"] is not None:
                return False
            s = conn.execute(
                "SELECT 1 FROM sessions WHERE device_id = ? AND user_id = ?"
                " AND revoked_at IS NULL AND refresh_expires_at > ? LIMIT 1",
                (device_id, user_id, ts_iso(at)),
            ).fetchone()
        return s is not None

    # -- password change / cleanup -----------------------------------------

    def change_password(self, user_id: str, old_password: str, new_password: str) -> None:
        if not isinstance(old_password, str) or not isinstance(new_password, str):
            raise AuthError(401, "invalid_credentials", "invalid username or password")
        with self._conn() as conn:
            row = conn.execute(
                "SELECT password_hash FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        if row is None or not _verify_password_hash(old_password, row["password_hash"]):
            raise AuthError(401, "invalid_credentials", "invalid username or password")
        new_password = self._validate_password(new_password)
        pw_hash = _hash_password(new_password)
        ts = self._now_iso()
        with self._tx() as conn:
            self._require_user_row(conn, user_id)
            conn.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (pw_hash, ts, user_id),
            )
            # Simple contract: revoke every session for the user.
            conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (ts, user_id),
            )

    def cleanup_expired(self) -> int:
        at = self._now_ts()
        now_s = ts_iso(at)
        with self._tx() as conn:
            # Delete sessions that are revoked, access+refresh expired, or refresh expired.
            before = conn.total_changes
            conn.execute(
                "DELETE FROM sessions WHERE revoked_at IS NOT NULL"
                " OR refresh_expires_at <= ?",
                (now_s,),
            )
            removed = conn.total_changes - before
            conn.execute("DELETE FROM login_failures WHERE at <= ?", (at - 3600,))
        return int(removed)

    # -- admin helper -------------------------------------------------------

    def delete_user(self, user_id: str) -> bool:
        with self._tx() as conn:
            row = conn.execute(
                "SELECT id, username FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            if row is None:
                return False
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
            conn.execute("DELETE FROM devices WHERE user_id = ?", (user_id,))
            conn.execute(
                "DELETE FROM login_failures WHERE lower(username) = lower(?)",
                (row["username"],),
            )
            conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        return True
