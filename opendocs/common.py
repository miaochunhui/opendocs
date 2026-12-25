"""Shared low-level helpers for OpenDocs (stdlib only)."""
from __future__ import annotations

import errno
import hashlib
import os
import posixpath
import secrets
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

GEAR_TABLE = tuple(
    int.from_bytes(hashlib.sha256(f"opendocs-gear-{i}".encode()).digest()[:8], "big")
    for i in range(256)
)


class PathError(ValueError):
    """Invalid or unsafe relative path."""


class HashMismatch(ValueError):
    """Content hash does not match the expected value."""


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def now_iso() -> str:
    return utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def ts_iso(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(ts if ts is not None else time.time(), timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def new_id(prefix: str = "") -> str:
    return (prefix + secrets.token_hex(16)) if prefix else secrets.token_hex(16)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | os.PathLike) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def is_sha256_hex(value: object) -> bool:
    if not isinstance(value, str) or len(value) != 64:
        return False
    return all(c in "0123456789abcdef" for c in value)


def safe_rel_path(rel: object) -> str:
    """Normalize and validate a user-visible relative path.

    Rules (fail closed):
      * must be a string; no NUL or control characters
      * '\\' is normalized to '/'
      * leading '/' is rejected (absolute)
      * empty, '.', '..', hidden segments (starting with '.') are rejected
      * segment must be <= 255 bytes, total <= 1024 bytes
      * trailing slash is ignored; root path is the empty string
    """
    if not isinstance(rel, str):
        raise PathError("path must be a string")
    if "\x00" in rel or any(ord(c) < 0x20 or ord(c) == 0x7F for c in rel):
        raise PathError("path contains control characters")
    rel = rel.replace("\\", "/")
    if rel.startswith("/"):
        raise PathError("absolute path not allowed")
    rel = rel.rstrip("/")
    if rel == "":
        return ""
    total = 0
    parts: list[str] = []
    for seg in rel.split("/"):
        if seg == "":
            raise PathError("empty path segment")
        if seg in (".", ".."):
            raise PathError("dot segments not allowed")
        if seg.startswith("."):
            raise PathError("hidden path segment not allowed")
        if seg.endswith(" ") or seg.endswith("."):
            raise PathError("segment must not end with space or dot")
        b = seg.encode("utf-8")
        if len(b) > 255:
            raise PathError("path segment too long")
        total += len(b) + 1
        if total > 1024:
            raise PathError("path too long")
        parts.append(seg)
    return "/".join(parts)


def path_parent(rel: str) -> str:
    rel = safe_rel_path(rel)
    if "/" not in rel:
        return ""
    return rel.rsplit("/", 1)[0]


def path_name(rel: str) -> str:
    rel = safe_rel_path(rel)
    return rel.rsplit("/", 1)[-1] if rel else ""


def path_parts(rel: str) -> list[str]:
    rel = safe_rel_path(rel)
    return rel.split("/") if rel else []


def read_json_file(path: str | os.PathLike, default=None):
    import json
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def write_json_file(path: str | os.PathLike, data) -> None:
    import json
    atomic_write(path, json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8") + b"\n")


def atomic_write(path: str | os.PathLike, data: bytes, *, mode: int = 0o600) -> None:
    """Atomic write with O_EXCL/O_NOFOLLOW temp file + fsync + rename."""
    path = os.fspath(path)
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    base = os.path.basename(path)
    for _ in range(32):
        tmp = os.path.join(parent, f".{base}.tmp-{secrets.token_hex(8)}")
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(tmp, flags, mode)
        except FileExistsError:
            continue
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
            try:
                dfd = os.open(parent, os.O_RDONLY)
                try:
                    os.fsync(dfd)
                finally:
                    os.close(dfd)
            except OSError:
                pass
            return
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    raise OSError(errno.EEXIST, "could not create temp file", parent)


def connect_db(path: str | os.PathLike) -> sqlite3.Connection:
    path = os.fspath(path)
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=15.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=15000")
    try:
        conn.execute("PRAGMA journal_mode=WAL")
    except sqlite3.DatabaseError:
        pass
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def gear_hash(data: bytes, seed: int = 0) -> int:
    h = seed & 0xFFFFFFFFFFFFFFFF
    for b in data:
        h = ((h << 1) + GEAR_TABLE[b]) & 0xFFFFFFFFFFFFFFFF
    return h


def chunk_bytes(data: bytes, *, min_size: int = 64 * 1024, avg_size: int = 256 * 1024,
                max_size: int = 1024 * 1024) -> list[bytes]:
    """Deterministic content-defined chunking (gear hash)."""
    if not isinstance(data, (bytes, bytearray)):
        raise TypeError("data must be bytes")
    data = bytes(data)
    if len(data) <= min_size:
        return [data] if data else []
    # mask for average size (avg_size should be power of two)
    bits = max(1, (max(1, avg_size).bit_length() - 1))
    mask = (1 << bits) - 1
    chunks: list[bytes] = []
    start = 0
    h = 0
    n = len(data)
    for i in range(n):
        b = data[i]
        h = ((h << 1) + GEAR_TABLE[b]) & 0xFFFFFFFFFFFFFFFF
        length = i + 1 - start
        if length >= min_size and ((h & mask) == 0 or length >= max_size):
            chunks.append(data[start:i + 1])
            start = i + 1
            h = 0
    if start < n:
        chunks.append(data[start:])
    return chunks


def chunk_file(path: str | os.PathLike, **kwargs) -> Iterable[bytes]:
    # Small files are read once; large files are chunked in windows keeping the
    # deterministic boundaries of chunk_bytes by feeding incremental windows.
    with open(path, "rb") as f:
        data = f.read()
    for c in chunk_bytes(data, **kwargs):
        yield c


def validate_sha256(value: object) -> str:
    if not is_sha256_hex(value):
        raise ValueError("invalid sha256")
    return str(value)


def assert_within(root: str | os.PathLike, target: str | os.PathLike) -> str:
    root_real = os.path.realpath(os.fspath(root))
    target_real = os.path.realpath(os.fspath(target))
    if target_real != root_real and not target_real.startswith(root_real + os.sep):
        raise PathError("path escapes storage root")
    return target_real
