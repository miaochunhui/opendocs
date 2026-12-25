"""Physical 3FS storage backend for OpenDocs (stdlib only).

Layout under ``root``::

    users/<user_id>/blocks/<aa>/<sha256>   content-addressed blocks
    users/<user_id>/files/<relpath>        per-user physical files
    users/<user_id>/.tmp/<prefix>-<rand>   isolated temporary directories

All mutations fail closed when the configured storage mount is not healthy.
"""
from __future__ import annotations

import errno
import os
import re
import secrets
import stat
from typing import Any

from .common import PathError, assert_within, is_sha256_hex, safe_rel_path, sha256_hex

MAX_BLOCK_SIZE = 8 * 1024 * 1024
MOUNTINFO_PATH = "/proc/self/mountinfo"

_USER_ID_RE = re.compile(r"[A-Za-z0-9_]{1,64}")
_PREFIX_RE = re.compile(r"[A-Za-z0-9_-]{1,32}")


class StorageError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        self.status = int(status)
        self.code = str(code)
        self.message = str(message)
        super().__init__(self.message or self.code)


def _unescape_mount_field(value: str) -> str:
    """Decode octal escapes used in /proc/self/mountinfo fields."""
    def repl(match: re.Match[str]) -> str:
        try:
            return chr(int(match.group(1), 8))
        except (ValueError, OverflowError):
            return match.group(0)

    return re.sub(r"\\([0-7]{3})", repl, value)


def _parse_mountinfo(path: str) -> list[dict[str, str]] | None:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return None
    entries: list[dict[str, str]] = []
    for line in lines:
        fields = line.split()
        if len(fields) < 10:
            continue
        try:
            sep = fields.index("-")
        except ValueError:
            continue
        if sep + 2 >= len(fields):
            continue
        entries.append({
            "mountpoint": _unescape_mount_field(fields[4]),
            "fstype": fields[sep + 1],
            "source": _unescape_mount_field(fields[sep + 2]),
        })
    return entries


def _contains_path(mountpoint: str, path: str) -> bool:
    if mountpoint == "/":
        return True
    m = mountpoint.rstrip("/") or "/"
    return path == m or path.startswith(m + "/")


class StorageBackend:
    def __init__(self, root: str, *, require_mount: bool = False,
                 expect_fstype: str | None = None,
                 expect_source: str | None = None):
        if not isinstance(root, (str, os.PathLike)) or os.fspath(root) == "":
            raise ValueError("root must be a non-empty path")
        self.root = os.path.abspath(os.fspath(root))
        self._root_real = os.path.realpath(self.root)
        self.require_mount = bool(require_mount)
        self.expect_fstype = str(expect_fstype) if expect_fstype else None
        self.expect_source = str(expect_source) if expect_source else None

    # ------------------------------------------------------------------ health

    def _mount_for_root(self) -> tuple[bool | None, dict[str, str] | None, str | None]:
        """Return (mountinfo_readable, best_mount, info_error)."""
        entries = _parse_mountinfo(MOUNTINFO_PATH)
        if entries is None:
            return None, None, "mountinfo_unavailable"
        root = self._root_real.rstrip("/") or "/"
        best: dict[str, str] | None = None
        for entry in entries:
            mnt = entry["mountpoint"]
            if not _contains_path(mnt, root):
                continue
            if best is None or len(mnt) >= len(best["mountpoint"]):
                best = entry
        return True, best, None

    def health(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "ok": False,
            "root": self.root,
            "mounted": None,
            "fstype": None,
            "source": None,
        }
        try:
            st = os.lstat(self.root)
        except FileNotFoundError:
            result["reason"] = "root_missing"
            return result
        except OSError:
            result["reason"] = "root_unreadable"
            return result
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            result["reason"] = "root_invalid"
            return result

        readable, info, mnt_err = self._mount_for_root()
        if readable is None:
            result["mounted"] = None
        elif info is None:
            result["mounted"] = False
        else:
            result["mounted"] = True
            result["fstype"] = info.get("fstype")
            result["source"] = info.get("source")

        reason: str | None = None
        if info is None:
            if readable is None:
                if self.require_mount or self.expect_fstype or self.expect_source:
                    reason = mnt_err or "mountinfo_unavailable"
            elif self.require_mount or self.expect_fstype or self.expect_source:
                reason = "not_mounted"
        else:
            if self.require_mount:
                mnt = info.get("mountpoint", "")
                if mnt in ("", "/") or self._root_real == "/":
                    reason = "mount_identity"
                elif info.get("fstype") == "autofs":
                    reason = "autofs_mount"
            if reason is None and self.expect_fstype is not None:
                if info.get("fstype") != self.expect_fstype:
                    reason = "fstype_mismatch:%s" % info.get("fstype", "")
            if reason is None and self.expect_source is not None:
                if info.get("source") != self.expect_source:
                    reason = "source_mismatch:%s" % info.get("source", "")

        if reason is None:
            result["ok"] = True
        else:
            result["reason"] = reason
        return result

    def check_ready(self) -> None:
        h = self.health()
        if not h.get("ok"):
            raise StorageError(503, "storage_unavailable", h.get("reason", "storage unavailable"))

    # ------------------------------------------------------------- path safety

    def _validate_user_id(self, user_id: Any) -> str:
        if not isinstance(user_id, str) or not _USER_ID_RE.fullmatch(user_id):
            raise StorageError(400, "invalid_user_id", "invalid user id")
        return user_id

    def _user_dir(self, user_id: str) -> str:
        uid = self._validate_user_id(user_id)
        return os.path.join(self._root_real, "users", uid)

    def _ensure_dir_under_root(self, parts: list[str]) -> str:
        cur = self._root_real
        for part in parts:
            nxt = os.path.join(cur, part)
            try:
                st = os.lstat(nxt)
            except FileNotFoundError:
                try:
                    os.mkdir(nxt, 0o700)
                except FileExistsError:
                    pass
                except OSError as exc:
                    raise StorageError(500, "storage_io_error", str(exc)) from exc
                try:
                    st = os.lstat(nxt)
                except OSError as exc:
                    raise StorageError(500, "storage_io_error", str(exc)) from exc
            except OSError as exc:
                raise StorageError(500, "storage_io_error", str(exc)) from exc
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise StorageError(400, "invalid_path", "unsafe directory component")
            cur = nxt
        return cur

    def _existing_dir_under_root(self, parts: list[str]) -> str | None:
        cur = self._root_real
        for part in parts:
            nxt = os.path.join(cur, part)
            try:
                st = os.lstat(nxt)
            except FileNotFoundError:
                return None
            except OSError as exc:
                raise StorageError(500, "storage_io_error", str(exc)) from exc
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise StorageError(400, "invalid_path", "unsafe directory component")
            cur = nxt
        return cur

    def _block_path(self, user_id: str, sha256: str, *, create: bool) -> str | None:
        uid = self._validate_user_id(user_id)
        parts = ["users", uid, "blocks", sha256[:2]]
        if create:
            parent = self._ensure_dir_under_root(parts)
        else:
            parent = self._existing_dir_under_root(parts)
            if parent is None:
                return None
        return os.path.join(parent, sha256)

    # ------------------------------------------------------------- validation

    @staticmethod
    def _validate_sha(sha256: Any) -> str:
        if not is_sha256_hex(sha256):
            raise StorageError(400, "invalid_sha256", "invalid sha256")
        return sha256

    @staticmethod
    def _validate_data(data: Any, *, max_size: int | None = None) -> bytes:
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise StorageError(400, "invalid_data", "data must be bytes")
        raw = bytes(data)
        if max_size is not None and len(raw) > max_size:
            raise StorageError(413, "block_too_large", "block exceeds 8MiB")
        return raw

    # ----------------------------------------------------------- atomic writes

    @staticmethod
    def _fsync_dir(path: str) -> None:
        try:
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_CLOEXEC", 0))
        except OSError:
            return
        try:
            os.fsync(fd)
        except OSError:
            pass
        finally:
            os.close(fd)

    def _atomic_write(self, path: str, data: bytes, *, mode: int = 0o600) -> None:
        parent = os.path.dirname(path)
        base = os.path.basename(path)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        if hasattr(os, "O_CLOEXEC"):
            flags |= os.O_CLOEXEC
        fd = -1
        tmp = ""
        for _ in range(32):
            tmp = os.path.join(parent, ".%s.tmp-%s" % (base, secrets.token_hex(8)))
            try:
                fd = os.open(tmp, flags, mode)
                break
            except FileExistsError:
                continue
            except OSError as exc:
                raise StorageError(500, "storage_write_failed", str(exc)) from exc
        if fd < 0:
            raise StorageError(500, "storage_write_failed", "could not create temp file")
        try:
            try:
                with os.fdopen(fd, "wb") as f:
                    fd = -1
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            except OSError as exc:
                raise StorageError(500, "storage_write_failed", str(exc)) from exc
            try:
                os.replace(tmp, path)
            except OSError as exc:
                raise StorageError(500, "storage_write_failed", str(exc)) from exc
            tmp = ""
            self._fsync_dir(parent)
        finally:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    @staticmethod
    def _open_read_no_follow(path: str) -> int | None:
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        if hasattr(os, "O_CLOEXEC"):
            flags |= os.O_CLOEXEC
        try:
            fd = os.open(path, flags)
        except FileNotFoundError:
            return None
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.ENOTDIR):
                raise StorageError(400, "invalid_path", "symlink or non-directory in path") from exc
            raise StorageError(500, "storage_io_error", str(exc)) from exc
        try:
            st = os.fstat(fd)
        except OSError:
            os.close(fd)
            raise
        if not stat.S_ISREG(st.st_mode):
            os.close(fd)
            raise StorageError(400, "invalid_path", "not a regular file")
        return fd

    def _read_regular(self, path: str, *, limit: int | None = None) -> bytes | None:
        fd = self._open_read_no_follow(path)
        if fd is None:
            return None
        try:
            with os.fdopen(fd, "rb") as f:
                if limit is not None:
                    data = f.read(limit + 1)
                    if len(data) > limit:
                        raise StorageError(500, "file_too_large", "file exceeds expected size")
                    return data
                return f.read()
        except OSError as exc:
            raise StorageError(500, "storage_io_error", str(exc)) from exc

    # ------------------------------------------------------------------ blocks

    def _existing_block_ok(self, path: str, sha256: str) -> bool:
        try:
            data = self._read_regular(path, limit=MAX_BLOCK_SIZE)
        except StorageError as exc:
            if exc.code == "file_too_large":
                return False
            if exc.code == "invalid_path":
                return False
            raise
        if data is None:
            return False
        return len(data) <= MAX_BLOCK_SIZE and sha256_hex(data) == sha256

    def write_block(self, user_id: str, sha256: str, data: bytes) -> dict:
        sha = self._validate_sha(sha256)
        raw = self._validate_data(data, max_size=MAX_BLOCK_SIZE)
        if sha256_hex(raw) != sha:
            raise StorageError(400, "hash_mismatch", "content does not match sha256")
        self.check_ready()
        path = self._block_path(user_id, sha, create=True)
        assert path is not None
        if self._existing_block_ok(path, sha):
            return {"sha256": sha, "size": len(raw), "existed": True}
        self._atomic_write(path, raw, mode=0o600)
        return {"sha256": sha, "size": len(raw), "existed": False}

    def read_block(self, user_id: str, sha256: str) -> bytes:
        sha = self._validate_sha(sha256)
        self.check_ready()
        path = self._block_path(user_id, sha, create=False)
        if path is None:
            raise StorageError(404, "block_not_found", "block not found")
        data = self._read_regular(path)
        if data is None:
            raise StorageError(404, "block_not_found", "block not found")
        if sha256_hex(data) != sha:
            raise StorageError(500, "block_corrupt", "block content hash mismatch")
        return data

    def block_size(self, user_id: str, sha256: str) -> int | None:
        sha = self._validate_sha(sha256)
        self.check_ready()
        path = self._block_path(user_id, sha, create=False)
        if path is None:
            return None
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise StorageError(500, "storage_io_error", str(exc)) from exc
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return None
        return int(st.st_size)

    def block_exists(self, user_id: str, sha256: str) -> bool:
        sha = self._validate_sha(sha256)
        self.check_ready()
        path = self._block_path(user_id, sha, create=False)
        if path is None:
            return False
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            return False
        except OSError as exc:
            raise StorageError(500, "storage_io_error", str(exc)) from exc
        return stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode)

    def delete_block(self, user_id: str, sha256: str) -> bool:
        sha = self._validate_sha(sha256)
        self.check_ready()
        path = self._block_path(user_id, sha, create=False)
        if path is None:
            return False
        try:
            os.unlink(path)
        except FileNotFoundError:
            return False
        except IsADirectoryError as exc:
            raise StorageError(400, "invalid_path", "block path is a directory") from exc
        except OSError as exc:
            raise StorageError(500, "storage_io_error", str(exc)) from exc
        self._fsync_dir(os.path.dirname(path))
        return True

    def blocks_used(self, user_id: str) -> tuple[int, int]:
        uid = self._validate_user_id(user_id)
        self.check_ready()
        blocks_dir = self._existing_dir_under_root(["users", uid, "blocks"])
        if blocks_dir is None:
            return (0, 0)
        count = 0
        total = 0
        for dirpath, dirnames, filenames in os.walk(blocks_dir, followlinks=False):
            # Do not descend into symlinked directories.
            dirnames[:] = [
                d for d in dirnames
                if not os.path.islink(os.path.join(dirpath, d))
            ]
            for name in filenames:
                if name.startswith("."):
                    continue
                full = os.path.join(dirpath, name)
                try:
                    st = os.lstat(full)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                    count += 1
                    total += int(st.st_size)
        return (count, total)

    # --------------------------------------------------------------- user files

    def _user_file_path(self, user_id: str, rel: str, *, create: bool) -> str | None:
        uid = self._validate_user_id(user_id)
        try:
            norm = safe_rel_path(rel)
        except PathError as exc:
            raise StorageError(400, "invalid_path", str(exc)) from exc
        if not norm:
            raise StorageError(400, "invalid_path", "file path must not be empty")
        parts = norm.split("/")
        base_parts = ["users", uid, "files", *parts[:-1]]
        if create:
            parent = self._ensure_dir_under_root(base_parts)
        else:
            parent = self._existing_dir_under_root(base_parts)
            if parent is None:
                return None
        target = os.path.join(parent, parts[-1])
        base = self._existing_dir_under_root(["users", uid, "files"])
        if base is None:
            if not create:
                return None
            base = self._ensure_dir_under_root(["users", uid, "files"])
        try:
            assert_within(base, target)
        except PathError as exc:
            raise StorageError(400, "invalid_path", str(exc)) from exc
        return target

    def write_user_file(self, user_id: str, rel: str, data: bytes) -> str:
        uid = self._validate_user_id(user_id)
        try:
            norm = safe_rel_path(rel)
        except PathError as exc:
            raise StorageError(400, "invalid_path", str(exc)) from exc
        if not norm:
            raise StorageError(400, "invalid_path", "file path must not be empty")
        raw = self._validate_data(data)
        self.check_ready()
        target = self._user_file_path(uid, norm, create=True)
        assert target is not None
        try:
            st = os.lstat(target)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise StorageError(500, "storage_io_error", str(exc)) from exc
        else:
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise StorageError(400, "invalid_path", "target is not a regular file")
        self._atomic_write(target, raw, mode=0o600)
        return target

    def read_user_file(self, user_id: str, rel: str) -> bytes:
        uid = self._validate_user_id(user_id)
        try:
            norm = safe_rel_path(rel)
        except PathError as exc:
            raise StorageError(400, "invalid_path", str(exc)) from exc
        if not norm:
            raise StorageError(400, "invalid_path", "file path must not be empty")
        self.check_ready()
        target = self._user_file_path(uid, norm, create=False)
        if target is None:
            raise StorageError(404, "file_not_found", "file not found")
        data = self._read_regular(target)
        if data is None:
            raise StorageError(404, "file_not_found", "file not found")
        return data

    # ----------------------------------------------------------------- temp dir

    def temp_dir(self, user_id: str, prefix: str = "tmp") -> str:
        uid = self._validate_user_id(user_id)
        if not isinstance(prefix, str) or not _PREFIX_RE.fullmatch(prefix):
            raise StorageError(400, "invalid_prefix", "invalid temp dir prefix")
        self.check_ready()
        tmp_root = self._ensure_dir_under_root(["users", uid, ".tmp"])
        for _ in range(32):
            name = "%s-%s" % (prefix, secrets.token_hex(10))
            path = os.path.join(tmp_root, name)
            try:
                os.mkdir(path, 0o700)
            except FileExistsError:
                continue
            except OSError as exc:
                raise StorageError(500, "storage_io_error", str(exc)) from exc
            try:
                os.chmod(path, 0o700)
            except OSError:
                pass
            return path
        raise StorageError(500, "storage_io_error", "could not allocate temp dir")
