"""Tests for opendocs.storage.StorageBackend."""
from __future__ import annotations

import os
import stat
import tempfile
import threading
import unittest
from unittest import mock

from opendocs import storage as storage_mod
from opendocs.common import sha256_hex
from opendocs.storage import MAX_BLOCK_SIZE, StorageBackend, StorageError

UID1 = "0123456789abcdef0123456789abcdef"
UID2 = "fedcba9876543210fedcba9876543210"


def mount_line(mountpoint: str, fstype: str = "xfs", source: str = "/dev/root") -> str:
    return "1 0 0:1 / %s rw,relatime - %s %s rw\n" % (mountpoint, fstype, source)


class StorageTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(self.tmp.name, "root")
        os.makedirs(self.root)
        self.backend = StorageBackend(self.root)
        self.data = b"hello opendocs block"
        self.sha = sha256_hex(self.data)

    def make_backend(self, **kwargs) -> StorageBackend:
        return StorageBackend(self.root, **kwargs)


class TestHealthAndMount(StorageTestBase):
    def test_health_ok_without_mount_requirement(self):
        h = self.backend.health()
        self.assertTrue(h["ok"])
        self.assertEqual(h["root"], os.path.abspath(self.root))
        self.assertIn("mounted", h)
        self.assertIn("fstype", h)
        self.assertIn("source", h)
        self.assertNotIn("reason", h)
        self.backend.check_ready()

    def test_health_missing_root_and_invalid_root(self):
        missing = StorageBackend(os.path.join(self.tmp.name, "nope"))
        h = missing.health()
        self.assertFalse(h["ok"])
        self.assertEqual(h["reason"], "root_missing")
        with self.assertRaises(StorageError) as cm:
            missing.check_ready()
        self.assertEqual(cm.exception.status, 503)
        self.assertEqual(cm.exception.code, "storage_unavailable")

        file_root = os.path.join(self.tmp.name, "file")
        with open(file_root, "wb") as f:
            f.write(b"x")
        fb = StorageBackend(file_root)
        self.assertFalse(fb.health()["ok"])
        with self.assertRaises(StorageError) as cm:
            fb.check_ready()
        self.assertEqual(cm.exception.status, 503)

    def test_require_mount_rejects_root_fallback(self):
        fake = os.path.join(self.tmp.name, "mountinfo")
        with open(fake, "w", encoding="utf-8") as f:
            f.write(mount_line("/", "xfs", "/dev/root"))
        with mock.patch.object(storage_mod, "MOUNTINFO_PATH", fake):
            b = self.make_backend(require_mount=True)
            h = b.health()
            self.assertFalse(h["ok"])
            self.assertTrue(h["mounted"])
            self.assertEqual(h["fstype"], "xfs")
            self.assertEqual(h["reason"], "mount_identity")
            with self.assertRaises(StorageError) as cm:
                b.write_block(UID1, self.sha, self.data)
            self.assertEqual(cm.exception.status, 503)
            self.assertEqual(cm.exception.code, "storage_unavailable")
            self.assertFalse(
                os.path.exists(os.path.join(self.root, "users"))
            )

    def test_require_mount_not_in_mountinfo_and_unreadable(self):
        fake = os.path.join(self.tmp.name, "mountinfo")
        with open(fake, "w", encoding="utf-8") as f:
            f.write(mount_line("/other", "xfs", "/dev/root"))
        with mock.patch.object(storage_mod, "MOUNTINFO_PATH", fake):
            b = self.make_backend(require_mount=True)
            h = b.health()
            self.assertFalse(h["ok"])
            self.assertFalse(h["mounted"])
            self.assertEqual(h["reason"], "not_mounted")
            with self.assertRaises(StorageError) as cm:
                b.write_user_file(UID1, "a.txt", b"x")
            self.assertEqual(cm.exception.status, 503)

        with mock.patch.object(storage_mod, "MOUNTINFO_PATH",
                               os.path.join(self.tmp.name, "missing")):
            b = self.make_backend(require_mount=True)
            h = b.health()
            self.assertFalse(h["ok"])
            self.assertIsNone(h["mounted"])
            self.assertEqual(h["reason"], "mountinfo_unavailable")
            with self.assertRaises(StorageError) as cm:
                b.temp_dir(UID1)
            self.assertEqual(cm.exception.status, 503)

    def test_expect_fstype_and_source_and_longest_mount(self):
        real_root = os.path.realpath(self.root)
        parent = os.path.dirname(real_root)
        fake = os.path.join(self.tmp.name, "mountinfo")
        with open(fake, "w", encoding="utf-8") as f:
            f.write(mount_line("/", "xfs", "/dev/root"))
            f.write(mount_line(parent, "fuse.hf3fs", "hf3fs.research3fs"))
        with mock.patch.object(storage_mod, "MOUNTINFO_PATH", fake):
            b = self.make_backend(require_mount=True,
                                  expect_fstype="fuse.hf3fs",
                                  expect_source="hf3fs.research3fs")
            h = b.health()
            self.assertTrue(h["ok"], h)
            self.assertEqual(h["fstype"], "fuse.hf3fs")
            self.assertEqual(h["source"], "hf3fs.research3fs")
            b.check_ready()

            bad_type = self.make_backend(require_mount=True, expect_fstype="nfs")
            self.assertFalse(bad_type.health()["ok"])
            self.assertIn("fstype_mismatch", bad_type.health()["reason"])

            bad_source = self.make_backend(require_mount=True,
                                           expect_source="other")
            self.assertFalse(bad_source.health()["ok"])
            self.assertIn("source_mismatch", bad_source.health()["reason"])

            # Even without require_mount, explicit expectations must hold.
            b2 = self.make_backend(expect_fstype="nfs")
            with self.assertRaises(StorageError) as cm:
                b2.check_ready()
            self.assertEqual(cm.exception.status, 503)


class TestBlocks(StorageTestBase):
    def test_write_read_idempotent_and_shape(self):
        res = self.backend.write_block(UID1, self.sha, self.data)
        self.assertEqual(res, {"sha256": self.sha, "size": len(self.data),
                               "existed": False})
        path = os.path.join(self.root, "users", UID1, "blocks",
                            self.sha[:2], self.sha)
        self.assertTrue(os.path.isfile(path))
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(self.backend.read_block(UID1, self.sha), self.data)
        self.assertEqual(self.backend.block_size(UID1, self.sha), len(self.data))
        self.assertTrue(self.backend.block_exists(UID1, self.sha))

        res2 = self.backend.write_block(UID1, self.sha, self.data)
        self.assertEqual(res2, {"sha256": self.sha, "size": len(self.data),
                                "existed": True})
        # No temp files remain alongside the block.
        aa_dir = os.path.dirname(path)
        self.assertEqual(os.listdir(aa_dir), [self.sha])

    def test_validation_errors(self):
        bad_sha = "0" * 64
        with self.assertRaises(StorageError) as cm:
            self.backend.write_block(UID1, bad_sha, self.data)
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (400, "hash_mismatch"))
        with self.assertRaises(StorageError) as cm:
            self.backend.read_block(UID1, bad_sha)
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (404, "block_not_found"))
        for bad in ("A" * 64, "0" * 63, "g" * 64, "0" * 65, "", None,
                    123, self.sha.upper()):
            with self.assertRaises(StorageError) as cm:
                self.backend.write_block(UID1, bad, self.data)
            self.assertEqual((cm.exception.status, cm.exception.code),
                             (400, "invalid_sha256"))
        with self.assertRaises(StorageError) as cm:
            self.backend.write_block(UID1, self.sha, "not-bytes")
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (400, "invalid_data"))
        with self.assertRaises(StorageError) as cm:
            self.backend.write_block(UID1, self.sha, b"x" * (MAX_BLOCK_SIZE + 1))
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (413, "block_too_large"))

    def test_max_block_size_boundary_allowed(self):
        data = b"a" * MAX_BLOCK_SIZE
        sha = sha256_hex(data)
        res = self.backend.write_block(UID1, sha, data)
        self.assertEqual(res["size"], MAX_BLOCK_SIZE)
        self.assertEqual(self.backend.block_size(UID1, sha), MAX_BLOCK_SIZE)
        # Clean up large file promptly.
        self.assertTrue(self.backend.delete_block(UID1, sha))

    def test_missing_size_exists_delete(self):
        self.assertIsNone(self.backend.block_size(UID1, self.sha))
        self.assertFalse(self.backend.block_exists(UID1, self.sha))
        self.assertFalse(self.backend.delete_block(UID1, self.sha))
        self.backend.write_block(UID1, self.sha, self.data)
        self.assertTrue(self.backend.delete_block(UID1, self.sha))
        self.assertFalse(self.backend.delete_block(UID1, self.sha))
        self.assertFalse(self.backend.block_exists(UID1, self.sha))
        with self.assertRaises(StorageError) as cm:
            self.backend.read_block(UID1, self.sha)
        self.assertEqual(cm.exception.status, 404)
        self.assertEqual(cm.exception.code, "block_not_found")

    def test_corrupted_block_detected_and_repaired(self):
        self.backend.write_block(UID1, self.sha, self.data)
        path = os.path.join(self.root, "users", UID1, "blocks",
                            self.sha[:2], self.sha)
        with open(path, "wb") as f:
            f.write(b"corrupted")
        with self.assertRaises(StorageError) as cm:
            self.backend.read_block(UID1, self.sha)
        self.assertEqual(cm.exception.code, "block_corrupt")
        res = self.backend.write_block(UID1, self.sha, self.data)
        self.assertFalse(res["existed"])
        self.assertEqual(self.backend.read_block(UID1, self.sha), self.data)
        self.assertEqual(os.listdir(os.path.dirname(path)), [self.sha])

    def test_atomic_write_failure_leaves_no_temp_files(self):
        with mock.patch.object(storage_mod.os, "replace",
                               side_effect=OSError("boom")):
            with self.assertRaises(StorageError) as cm:
                self.backend.write_block(UID1, self.sha, self.data)
        self.assertEqual(cm.exception.status, 500)
        aa_dir = os.path.join(self.root, "users", UID1, "blocks",
                              self.sha[:2])
        self.assertEqual(os.listdir(aa_dir), [])

    def test_symlink_block_path_is_not_followed(self):
        outside = os.path.join(self.tmp.name, "outside")
        with open(outside, "wb") as f:
            f.write(b"secret outside")
        aa_dir = os.path.join(self.root, "users", UID1, "blocks", self.sha[:2])
        os.makedirs(aa_dir)
        link = os.path.join(aa_dir, self.sha)
        os.symlink(outside, link)
        with self.assertRaises(StorageError) as cm:
            self.backend.read_block(UID1, self.sha)
        self.assertEqual(cm.exception.code, "invalid_path")
        # Writing replaces the symlink itself, never the outside target.
        res = self.backend.write_block(UID1, self.sha, self.data)
        self.assertFalse(res["existed"])
        self.assertEqual(self.backend.read_block(UID1, self.sha), self.data)
        with open(outside, "rb") as f:
            self.assertEqual(f.read(), b"secret outside")
        self.assertFalse(os.path.islink(link))

    def test_blocks_used_and_user_isolation(self):
        self.assertEqual(self.backend.blocks_used(UID1), (0, 0))
        d1 = b"user one data"
        s1 = sha256_hex(d1)
        d2 = b"user two data"
        s2 = sha256_hex(d2)
        self.backend.write_block(UID1, s1, d1)
        self.backend.write_block(UID1, s2, d2)
        self.assertEqual(self.backend.blocks_used(UID1),
                         (2, len(d1) + len(d2)))
        self.assertEqual(self.backend.blocks_used(UID2), (0, 0))
        self.assertFalse(self.backend.block_exists(UID2, s1))
        with self.assertRaises(StorageError) as cm:
            self.backend.read_block(UID2, s1)
        self.assertEqual(cm.exception.status, 404)

        # Same content stored independently per user.
        self.backend.write_block(UID2, s1, d1)
        self.assertEqual(self.backend.blocks_used(UID2), (1, len(d1)))
        self.assertTrue(self.backend.delete_block(UID1, s1))
        self.assertEqual(self.backend.read_block(UID2, s1), d1)
        self.assertFalse(self.backend.block_exists(UID1, s1))

    def test_user_id_validation(self):
        for good in (UID1, "User_123", "abc", "a" * 64):
            path = self.backend._user_dir(good)
            self.assertTrue(path.startswith(os.path.realpath(self.root)))
            self.assertTrue(path.endswith(os.path.join("users", good)))
        for bad in ("", ".", "..", "../x", "a/b", "a\\b", "a.b", "a-b",
                    "a b", "a" * 65, None, 123, "user\n"):
            with self.assertRaises(StorageError) as cm:
                self.backend._user_dir(bad)
            self.assertEqual((cm.exception.status, cm.exception.code),
                             (400, "invalid_user_id"))
            with self.assertRaises(StorageError):
                self.backend.write_block(bad, self.sha, self.data)
            with self.assertRaises(StorageError):
                self.backend.write_user_file(bad, "a.txt", b"x")

    def test_concurrent_write_same_block(self):
        workers = 8
        barrier = threading.Barrier(workers)
        results: list[object] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def run():
            try:
                barrier.wait(timeout=5)
                r = self.backend.write_block(UID1, self.sha, self.data)
                with lock:
                    results.append(r)
            except BaseException as exc:  # pragma: no cover - failure path
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=run) for _ in range(workers)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual(errors, [])
        self.assertEqual(len(results), workers)
        for r in results:
            self.assertEqual(r["sha256"], self.sha)
            self.assertEqual(r["size"], len(self.data))
        self.assertTrue(any(r["existed"] is False for r in results))
        self.assertEqual(self.backend.read_block(UID1, self.sha), self.data)
        aa_dir = os.path.join(self.root, "users", UID1, "blocks", self.sha[:2])
        self.assertEqual(os.listdir(aa_dir), [self.sha])


class TestUserFilesAndTemp(StorageTestBase):
    def test_write_read_nested_and_atomic(self):
        p = self.backend.write_user_file(UID1, "a/b/c.txt", b"nested")
        self.assertTrue(os.path.isabs(p))
        self.assertTrue(os.path.realpath(p).startswith(
            os.path.realpath(os.path.join(self.root, "users", UID1, "files"))))
        self.assertEqual(self.backend.read_user_file(UID1, "a/b/c.txt"), b"nested")
        self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o600)
        self.backend.write_user_file(UID1, "a/b/c.txt", b"updated")
        self.assertEqual(self.backend.read_user_file(UID1, "a/b/c.txt"), b"updated")
        self.assertEqual(os.listdir(os.path.dirname(p)), ["c.txt"])

        # Backslash normalization is consistent with safe_rel_path.
        self.backend.write_user_file(UID1, "win\\path.txt", b"w")
        self.assertEqual(self.backend.read_user_file(UID1, "win/path.txt"), b"w")

        with self.assertRaises(StorageError) as cm:
            self.backend.read_user_file(UID1, "missing.txt")
        self.assertEqual((cm.exception.status, cm.exception.code),
                         (404, "file_not_found"))

    def test_path_traversal_rejected(self):
        bad_paths = ["", "/etc/passwd", "../escape", "a/../../escape",
                     "a/../b", ".hidden", "a/.hidden/b", "a//b", "a/./b",
                     "bad.", "x\x00y", "a\nb"]
        for rel in bad_paths:
            with self.assertRaises(StorageError) as cm:
                self.backend.write_user_file(UID1, rel, b"x")
            self.assertEqual((cm.exception.status, cm.exception.code),
                             (400, "invalid_path"), rel)
            with self.assertRaises(StorageError) as cm:
                self.backend.read_user_file(UID1, rel)
            self.assertEqual(cm.exception.status, 400, rel)

    def test_symlink_traversal_rejected(self):
        self.backend.write_user_file(UID1, "ok.txt", b"ok")
        files_dir = os.path.join(self.root, "users", UID1, "files")
        outside_dir = os.path.join(self.tmp.name, "outside_dir")
        os.makedirs(outside_dir)
        with open(os.path.join(outside_dir, "secret.txt"), "wb") as f:
            f.write(b"secret")
        os.symlink(outside_dir, os.path.join(files_dir, "linkdir"))
        os.symlink(os.path.join(outside_dir, "secret.txt"),
                   os.path.join(files_dir, "linkfile"))

        with self.assertRaises(StorageError) as cm:
            self.backend.write_user_file(UID1, "linkdir/evil.txt", b"evil")
        self.assertEqual(cm.exception.code, "invalid_path")
        self.assertFalse(os.path.exists(os.path.join(outside_dir, "evil.txt")))

        with self.assertRaises(StorageError) as cm:
            self.backend.read_user_file(UID1, "linkdir/secret.txt")
        self.assertEqual(cm.exception.code, "invalid_path")

        for rel in ("linkfile",):
            with self.assertRaises(StorageError) as cm:
                self.backend.read_user_file(UID1, rel)
            self.assertEqual(cm.exception.code, "invalid_path")
            with self.assertRaises(StorageError) as cm:
                self.backend.write_user_file(UID1, rel, b"overwrite")
            self.assertEqual(cm.exception.code, "invalid_path")
        with open(os.path.join(outside_dir, "secret.txt"), "rb") as f:
            self.assertEqual(f.read(), b"secret")

    def test_user_file_isolation(self):
        self.backend.write_user_file(UID1, "same.txt", b"one")
        self.backend.write_user_file(UID2, "same.txt", b"two")
        self.assertEqual(self.backend.read_user_file(UID1, "same.txt"), b"one")
        self.assertEqual(self.backend.read_user_file(UID2, "same.txt"), b"two")
        with self.assertRaises(StorageError) as cm:
            self.backend.read_user_file(UID1, "only-two.txt")
        self.assertEqual(cm.exception.status, 404)

    def test_temp_dir(self):
        t1 = self.backend.temp_dir(UID1)
        t2 = self.backend.temp_dir(UID1, prefix="exp")
        self.assertNotEqual(t1, t2)
        base = os.path.join(self.root, "users", UID1, ".tmp")
        self.assertEqual(os.path.dirname(t1), base)
        self.assertTrue(os.path.basename(t1).startswith("tmp-"))
        self.assertTrue(os.path.basename(t2).startswith("exp-"))
        for path in (t1, t2):
            self.assertTrue(os.path.isdir(path))
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o700)
        for bad in ("../x", "", "a/b", "x.y", "a b", "p" * 33, None):
            with self.assertRaises(StorageError) as cm:
                self.backend.temp_dir(UID1, prefix=bad)
            self.assertEqual(cm.exception.status, 400)
        self.assertFalse(os.path.exists(
            os.path.join(self.root, "users", UID2, ".tmp")))


if __name__ == "__main__":
    unittest.main()
