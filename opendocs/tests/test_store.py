"""Tests for opendocs.store.FileStore (seat C)."""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import tempfile
import threading
import unittest
import zipfile

from opendocs import common
from opendocs.store import FileStore, StoreError

try:  # Seat B owns storage.py; fall back to a minimal equivalent if absent.
    from opendocs.storage import StorageBackend, StorageError
    _REAL_STORAGE = True
except ImportError:  # pragma: no cover - exercised while seats run in parallel
    _REAL_STORAGE = False

    class StorageError(Exception):
        def __init__(self, status: int, code: str, message: str = ""):
            super().__init__(message or code)
            self.status = int(status)
            self.code = str(code)
            self.message = str(message or "")

    class StorageBackend:
        """Minimal stdlib equivalent used only if opendocs/storage.py is absent."""

        def __init__(self, root, *, require_mount=False, expect_fstype=None, expect_source=None):
            self.root = os.path.realpath(root)
            os.makedirs(self.root, exist_ok=True)

        def _user_dir(self, user_id: str) -> str:
            if not isinstance(user_id, str) or not re.fullmatch(
                r"[A-Za-z0-9_]+|[a-f0-9]{16,64}", user_id
            ):
                raise StorageError(400, "invalid_user_id", "invalid user id")
            d = os.path.join(self.root, "users", user_id)
            os.makedirs(d, exist_ok=True)
            return d

        def _block_path(self, user_id: str, sha256: str) -> str:
            if not common.is_sha256_hex(sha256):
                raise StorageError(400, "invalid_sha256", "invalid sha256")
            return os.path.join(self._user_dir(user_id), "blocks", sha256[:2], sha256)

        def write_block(self, user_id: str, sha256: str, data: bytes) -> dict:
            path = self._block_path(user_id, sha256)
            if not isinstance(data, (bytes, bytearray)):
                raise StorageError(400, "invalid_data", "data must be bytes")
            data = bytes(data)
            if len(data) > 8 * 1024 * 1024:
                raise StorageError(413, "block_too_large", "block too large")
            if common.sha256_hex(data) != sha256:
                raise StorageError(400, "hash_mismatch", "block hash mismatch")
            if os.path.exists(path):
                return {"sha256": sha256, "size": len(data), "existed": True}
            common.atomic_write(path, data, mode=0o600)
            return {"sha256": sha256, "size": len(data), "existed": False}

        def read_block(self, user_id: str, sha256: str) -> bytes:
            path = self._block_path(user_id, sha256)
            if not os.path.exists(path):
                raise StorageError(404, "block_not_found", "block not found")
            with open(path, "rb") as f:
                return f.read()

        def block_size(self, user_id: str, sha256: str):
            path = self._block_path(user_id, sha256)
            return os.path.getsize(path) if os.path.exists(path) else None

        def block_exists(self, user_id: str, sha256: str) -> bool:
            return os.path.exists(self._block_path(user_id, sha256))

        def delete_block(self, user_id: str, sha256: str) -> bool:
            path = self._block_path(user_id, sha256)
            try:
                os.unlink(path)
                return True
            except FileNotFoundError:
                return False

        def blocks_used(self, user_id: str) -> tuple[int, int]:
            base = os.path.join(self._user_dir(user_id), "blocks")
            count = total = 0
            if os.path.isdir(base):
                for dirpath, _dirs, files in os.walk(base):
                    for name in files:
                        p = os.path.join(dirpath, name)
                        count += 1
                        total += os.path.getsize(p)
            return count, total

        def temp_dir(self, user_id: str, prefix: str = "tmp") -> str:
            base = os.path.join(self._user_dir(user_id), ".tmp")
            os.makedirs(base, exist_ok=True)
            os.chmod(base, 0o700)
            return tempfile.mkdtemp(prefix=prefix + "-", dir=base)

        def write_user_file(self, user_id: str, rel: str, data: bytes) -> str:
            rel = common.safe_rel_path(rel)
            if not rel:
                raise StorageError(400, "invalid_path", "path required")
            target = os.path.join(self._user_dir(user_id), "files", rel)
            common.assert_within(os.path.join(self.root, "users", user_id), target)
            common.atomic_write(target, data)
            return target

        def read_user_file(self, user_id: str, rel: str) -> bytes:
            rel = common.safe_rel_path(rel)
            target = os.path.join(self._user_dir(user_id), "files", rel)
            common.assert_within(os.path.join(self.root, "users", user_id), target)
            with open(target, "rb") as f:
                return f.read()


class Clock:
    def __init__(self, value="2026-01-02T03:04:05Z"):
        self.value = value

    def __call__(self):
        return self.value


class StoreTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="opendocs-store-test-")
        self.db_path = os.path.join(self.tmp, "opendocs.sqlite3")
        self.clock = Clock()
        storage_root = os.path.join(self.tmp, "storage")
        os.makedirs(storage_root, exist_ok=True)
        self.storage_root = storage_root
        self.backend = StorageBackend(storage_root, require_mount=False)
        self.store = FileStore(self.db_path, self.backend, now=self.clock)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def assertStoreError(self, status, code, fn, *args, **kwargs):
        with self.assertRaises(StoreError) as cm:
            fn(*args, **kwargs)
        self.assertEqual(cm.exception.status, status, str(cm.exception))
        if code is not None:
            self.assertEqual(cm.exception.code, code)
        return cm.exception

    def commit_raw(self, user, path, data, *, base_version_id=None, allow_conflict=True,
                   device_id="", source="sync"):
        sha = common.sha256_hex(data)
        blocks = []
        for chunk in common.chunk_bytes(data):
            bsha = common.sha256_hex(chunk)
            self.backend.write_block(user, bsha, chunk)
            blocks.append({"sha256": bsha, "size": len(chunk)})
        return self.store.create_file_version(
            user, path, blocks=blocks, size=len(data), sha256=sha,
            device_id=device_id, source=source, base_version_id=base_version_id,
            allow_conflict=allow_conflict,
        )


class StoreBasicTests(StoreTestBase):
    def test_upload_listing_stat_and_dedup(self):
        root = self.store.stat("u1", "")
        self.assertEqual(root["kind"], "folder")
        self.assertEqual(self.store.list_dir("u1", ""), [])
        self.assertStoreError(404, "not_found", self.store.stat, "u1", "missing")
        self.assertStoreError(404, "not_found", self.store.list_dir, "u1", "missing")

        folder = self.store.mkdir("u1", "docs/sub")
        self.assertEqual(folder["kind"], "folder")
        entries = self.store.list_dir("u1", "")
        self.assertEqual([(e["name"], e["kind"]) for e in entries], [("docs", "folder")])
        entries = self.store.list_dir("u1", "docs")
        self.assertEqual([(e["name"], e["kind"]) for e in entries], [("sub", "folder")])

        data = b"hello world"
        res = self.store.upload_simple("u1", "docs/sub/a.txt", data, source="web")
        self.assertEqual(res["status"], "committed")
        self.assertEqual(res["version"]["seq"], 1)
        self.assertEqual(res["file"]["size"], len(data))
        self.assertEqual(res["file"]["sha256"], common.sha256_hex(data))
        self.assertEqual(self.store.read_content("u1", "docs/sub/a.txt"), data)
        self.assertEqual(self.store.stat("u1", "docs/sub/a.txt")["kind"], "file")
        self.assertStoreError(400, "not_a_folder", self.store.list_dir, "u1", "docs/sub/a.txt")

        versions = self.store.list_versions("u1", "docs/sub/a.txt")
        self.assertEqual(len(versions), 1)
        self.assertTrue(versions[0]["current"])
        self.assertEqual(
            set(["id", "seq", "sha256", "size", "source", "device_id", "created_at", "current"]),
            set(versions[0].keys()),
        )
        meta = self.store.version_meta("u1", "docs/sub/a.txt")
        self.assertEqual(meta["blocks"][0]["size"], len(data))

        cursor_before = self.store.list_changes("u1")["cursor"]
        again = self.store.upload_simple("u1", "docs/sub/a.txt", data, source="web")
        self.assertEqual(again["status"], "unchanged")
        self.assertEqual(again["version"]["id"], res["version"]["id"])
        self.assertEqual(len(self.store.list_versions("u1", "docs/sub/a.txt")), 1)
        self.assertEqual(self.store.list_changes("u1")["cursor"], cursor_before)

        # Same content under another path reuses the same physical block.
        blocks_before = self.backend.blocks_used("u1")
        dup = self.store.upload_simple("u1", "docs/b.txt", data, source="web")
        self.assertEqual(dup["status"], "committed")
        self.assertEqual(self.backend.blocks_used("u1"), blocks_before)
        usage = self.store.usage("u1")
        self.assertEqual(usage["files"], 2)
        self.assertEqual(usage["folders"], 2)
        self.assertEqual(usage["versions"], 2)
        self.assertEqual(usage["bytes"], len(data))

        empty = self.store.upload_simple("u1", "empty.txt", b"", source="web")
        self.assertEqual(empty["status"], "committed")
        self.assertEqual(self.store.read_content("u1", "empty.txt"), b"")
        self.assertEqual(self.store.version_meta("u1", "empty.txt")["blocks"], [])
        self.assertStoreError(404, "not_found", self.store.stat, "u1", "nope")

    def test_mkdir_errors_and_idempotency(self):
        f = self.store.mkdir("u1", "a/b/c")
        cursor = self.store.list_changes("u1")["cursor"]
        self.assertEqual(cursor, 3)  # a, a/b, a/b/c folder upserts
        again = self.store.mkdir("u1", "a/b/c")
        self.assertEqual(again["id"], f["id"])
        self.assertEqual(self.store.list_changes("u1")["cursor"], cursor)
        self.store.upload_simple("u1", "a/file.txt", b"x")
        self.assertStoreError(409, "path_conflict", self.store.mkdir, "u1", "a/file.txt")
        self.assertStoreError(409, "path_conflict", self.store.mkdir, "u1", "a/file.txt/sub")
        self.assertStoreError(409, "path_conflict", self.commit_raw, "u1", "a", b"content")
        self.assertEqual(self.store.mkdir("u1", "")["kind"], "folder")

    def test_validation_errors(self):
        data = b"abc"
        sha = common.sha256_hex(data)
        self.backend.write_block("u1", sha, data)
        cases = [
            ("invalid_sha256", [{"sha256": sha, "size": 3}], 3, "bad"),
            ("block_missing", [{"sha256": "0" * 64, "size": 3}], 3, sha),
            ("block_size_mismatch", [{"sha256": sha, "size": 4}], 4, sha),
            ("size_mismatch", [{"sha256": sha, "size": 3}], 4, sha),
            ("hash_mismatch", [{"sha256": sha, "size": 3}], 3, "f" * 64),
        ]
        for code, blocks, size, whole in cases:
            with self.subTest(code=code):
                self.assertStoreError(400, code, self.store.create_file_version,
                                      "u1", "p.bin", blocks=blocks, size=size, sha256=whole)
        with self.subTest("invalid blocks type"):
            self.assertStoreError(400, "invalid_blocks", self.store.create_file_version,
                                  "u1", "p.bin", blocks="x", size=0,
                                  sha256=common.sha256_hex(b""))
        self.assertStoreError(400, "invalid_path", self.store.create_file_version,
                              "u1", "../x", blocks=[], size=0,
                              sha256=common.sha256_hex(b""))
        self.assertStoreError(400, "invalid_user_id", self.store.upload_simple,
                              "../evil", "a.txt", b"x")
        # Multi-block commit.
        a, b = b"hello", b"world"
        for chunk in (a, b):
            self.backend.write_block("u1", common.sha256_hex(chunk), chunk)
        res = self.store.create_file_version(
            "u1", "ab.bin",
            blocks=[{"sha256": common.sha256_hex(a), "size": len(a)},
                    {"sha256": common.sha256_hex(b), "size": len(b)}],
            size=10, sha256=common.sha256_hex(a + b),
        )
        self.assertEqual(res["status"], "committed")
        self.assertEqual(self.store.read_content("u1", "ab.bin"), b"helloworld")


class StoreVersionTests(StoreTestBase):
    def test_versions_range_restore_and_conflicts(self):
        v1 = self.store.upload_simple("u1", "doc.txt", b"abcdefghij", device_id="dev1")["version"]
        v2res = self.store.upload_simple("u1", "doc.txt", b"0123456789XYZ",
                                         base_version_id=v1["id"], device_id="dev2")
        self.assertEqual(v2res["status"], "committed")
        v2 = v2res["version"]
        self.assertEqual(v2["seq"], 2)
        self.assertEqual(self.store.read_content("u1", "doc.txt"), b"0123456789XYZ")
        self.assertEqual(self.store.read_content("u1", "doc.txt", version_id=v1["id"]), b"abcdefghij")
        self.assertEqual(self.store.read_content("u1", "doc.txt", start=2, end=5), b"234")
        self.assertEqual(self.store.read_content("u1", "doc.txt", start=-4, end=3), b"012")
        self.assertEqual(self.store.read_content("u1", "doc.txt", start=100, end=200), b"")
        self.assertEqual(self.store.read_content("u1", "doc.txt", start=8, end=4), b"")
        self.assertEqual(self.store.read_content("u1", "doc.txt", start=10, end=999),
                         b"XYZ")
        self.assertStoreError(400, "invalid_range", self.store.read_content,
                              "u1", "doc.txt", start="x")

        vlist = self.store.list_versions("u1", "doc.txt")
        self.assertEqual([v["id"] for v in vlist], [v2["id"], v1["id"]])
        self.assertEqual([v["current"] for v in vlist], [True, False])
        self.assertEqual(self.store.version_meta("u1", "doc.txt", v1["id"])["sha256"],
                         v1["sha256"])
        self.assertStoreError(404, "version_not_found", self.store.version_meta,
                              "u1", "doc.txt", "deadbeef")

        other = self.store.upload_simple("u1", "other.txt", b"other")["version"]
        self.assertStoreError(404, "version_not_found", self.store.read_content,
                              "u1", "doc.txt", version_id=other["id"])
        restored = self.store.restore_version("u1", "doc.txt", v1["id"], device_id="dev3")
        self.assertEqual(restored["status"], "committed")
        self.assertEqual(restored["version"]["seq"], 3)
        self.assertEqual(restored["version"]["source"], "restore")
        self.assertEqual(self.store.read_content("u1", "doc.txt"), b"abcdefghij")
        self.assertEqual(self.store.read_content("u1", "doc.txt", version_id=v1["id"]),
                         b"abcdefghij")

        # Stale base => conflict copy with deterministic name.
        conflict = self.store.upload_simple(
            "u1", "doc.txt", b"stale-content", base_version_id=v1["id"], device_id="dev123456789"
        )
        self.assertEqual(conflict["status"], "conflict")
        self.assertEqual(conflict["conflict_path"],
                         "doc (conflict dev12345 20260102-030405).txt")
        self.assertEqual(conflict["current_version_id"], restored["file"]["current_version_id"])
        self.assertEqual(self.store.read_content("u1", "doc.txt"), b"abcdefghij")
        self.assertEqual(self.store.read_content("u1", conflict["conflict_path"]),
                         b"stale-content")
        # Second duplicate conflict name gets -2.
        conflict2 = self.store.upload_simple(
            "u1", "doc.txt", b"stale-2", device_id="dev123456789"
        )
        self.assertEqual(conflict2["status"], "conflict")
        self.assertEqual(conflict2["conflict_path"],
                         "doc (conflict dev12345 20260102-030405)-2.txt")

        # No extension -> no trailing dot.
        self.store.upload_simple("u1", "README", b"r1", device_id="d1")
        c3 = self.store.upload_simple("u1", "README", b"r2", device_id="d1")
        self.assertEqual(c3["conflict_path"], "README (conflict d1 20260102-030405)")

        # allow_conflict=False raises 409.
        blocks = [{"sha256": common.sha256_hex(b"nope"), "size": 4}]
        self.backend.write_block("u1", blocks[0]["sha256"], b"nope")
        self.assertStoreError(
            409, "conflict", self.store.create_file_version, "u1", "doc.txt",
            blocks=blocks, size=4, sha256=common.sha256_hex(b"nope"),
            base_version_id=None, allow_conflict=False,
        )
        # Base matching current + same content => unchanged.
        cur = self.store.stat("u1", "doc.txt")["current_version_id"]
        same = self.store.upload_simple("u1", "doc.txt", b"abcdefghij", base_version_id=cur)
        self.assertEqual(same["status"], "unchanged")


class StoreTrashMoveTests(StoreTestBase):
    def test_move_files_folders_and_events(self):
        self.store.mkdir("u1", "dir/sub")
        self.store.upload_simple("u1", "dir/sub/file.txt", b"file-data")
        self.store.upload_simple("u1", "keep.txt", b"keep")

        res = self.store.move("u1", "dir", "archive/moved")
        self.assertEqual(len(res["moved"]), 3)
        self.assertEqual(self.store.read_content("u1", "archive/moved/sub/file.txt"), b"file-data")
        self.assertStoreError(404, "not_found", self.store.stat, "u1", "dir")
        self.assertEqual(self.store.list_dir("u1", "archive")[0]["name"], "moved")
        # Old delete events + new upsert events are present.
        changes = self.store.list_changes("u1", since=0)["changes"]
        dels = {c["path"] for c in changes if c["action"] == "delete"}
        ups = {c["path"] for c in changes if c["action"] == "upsert"}
        self.assertIn("dir", dels)
        self.assertIn("dir/sub/file.txt", dels)
        self.assertIn("archive/moved", ups)
        self.assertIn("archive/moved/sub/file.txt", ups)
        self.assertEqual(self.store.read_content("u1", "keep.txt"), b"keep")

        # Move single file to a fresh nested path creates parent folders.
        m2 = self.store.move("u1", "archive/moved/sub/file.txt", "new/place/f2.txt")
        self.assertEqual(m2["moved"], [{"from": "archive/moved/sub/file.txt",
                                        "to": "new/place/f2.txt"}])
        self.assertEqual(self.store.read_content("u1", "new/place/f2.txt"), b"file-data")

        self.assertStoreError(409, "destination_exists", self.store.move,
                              "u1", "keep.txt", "new/place/f2.txt")
        self.assertStoreError(400, "invalid_move", self.store.move,
                              "u1", "archive", "archive/moved/inside")
        self.assertStoreError(404, "not_found", self.store.move,
                              "u1", "missing", "x")
        self.assertEqual(self.store.move("u1", "keep.txt", "keep.txt"), {"moved": []})

    def test_delete_trash_restore_and_purge(self):
        self.store.upload_simple("u1", "docs/a.txt", b"AAA")
        self.store.upload_simple("u1", "docs/b.txt", b"BBB")
        self.store.upload_simple("u1", "docs/shared.txt", b"AAA")
        self.store.mkdir("u1", "docs/empty")

        d1 = self.store.delete_path("u1", "docs/a.txt")
        self.assertEqual(d1["deleted"], ["docs/a.txt"])
        self.assertStoreError(404, "not_found", self.store.stat, "u1", "docs/a.txt")
        self.assertIsNotNone(self.store.get_file_by_path("u1", "docs/a.txt", include_deleted=True))
        self.assertStoreError(404, "not_found", self.store.read_content, "u1", "docs/a.txt")
        trash = self.store.list_trash("u1")
        self.assertIn("docs/a.txt", [t["path"] for t in trash])
        for item in trash:
            self.assertTrue({"id", "path", "name", "kind", "size", "deleted_at",
                             "batch_id", "restorable"} <= set(item.keys()))
        self.assertEqual(self.store.purge_trash("u1", batch_id=d1["batch_id"]),
                         {"purged": 1})
        self.assertTrue(self.backend.block_exists("u1", common.sha256_hex(b"AAA")))

        d2 = self.store.delete_path("u1", "docs")
        self.assertEqual(d2["deleted"], ["docs", "docs/b.txt", "docs/empty", "docs/shared.txt"])
        self.assertStoreError(404, "not_found", self.store.delete_path, "u1", "docs")
        self.assertTrue(self.store.usage("u1")["files"] == 0)

        # Recreate the deleted path: gets a fresh live row while trash remains.
        recreated = self.store.upload_simple("u1", "docs/a.txt", b"NEWA")
        self.assertEqual(recreated["status"], "committed")
        self.assertEqual(self.store.read_content("u1", "docs/a.txt"), b"NEWA")

        # Restore batch; existing live "docs" folder forces a renamed restore tree.
        self.clock.value = "2026-01-03T04:05:06Z"
        restored = self.store.restore_trash("u1", batch_id=d2["batch_id"])
        mapping = {r["from"]: r["to"] for r in restored["restored"]}
        self.assertEqual(mapping["docs"], "docs (restored 20260103-040506)")
        self.assertEqual(mapping["docs/b.txt"], "docs (restored 20260103-040506)/b.txt")
        self.assertEqual(mapping["docs/shared.txt"], "docs (restored 20260103-040506)/shared.txt")
        self.assertEqual(mapping["docs/empty"], "docs (restored 20260103-040506)/empty")
        self.assertEqual(self.store.read_content("u1", mapping["docs/b.txt"]), b"BBB")
        self.assertEqual(self.store.read_content("u1", "docs/a.txt"), b"NEWA")
        self.assertEqual(sorted(e["name"] for e in self.store.list_dir(
            "u1", "docs (restored 20260103-040506)")), ["b.txt", "empty", "shared.txt"])
        self.assertStoreError(404, "trash_not_found", self.store.restore_trash,
                              "u1", batch_id=d2["batch_id"])

        # Restore single item with conflict -> "(restored <ts>)".
        d3 = self.store.delete_path("u1", "docs/a.txt")
        self.store.upload_simple("u1", "docs/a.txt", b"RECREATED")
        self.clock.value = "2026-01-04T05:06:07Z"
        rs = self.store.restore_trash("u1", path="docs/a.txt")
        self.assertEqual(rs["restored"],
                         [{"from": "docs/a.txt", "to": "docs/a (restored 20260104-050607).txt"}])
        self.assertEqual(self.store.read_content("u1", "docs/a (restored 20260104-050607).txt"),
                         b"NEWA")
        self.assertEqual(self.store.read_content("u1", "docs/a.txt"), b"RECREATED")
        self.assertStoreError(404, "trash_not_found", self.store.restore_trash,
                              "u1", path="docs/a.txt")
        self.assertStoreError(400, "invalid_selector", self.store.restore_trash, "u1")
        self.assertStoreError(400, "invalid_selector", self.store.restore_trash,
                              "u1", batch_id=d3["batch_id"], path="docs/a.txt")

        # Purge must keep blocks referenced by other live files/versions.
        self.store.upload_simple("u1", "s1.txt", b"SAME-BLOCK")
        self.store.upload_simple("u1", "s2.txt", b"SAME-BLOCK")
        shared_sha = common.sha256_hex(b"SAME-BLOCK")
        d4 = self.store.delete_path("u1", "s1.txt")
        p = self.store.purge_trash("u1", batch_id=d4["batch_id"])
        self.assertEqual(p, {"purged": 1})
        self.assertTrue(self.backend.block_exists("u1", shared_sha))
        self.assertEqual(self.store.read_content("u1", "s2.txt"), b"SAME-BLOCK")
        self.assertEqual(self.store.purge_trash("u1", batch_id=d4["batch_id"]),
                         {"purged": 0})
        self.assertStoreError(400, "invalid_selector", self.store.purge_trash, "u1")

        d5 = self.store.delete_path("u1", "s2.txt")
        self.store.purge_trash("u1", batch_id=d5["batch_id"])
        self.assertFalse(self.backend.block_exists("u1", shared_sha))
        self.assertStoreError(404, "not_found", self.store.stat, "u1", "s2.txt")

        # Delete + purge all: trash empties and versions vanish.
        self.store.upload_simple("u1", "gone.txt", b"GONE")
        self.store.delete_path("u1", "gone.txt")
        self.assertIn("gone.txt", [t["path"] for t in self.store.list_trash("u1")])
        purged = self.store.purge_trash("u1", all=True)
        self.assertGreaterEqual(purged["purged"], 1)
        self.assertNotIn("gone.txt", [t["path"] for t in self.store.list_trash("u1")])
        self.assertFalse(self.backend.block_exists("u1", common.sha256_hex(b"GONE")))


class StoreSyncExportTests(StoreTestBase):
    def test_changes_manifest_cursor(self):
        empty = self.store.list_changes("u1", since=0)
        self.assertEqual(empty, {"cursor": 0, "changes": []})
        self.store.upload_simple("u1", "a.txt", b"a1")
        self.store.mkdir("u1", "d")
        self.store.upload_simple("u1", "d/b.txt", b"b1")
        cur_b = self.store.stat("u1", "d/b.txt")["current_version_id"]
        self.store.upload_simple("u1", "d/b.txt", b"b2", base_version_id=cur_b)
        allc = self.store.list_changes("u1", since=0)
        gens = [c["gen"] for c in allc["changes"]]
        self.assertEqual(gens, list(range(1, len(gens) + 1)))
        self.assertEqual(allc["cursor"], gens[-1])
        self.assertEqual([c["path"] for c in allc["changes"]],
                         ["a.txt", "d", "d/b.txt", "d/b.txt"])
        self.assertEqual(allc["changes"][0]["action"], "upsert")
        inc = self.store.list_changes("u1", since=2)
        self.assertEqual([c["gen"] for c in inc["changes"]], [3, 4])
        self.assertEqual(inc["cursor"], 4)
        self.assertEqual(self.store.list_changes("u1", since=999), {"cursor": 4, "changes": []})
        self.assertEqual(self.store.list_changes("u1", since=-5)["cursor"], 4)

        man = self.store.manifest("u1")
        self.assertEqual(man["cursor"], 4)
        self.assertEqual([(e["path"], e["kind"]) for e in man["entries"]],
                         [("a.txt", "file"), ("d", "folder"), ("d/b.txt", "file")])
        for e in man["entries"]:
            self.assertEqual(set(e.keys()),
                             {"file_id", "path", "name", "kind", "current_version_id",
                              "sha256", "size", "created_at", "updated_at"})
        self.store.delete_path("u1", "a.txt")
        man2 = self.store.manifest("u1")
        self.assertNotIn("a.txt", [e["path"] for e in man2["entries"]])
        delta = self.store.list_changes("u1", since=4)
        self.assertEqual(delta["changes"][0]["action"], "delete")
        self.assertEqual(delta["changes"][0]["path"], "a.txt")
        self.assertEqual(delta["cursor"], 5)

    def test_export_zip(self):
        v1 = self.store.upload_simple("u1", "a.txt", b"v1")["version"]
        v2 = self.store.upload_simple("u1", "a.txt", b"v2 longer",
                                      base_version_id=v1["id"])["version"]
        self.store.upload_simple("u1", "dir/b.bin", b"\x00\x01\x02")
        self.store.mkdir("u1", "dir/empty")
        self.store.upload_simple("u1", "trash.txt", b"trash")
        self.store.delete_path("u1", "trash.txt")

        raw = self.store.export_zip("u1")
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            names = set(zf.namelist())
            self.assertIn("files/a.txt", names)
            self.assertIn("files/dir/b.bin", names)
            self.assertIn(f"history/a.txt/{v1['id']}.bin", names)
            self.assertIn(f"history/a.txt/{v2['id']}.bin", names)
            self.assertIn("manifest.json", names)
            self.assertNotIn("files/trash.txt", names)
            self.assertFalse(any("trash" in n for n in names))
            self.assertEqual(zf.read("files/a.txt"), b"v2 longer")
            self.assertEqual(zf.read("files/dir/b.bin"), b"\x00\x01\x02")
            self.assertEqual(zf.read(f"history/a.txt/{v1['id']}.bin"), b"v1")
            self.assertEqual(zf.read(f"history/a.txt/{v2['id']}.bin"), b"v2 longer")
            manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            self.assertIn("cursor", manifest)
            self.assertIn("entries", manifest)
            self.assertIn("versions", manifest)
            self.assertEqual(
                {e["path"] for e in manifest["entries"]},
                {"a.txt", "dir", "dir/b.bin", "dir/empty"},
            )
            self.assertEqual(
                {(v["path"], v["id"]) for v in manifest["versions"]},
                {("a.txt", v1["id"]), ("a.txt", v2["id"]),
                 ("dir/b.bin", self.store.stat("u1", "dir/b.bin")["current_version_id"])},
            )


class StoreIsolationConcurrencyTests(StoreTestBase):
    def test_multiuser_isolation(self):
        r1 = self.store.upload_simple("user1", "same.txt", b"U1")
        r2 = self.store.upload_simple("user2", "same.txt", b"U2")
        self.assertNotEqual(r1["file"]["id"], r2["file"]["id"])
        self.assertNotEqual(r1["version"]["id"], r2["version"]["id"])
        self.assertEqual(self.store.read_content("user1", "same.txt"), b"U1")
        self.assertEqual(self.store.read_content("user2", "same.txt"), b"U2")
        self.assertStoreError(404, "version_not_found", self.store.read_content,
                              "user1", "same.txt", version_id=r2["version"]["id"])
        self.store.delete_path("user1", "same.txt")
        self.assertIsNone(self.store.get_file_by_path("user1", "same.txt"))
        self.assertEqual(self.store.read_content("user2", "same.txt"), b"U2")
        self.assertEqual(self.store.list_trash("user2"), [])
        self.assertEqual(self.store.list_changes("user2")["cursor"], 1)
        self.assertEqual(self.store.list_changes("user1")["cursor"], 2)
        self.assertEqual(self.store.usage("user2")["files"], 1)
        self.assertEqual(self.store.usage("user1")["files"], 0)
        self.assertNotEqual(self.backend.blocks_used("user1")[1],
                            self.store.usage("user2")["bytes"] + 999)

    def test_concurrent_commits_no_duplicate_live_paths(self):
        self.clock.value = "2026-01-05T06:07:08Z"
        n = 6
        payloads = [f"content-{i}".encode() for i in range(n)]
        prepared = []
        for data in payloads:
            sha = common.sha256_hex(data)
            self.backend.write_block("race", sha, data)
            prepared.append((data, [{"sha256": sha, "size": len(data)}], sha))
        barrier = threading.Barrier(n)
        results = [None] * n
        errors = []

        def worker(i):
            data, blocks, sha = prepared[i]
            try:
                barrier.wait(timeout=5)
                results[i] = self.store.create_file_version(
                    "race", "race.txt", blocks=blocks, size=len(data), sha256=sha,
                    device_id=f"dev{i}", source="sync", base_version_id=None,
                    allow_conflict=True,
                )
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=20)
        self.assertEqual(errors, [])
        statuses = [r["status"] for r in results]
        self.assertEqual(statuses.count("committed"), 1)
        self.assertEqual(statuses.count("conflict"), n - 1)
        conflict_paths = [r["conflict_path"] for r in results if r["status"] == "conflict"]
        self.assertEqual(len(set(conflict_paths)), n - 1)

        manifest = self.store.manifest("race")
        file_entries = [e for e in manifest["entries"] if e["kind"] == "file"]
        self.assertEqual(len(file_entries), n)
        paths = [e["path"] for e in file_entries]
        self.assertEqual(len(paths), len(set(paths)))
        self.assertIn("race.txt", paths)
        contents = {self.store.read_content("race", p) for p in paths}
        self.assertEqual(contents, set(payloads))
        self.assertEqual(self.store.get_file_by_path("race", "race.txt")["kind"], "file")

        # Concurrent mkdir must not duplicate live folder rows.
        barrier2 = threading.Barrier(4)
        ids = []

        def mkdir_worker():
            try:
                barrier2.wait(timeout=5)
                ids.append(self.store.mkdir("race", "shared/dir")["id"])
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        ts = [threading.Thread(target=mkdir_worker) for _ in range(4)]
        for t in ts:
            t.start()
        for t in ts:
            t.join(timeout=20)
        self.assertEqual(errors, [])
        self.assertEqual(len(ids), 4)
        self.assertEqual(len(set(ids)), 1)
        entries = self.store.list_dir("race", "shared")
        self.assertEqual([e["name"] for e in entries], ["dir"])

    def test_delete_with_base_version_and_get_by_id(self):
        res1 = self.store.upload_simple("u1", "dir/f.txt", b"one")
        v1 = res1["version"]["id"]
        fid = res1["file"]["id"]
        self.assertEqual(self.store.get_file_by_id("u1", fid)["path"], "dir/f.txt")
        self.assertIsNone(self.store.get_file_by_id("u2", fid))
        self.assertIsNone(self.store.get_file_by_id("u1", "missing-id"))
        self.assertIsNone(self.store.get_file_by_id("u1", ""))

        # Wrong base version refuses to delete and leaves the file intact.
        self.assertStoreError(409, "conflict", self.store.delete_path,
                              "u1", "dir/f.txt", base_version_id="wrong-version")
        self.assertEqual(self.store.read_content("u1", "dir/f.txt"), b"one")
        self.assertIsNone(self.store.get_file_by_path("u1", "dir/f.txt")["deleted_at"])

        # Correct base version deletes.
        d = self.store.delete_path("u1", "dir/f.txt", base_version_id=v1)
        self.assertEqual(d["deleted"], ["dir/f.txt"])
        self.assertIsNone(self.store.get_file_by_id("u1", fid))
        deleted = self.store.get_file_by_id("u1", fid, include_deleted=True)
        self.assertIsNotNone(deleted)
        self.assertEqual(deleted["path"], "dir/f.txt")
        self.assertIsNotNone(deleted["deleted_at"])

        # After move, get_file_by_id resolves the new path.
        res2 = self.store.upload_simple("u1", "a.txt", b"two")
        fid2 = res2["file"]["id"]
        self.store.move("u1", "a.txt", "b/c.txt")
        self.assertEqual(self.store.get_file_by_id("u1", fid2)["path"], "b/c.txt")

        # Folder delete ignores base_version_id.
        self.store.upload_simple("u1", "folder/x.txt", b"x")
        df = self.store.delete_path("u1", "folder", base_version_id="ignored")
        self.assertIn("folder", df["deleted"])
        self.assertIn("folder/x.txt", df["deleted"])

    def test_block_missing_and_corrupt_errors(self):
        data = b"block-error-data"
        res = self.store.upload_simple("u1", "b.txt", data)
        sha = res["version"]["blocks"][0]["sha256"] if "blocks" in res["version"] else \
            self.store.version_meta("u1", "b.txt")["blocks"][0]["sha256"]
        block_path = os.path.join(self.storage_root, "users", "u1", "blocks", sha[:2], sha)
        self.assertTrue(os.path.exists(block_path))

        # Missing block -> 500 block_missing (not 404).
        self.assertTrue(self.backend.delete_block("u1", sha))
        self.assertStoreError(500, "block_missing", self.store.read_content, "u1", "b.txt")
        self.assertStoreError(500, "block_missing", self.store.export_zip, "u1")

        # Corrupt block -> 500 block_corrupt.
        os.makedirs(os.path.dirname(block_path), exist_ok=True)
        with open(block_path, "wb") as f:
            f.write(b"corrupted-bytes")
        self.assertStoreError(500, "block_corrupt", self.store.read_content, "u1", "b.txt")
        self.assertStoreError(500, "block_corrupt", self.store.export_zip, "u1")

        # Path / version absence still uses 404.
        self.assertStoreError(404, "not_found", self.store.read_content, "u1", "missing.txt")
        self.assertStoreError(404, "version_not_found", self.store.read_content,
                              "u1", "b.txt", version_id="no-such-version")

    def test_gc_keeps_referenced_blocks(self):
        v1 = self.store.upload_simple("u1", "f.txt", b"first")["version"]
        old_sha = common.sha256_hex(b"first")
        self.store.upload_simple("u1", "f.txt", b"second", base_version_id=v1["id"])
        new_sha = common.sha256_hex(b"second")
        self.assertEqual(self.store.gc_blocks("u1"), 0)
        self.assertTrue(self.backend.block_exists("u1", old_sha))
        self.assertTrue(self.backend.block_exists("u1", new_sha))
        self.store.delete_path("u1", "f.txt")
        self.store.purge_trash("u1", all=True)
        self.assertFalse(self.backend.block_exists("u1", old_sha))
        self.assertFalse(self.backend.block_exists("u1", new_sha))
        self.assertEqual(self.store.usage("u1")["bytes"], 0)


if __name__ == "__main__":
    unittest.main()
