"""Tests for opendocs.office_bridge (seat D)."""
from __future__ import annotations

import json
import os
import shutil
import pathlib
import tempfile
import unittest
from unittest import mock

from opendocs import common
from opendocs.office_bridge import OfficeError, OfficeService, default_word_payload

VENDOR_DIR = pathlib.Path(__file__).resolve().parents[1] / "vendor" / "office2019"
SOFFICE_REAL = os.environ.get("OPEN_DOCS_SOFFICE") or shutil.which("soffice")
FAKE_DOCX = b"PK-fake-docx"


class FakeStoreError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code


class FakeStore:
    """Minimal in-memory FileStore compatible with the subset OfficeService uses."""

    def __init__(self):
        self.files = {}
        self.contents = {}
        self.versions = {}
        self._seq = 0
        self.calls = []

    def _new_version(self, user_id, file_id, data, *, source="web", device_id=""):
        self._seq += 1
        stamp = common.now_iso()
        sha = common.sha256_hex(data)
        ver = {
            "id": common.new_id(),
            "user_id": user_id,
            "file_id": file_id,
            "seq": self._seq,
            "sha256": sha,
            "size": len(data),
            "source": source,
            "device_id": device_id,
            "created_at": stamp,
            "current": True,
        }
        self.versions[ver["id"]] = ver
        return ver

    def put_file(self, user_id, path, data, *, source="web", device_id=""):
        file_id = common.new_id()
        ver = self._new_version(user_id, file_id, data, source=source, device_id=device_id)
        f = {
            "id": file_id,
            "user_id": user_id,
            "path": path,
            "kind": "file",
            "size": len(data),
            "sha256": ver["sha256"],
            "current_version_id": ver["id"],
            "deleted_at": None,
            "trash_batch": None,
            "created_at": ver["created_at"],
            "updated_at": ver["created_at"],
        }
        self.files[(user_id, path)] = f
        self.contents[(user_id, path)] = bytes(data)
        return f, ver

    def get_file_by_path(self, user_id, path, *, include_deleted=False):
        f = self.files.get((user_id, path))
        if f is None:
            return None
        if f.get("deleted_at") and not include_deleted:
            return None
        return dict(f)

    def get_file_by_id(self, user_id, file_id, *, include_deleted=False):
        for (uid, _path), f in self.files.items():
            if uid != user_id or f.get("id") != file_id:
                continue
            if f.get("deleted_at") and not include_deleted:
                return None
            return dict(f)
        return None

    def move_file(self, user_id, from_path, to_path):
        f = self.files.pop((user_id, from_path))
        data = self.contents.pop((user_id, from_path))
        f["path"] = to_path
        f["updated_at"] = common.now_iso()
        self.files[(user_id, to_path)] = f
        self.contents[(user_id, to_path)] = data
        return dict(f)

    def delete_file(self, user_id, path):
        f = self.files[(user_id, path)]
        f["deleted_at"] = common.now_iso()
        f["trash_batch"] = common.new_id()
        return dict(f)

    def read_content(self, user_id, path, *, version_id=None, start=0, end=None):
        if (user_id, path) not in self.files:
            raise FakeStoreError(404, "not_found", path)
        data = self.contents[(user_id, path)]
        return data[start:end]

    def upload_simple(self, user_id, path, data, *, device_id="", source="web",
                      base_version_id=None):
        self.calls.append({
            "user_id": user_id, "path": path, "data": bytes(data),
            "device_id": device_id, "source": source,
            "base_version_id": base_version_id,
        })
        existing = self.files.get((user_id, path))
        sha = common.sha256_hex(data)
        if existing is None:
            f, ver = self.put_file(user_id, path, data, source=source, device_id=device_id)
            return {"status": "committed", "file": dict(f), "version": dict(ver)}
        if base_version_id == existing["current_version_id"]:
            if existing["sha256"] == sha:
                ver = self.versions[existing["current_version_id"]]
                return {"status": "unchanged", "file": dict(existing), "version": dict(ver)}
            ver = self._new_version(user_id, existing["id"], data, source=source, device_id=device_id)
            existing.update({
                "sha256": ver["sha256"], "size": ver["size"],
                "current_version_id": ver["id"], "updated_at": ver["created_at"],
            })
            self.contents[(user_id, path)] = bytes(data)
            return {"status": "committed", "file": dict(existing), "version": dict(ver)}
        if existing["sha256"] == sha:
            ver = self.versions[existing["current_version_id"]]
            return {"status": "unchanged", "file": dict(existing), "version": dict(ver)}
        # Conflict: create a conflict copy next to the original.
        base = path.rsplit("/", 1)[-1]
        parent = path.rsplit("/", 1)[0] if "/" in path else ""
        if "." in base and not base.startswith("."):
            stem, ext = base.rsplit(".", 1)
            ext = "." + ext
        else:
            stem, ext = base, ""
        stamp = common.now_iso().replace("-", "").replace(":", "").replace("T", "-").rstrip("Z")
        cand = f"{stem} (conflict web {stamp}){ext}"
        n = 2
        while (user_id, (f"{parent}/{cand}" if parent else cand)) in self.files:
            cand = f"{stem} (conflict web {stamp}-{n}){ext}"
            n += 1
        conflict_path = f"{parent}/{cand}" if parent else cand
        cf, cver = self.put_file(user_id, conflict_path, data, source=source, device_id=device_id)
        return {
            "status": "conflict",
            "conflict_path": conflict_path,
            "file": dict(cf),
            "version": dict(cver),
            "current_version_id": existing["current_version_id"],
        }

    def external_modify(self, user_id, path, data):
        f = self.files[(user_id, path)]
        ver = self._new_version(user_id, f["id"], data, source="sync", device_id="other")
        f.update({
            "sha256": ver["sha256"], "size": ver["size"],
            "current_version_id": ver["id"], "updated_at": ver["created_at"],
        })
        self.contents[(user_id, path)] = bytes(data)
        return f, ver


def fake_import_docx(data: bytes) -> dict:
    if not data.startswith(b"PK"):
        raise ValueError("not a zip")
    return {
        "schema": 1,
        "pages": [{"body": "<p>imported</p>", "header": "", "footer": ""}],
        "page": {"size": "letter", "orientation": "portrait",
                 "margins": {"top": 1, "bottom": 1, "left": 1, "right": 1},
                 "header": "", "footer": "", "pageNumbers": True},
        "view": "page",
        "zoom": 100,
        "settings": {"ruler": True, "grid": False, "spellcheck": True},
        "template": "imported",
    }


def fake_export_docx(payload: dict) -> bytes:
    return b"PK" + json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")


class OfficeServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db_path = os.path.join(self.tmp.name, "opendocs.sqlite3")
        self.store = FakeStore()
        self.svc = OfficeService(
            self.db_path, self.store, str(VENDOR_DIR),
            soffice="/nonexistent/soffice-for-tests",
        )
        self.patch_import = mock.patch.object(
            self.svc.formats, "import_docx", side_effect=fake_import_docx
        )
        self.patch_export = mock.patch.object(
            self.svc.formats, "export_docx", side_effect=fake_export_docx
        )

    # ----------------------------------------------------------- CRUD tests
    def test_create_get_list_update_delete_duplicate(self):
        created = self.svc.create_doc("u1", "word", "我的文档.docx", {"pages": []})
        doc = created["document"]
        self.assertEqual(len(doc["id"]), 32)
        self.assertEqual(doc["kind"], "word")
        self.assertEqual(doc["name"], "我的文档.docx")
        self.assertEqual(doc["payload"], {"pages": []})
        self.assertFalse(doc["linked"])
        self.assertIsNone(doc["file_path"])
        doc_id = doc["id"]

        got = self.svc.get_doc("u1", doc_id)["document"]
        self.assertEqual(got["id"], doc_id)
        self.assertEqual(got["payload"], {"pages": []})

        listed = self.svc.list_docs("u1")
        self.assertEqual(len(listed), 1)
        meta = listed[0]
        self.assertEqual(
            set(meta),
            {"id", "kind", "name", "created_at", "updated_at", "size", "file_path", "linked"},
        )
        self.assertEqual(meta["linked"], False)
        self.assertGreater(meta["size"], 0)
        self.assertEqual(self.svc.list_docs("u1", "word")[0]["id"], doc_id)

        updated = self.svc.update_doc("u1", doc_id, name="新名字", payload={"pages": [{"body": "hi"}]})
        self.assertEqual(updated["document"]["name"], "新名字")
        self.assertEqual(updated["document"]["payload"]["pages"][0]["body"], "hi")

        dup = self.svc.duplicate_doc("u1", doc_id)["document"]
        self.assertNotEqual(dup["id"], doc_id)
        self.assertTrue(dup["name"].endswith("副本"))
        self.assertEqual(dup["payload"], updated["document"]["payload"])
        self.assertFalse(dup["linked"])
        self.assertEqual(len(self.svc.list_docs("u1")), 2)

        self.svc.delete_doc("u1", doc_id)
        self.assertEqual(len(self.svc.list_docs("u1")), 1)
        with self.assertRaises(OfficeError) as cm:
            self.svc.get_doc("u1", doc_id)
        self.assertEqual((cm.exception.status, cm.exception.code), (404, "not_found"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.delete_doc("u1", doc_id)
        self.assertEqual(cm.exception.status, 404)

    def test_default_payload_and_validation(self):
        doc = self.svc.create_doc("u1", "word", "  x:y*z?  ")["document"]
        self.assertEqual(doc["name"], "xyz")
        self.assertEqual(doc["payload"]["schema"], 1)
        self.assertEqual(doc["payload"]["pages"][0]["body"], "")
        self.assertEqual(doc["payload"]["page"]["size"], "letter")
        self.assertEqual(doc["payload"]["template"], "blank")
        self.assertEqual(default_word_payload()["settings"]["ruler"], True)

        with self.assertRaises(OfficeError) as cm:
            self.svc.create_doc("u1", "excel", "x")
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "bad_kind"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.create_doc("u1", "word", "x", payload=["no"])
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "payload_not_object"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.update_doc("u1", doc["id"], payload={"bad": object()})
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "payload_not_serializable"))

        limited = OfficeService(
            self.db_path, self.store, str(VENDOR_DIR),
            max_payload_bytes=64, max_docs_per_user=1,
            soffice="/nonexistent/soffice-for-tests",
        )
        with self.assertRaises(OfficeError) as cm:
            limited.create_doc("u2", "word", "big", {"x": "a" * 200})
        self.assertEqual((cm.exception.status, cm.exception.code), (413, "payload_too_large"))
        limited.create_doc("u3", "word", "one", {})
        with self.assertRaises(OfficeError) as cm:
            limited.create_doc("u3", "word", "two", {})
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "document_limit"))

    def test_user_isolation(self):
        doc = self.svc.create_doc("u1", "word", "a")["document"]
        self.assertEqual(self.svc.list_docs("u2"), [])
        with self.assertRaises(OfficeError) as cm:
            self.svc.get_doc("u2", doc["id"])
        self.assertEqual(cm.exception.status, 404)
        with self.assertRaises(OfficeError) as cm:
            self.svc.update_doc("u2", doc["id"], payload={})
        self.assertEqual(cm.exception.status, 404)
        with self.assertRaises(OfficeError) as cm:
            self.svc.delete_doc("u2", doc["id"])
        self.assertEqual(cm.exception.status, 404)
        self.assertEqual(len(self.svc.list_docs("u1")), 1)

    # ------------------------------------------------------ linked docx
    def test_open_docx_and_update_linked_creates_version(self):
        self.store.put_file("u1", "docs/report.docx", FAKE_DOCX)
        old_file = self.store.get_file_by_path("u1", "docs/report.docx")
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/report.docx")
        self.assertEqual(opened["kind"], "word")
        self.assertEqual(opened["file_path"], "docs/report.docx")
        self.assertFalse(opened["converted"])
        self.assertEqual(opened["office_url"], f"/office/#/word/{opened['doc_id']}")
        doc = self.svc.get_doc("u1", opened["doc_id"])["document"]
        self.assertTrue(doc["linked"])
        self.assertEqual(doc["file_path"], "docs/report.docx")
        self.assertEqual(doc["file_id"], old_file["id"])
        self.assertEqual(doc["base_version_id"], old_file["current_version_id"])
        self.assertEqual(doc["name"], "report.docx")

        with self.patch_export:
            updated = self.svc.update_doc("u1", opened["doc_id"], payload={"pages": [{"body": "new"}]})
        new_doc = updated["document"]
        self.assertNotIn("conflict_path", updated)
        self.assertEqual(new_doc["file_path"], "docs/report.docx")
        self.assertNotEqual(new_doc["base_version_id"], old_file["current_version_id"])
        self.assertEqual(new_doc["file_id"], old_file["id"])
        call = self.store.calls[-1]
        self.assertEqual(call["source"], "editor")
        self.assertEqual(call["device_id"], "web")
        self.assertEqual(call["base_version_id"], old_file["current_version_id"])
        self.assertEqual(call["path"], "docs/report.docx")
        current = self.store.get_file_by_path("u1", "docs/report.docx")
        self.assertEqual(current["current_version_id"], new_doc["base_version_id"])
        self.assertNotEqual(current["sha256"], old_file["sha256"])
        self.assertEqual(preview_bytes(self.store, "u1", "docs/report.docx"), fake_export_docx({"pages": [{"body": "new"}]}))

    def test_linked_update_unchanged_does_not_create_new_version(self):
        self.store.put_file("u1", "a.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "a.docx")
        payload = {"pages": [{"body": "v1"}]}
        with self.patch_export:
            first = self.svc.update_doc("u1", opened["doc_id"], payload=payload)
            saved = self.store.get_file_by_path("u1", "a.docx")
            res = self.svc.update_doc("u1", opened["doc_id"], payload=payload)
        self.assertNotIn("conflict_path", res)
        self.assertNotIn("conflict_path", first)
        current = self.store.get_file_by_path("u1", "a.docx")
        self.assertEqual(current["current_version_id"], saved["current_version_id"])
        self.assertEqual(len([v for v in self.store.versions.values() if v["file_id"] == current["id"]]), 2)
        self.assertEqual(res["document"]["base_version_id"], saved["current_version_id"])

    def test_linked_update_conflict_creates_conflict_copy(self):
        self.store.put_file("u1", "docs/report.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/report.docx")
        doc_id = opened["doc_id"]
        old_file = self.store.get_file_by_path("u1", "docs/report.docx")
        self.store.external_modify("u1", "docs/report.docx", b"PK-external-change")
        ext_file = self.store.get_file_by_path("u1", "docs/report.docx")

        with self.patch_export:
            res = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "mine"}]})
        self.assertIn("conflict_path", res)
        conflict_path = res["conflict_path"]
        self.assertEqual(res["document"]["conflict_path"], conflict_path)
        self.assertEqual(res["document"]["file_path"], conflict_path)
        self.assertTrue(conflict_path.startswith("docs/report (conflict"))
        self.assertTrue(conflict_path.endswith(".docx"))
        # Original path keeps external content; conflict copy holds our edited bytes.
        self.assertEqual(preview_bytes(self.store, "u1", "docs/report.docx"), b"PK-external-change")
        self.assertEqual(
            preview_bytes(self.store, "u1", conflict_path),
            fake_export_docx({"pages": [{"body": "mine"}]}),
        )
        conflict_file = self.store.get_file_by_path("u1", conflict_path)
        self.assertNotEqual(conflict_file["id"], ext_file["id"])
        stored = self.svc.get_doc("u1", doc_id)["document"]
        self.assertEqual(stored["file_path"], conflict_path)
        self.assertEqual(stored["file_id"], conflict_file["id"])
        self.assertEqual(stored["base_version_id"], conflict_file["current_version_id"])
        # Next edit targets the conflict copy (now linked there).
        with self.patch_export:
            res2 = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "mine2"}]})
        self.assertNotIn("conflict_path", res2)
        self.assertEqual(res2["document"]["file_path"], conflict_path)

    def test_linked_update_follows_moved_file(self):
        self.store.put_file("u1", "docs/a.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/a.docx")
        doc_id = opened["doc_id"]
        file_id = self.store.get_file_by_path("u1", "docs/a.docx")["id"]
        self.store.move_file("u1", "docs/a.docx", "archive/renamed.docx")
        with self.patch_export:
            res = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "moved"}]})
        doc = res["document"]
        self.assertNotIn("conflict_path", res)
        self.assertEqual(doc["file_path"], "archive/renamed.docx")
        self.assertEqual(doc["file_id"], file_id)
        self.assertEqual(self.store.calls[-1]["path"], "archive/renamed.docx")
        self.assertIsNone(self.store.get_file_by_path("u1", "docs/a.docx"))
        new_file = self.store.get_file_by_path("u1", "archive/renamed.docx")
        self.assertEqual(new_file["id"], file_id)
        self.assertEqual(new_file["current_version_id"], doc["base_version_id"])
        self.assertEqual(
            preview_bytes(self.store, "u1", "archive/renamed.docx"),
            fake_export_docx({"pages": [{"body": "moved"}]}),
        )
        listed = self.svc.list_docs("u1")[0]
        self.assertEqual(listed["file_path"], "archive/renamed.docx")
        self.assertTrue(listed["linked"])

    def test_linked_update_deleted_file_unlinks_without_writing(self):
        self.store.put_file("u1", "docs/a.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/a.docx")
        doc_id = opened["doc_id"]
        self.store.delete_file("u1", "docs/a.docx")
        calls_before = len(self.store.calls)
        with mock.patch.object(self.svc.formats, "export_docx") as exp:
            res = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "orphan"}]})
            self.assertFalse(exp.called)
        doc = res["document"]
        self.assertNotIn("conflict_path", res)
        self.assertEqual(doc["payload"]["pages"][0]["body"], "orphan")
        self.assertIsNone(doc["file_id"])
        self.assertIsNone(doc["file_path"])
        self.assertIsNone(doc["base_version_id"])
        self.assertFalse(doc["linked"])
        self.assertEqual(len(self.store.calls), calls_before)
        stored = self.svc.get_doc("u1", doc_id)["document"]
        self.assertEqual(stored["payload"]["pages"][0]["body"], "orphan")
        self.assertFalse(stored["linked"])
        # Further edits stay unlinked and never touch store/export.
        with mock.patch.object(self.svc.formats, "export_docx") as exp2:
            res2 = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "orphan2"}]})
            self.assertFalse(exp2.called)
        self.assertFalse(res2["document"]["linked"])
        self.assertEqual(len(self.store.calls), calls_before)

    def test_linked_update_missing_file_id_falls_back_to_path(self):
        self.store.put_file("u1", "docs/a.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/a.docx")
        doc_id = opened["doc_id"]
        actual_file_id = self.store.get_file_by_path("u1", "docs/a.docx")["id"]
        conn = common.connect_db(self.db_path)
        try:
            conn.execute("UPDATE office_docs SET file_id = ? WHERE id = ?", ("missing-id", doc_id))
        finally:
            conn.close()
        with self.patch_export:
            res = self.svc.update_doc("u1", doc_id, payload={"pages": [{"body": "by-path"}]})
        self.assertNotIn("conflict_path", res)
        self.assertEqual(self.store.calls[-1]["path"], "docs/a.docx")
        self.assertEqual(res["document"]["file_path"], "docs/a.docx")
        self.assertEqual(res["document"]["file_id"], actual_file_id)

    def test_linked_export_failure_still_saves_payload(self):
        self.store.put_file("u1", "a.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "a.docx")
        before = self.store.get_file_by_path("u1", "a.docx")

        def boom(_payload):
            raise self.svc.formats.FormatError("soffice_missing", "soffice not found")

        with mock.patch.object(self.svc.formats, "export_docx", side_effect=boom):
            with self.assertRaises(OfficeError) as cm:
                self.svc.update_doc("u1", opened["doc_id"], payload={"pages": [{"body": "saved"}]})
        self.assertEqual((cm.exception.status, cm.exception.code), (503, "conversion_unavailable"))
        doc = self.svc.get_doc("u1", opened["doc_id"])["document"]
        self.assertEqual(doc["payload"]["pages"][0]["body"], "saved")
        after = self.store.get_file_by_path("u1", "a.docx")
        self.assertEqual(after["current_version_id"], before["current_version_id"])
        self.assertEqual(len(self.store.calls), 0)

    def test_payload_structure_validation_and_export_error_mapping(self):
        invalid_payloads = [
            {"pages": "not-list"},
            {"pages": {"body": "x"}},
            {"pages": [1]},
            {"pages": [{"body": 123}]},
            {"page": "not-dict"},
            {"page": {"margins": "not-dict"}},
            {"page": {"margins": {"top": "1"}}},
            {"page": {"margins": {"top": True}}},
            {"page": {"margins": {"top": float("nan")}}},
        ]
        for idx, bad in enumerate(invalid_payloads):
            with self.subTest(idx=idx, bad=bad):
                with self.assertRaises(OfficeError) as cm:
                    self.svc.create_doc("u1", "word", f"bad{idx}", bad)
                self.assertEqual((cm.exception.status, cm.exception.code), (422, "invalid_payload"))

        valid = {
            "pages": [{"body": "<p>ok</p>", "header": "", "footer": ""}],
            "page": {"size": "letter", "margins": {"top": 1, "bottom": 0.5, "left": 1, "right": 1}},
        }
        doc = self.svc.create_doc("u1", "word", "valid", valid)["document"]
        self.assertEqual(doc["payload"]["pages"][0]["body"], "<p>ok</p>")
        with self.assertRaises(OfficeError) as cm:
            self.svc.update_doc("u1", doc["id"], payload={"page": {"margins": {"top": "x"}}})
        self.assertEqual((cm.exception.status, cm.exception.code), (422, "invalid_payload"))
        self.assertEqual(self.svc.get_doc("u1", doc["id"])["document"]["payload"], valid)

        for exc_cls in (AttributeError, ValueError, TypeError):
            with self.subTest(exc=exc_cls.__name__):
                with mock.patch.object(self.svc.formats, "export_docx", side_effect=exc_cls("boom")):
                    with self.assertRaises(OfficeError) as cm:
                        self.svc.export_docx("u1", doc["id"])
                self.assertEqual((cm.exception.status, cm.exception.code), (422, "invalid_payload"))

        # Linked update maps export TypeError to 422 after saving payload.
        self.store.put_file("u1", "x.docx", FAKE_DOCX)
        with self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "x.docx")
        with mock.patch.object(self.svc.formats, "export_docx", side_effect=TypeError("boom")):
            with self.assertRaises(OfficeError) as cm:
                self.svc.update_doc("u1", opened["doc_id"], payload={"pages": [{"body": "typed"}]})
        self.assertEqual((cm.exception.status, cm.exception.code), (422, "invalid_payload"))
        stored = self.svc.get_doc("u1", opened["doc_id"])["document"]
        self.assertEqual(stored["payload"]["pages"][0]["body"], "typed")

    # ------------------------------------------------------ open / convert
    def test_open_doc_conversion_mock_and_target_collision(self):
        self.store.put_file("u1", "docs/old.doc", b"fake-doc-binary")
        converted = []

        def fake_convert(src, out_dir, target, infilter=None):
            self.assertIn("docx", target)
            self.assertEqual(src.suffix, ".doc")
            out = out_dir / (src.stem + ".docx")
            out.write_bytes(FAKE_DOCX)
            converted.append(out.name)
            return out

        with mock.patch.object(self.svc.formats, "_soffice_convert", side_effect=fake_convert), self.patch_import:
            opened = self.svc.open_file_for_edit("u1", "docs/old.doc")
        self.assertTrue(opened["converted"])
        self.assertEqual(opened["file_path"], "docs/old.docx")
        self.assertEqual(opened["kind"], "word")
        self.assertIsNotNone(self.store.get_file_by_path("u1", "docs/old.docx"))
        self.assertIsNotNone(self.store.get_file_by_path("u1", "docs/old.doc"))
        self.assertEqual(preview_bytes(self.store, "u1", "docs/old.docx"), FAKE_DOCX)
        doc = self.svc.get_doc("u1", opened["doc_id"])["document"]
        self.assertEqual(doc["file_path"], "docs/old.docx")
        self.assertEqual(doc["base_version_id"], self.store.get_file_by_path("u1", "docs/old.docx")["current_version_id"])
        self.assertEqual(len(converted), 1)

        # Existing docs/old.docx -> use docs/old-converted.docx
        with mock.patch.object(self.svc.formats, "_soffice_convert", side_effect=fake_convert), self.patch_import:
            opened2 = self.svc.open_file_for_edit("u1", "docs/old.doc")
        self.assertTrue(opened2["converted"])
        self.assertEqual(opened2["file_path"], "docs/old-converted.docx")
        self.assertEqual(preview_bytes(self.store, "u1", "docs/old.docx"), FAKE_DOCX)
        self.assertEqual(self.store.get_file_by_path("u1", "docs/old.doc")["sha256"], common.sha256_hex(b"fake-doc-binary"))

    def test_open_errors_and_blank_docx(self):
        self.store.put_file("u1", "a.txt", b"hello")
        with self.assertRaises(OfficeError) as cm:
            self.svc.open_file_for_edit("u1", "a.txt")
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "unsupported_format"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.open_file_for_edit("u1", "../x.docx")
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "bad_path"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.open_file_for_edit("u1", "missing.docx")
        self.assertEqual((cm.exception.status, cm.exception.code), (404, "not_found"))

        with self.patch_export:
            opened = self.svc.create_blank_docx("u1", "docs/blank.docx")
        self.assertFalse(opened["converted"])
        self.assertEqual(opened["file_path"], "docs/blank.docx")
        self.assertEqual(opened["office_url"], f"/office/#/word/{opened['doc_id']}")
        self.assertIn(b"PK", preview_bytes(self.store, "u1", "docs/blank.docx"))
        self.assertEqual(self.store.calls[-1]["source"], "editor")
        doc = self.svc.get_doc("u1", opened["doc_id"])["document"]
        self.assertTrue(doc["linked"])
        self.assertEqual(doc["file_path"], "docs/blank.docx")
        self.assertEqual(doc["base_version_id"], self.store.get_file_by_path("u1", "docs/blank.docx")["current_version_id"])

        with self.patch_export:
            with self.assertRaises(OfficeError) as cm:
                self.svc.create_blank_docx("u1", "docs/blank.docx")
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "path_exists"))
        with self.patch_export:
            with self.assertRaises(OfficeError) as cm:
                self.svc.create_blank_docx("u1", "docs/blank.txt")
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "unsupported_format"))

    def test_export_import_docx_file(self):
        doc = self.svc.create_doc("u1", "word", "x", {"pages": [{"body": "export me"}]})["document"]
        with self.patch_export:
            blob = self.svc.export_docx("u1", doc["id"])
        self.assertTrue(blob.startswith(b"PK"))
        self.assertEqual(blob, fake_export_docx({"pages": [{"body": "export me"}]}))
        with self.assertRaises(OfficeError) as cm:
            self.svc.export_docx("u2", doc["id"])
        self.assertEqual(cm.exception.status, 404)

        with self.patch_import:
            imported = self.svc.import_docx_file("u1", "C:\\folder\\My Doc.docx", FAKE_DOCX)
        imp = imported["document"]
        self.assertEqual(imp["kind"], "word")
        self.assertEqual(imp["name"], "My Doc")
        self.assertFalse(imp["linked"])
        self.assertEqual(imp["payload"]["pages"][0]["body"], "<p>imported</p>")

        def bad_import(_data):
            raise self.svc.formats.FormatError("bad_docx", "not a zip")

        with mock.patch.object(self.svc.formats, "import_docx", side_effect=bad_import):
            with self.assertRaises(OfficeError) as cm:
                self.svc.import_docx_file("u1", "bad.docx", b"nope")
        self.assertEqual((cm.exception.status, cm.exception.code), (422, "bad_docx"))

    def test_convert_doc_to_docx_unavailable_and_mock(self):
        with self.assertRaises(OfficeError) as cm:
            self.svc.convert_doc_to_docx(b"docdata", "in.doc")
        self.assertEqual((cm.exception.status, cm.exception.code), (503, "conversion_unavailable"))
        with self.assertRaises(OfficeError) as cm:
            self.svc.convert_doc_to_docx(b"", "in.doc")
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "invalid_doc"))

        def fake_convert(src, out_dir, target, infilter=None):
            out = out_dir / (src.stem + ".docx")
            out.write_bytes(FAKE_DOCX)
            return out

        with mock.patch.object(self.svc.formats, "_soffice_convert", side_effect=fake_convert):
            out = self.svc.convert_doc_to_docx(b"docdata", "dir/in.doc")
        self.assertEqual(out, FAKE_DOCX)

    def test_vendor_web_uses_office_api_prefix(self):
        api_js = (VENDOR_DIR / "web" / "js" / "core" / "api.js").read_text(encoding="utf-8")
        self.assertIn("export const API_BASE = '/office-api';", api_js)
        for forbidden in ("'/api/documents", "'/api/import", "'/api/health", "'/api/config"):
            self.assertNotIn(forbidden, api_js)
        self.assertIn("API_BASE + '/documents", api_js)
        main_js = (VENDOR_DIR / "web" / "js" / "main.js").read_text(encoding="utf-8")
        self.assertIn("/office/sw.js", main_js)
        self.assertIn("/office-api/health", main_js)
        self.assertTrue((VENDOR_DIR / "web" / "js" / "apps" / "word.js").is_file())
        self.assertTrue((VENDOR_DIR / "office_formats.py").is_file())


def preview_bytes(store: FakeStore, user_id: str, path: str) -> bytes:
    return store.contents[(user_id, path)]


@unittest.skipUnless(SOFFICE_REAL and pathlib.Path(SOFFICE_REAL).is_file(),
                     "soffice not available on this host")
class OfficeRealSofficeTest(unittest.TestCase):
    def test_real_docx_roundtrip_and_doc_conversion(self):
        with tempfile.TemporaryDirectory() as td:
            db = os.path.join(td, "db.sqlite3")
            store = FakeStore()
            svc = OfficeService(db, store, str(VENDOR_DIR), soffice=SOFFICE_REAL)
            payload = default_word_payload()
            payload["pages"][0]["body"] = "<p>OpenDocs real soffice roundtrip</p>"
            doc = svc.create_doc("u1", "word", "real", payload)["document"]
            docx = svc.export_docx("u1", doc["id"])
            self.assertTrue(docx.startswith(b"PK"))
            self.assertTrue(docx.startswith(b"PK"))
            imported = svc.formats.import_docx(docx)
            self.assertTrue(imported.get("pages"))
            self.assertIn("OpenDocs", json.dumps(imported, ensure_ascii=False))

            work = pathlib.Path(td) / "work"
            work.mkdir()
            src = work / "in.docx"
            src.write_bytes(docx)
            doc_out = svc.formats._soffice_convert(src, work, "doc:MS Word 97")
            back = svc.convert_doc_to_docx(doc_out.read_bytes(), "in.doc")
            self.assertTrue(back.startswith(b"PK"))
            back_payload = svc.formats.import_docx(back)
            self.assertTrue(back_payload.get("pages"))


if __name__ == "__main__":
    unittest.main()
