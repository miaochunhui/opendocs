"""Office 2019 Word integration bridge for OpenDocs (stdlib only).

Bridges OpenDocs personal files (``FileStore``) with the vendored Office 2019
Word editor (``vendor/office2019``): Word JSON documents CRUD, linked .docx
editing with versioning/conflict copies, .doc -> .docx conversion and
DOCX import/export.
"""
from __future__ import annotations

import importlib.util
import json
import math
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone

from . import common


class OfficeError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message or code)


ALLOWED_KINDS = ("word",)
DEFAULT_NAME = "文档1"
MAX_NAME_CHARS = 160
SAFE_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]')
SUPPORTED_OPEN_EXT = (".docx", ".doc")


def default_word_payload() -> dict:
    """Blank Word payload matching vendor web/js/apps/word.js createPayload('blank')."""
    return {
        "schema": 1,
        "pages": [{"body": "", "header": "", "footer": ""}],
        "page": {
            "size": "letter",
            "orientation": "portrait",
            "margins": {"top": 1, "bottom": 1, "left": 1, "right": 1},
            "header": "",
            "footer": "",
            "pageNumbers": True,
        },
        "view": "page",
        "zoom": 100,
        "settings": {"ruler": True, "grid": False, "spellcheck": True},
        "template": "blank",
        "createdName": DEFAULT_NAME,
    }


def _clean_name(value: object, fallback: str = DEFAULT_NAME) -> str:
    name = str(value if value is not None else "").strip()
    name = SAFE_NAME_RE.sub("", name)[:MAX_NAME_CHARS].strip()
    return name or fallback


def _payload_bytes(payload: object) -> int:
    try:
        return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError):
        return 0


def _load_formats(vendor_dir: str):
    path = pathlib.Path(vendor_dir) / "office_formats.py"
    if not path.is_file():
        raise OfficeError(500, "formats_unavailable", f"missing {path}")
    name = f"opendocs_vendor_office_formats_{abs(hash((str(path), id(object())))):x}"
    spec = importlib.util.spec_from_file_location(name, str(path))
    if spec is None or spec.loader is None:
        raise OfficeError(500, "formats_unavailable", f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class OfficeService:
    def __init__(self, db_path: str, store, vendor_dir: str, *, soffice: str | None = None,
                 max_payload_bytes: int = 4 * 1024 * 1024, max_docs_per_user: int = 500,
                 now=None):
        self.db_path = os.fspath(db_path)
        self.store = store
        self.vendor_dir = os.fspath(vendor_dir)
        self.now = now
        self.max_payload_bytes = int(max_payload_bytes)
        self.max_docs_per_user = int(max_docs_per_user)
        self.formats = _load_formats(self.vendor_dir)
        if soffice:
            self.soffice = soffice
        else:
            self.soffice = (
                os.environ.get("OPEN_DOCS_SOFFICE")
                or shutil.which("soffice")
                or "/usr/bin/soffice"
            )
        # Keep the vendor module's converter aligned with this service's setting.
        try:
            self.formats.SOFFICE = self.soffice
        except Exception:  # noqa: BLE001
            pass
        self._init_db()

    # ------------------------------------------------------------------ db
    def _init_db(self) -> None:
        conn = common.connect_db(self.db_path)
        try:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS office_docs ("
                "id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, "
                "name TEXT NOT NULL, payload_json TEXT NOT NULL, "
                "file_id TEXT NULL, file_path TEXT NULL, base_version_id TEXT NULL, "
                "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_office_docs_user "
                "ON office_docs(user_id, updated_at)"
            )
        finally:
            conn.close()

    @contextmanager
    def _db(self):
        conn = common.connect_db(self.db_path)
        try:
            yield conn
        finally:
            conn.close()

    def _stamp(self) -> str:
        if self.now is None:
            return common.now_iso()
        value = self.now() if callable(self.now) else self.now
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if isinstance(value, (int, float)):
            return common.ts_iso(float(value))
        return str(value)

    @staticmethod
    def _payload_from_row(row) -> dict:
        try:
            payload = json.loads(row["payload_json"])
        except (TypeError, ValueError):
            return {}
        return payload if isinstance(payload, dict) else {}

    def _document_from_row(self, row) -> dict:
        payload = self._payload_from_row(row)
        return {
            "schema": 1,
            "format": "office2019-web",
            "id": row["id"],
            "kind": row["kind"],
            "name": row["name"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "demo": False,
            "payload": payload,
            "file_id": row["file_id"],
            "file_path": row["file_path"],
            "base_version_id": row["base_version_id"],
            "linked": row["file_path"] is not None,
        }

    def _fetch_row(self, conn, user_id: str, doc_id: str):
        if not isinstance(doc_id, str) or not doc_id:
            return None
        return conn.execute(
            "SELECT * FROM office_docs WHERE id = ? AND user_id = ?",
            (doc_id, user_id),
        ).fetchone()

    def _require_row(self, conn, user_id: str, doc_id: str):
        row = self._fetch_row(conn, user_id, doc_id)
        if row is None:
            raise OfficeError(404, "not_found", "document not found")
        return row

    # ------------------------------------------------------------- helpers
    def _validate_kind(self, kind: object) -> str:
        if not isinstance(kind, str) or kind not in ALLOWED_KINDS:
            raise OfficeError(400, "bad_kind", "only kind='word' is supported")
        return kind

    @staticmethod
    def _validate_payload_structure(payload: dict) -> None:
        if "pages" in payload:
            pages = payload["pages"]
            if not isinstance(pages, list):
                raise OfficeError(422, "invalid_payload", "pages must be a list")
            for idx, page_item in enumerate(pages):
                if not isinstance(page_item, dict):
                    raise OfficeError(422, "invalid_payload", f"pages[{idx}] must be an object")
                for field in ("body", "header", "footer"):
                    value = page_item.get(field)
                    if value is not None and not isinstance(value, str):
                        raise OfficeError(
                            422, "invalid_payload", f"pages[{idx}].{field} must be a string"
                        )
        if "page" in payload:
            page = payload["page"]
            if not isinstance(page, dict):
                raise OfficeError(422, "invalid_payload", "page must be an object")
            if "margins" in page:
                margins = page["margins"]
                if not isinstance(margins, dict):
                    raise OfficeError(422, "invalid_payload", "page.margins must be an object")
                for key, value in margins.items():
                    if (isinstance(value, bool) or not isinstance(value, (int, float))
                            or not math.isfinite(float(value))):
                        raise OfficeError(
                            422, "invalid_payload", f"page.margins.{key} must be a number"
                        )

    def _validate_payload(self, payload: object) -> str:
        if not isinstance(payload, dict):
            raise OfficeError(400, "payload_not_object", "payload must be an object")
        try:
            blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise OfficeError(400, "payload_not_serializable", str(exc)) from exc
        if len(blob) > self.max_payload_bytes:
            raise OfficeError(413, "payload_too_large", f"max={self.max_payload_bytes}")
        self._validate_payload_structure(payload)
        return blob.decode("utf-8")

    def _store_call(self, fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except OfficeError:
            raise
        except Exception as exc:  # noqa: BLE001
            status = getattr(exc, "status", None)
            code = getattr(exc, "code", None)
            if isinstance(status, int) and isinstance(code, str):
                raise OfficeError(status, code, getattr(exc, "message", "") or str(exc)) from exc
            raise

    def _map_format_error(self, exc) -> OfficeError:
        code = str(getattr(exc, "code", "format_error") or "format_error")
        detail = str(getattr(exc, "detail", "") or str(exc))
        if code == "soffice_missing":
            return OfficeError(503, "conversion_unavailable", detail or "soffice not found")
        if code.startswith("convert_"):
            return OfficeError(503, "conversion_failed", f"{code}: {detail}")
        if code == "file_too_large":
            return OfficeError(413, "file_too_large", detail)
        return OfficeError(422, code, detail)

    def _export_payload(self, payload: dict) -> bytes:
        try:
            data = self.formats.export_docx(payload)
        except self.formats.FormatError as exc:
            raise self._map_format_error(exc) from exc
        except (AttributeError, ValueError, TypeError) as exc:
            raise OfficeError(422, "invalid_payload", str(exc)) from exc
        if not isinstance(data, (bytes, bytearray)) or not data:
            raise OfficeError(503, "conversion_failed", "export produced no data")
        return bytes(data)

    def _import_bytes(self, data: bytes) -> dict:
        if not isinstance(data, (bytes, bytearray)):
            raise OfficeError(400, "invalid_docx", "docx data must be bytes")
        if len(data) > int(getattr(self.formats, "MAX_FILE_BYTES", 50 * 1024 * 1024)):
            raise OfficeError(413, "file_too_large", "docx too large")
        try:
            payload = self.formats.import_docx(bytes(data))
        except self.formats.FormatError as exc:
            raise self._map_format_error(exc) from exc
        if not isinstance(payload, dict):
            raise OfficeError(422, "bad_docx", "import produced invalid payload")
        self._validate_payload(payload)
        return payload

    def _file_meta(self, user_id: str, path: str) -> dict | None:
        meta = self._store_call(self.store.get_file_by_path, user_id, path)
        if not isinstance(meta, dict):
            return None
        if meta.get("kind") not in (None, "file"):
            return None
        return meta

    def _lookup_file_by_id(self, user_id: str, file_id: str | None) -> dict | None:
        if not file_id:
            return None
        fn = getattr(self.store, "get_file_by_id", None)
        if not callable(fn):
            return None
        try:
            meta = fn(user_id, file_id, include_deleted=True)
        except Exception as exc:  # noqa: BLE001
            status = getattr(exc, "status", None)
            code = getattr(exc, "code", None)
            if status == 404 or code in ("not_found", "file_not_found"):
                return None
            if isinstance(status, int) and isinstance(code, str):
                raise OfficeError(status, code, getattr(exc, "message", "") or str(exc)) from exc
            raise
        return meta if isinstance(meta, dict) else None

    def _unlink_doc(self, user_id: str, doc_id: str) -> dict:
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                conn.execute(
                    "UPDATE office_docs SET file_id = NULL, file_path = NULL, "
                    "base_version_id = NULL, updated_at = ? WHERE id = ? AND user_id = ?",
                    (self._stamp(), doc_id, user_id),
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            return self._document_from_row(self._require_row(conn, user_id, doc_id))

    # ---------------------------------------------------------------- CRUD
    def list_docs(self, user_id: str, kind: str | None = None) -> list[dict]:
        if kind is not None:
            self._validate_kind(kind)
        with self._db() as conn:
            if kind is None:
                rows = conn.execute(
                    "SELECT id, kind, name, payload_json, file_path, created_at, updated_at "
                    "FROM office_docs WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC, id",
                    (user_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT id, kind, name, payload_json, file_path, created_at, updated_at "
                    "FROM office_docs WHERE user_id = ? AND kind = ? "
                    "ORDER BY updated_at DESC, created_at DESC, id",
                    (user_id, kind),
                ).fetchall()
        out = []
        for row in rows:
            payload = self._payload_from_row(row)
            out.append({
                "id": row["id"],
                "kind": row["kind"],
                "name": row["name"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
                "size": _payload_bytes(payload),
                "file_path": row["file_path"],
                "linked": row["file_path"] is not None,
            })
        return out

    def create_doc(self, user_id: str, kind: str, name: str, payload: dict | None = None) -> dict:
        self._validate_kind(kind)
        cleaned = _clean_name(name)
        if payload is None:
            payload = default_word_payload()
        payload_json = self._validate_payload(payload)
        stamp = self._stamp()
        doc_id = common.new_id()
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                count = conn.execute(
                    "SELECT COUNT(*) AS n FROM office_docs WHERE user_id = ?", (user_id,)
                ).fetchone()["n"]
                if int(count) >= self.max_docs_per_user:
                    raise OfficeError(409, "document_limit", f"max={self.max_docs_per_user}")
                conn.execute(
                    "INSERT INTO office_docs (id, user_id, kind, name, payload_json, file_id, "
                    "file_path, base_version_id, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)",
                    (doc_id, user_id, kind, cleaned, payload_json, stamp, stamp),
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            row = self._require_row(conn, user_id, doc_id)
            doc = self._document_from_row(row)
        return {"document": doc}

    def get_doc(self, user_id: str, doc_id: str) -> dict:
        with self._db() as conn:
            row = self._require_row(conn, user_id, doc_id)
            return {"document": self._document_from_row(row)}

    def _write_doc_fields(self, conn, user_id: str, doc_id: str, *, name=None, payload=None,
                          file_id=None, file_path=None, base_version_id=None) -> dict:
        updates = []
        params = []
        if name is not None:
            updates.append("name = ?")
            params.append(name)
        if payload is not None:
            updates.append("payload_json = ?")
            params.append(payload)
        if file_id is not None:
            updates.append("file_id = ?")
            params.append(file_id)
        if file_path is not None:
            updates.append("file_path = ?")
            params.append(file_path)
        if base_version_id is not None:
            updates.append("base_version_id = ?")
            params.append(base_version_id)
        updates.append("updated_at = ?")
        params.append(self._stamp())
        params.extend([doc_id, user_id])
        conn.execute(
            f"UPDATE office_docs SET {', '.join(updates)} WHERE id = ? AND user_id = ?",
            params,
        )
        row = self._require_row(conn, user_id, doc_id)
        return self._document_from_row(row)

    def update_doc(self, user_id: str, doc_id: str, *, name: str | None = None,
                   payload: dict | None = None) -> dict:
        with self._db() as conn:
            row = self._require_row(conn, user_id, doc_id)
            cleaned = _clean_name(name, row["name"]) if name is not None else None
            payload_json = self._validate_payload(payload) if payload is not None else None
            conn.execute("BEGIN IMMEDIATE")
            try:
                doc = self._write_doc_fields(
                    conn, user_id, doc_id, name=cleaned, payload=payload_json
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise

        # If this document is linked to a personal file, export and save a new
        # version. The payload update above is already committed even when the
        # export fails (per spec). Resolve the link by file_id first so moves and
        # renames keep working; a trashed/deleted file unlocks the document.
        if payload is not None and (doc.get("file_path") or doc.get("file_id")):
            meta = self._lookup_file_by_id(user_id, doc.get("file_id"))
            if meta is not None:
                if meta.get("deleted_at"):
                    doc = self._unlink_doc(user_id, doc_id)
                    return {"document": doc}
                live_path = meta.get("path")
                if isinstance(live_path, str) and live_path:
                    file_path = live_path
                else:
                    file_path = doc.get("file_path")
                existing = meta
            else:
                # Not linked by a resolvable file_id: keep legacy path behavior.
                file_path = doc.get("file_path")
                existing = self._file_meta(user_id, file_path) if file_path else None
            if not file_path:
                return {"document": doc}
            data = self._export_payload(payload)
            base_version_id = doc.get("base_version_id")
            if base_version_id is None and existing is not None:
                base_version_id = existing.get("current_version_id")
            result = self._store_call(
                self.store.upload_simple,
                user_id,
                file_path,
                data,
                device_id="web",
                source="editor",
                base_version_id=base_version_id,
            )
            if not isinstance(result, dict):
                raise OfficeError(502, "store_failed", "upload returned no result")
            status = result.get("status")
            if status == "conflict":
                conflict_path = result.get("conflict_path")
                if not conflict_path:
                    raise OfficeError(502, "store_failed", "conflict without conflict_path")
                new_file = result.get("file") or {}
                new_version = result.get("version") or {}
                new_file_id = new_file.get("id") or new_version.get("file_id")
                new_base = new_version.get("id") or new_file.get("current_version_id")
                with self._db() as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    try:
                        doc = self._write_doc_fields(
                            conn, user_id, doc_id,
                            file_id=new_file_id, file_path=conflict_path,
                            base_version_id=new_base,
                        )
                        conn.execute("COMMIT")
                    except BaseException:
                        conn.execute("ROLLBACK")
                        raise
                doc = dict(doc)
                doc["conflict_path"] = conflict_path
                return {"document": doc, "conflict_path": conflict_path}
            new_file = result.get("file") or {}
            new_version = result.get("version") or {}
            new_file_id = new_file.get("id") or doc.get("file_id")
            new_base = new_version.get("id") or new_file.get("current_version_id") or base_version_id
            with self._db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    doc = self._write_doc_fields(
                        conn, user_id, doc_id,
                        file_id=new_file_id, file_path=file_path,
                        base_version_id=new_base,
                    )
                    conn.execute("COMMIT")
                except BaseException:
                    conn.execute("ROLLBACK")
                    raise
        return {"document": doc}

    def delete_doc(self, user_id: str, doc_id: str) -> None:
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = self._fetch_row(conn, user_id, doc_id)
                if row is None:
                    raise OfficeError(404, "not_found", "document not found")
                conn.execute(
                    "DELETE FROM office_docs WHERE id = ? AND user_id = ?", (doc_id, user_id)
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise

    def duplicate_doc(self, user_id: str, doc_id: str) -> dict:
        with self._db() as conn:
            row = self._require_row(conn, user_id, doc_id)
            payload = self._payload_from_row(row)
            name = _clean_name(f"{row['name']} 副本")
            payload_json = self._validate_payload(payload)
            stamp = self._stamp()
            new_doc_id = common.new_id()
            conn.execute("BEGIN IMMEDIATE")
            try:
                count = conn.execute(
                    "SELECT COUNT(*) AS n FROM office_docs WHERE user_id = ?", (user_id,)
                ).fetchone()["n"]
                if int(count) >= self.max_docs_per_user:
                    raise OfficeError(409, "document_limit", f"max={self.max_docs_per_user}")
                kind = row["kind"]
                conn.execute(
                    "INSERT INTO office_docs (id, user_id, kind, name, payload_json, file_id, "
                    "file_path, base_version_id, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)",
                    (new_doc_id, user_id, kind, name, payload_json, stamp, stamp),
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            new_row = self._require_row(conn, user_id, new_doc_id)
            return {"document": self._document_from_row(new_row)}

    # ------------------------------------------------------- file <-> docx
    def export_docx(self, user_id: str, doc_id: str) -> bytes:
        with self._db() as conn:
            row = self._require_row(conn, user_id, doc_id)
            payload = self._payload_from_row(row)
        return self._export_payload(payload)

    def import_docx_file(self, user_id: str, filename: str, data: bytes) -> dict:
        payload = self._import_bytes(data)
        raw_name = str(filename or "")
        base = raw_name.replace("\\", "/").rsplit("/", 1)[-1]
        stem = base.rsplit(".", 1)[0] if "." in base and not base.startswith(".") else base
        name = _clean_name(stem)
        return self.create_doc(user_id, "word", name, payload)

    def convert_doc_to_docx(self, data: bytes, filename: str = "input.doc") -> bytes:
        if not isinstance(data, (bytes, bytearray)) or not data:
            raise OfficeError(400, "invalid_doc", "empty or invalid .doc data")
        if len(data) > int(getattr(self.formats, "MAX_FILE_BYTES", 50 * 1024 * 1024)):
            raise OfficeError(413, "file_too_large", "doc too large")
        base = str(filename or "input.doc").replace("\\", "/").rsplit("/", 1)[-1].strip() or "input.doc"
        if not base.lower().endswith(".doc"):
            base = (base.rsplit(".", 1)[0] if "." in base else base) + ".doc"
        try:
            with tempfile.TemporaryDirectory(prefix="opendocs-doc-convert-") as td:
                work = pathlib.Path(td)
                src = work / base
                src.write_bytes(bytes(data))
                try:
                    out = self.formats._soffice_convert(src, work, "docx:MS Word 2007 XML")
                except self.formats.FormatError as exc:
                    raise self._map_format_error(exc) from exc
                blob = pathlib.Path(out).read_bytes()
                if not blob.startswith(b"PK"):
                    raise OfficeError(503, "conversion_failed", "converted output is not docx")
                return blob
        except OfficeError:
            raise
        except subprocess.SubprocessError as exc:
            raise OfficeError(503, "conversion_failed", str(exc)) from exc
        except OSError as exc:
            raise OfficeError(503, "conversion_failed", str(exc)) from exc

    def _create_linked_doc(self, user_id: str, *, name: str, payload: dict, file_id: str,
                           file_path: str, base_version_id: str | None) -> dict:
        self._validate_kind("word")
        cleaned = _clean_name(name)
        payload_json = self._validate_payload(payload)
        stamp = self._stamp()
        doc_id = common.new_id()
        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                count = conn.execute(
                    "SELECT COUNT(*) AS n FROM office_docs WHERE user_id = ?", (user_id,)
                ).fetchone()["n"]
                if int(count) >= self.max_docs_per_user:
                    raise OfficeError(409, "document_limit", f"max={self.max_docs_per_user}")
                conn.execute(
                    "INSERT INTO office_docs (id, user_id, kind, name, payload_json, file_id, "
                    "file_path, base_version_id, created_at, updated_at) "
                    "VALUES (?, ?, 'word', ?, ?, ?, ?, ?, ?, ?)",
                    (doc_id, user_id, cleaned, payload_json, file_id, file_path,
                     base_version_id, stamp, stamp),
                )
                conn.execute("COMMIT")
            except BaseException:
                conn.execute("ROLLBACK")
                raise
        return {
            "doc_id": doc_id,
            "kind": "word",
            "file_path": file_path,
            "converted": False,
            "office_url": f"/office/#/word/{doc_id}",
        }

    def open_file_for_edit(self, user_id: str, path: str, *, device_id: str = "web") -> dict:
        try:
            rel = common.safe_rel_path(path)
        except common.PathError as exc:
            raise OfficeError(400, "bad_path", str(exc)) from exc
        if not rel:
            raise OfficeError(400, "bad_path", "path required")
        lower = rel.lower()
        if not lower.endswith(SUPPORTED_OPEN_EXT):
            raise OfficeError(400, "unsupported_format", "only .docx and .doc are supported")
        meta = self._file_meta(user_id, rel)
        if meta is None:
            raise OfficeError(404, "not_found", "file not found")
        data = self._store_call(self.store.read_content, user_id, rel)
        if not isinstance(data, (bytes, bytearray)):
            raise OfficeError(502, "store_failed", "invalid file content")
        data = bytes(data)

        if lower.endswith(".docx"):
            payload = self._import_bytes(data)
            file_id = meta.get("id") or ""
            base_version_id = meta.get("current_version_id")
            return self._create_linked_doc(
                user_id,
                name=rel.rsplit("/", 1)[-1],
                payload=payload,
                file_id=file_id,
                file_path=rel,
                base_version_id=base_version_id,
            )

        # .doc: convert to .docx, keep original .doc untouched, never overwrite.
        docx_bytes = self.convert_doc_to_docx(data, filename=rel.rsplit("/", 1)[-1])
        payload = self._import_bytes(docx_bytes)
        parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
        base_name = rel.rsplit("/", 1)[-1]
        stem = base_name[:-4] if base_name.lower().endswith(".doc") else base_name
        candidates = [f"{stem}.docx", f"{stem}-converted.docx"]
        n = 2
        while True:
            target_name = None
            for cand in candidates:
                target = f"{parent}/{cand}" if parent else cand
                if self._file_meta(user_id, target) is None:
                    target_name = target
                    break
            if target_name is not None:
                break
            candidates = [f"{stem}-converted-{n}.docx"]
            n += 1
        result = self._store_call(
            self.store.upload_simple,
            user_id,
            target_name,
            docx_bytes,
            device_id=device_id,
            source="conversion",
            base_version_id=None,
        )
        if not isinstance(result, dict):
            raise OfficeError(502, "store_failed", "upload returned no result")
        new_file = result.get("file") or {}
        new_version = result.get("version") or {}
        actual_path = result.get("conflict_path") if result.get("status") == "conflict" else target_name
        actual_path = actual_path or target_name
        resp = self._create_linked_doc(
            user_id,
            name=actual_path.rsplit("/", 1)[-1],
            payload=payload,
            file_id=str(new_file.get("id") or ""),
            file_path=actual_path,
            base_version_id=new_version.get("id") or new_file.get("current_version_id"),
        )
        resp["converted"] = True
        return resp

    def create_blank_docx(self, user_id: str, path: str, *, device_id: str = "web") -> dict:
        try:
            rel = common.safe_rel_path(path)
        except common.PathError as exc:
            raise OfficeError(400, "bad_path", str(exc)) from exc
        if not rel:
            raise OfficeError(400, "bad_path", "path required")
        if not rel.lower().endswith(".docx"):
            raise OfficeError(400, "unsupported_format", "path must end with .docx")
        if self._file_meta(user_id, rel) is not None:
            raise OfficeError(409, "path_exists", "file already exists")
        payload = default_word_payload()
        data = self._export_payload(payload)
        result = self._store_call(
            self.store.upload_simple,
            user_id,
            rel,
            data,
            device_id=device_id,
            source="editor",
            base_version_id=None,
        )
        if not isinstance(result, dict):
            raise OfficeError(502, "store_failed", "upload returned no result")
        new_file = result.get("file") or {}
        new_version = result.get("version") or {}
        actual_path = result.get("conflict_path") if result.get("status") == "conflict" else rel
        actual_path = actual_path or rel
        resp = self._create_linked_doc(
            user_id,
            name=actual_path.rsplit("/", 1)[-1],
            payload=payload,
            file_id=str(new_file.get("id") or ""),
            file_path=actual_path,
            base_version_id=new_version.get("id") or new_file.get("current_version_id"),
        )
        resp["converted"] = False
        return resp
