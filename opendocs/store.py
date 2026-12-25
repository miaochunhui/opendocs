"""Metadata, versions, trash, sync events and export for OpenDocs.

This module is the metadata layer (seat C).  Physical content storage is
delegated to a ``StorageBackend`` compatible object (opendocs.storage).
"""
from __future__ import annotations

import hashlib
import io
import json
import posixpath
import re
import sqlite3
import threading
import zipfile
from contextlib import contextmanager
from datetime import datetime, timezone

from .common import (
    PathError,
    chunk_bytes,
    connect_db,
    is_sha256_hex,
    new_id,
    now_iso,
    path_name,
    path_parent,
    safe_rel_path,
    sha256_hex,
    ts_iso,
)


class StoreError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message or "")


_EMPTY_SHA = sha256_hex(b"")
_USER_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")


# ---------------------------------------------------------------------------
# schema
# ---------------------------------------------------------------------------
_SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    current_version_id TEXT NULL,
    deleted_at TEXT NULL,
    trash_batch TEXT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_files_live_path
    ON files(user_id, path) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_files_user_path
    ON files(user_id, path);
CREATE INDEX IF NOT EXISTS idx_files_user_trash
    ON files(user_id, trash_batch);

CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    blocks_json TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    device_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_file_seq
    ON versions(file_id, seq);
CREATE INDEX IF NOT EXISTS idx_versions_user
    ON versions(user_id);

CREATE TABLE IF NOT EXISTS blocks_meta (
    user_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, sha256)
);

CREATE TABLE IF NOT EXISTS sync_events (
    gen INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    path TEXT NOT NULL,
    action TEXT NOT NULL,
    kind TEXT NOT NULL,
    file_id TEXT NOT NULL DEFAULT '',
    version_id TEXT NOT NULL DEFAULT '',
    sha256 TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, gen)
);
CREATE INDEX IF NOT EXISTS idx_events_user_gen
    ON sync_events(user_id, gen);

CREATE TABLE IF NOT EXISTS user_counters (
    user_id TEXT PRIMARY KEY,
    gen INTEGER NOT NULL DEFAULT 0
);
"""


class FileStore:
    def __init__(self, db_path: str, backend, *, trash_retention_days: int = 30, now=None):
        self.db_path = str(db_path)
        self.backend = backend
        self.trash_retention_days = int(trash_retention_days)
        self._now = now
        self._schema_lock = threading.Lock()
        self._init_schema()

    # ------------------------------------------------------------------
    # low-level helpers
    # ------------------------------------------------------------------
    def _init_schema(self) -> None:
        with self._schema_lock:
            conn = connect_db(self.db_path)
            try:
                conn.executescript(_SCHEMA)
            finally:
                conn.close()

    def _now_iso(self) -> str:
        if self._now is None:
            return now_iso()
        value = self._now()
        if isinstance(value, str):
            return value
        if isinstance(value, datetime):
            dt = value
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if isinstance(value, (int, float)):
            return ts_iso(float(value))
        return str(value)

    @contextmanager
    def _write_tx(self):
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

    @contextmanager
    def _read_conn(self):
        conn = connect_db(self.db_path)
        try:
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _validate_user(user_id: str) -> str:
        if not isinstance(user_id, str) or not _USER_RE.match(user_id):
            raise StoreError(400, "invalid_user_id", "invalid user id")
        return user_id

    @staticmethod
    def _norm_path(path, *, allow_root: bool = False) -> str:
        try:
            rel = safe_rel_path(path)
        except PathError as exc:
            raise StoreError(400, "invalid_path", str(exc)) from exc
        if not allow_root and rel == "":
            raise StoreError(400, "invalid_path", "path must not be root")
        return rel

    @staticmethod
    def _file_dict(row) -> dict:
        if row is None:
            return None
        path = row["path"]
        return {
            "id": row["id"],
            "user_id": row["user_id"],
            "path": path,
            "name": path_name(path) if path else "",
            "kind": row["kind"],
            "size": int(row["size"] or 0),
            "sha256": row["sha256"] or "",
            "current_version_id": row["current_version_id"],
            "deleted_at": row["deleted_at"],
            "trash_batch": row["trash_batch"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    @staticmethod
    def _version_dict(row, *, include_blocks: bool = False, include_current: bool = False,
                      current_id: str | None = None) -> dict:
        blocks = json.loads(row["blocks_json"] or "[]")
        out = {
            "id": row["id"],
            "file_id": row["file_id"],
            "seq": int(row["seq"]),
            "sha256": row["sha256"],
            "size": int(row["size"]),
            "source": row["source"],
            "device_id": row["device_id"],
            "created_at": row["created_at"],
        }
        if include_blocks:
            out["blocks"] = blocks
        if include_current:
            out["current"] = row["id"] == current_id
        return out

    @staticmethod
    def _get_live(conn, user_id: str, path: str):
        return conn.execute(
            "SELECT * FROM files WHERE user_id=? AND path=? AND deleted_at IS NULL",
            (user_id, path),
        ).fetchone()

    @staticmethod
    def _get_row(conn, user_id: str, file_id: str):
        return conn.execute(
            "SELECT * FROM files WHERE user_id=? AND id=? AND deleted_at IS NULL",
            (user_id, file_id),
        ).fetchone()

    @staticmethod
    def _get_version(conn, user_id: str, version_id: str):
        return conn.execute(
            "SELECT * FROM versions WHERE user_id=? AND id=?",
            (user_id, version_id),
        ).fetchone()

    @staticmethod
    def _next_gen(conn, user_id: str) -> int:
        row = conn.execute(
            "SELECT gen FROM user_counters WHERE user_id=?", (user_id,)
        ).fetchone()
        if row is None:
            gen = 1
            conn.execute(
                "INSERT INTO user_counters(user_id, gen) VALUES(?, ?)", (user_id, gen)
            )
        else:
            gen = int(row["gen"]) + 1
            conn.execute(
                "UPDATE user_counters SET gen=? WHERE user_id=?", (gen, user_id)
            )
        return gen

    def _emit(self, conn, user_id: str, path: str, action: str, kind: str,
              file_id: str, *, version_id: str = "", sha256: str = "",
              size: int = 0, ts: str | None = None) -> int:
        if action not in ("upsert", "delete"):
            raise StoreError(500, "internal_error", "invalid event action")
        ts = ts or self._now_iso()
        gen = self._next_gen(conn, user_id)
        conn.execute(
            "INSERT INTO sync_events(gen,user_id,path,action,kind,file_id,version_id,"
            "sha256,size,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (gen, user_id, path, action, kind, file_id or "", version_id or "",
             sha256 or "", int(size or 0), ts),
        )
        return gen

    def _emit_row_event(self, conn, user_id: str, row, action: str, path: str | None = None,
                        ts: str | None = None) -> int:
        path = row["path"] if path is None else path
        if row["kind"] == "file":
            return self._emit(
                conn, user_id, path, action, "file", row["id"],
                version_id=row["current_version_id"] or "",
                sha256=row["sha256"] or "", size=int(row["size"] or 0), ts=ts,
            )
        return self._emit(conn, user_id, path, action, "folder", row["id"], ts=ts)

    def _ensure_folder_chain(self, conn, user_id: str, folder_path: str, ts: str) -> list[dict]:
        folder_path = self._norm_path(folder_path, allow_root=True)
        if folder_path == "":
            return []
        created: list[dict] = []
        cur = ""
        for seg in folder_path.split("/"):
            cur = seg if not cur else cur + "/" + seg
            row = self._get_live(conn, user_id, cur)
            if row is not None:
                if row["kind"] != "folder":
                    raise StoreError(409, "path_conflict", f"not a folder: {cur}")
                continue
            fid = new_id()
            conn.execute(
                "INSERT INTO files(id,user_id,path,kind,size,sha256,current_version_id,"
                "deleted_at,trash_batch,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (fid, user_id, cur, "folder", 0, "", None, None, None, ts, ts),
            )
            self._emit(conn, user_id, cur, "upsert", "folder", fid, ts=ts)
            row = conn.execute("SELECT * FROM files WHERE id=?", (fid,)).fetchone()
            created.append(self._file_dict(row))
        return created

    def _record_blocks_meta(self, conn, user_id: str, blocks: list[dict], ts: str) -> None:
        for b in blocks:
            conn.execute(
                "INSERT INTO blocks_meta(user_id, sha256, size, created_at) "
                "VALUES(?,?,?,?) ON CONFLICT(user_id, sha256) DO NOTHING",
                (user_id, b["sha256"], int(b["size"]), ts),
            )

    def _validate_blocks(self, user_id: str, blocks, size, sha256: str):
        if not is_sha256_hex(sha256):
            raise StoreError(400, "invalid_sha256", "invalid whole-file sha256")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            raise StoreError(400, "invalid_size", "invalid size")
        if not isinstance(blocks, list):
            raise StoreError(400, "invalid_blocks", "blocks must be a list")
        total = 0
        clean: list[dict] = []
        for item in blocks:
            if not isinstance(item, dict):
                raise StoreError(400, "invalid_blocks", "block entry must be an object")
            bsha = item.get("sha256")
            bsize = item.get("size")
            if not is_sha256_hex(bsha):
                raise StoreError(400, "invalid_blocks", "invalid block sha256")
            if not isinstance(bsize, int) or isinstance(bsize, bool) or bsize < 0:
                raise StoreError(400, "invalid_blocks", "invalid block size")
            actual = self.backend.block_size(user_id, bsha)
            if actual is None:
                raise StoreError(400, "block_missing", f"block not found: {bsha}")
            if int(actual) != bsize:
                raise StoreError(400, "block_size_mismatch", f"block size mismatch: {bsha}")
            total += bsize
            clean.append({"sha256": bsha, "size": bsize})
        if total != size:
            raise StoreError(400, "size_mismatch", "blocks total size does not match size")
        # Recompute the whole-file hash over the concatenated blocks.
        h = hashlib.sha256()
        actual_total = 0
        for b in clean:
            data = self._read_block(user_id, b["sha256"])
            if len(data) != b["size"] or sha256_hex(data) != b["sha256"]:
                raise StoreError(400, "block_hash_mismatch", "stored block does not match its hash")
            h.update(data)
            actual_total += len(data)
        if actual_total != size:
            raise StoreError(400, "size_mismatch", "blocks actual size does not match size")
        if h.hexdigest() != sha256:
            raise StoreError(400, "hash_mismatch", "whole-file sha256 does not match blocks")
        return clean

    def _read_block(self, user_id: str, sha: str) -> bytes:
        try:
            data = self.backend.read_block(user_id, sha)
        except Exception as exc:
            code = getattr(exc, "code", "")
            status = getattr(exc, "status", None)
            if code == "block_not_found" or status == 404:
                raise StoreError(500, "block_missing", f"block not found: {sha}") from exc
            if hasattr(exc, "status") and hasattr(exc, "code"):
                raise StoreError(500, "block_corrupt", f"block unreadable: {sha}") from exc
            raise
        if not isinstance(data, (bytes, bytearray)) or sha256_hex(bytes(data)) != sha:
            raise StoreError(500, "block_corrupt", f"block corrupt: {sha}")
        return bytes(data)

    @staticmethod
    def _split_ext(name: str) -> tuple[str, str]:
        if "." in name:
            stem, ext = name.rsplit(".", 1)
            if stem:
                return stem, "." + ext
        return name, ""

    @staticmethod
    def _compact_ts(ts: str) -> str:
        try:
            dt = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ")
            return dt.strftime("%Y%m%d-%H%M%S")
        except Exception:
            pass
        try:
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            return dt.astimezone(timezone.utc).strftime("%Y%m%d-%H%M%S")
        except Exception:
            cleaned = re.sub(r"[^0-9]", "", ts)
            if len(cleaned) >= 14:
                return cleaned[:8] + "-" + cleaned[8:14]
            return cleaned or "00000000-000000"

    def _alt_path(self, conn, user_id: str, parent: str, name: str, label: str, ts: str) -> str:
        stem, ext = self._split_ext(name)
        suffix = f" ({label} {self._compact_ts(ts)})"
        n = 1
        while True:
            extra = "" if n == 1 else f"-{n}"
            cand_name = f"{stem}{suffix}{extra}{ext}"
            cand = f"{parent}/{cand_name}" if parent else cand_name
            try:
                safe_rel_path(cand)
            except PathError as exc:
                raise StoreError(400, "invalid_path", str(exc)) from exc
            if self._get_live(conn, user_id, cand) is None:
                return cand
            n += 1
            if n > 10000:
                raise StoreError(409, "conflict", "could not allocate a unique conflict name")

    @staticmethod
    def _parent_of(path: str) -> str:
        return path.rsplit("/", 1)[0] if "/" in path else ""

    @staticmethod
    def _name_of(path: str) -> str:
        return path.rsplit("/", 1)[-1] if path else ""

    # ------------------------------------------------------------------
    # directory / stat
    # ------------------------------------------------------------------
    def list_dir(self, user_id: str, path: str = "") -> list[dict]:
        self._validate_user(user_id)
        rel = self._norm_path(path, allow_root=True)
        with self._read_conn() as conn:
            if rel != "":
                row = self._get_live(conn, user_id, rel)
                if row is None:
                    raise StoreError(404, "not_found", "path not found")
                if row["kind"] != "folder":
                    raise StoreError(400, "not_a_folder", "path is not a folder")
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL "
                    "AND substr(path,1,?)=? AND instr(substr(path,?),'/')=0",
                    (user_id, len(rel) + 1, rel + "/", len(rel) + 2),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL "
                    "AND instr(path,'/')=0",
                    (user_id,),
                ).fetchall()
            entries = [self._file_dict(r) for r in rows]
            entries.sort(key=lambda e: (0 if e["kind"] == "folder" else 1, e["name"]))
            return entries

    def stat(self, user_id: str, path: str) -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path, allow_root=True)
        if rel == "":
            return {
                "id": "root",
                "user_id": user_id,
                "path": "",
                "name": "",
                "kind": "folder",
                "size": 0,
                "sha256": "",
                "current_version_id": None,
                "deleted_at": None,
                "trash_batch": None,
                "created_at": "",
                "updated_at": "",
            }
        with self._read_conn() as conn:
            row = self._get_live(conn, user_id, rel)
            if row is None:
                raise StoreError(404, "not_found", "path not found")
            return self._file_dict(row)

    def get_file_by_path(self, user_id: str, path: str, *, include_deleted: bool = False) -> dict | None:
        self._validate_user(user_id)
        rel = self._norm_path(path, allow_root=True)
        if rel == "":
            return None
        with self._read_conn() as conn:
            row = self._get_live(conn, user_id, rel)
            if row is None and include_deleted:
                row = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND path=? AND deleted_at IS NOT NULL "
                    "ORDER BY deleted_at DESC, rowid DESC LIMIT 1",
                    (user_id, rel),
                ).fetchone()
            return self._file_dict(row) if row is not None else None

    def get_file_by_id(self, user_id: str, file_id: str, *, include_deleted: bool = False) -> dict | None:
        self._validate_user(user_id)
        if not isinstance(file_id, str) or not file_id:
            return None
        with self._read_conn() as conn:
            row = conn.execute(
                "SELECT * FROM files WHERE user_id=? AND id=? AND deleted_at IS NULL",
                (user_id, file_id),
            ).fetchone()
            if row is None and include_deleted:
                row = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND id=? AND deleted_at IS NOT NULL",
                    (user_id, file_id),
                ).fetchone()
            return self._file_dict(row) if row is not None else None

    def mkdir(self, user_id: str, path: str) -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path, allow_root=True)
        if rel == "":
            return self.stat(user_id, "")
        with self._write_tx() as conn:
            ts = self._now_iso()
            self._ensure_folder_chain(conn, user_id, rel, ts)
            row = self._get_live(conn, user_id, rel)
            if row is None or row["kind"] != "folder":
                raise StoreError(409, "path_conflict", "path is a file")
            return self._file_dict(row)

    # ------------------------------------------------------------------
    # file versions / uploads
    # ------------------------------------------------------------------
    def create_file_version(self, user_id: str, path: str, *, blocks: list[dict], size: int,
                            sha256: str, device_id: str = "", source: str = "sync",
                            base_version_id: str | None = None,
                            allow_conflict: bool = True) -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        clean_blocks = self._validate_blocks(user_id, blocks, size, sha256)
        blocks_json = json.dumps(clean_blocks, ensure_ascii=False, separators=(",", ":"))
        device_id = str(device_id or "")
        source = str(source or "")
        base = base_version_id or None

        with self._write_tx() as conn:
            ts = self._now_iso()
            parent = self._parent_of(rel)
            self._ensure_folder_chain(conn, user_id, parent, ts)
            live = self._get_live(conn, user_id, rel)
            if live is not None:
                if live["kind"] == "folder":
                    raise StoreError(409, "path_conflict", "path is a folder")
                current = self._get_version(conn, user_id, live["current_version_id"]) \
                    if live["current_version_id"] else None
                same_content = (
                    current is not None and size == int(current["size"]) and sha256 == current["sha256"]
                )
                if same_content:
                    return {
                        "status": "unchanged",
                        "file": self._file_dict(live),
                        "version": self._version_dict(current, include_blocks=True, include_current=True,
                                                       current_id=live["current_version_id"]),
                    }
                if base == live["current_version_id"]:
                    # commit new version on top of current
                    seq = conn.execute(
                        "SELECT COALESCE(MAX(seq),0)+1 AS n FROM versions WHERE file_id=?",
                        (live["id"],),
                    ).fetchone()["n"]
                    vid = new_id()
                    conn.execute(
                        "INSERT INTO versions(id,user_id,file_id,seq,sha256,size,blocks_json,"
                        "source,device_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        (vid, user_id, live["id"], seq, sha256, size, blocks_json, source,
                         device_id, ts),
                    )
                    conn.execute(
                        "UPDATE files SET size=?, sha256=?, current_version_id=?, updated_at=? "
                        "WHERE id=?",
                        (size, sha256, vid, ts, live["id"]),
                    )
                    self._record_blocks_meta(conn, user_id, clean_blocks, ts)
                    row = conn.execute("SELECT * FROM files WHERE id=?", (live["id"],)).fetchone()
                    vrow = conn.execute("SELECT * FROM versions WHERE id=?", (vid,)).fetchone()
                    self._emit_row_event(conn, user_id, row, "upsert", ts=ts)
                    return {
                        "status": "committed",
                        "file": self._file_dict(row),
                        "version": self._version_dict(vrow, include_blocks=True, include_current=True,
                                                       current_id=vid),
                    }
                # stale/missing base or base None with different content -> conflict
                if not allow_conflict:
                    raise StoreError(409, "conflict", "version conflict")
                device_label = device_id[:8] or "remote"
                conflict_path = self._alt_path(
                    conn, user_id, parent, self._name_of(rel),
                    f"conflict {device_label}", ts,
                )
                fid = new_id()
                vid = new_id()
                conn.execute(
                    "INSERT INTO files(id,user_id,path,kind,size,sha256,current_version_id,"
                    "deleted_at,trash_batch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (fid, user_id, conflict_path, "file", size, sha256, vid, None, None, ts, ts),
                )
                conn.execute(
                    "INSERT INTO versions(id,user_id,file_id,seq,sha256,size,blocks_json,"
                    "source,device_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (vid, user_id, fid, 1, sha256, size, blocks_json, source, device_id, ts),
                )
                self._record_blocks_meta(conn, user_id, clean_blocks, ts)
                crow = conn.execute("SELECT * FROM files WHERE id=?", (fid,)).fetchone()
                vrow = conn.execute("SELECT * FROM versions WHERE id=?", (vid,)).fetchone()
                self._emit_row_event(conn, user_id, crow, "upsert", ts=ts)
                return {
                    "status": "conflict",
                    "conflict_path": conflict_path,
                    "file": self._file_dict(crow),
                    "version": self._version_dict(vrow, include_blocks=True, include_current=True,
                                                   current_id=vid),
                    "current_version_id": live["current_version_id"],
                }

            # new live path (never existed or previously deleted)
            fid = new_id()
            vid = new_id()
            conn.execute(
                "INSERT INTO files(id,user_id,path,kind,size,sha256,current_version_id,"
                "deleted_at,trash_batch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (fid, user_id, rel, "file", size, sha256, vid, None, None, ts, ts),
            )
            conn.execute(
                "INSERT INTO versions(id,user_id,file_id,seq,sha256,size,blocks_json,"
                "source,device_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (vid, user_id, fid, 1, sha256, size, blocks_json, source, device_id, ts),
            )
            self._record_blocks_meta(conn, user_id, clean_blocks, ts)
            row = conn.execute("SELECT * FROM files WHERE id=?", (fid,)).fetchone()
            vrow = conn.execute("SELECT * FROM versions WHERE id=?", (vid,)).fetchone()
            self._emit_row_event(conn, user_id, row, "upsert", ts=ts)
            return {
                "status": "committed",
                "file": self._file_dict(row),
                "version": self._version_dict(vrow, include_blocks=True, include_current=True,
                                               current_id=vid),
            }

    def upload_simple(self, user_id: str, path: str, data: bytes, *, device_id: str = "",
                      source: str = "web", base_version_id: str | None = None) -> dict:
        self._validate_user(user_id)
        self._norm_path(path)
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise StoreError(400, "invalid_data", "data must be bytes")
        data = bytes(data)
        blocks: list[dict] = []
        for chunk in chunk_bytes(data):
            bsha = sha256_hex(chunk)
            try:
                self.backend.write_block(user_id, bsha, chunk)
            except Exception as exc:
                if hasattr(exc, "status") and hasattr(exc, "code"):
                    raise StoreError(int(exc.status), str(exc.code), str(exc)) from exc
                raise
            blocks.append({"sha256": bsha, "size": len(chunk)})
        return self.create_file_version(
            user_id, path, blocks=blocks, size=len(data), sha256=sha256_hex(data),
            device_id=device_id, source=source, base_version_id=base_version_id,
        )

    def _resolve_version(self, conn, user_id: str, live_row, version_id: str | None):
        if version_id is None:
            vid = live_row["current_version_id"]
            if not vid:
                raise StoreError(404, "version_not_found", "no current version")
            vrow = self._get_version(conn, user_id, vid)
        else:
            vrow = self._get_version(conn, user_id, version_id)
            if vrow is not None and vrow["file_id"] != live_row["id"]:
                raise StoreError(404, "version_not_found", "version does not belong to file")
        if vrow is None:
            raise StoreError(404, "version_not_found", "version not found")
        return vrow

    def read_content(self, user_id: str, path: str, *, version_id: str | None = None,
                     start: int = 0, end: int | None = None) -> bytes:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        if not isinstance(start, int) or isinstance(start, bool):
            raise StoreError(400, "invalid_range", "start must be an integer")
        if end is not None and (not isinstance(end, int) or isinstance(end, bool)):
            raise StoreError(400, "invalid_range", "end must be an integer or None")
        with self._read_conn() as conn:
            live = self._get_live(conn, user_id, rel)
            if live is None:
                raise StoreError(404, "not_found", "path not found")
            if live["kind"] != "file":
                raise StoreError(400, "not_a_file", "path is not a file")
            vrow = self._resolve_version(conn, user_id, live, version_id)
            blocks = json.loads(vrow["blocks_json"] or "[]")
            total = int(vrow["size"])
        start_i = max(0, min(int(start), total))
        end_i = total if end is None else max(0, min(int(end), total))
        if end_i <= start_i:
            return b""
        out = bytearray()
        offset = 0
        for b in blocks:
            bsize = int(b["size"])
            b_start = offset
            b_end = offset + bsize
            offset = b_end
            if b_end <= start_i:
                continue
            if b_start >= end_i:
                break
            data = self._read_block(user_id, b["sha256"])
            lo = max(start_i, b_start) - b_start
            hi = min(end_i, b_end) - b_start
            out += data[lo:hi]
        return bytes(out)

    def version_meta(self, user_id: str, path: str, version_id: str | None = None) -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        with self._read_conn() as conn:
            live = self._get_live(conn, user_id, rel)
            if live is None:
                raise StoreError(404, "not_found", "path not found")
            if live["kind"] != "file":
                raise StoreError(400, "not_a_file", "path is not a file")
            vrow = self._resolve_version(conn, user_id, live, version_id)
            out = self._version_dict(vrow, include_blocks=True, include_current=True,
                                     current_id=live["current_version_id"])
            out["path"] = rel
            return out

    def list_versions(self, user_id: str, path: str) -> list[dict]:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        with self._read_conn() as conn:
            live = self._get_live(conn, user_id, rel)
            if live is None:
                raise StoreError(404, "not_found", "path not found")
            if live["kind"] != "file":
                raise StoreError(400, "not_a_file", "path is not a file")
            rows = conn.execute(
                "SELECT * FROM versions WHERE file_id=? AND user_id=? ORDER BY seq DESC",
                (live["id"], user_id),
            ).fetchall()
            out = []
            for r in rows:
                v = self._version_dict(r, include_current=True,
                                       current_id=live["current_version_id"])
                v.pop("file_id", None)
                out.append(v)
            return out

    def restore_version(self, user_id: str, path: str, version_id: str, *, device_id: str = "") -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        if not version_id:
            raise StoreError(404, "version_not_found", "version not found")
        with self._write_tx() as conn:
            live = self._get_live(conn, user_id, rel)
            if live is None:
                raise StoreError(404, "not_found", "path not found")
            if live["kind"] != "file":
                raise StoreError(400, "not_a_file", "path is not a file")
            vrow = self._get_version(conn, user_id, version_id)
            if vrow is None or vrow["file_id"] != live["id"]:
                raise StoreError(404, "version_not_found", "version does not belong to file")
            ts = self._now_iso()
            seq = conn.execute(
                "SELECT COALESCE(MAX(seq),0)+1 AS n FROM versions WHERE file_id=?",
                (live["id"],),
            ).fetchone()["n"]
            vid = new_id()
            conn.execute(
                "INSERT INTO versions(id,user_id,file_id,seq,sha256,size,blocks_json,"
                "source,device_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (vid, user_id, live["id"], seq, vrow["sha256"], vrow["size"],
                 vrow["blocks_json"], "restore", str(device_id or ""), ts),
            )
            conn.execute(
                "UPDATE files SET size=?, sha256=?, current_version_id=?, updated_at=? WHERE id=?",
                (vrow["size"], vrow["sha256"], vid, ts, live["id"]),
            )
            self._record_blocks_meta(conn, user_id, json.loads(vrow["blocks_json"] or "[]"), ts)
            row = conn.execute("SELECT * FROM files WHERE id=?", (live["id"],)).fetchone()
            newv = conn.execute("SELECT * FROM versions WHERE id=?", (vid,)).fetchone()
            self._emit_row_event(conn, user_id, row, "upsert", ts=ts)
            return {
                "status": "committed",
                "file": self._file_dict(row),
                "version": self._version_dict(newv, include_blocks=True, include_current=True,
                                               current_id=vid),
            }

    # ------------------------------------------------------------------
    # move / delete / trash
    # ------------------------------------------------------------------
    def move(self, user_id: str, from_path: str, to_path: str) -> dict:
        self._validate_user(user_id)
        src = self._norm_path(from_path)
        dst = self._norm_path(to_path)
        if src == dst:
            return {"moved": []}
        if dst.startswith(src + "/"):
            raise StoreError(400, "invalid_move", "cannot move a path into itself")
        with self._write_tx() as conn:
            ts = self._now_iso()
            src_row = self._get_live(conn, user_id, src)
            if src_row is None:
                raise StoreError(404, "not_found", "source path not found")
            if self._get_live(conn, user_id, dst) is not None:
                raise StoreError(409, "destination_exists", "destination already exists")
            if src_row["kind"] == "folder":
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL "
                    "AND path=? UNION ALL "
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL "
                    "AND substr(path,1,?)=? ORDER BY path",
                    (user_id, src, user_id, len(src) + 1, src + "/"),
                ).fetchall()
            else:
                rows = [src_row]
            rows = sorted(rows, key=lambda r: (r["path"].count("/"), len(r["path"]), r["path"]))
            pairs = []
            for row in rows:
                old = row["path"]
                new = dst + old[len(src):]
                if self._get_live(conn, user_id, new) is not None:
                    raise StoreError(409, "destination_exists", "destination already exists")
                pairs.append((row, old, new))
            self._ensure_folder_chain(conn, user_id, self._parent_of(dst), ts)
            for row, old, new in pairs:
                conn.execute(
                    "UPDATE files SET path=?, updated_at=? WHERE id=?",
                    (new, ts, row["id"]),
                )
            for row, old, new in pairs:
                self._emit_row_event(conn, user_id, row, "delete", path=old, ts=ts)
            for row, old, new in pairs:
                fresh = conn.execute("SELECT * FROM files WHERE id=?", (row["id"],)).fetchone()
                self._emit_row_event(conn, user_id, fresh, "upsert", ts=ts)
            return {"moved": [{"from": old, "to": new} for _, old, new in pairs]}

    def delete_path(self, user_id: str, path: str, *, base_version_id: str | None = None) -> dict:
        self._validate_user(user_id)
        rel = self._norm_path(path)
        with self._write_tx() as conn:
            ts = self._now_iso()
            row = self._get_live(conn, user_id, rel)
            if row is None:
                raise StoreError(404, "not_found", "path not found")
            if (base_version_id is not None and row["kind"] == "file"
                    and row["current_version_id"] != base_version_id):
                raise StoreError(409, "conflict", "version conflict")
            if row["kind"] == "folder":
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL "
                    "AND (path=? OR substr(path,1,?)=?)",
                    (user_id, rel, len(rel) + 1, rel + "/"),
                ).fetchall()
            else:
                rows = [row]
            rows = sorted(rows, key=lambda r: (r["path"].count("/"), len(r["path"]), r["path"]))
            batch_id = new_id()
            for r in rows:
                conn.execute(
                    "UPDATE files SET deleted_at=?, trash_batch=?, updated_at=? WHERE id=?",
                    (ts, batch_id, ts, r["id"]),
                )
            for r in rows:
                self._emit_row_event(conn, user_id, r, "delete", ts=ts)
            return {"deleted": [r["path"] for r in rows], "batch_id": batch_id}

    def list_trash(self, user_id: str) -> list[dict]:
        self._validate_user(user_id)
        with self._read_conn() as conn:
            rows = conn.execute(
                "SELECT * FROM files WHERE user_id=? AND deleted_at IS NOT NULL "
                "ORDER BY deleted_at DESC, path ASC",
                (user_id,),
            ).fetchall()
            live_paths = {
                r["path"] for r in conn.execute(
                    "SELECT path FROM files WHERE user_id=? AND deleted_at IS NULL",
                    (user_id,),
                ).fetchall()
            }
            items = []
            for r in rows:
                path = r["path"]
                # Restorable unless a live ancestor is a file.
                restorable = True
                parts = path.split("/")
                for i in range(1, len(parts)):
                    anc = "/".join(parts[:i])
                    if anc in live_paths:
                        # only a problem if the live ancestor is a file; check kinds lazily
                        k = conn.execute(
                            "SELECT kind FROM files WHERE user_id=? AND path=? AND deleted_at IS NULL",
                            (user_id, anc),
                        ).fetchone()
                        if k is not None and k["kind"] != "folder":
                            restorable = False
                            break
                items.append({
                    "id": r["id"],
                    "path": path,
                    "name": path_name(path),
                    "kind": r["kind"],
                    "size": int(r["size"] or 0),
                    "deleted_at": r["deleted_at"],
                    "batch_id": r["trash_batch"],
                    "restorable": restorable,
                })
            return items

    def restore_trash(self, user_id: str, *, batch_id: str | None = None,
                      path: str | None = None) -> dict:
        self._validate_user(user_id)
        if (batch_id is None) == (path is None):
            raise StoreError(400, "invalid_selector", "provide exactly one of batch_id or path")
        rel = self._norm_path(path) if path is not None else None
        with self._write_tx() as conn:
            ts = self._now_iso()
            if batch_id is not None:
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NOT NULL "
                    "AND trash_batch=? ORDER BY path ASC",
                    (user_id, batch_id),
                ).fetchall()
                if not rows:
                    raise StoreError(404, "trash_not_found", "trash batch not found")
            else:
                target = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND path=? AND deleted_at IS NOT NULL "
                    "ORDER BY deleted_at DESC, rowid DESC LIMIT 1",
                    (user_id, rel),
                ).fetchone()
                if target is None:
                    raise StoreError(404, "trash_not_found", "trash item not found")
                batch = target["trash_batch"]
                if batch is not None:
                    rows = conn.execute(
                        "SELECT * FROM files WHERE user_id=? AND deleted_at IS NOT NULL "
                        "AND trash_batch=? AND (path=? OR substr(path,1,?)=?) ORDER BY path ASC",
                        (user_id, batch, rel, len(rel) + 1, rel + "/"),
                    ).fetchall()
                else:
                    rows = [target]
            # Parent rows precede children.
            rows = sorted(rows, key=lambda r: (r["path"].count("/"), len(r["path"]), r["path"]))
            mapping: dict[str, str] = {}
            restored: list[dict] = []
            for row in rows:
                old = row["path"]
                name = self._name_of(old)
                orig_parent = self._parent_of(old)
                # Use nearest mapped ancestor if present.
                mapped_parent = orig_parent
                if orig_parent in mapping:
                    mapped_parent = mapping[orig_parent]
                else:
                    # Try progressively shorter parents (usually direct parent is enough).
                    probe = orig_parent
                    while probe:
                        if probe in mapping:
                            mapped_parent = mapping[probe] + orig_parent[len(probe):]
                            break
                        probe = self._parent_of(probe)
                self._ensure_folder_chain(conn, user_id, mapped_parent, ts)
                candidate = f"{mapped_parent}/{name}" if mapped_parent else name
                if self._get_live(conn, user_id, candidate) is not None:
                    candidate = self._alt_path(
                        conn, user_id, mapped_parent, name, "restored", ts
                    )
                mapping[old] = candidate
                conn.execute(
                    "UPDATE files SET path=?, deleted_at=NULL, trash_batch=NULL, updated_at=? "
                    "WHERE id=?",
                    (candidate, ts, row["id"]),
                )
                fresh = conn.execute("SELECT * FROM files WHERE id=?", (row["id"],)).fetchone()
                self._emit_row_event(conn, user_id, fresh, "upsert", ts=ts)
                restored.append({"from": old, "to": candidate})
            return {"restored": restored}

    def purge_trash(self, user_id: str, *, batch_id: str | None = None, all: bool = False) -> dict:
        self._validate_user(user_id)
        if not all and batch_id is None:
            raise StoreError(400, "invalid_selector", "provide batch_id or all=True")
        with self._write_tx() as conn:
            if all:
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NOT NULL",
                    (user_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM files WHERE user_id=? AND deleted_at IS NOT NULL "
                    "AND trash_batch=?",
                    (user_id, batch_id),
                ).fetchall()
            if not rows:
                return {"purged": 0}
            candidate_blocks: set[str] = set()
            for row in rows:
                vrows = conn.execute(
                    "SELECT blocks_json FROM versions WHERE user_id=? AND file_id=?",
                    (user_id, row["id"]),
                ).fetchall()
                for vr in vrows:
                    try:
                        blocks = json.loads(vr["blocks_json"] or "[]")
                    except Exception:
                        blocks = []
                    for b in blocks:
                        sha = b.get("sha256") if isinstance(b, dict) else None
                        if sha:
                            candidate_blocks.add(sha)
                conn.execute("DELETE FROM versions WHERE user_id=? AND file_id=?", (user_id, row["id"]))
                conn.execute("DELETE FROM files WHERE user_id=? AND id=?", (user_id, row["id"]))
            # Blocks still referenced by any remaining version are kept.
            remaining: set[str] = set()
            for vr in conn.execute(
                "SELECT blocks_json FROM versions WHERE user_id=?", (user_id,)
            ).fetchall():
                try:
                    blocks = json.loads(vr["blocks_json"] or "[]")
                except Exception:
                    blocks = []
                for b in blocks:
                    sha = b.get("sha256") if isinstance(b, dict) else None
                    if sha:
                        remaining.add(sha)
            for sha in sorted(candidate_blocks - remaining):
                try:
                    self.backend.delete_block(user_id, sha)
                except Exception:
                    pass
                conn.execute(
                    "DELETE FROM blocks_meta WHERE user_id=? AND sha256=?", (user_id, sha)
                )
            return {"purged": len(rows)}

    # ------------------------------------------------------------------
    # sync events / manifest / export / usage / gc
    # ------------------------------------------------------------------
    def list_changes(self, user_id: str, since: int = 0) -> dict:
        self._validate_user(user_id)
        try:
            since_i = int(since or 0)
        except (TypeError, ValueError):
            raise StoreError(400, "invalid_cursor", "invalid cursor")
        if since_i < 0:
            since_i = 0
        with self._read_conn() as conn:
            row = conn.execute(
                "SELECT gen FROM user_counters WHERE user_id=?", (user_id,)
            ).fetchone()
            latest = int(row["gen"]) if row is not None else 0
            if since_i > latest:
                since_i = latest
            rows = conn.execute(
                "SELECT * FROM sync_events WHERE user_id=? AND gen>? ORDER BY gen ASC",
                (user_id, since_i),
            ).fetchall()
            changes = [{
                "gen": int(r["gen"]),
                "path": r["path"],
                "action": r["action"],
                "kind": r["kind"],
                "file_id": r["file_id"],
                "version_id": r["version_id"],
                "sha256": r["sha256"],
                "size": int(r["size"] or 0),
                "created_at": r["created_at"],
            } for r in rows]
            return {"cursor": latest, "changes": changes}

    def manifest(self, user_id: str) -> dict:
        self._validate_user(user_id)
        with self._read_conn() as conn:
            row = conn.execute(
                "SELECT gen FROM user_counters WHERE user_id=?", (user_id,)
            ).fetchone()
            cursor = int(row["gen"]) if row is not None else 0
            rows = conn.execute(
                "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL ORDER BY path ASC",
                (user_id,),
            ).fetchall()
            entries = [{
                "file_id": r["id"],
                "path": r["path"],
                "name": path_name(r["path"]),
                "kind": r["kind"],
                "current_version_id": r["current_version_id"],
                "sha256": r["sha256"] or "",
                "size": int(r["size"] or 0),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            } for r in rows]
            return {"cursor": cursor, "entries": entries}

    def export_zip(self, user_id: str) -> bytes:
        self._validate_user(user_id)
        with self._read_conn() as conn:
            row = conn.execute(
                "SELECT gen FROM user_counters WHERE user_id=?", (user_id,)
            ).fetchone()
            cursor = int(row["gen"]) if row is not None else 0
            all_rows = conn.execute(
                "SELECT * FROM files WHERE user_id=? AND deleted_at IS NULL ORDER BY path ASC",
                (user_id,),
            ).fetchall()
            entries = [{
                "file_id": r["id"],
                "path": r["path"],
                "name": path_name(r["path"]),
                "kind": r["kind"],
                "current_version_id": r["current_version_id"],
                "sha256": r["sha256"] or "",
                "size": int(r["size"] or 0),
                "updated_at": r["updated_at"],
            } for r in all_rows]
            file_rows = [r for r in all_rows if r["kind"] == "file"]
            versions_meta: list[dict] = []
            file_versions: list[tuple[dict, list]] = []
            for frow in file_rows:
                vrows = conn.execute(
                    "SELECT * FROM versions WHERE user_id=? AND file_id=? ORDER BY seq ASC",
                    (user_id, frow["id"]),
                ).fetchall()
                file_versions.append((frow, vrows))
                for v in vrows:
                    vm = self._version_dict(
                        v, include_blocks=True, include_current=True,
                        current_id=frow["current_version_id"],
                    )
                    vm["path"] = frow["path"]
                    versions_meta.append(vm)
        block_cache: dict[str, bytes] = {}

        def content_for(blocks: list[dict]) -> bytes:
            parts = []
            for b in blocks:
                sha = b["sha256"]
                if sha not in block_cache:
                    block_cache[sha] = self._read_block(user_id, sha)
                parts.append(block_cache[sha])
            return b"".join(parts)

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for frow, vrows in file_versions:
                current = None
                for v in vrows:
                    if v["id"] == frow["current_version_id"]:
                        current = v
                        break
                if current is not None:
                    blocks = json.loads(current["blocks_json"] or "[]")
                    zf.writestr("files/" + frow["path"], content_for(blocks))
                else:
                    zf.writestr("files/" + frow["path"], b"")
            for frow, vrows in file_versions:
                fpath = frow["path"]
                for v in vrows:
                    blocks = json.loads(v["blocks_json"] or "[]")
                    zf.writestr(f"history/{fpath}/{v['id']}.bin", content_for(blocks))
            manifest_obj = {
                "cursor": cursor,
                "entries": entries,
                "versions": versions_meta,
            }
            zf.writestr(
                "manifest.json",
                (json.dumps(manifest_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
            )
        return buf.getvalue()

    def usage(self, user_id: str) -> dict:
        self._validate_user(user_id)
        with self._read_conn() as conn:
            files = conn.execute(
                "SELECT COUNT(*) AS n FROM files WHERE user_id=? AND deleted_at IS NULL "
                "AND kind='file'", (user_id,),
            ).fetchone()["n"]
            folders = conn.execute(
                "SELECT COUNT(*) AS n FROM files WHERE user_id=? AND deleted_at IS NULL "
                "AND kind='folder'", (user_id,),
            ).fetchone()["n"]
            versions = conn.execute(
                "SELECT COUNT(*) AS n FROM versions WHERE user_id=?", (user_id,)
            ).fetchone()["n"]
            b = conn.execute(
                "SELECT COALESCE(SUM(size),0) AS n FROM blocks_meta WHERE user_id=?",
                (user_id,),
            ).fetchone()["n"]
            return {
                "files": int(files),
                "folders": int(folders),
                "versions": int(versions),
                "bytes": int(b),
            }

    def gc_blocks(self, user_id: str) -> int:
        self._validate_user(user_id)
        with self._write_tx() as conn:
            referenced: set[str] = set()
            for vr in conn.execute(
                "SELECT blocks_json FROM versions WHERE user_id=?", (user_id,)
            ).fetchall():
                try:
                    blocks = json.loads(vr["blocks_json"] or "[]")
                except Exception:
                    blocks = []
                for b in blocks:
                    sha = b.get("sha256") if isinstance(b, dict) else None
                    if sha:
                        referenced.add(sha)
            metas = conn.execute(
                "SELECT sha256 FROM blocks_meta WHERE user_id=?", (user_id,)
            ).fetchall()
            n = 0
            for m in metas:
                sha = m["sha256"]
                if sha in referenced:
                    continue
                try:
                    self.backend.delete_block(user_id, sha)
                except Exception:
                    pass
                conn.execute(
                    "DELETE FROM blocks_meta WHERE user_id=? AND sha256=?", (user_id, sha)
                )
                n += 1
            return n
