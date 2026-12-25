"""Tests for opendocs.notes.NotesService (seat N)."""
from __future__ import annotations

import os
import shutil
import tempfile
import threading
import unittest

from opendocs.common import sha256_hex
from opendocs.notes import NotesError, NotesService
from opendocs.storage import StorageBackend
from opendocs.store import FileStore


class NotesTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="opendocs-notes-test-")
        storage_root = os.path.join(self.tmp, "storage")
        os.makedirs(storage_root, exist_ok=True)
        self.backend = StorageBackend(storage_root, require_mount=False)
        self.store = FileStore(os.path.join(self.tmp, "opendocs.sqlite3"), self.backend)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def put(self, user: str, path: str, content=b"") -> dict:
        if isinstance(content, str):
            content = content.encode("utf-8")
        return self.store.upload_simple(user, path, content)

    def note_by_path(self, index: dict, path: str) -> dict:
        for note in index["notes"]:
            if note["path"] == path:
                return note
        self.fail(f"note not found: {path}")

    def edge_pairs(self, index: dict) -> list[tuple[str, str]]:
        return [(e["source"], e["target"]) for e in index["graph"]["edges"]]


class NotesParsingTests(NotesTestBase):
    def test_chinese_spaces_frontmatter_tags_links_embeds_and_backlinks(self):
        self.put("u1", "图片/我的 图.png", b"\x89PNG\r\n\x1a\n")
        self.put("u1", "根目录.md", "# 根")
        self.put("u1", "笔记/另一篇.markdown", "# 另一篇\n[[中文 笔记]]")
        self.put("u1", "笔记/中文 笔记.md", """---
title: "中文标题"
aliases:
  - 别名一
  - "别名二"
tags: [标签, "alpha"]
---
# 被 frontmatter 覆盖

正文 #正文标签 #中文/子标签 #tag_1

[[笔记/另一篇]] [[另一篇|别名链接]]
![[图片/我的 图.png]]
[md链接](../根目录.md#foo)
![alt](图片/我的%20图.png?x=1#y)
[外链](https://example.com/a.md)
[锚点](#section)
[[缺失]]
""")
        index = NotesService(self.store).build_index("u1")
        self.assertEqual(index["version"], 1)
        note = self.note_by_path(index, "笔记/中文 笔记.md")
        self.assertEqual(note["title"], "中文标题")
        self.assertEqual(note["aliases"], ["别名一", "别名二"])
        self.assertEqual(note["tags"], ["标签", "alpha", "正文标签", "中文/子标签", "tag_1"])
        self.assertEqual(len(note["sha256"]), 64)
        self.assertTrue(all(c in "0123456789abcdef" for c in note["sha256"]))
        self.assertTrue(note["version_id"])
        self.assertTrue(note["updated_at"])

        outgoing = note["outgoing"]
        self.assertEqual(
            [(o["target"], o["resolved_path"], o["kind"], o["heading"], o["alias"], o["embed"])
             for o in outgoing],
            [
                ("笔记/另一篇", "笔记/另一篇.markdown", "note", "", "", False),
                ("另一篇", "笔记/另一篇.markdown", "note", "", "别名链接", False),
                ("图片/我的 图.png", "图片/我的 图.png", "attachment", "", "", True),
                ("../根目录.md", "根目录.md", "note", "foo", "", False),
                ("图片/我的 图.png", "图片/我的 图.png", "attachment", "", "", True),
            ],
        )
        self.assertEqual(note["unresolved"], [{
            "target": "缺失", "raw": "[[缺失]]", "heading": "", "block": "",
            "alias": "", "embed": False,
        }])

        other = self.note_by_path(index, "笔记/另一篇.markdown")
        self.assertEqual(other["title"], "另一篇")
        self.assertEqual(backlink_summary(note["backlinks"]), [
            ("笔记/另一篇.markdown", "另一篇", "", "", False),
        ])
        self.assertEqual(backlink_summary(other["backlinks"]), [
            ("笔记/中文 笔记.md", "中文标题", "", "", False),
            ("笔记/中文 笔记.md", "中文标题", "别名链接", "", False),
        ])

        # unreferenced? none: png is referenced; root and two notes exist.
        self.assertEqual(index["stats"]["notes"], 3)
        self.assertEqual(index["stats"]["attachments"], 1)
        self.assertEqual(index["stats"]["unresolved"], 1)
        self.assertEqual(index["stats"]["backlinks"], 4)
        self.assertEqual(index["stats"]["edges"], len(index["graph"]["edges"]))
        self.assertEqual(
            self.edge_pairs(index),
            [
                ("笔记/中文 笔记.md", "图片/我的 图.png"),
                ("笔记/中文 笔记.md", "根目录.md"),
                ("笔记/中文 笔记.md", "笔记/另一篇.markdown"),
                ("笔记/另一篇.markdown", "笔记/中文 笔记.md"),
            ],
        )
        nodes = {n["path"]: n for n in index["graph"]["nodes"]}
        self.assertEqual(sorted(nodes), sorted([
            "根目录.md", "笔记/中文 笔记.md", "笔记/另一篇.markdown", "图片/我的 图.png",
        ]))
        self.assertEqual(nodes["图片/我的 图.png"]["kind"], "attachment")
        self.assertEqual(nodes["图片/我的 图.png"]["title"], "我的 图.png")
        self.assertEqual(nodes["图片/我的 图.png"]["degree"], 1)
        self.assertEqual(nodes["根目录.md"]["degree"], 1)
        self.assertEqual(nodes["笔记/中文 笔记.md"]["degree"], 4)
        self.assertEqual(nodes["笔记/另一篇.markdown"]["degree"], 2)
        self.assertEqual(index["unresolved"], [{
            "from": "笔记/中文 笔记.md", "from_title": "中文标题", "target": "缺失",
            "raw": "[[缺失]]", "heading": "", "block": "", "alias": "", "embed": False,
        }])

    def test_code_blocks_inline_code_and_dedupe(self):
        self.put("u1", "real.md", "# Real Target")
        self.put("u1", "src.md", """---
title: Real
tags: [fm]
---
# Real Heading

```python
[[in-fence]] #fence-tag
[code](in-fence.md)
```
~~~md
[[in-tilde]] #tilde
~~~
inline `[[in-inline]]` and `#inline-tag` and `[x](in-inline.md)`.

[[real]] and [real](real.md) and #realtag
""")
        index = NotesService(self.store).build_index("u1")
        note = self.note_by_path(index, "src.md")
        self.assertEqual(note["title"], "Real")
        self.assertEqual(note["tags"], ["fm", "realtag"])
        self.assertEqual([(o["target"], o["resolved_path"]) for o in note["outgoing"]], [
            ("real", "real.md"),
            ("real.md", "real.md"),
        ])
        self.assertEqual(note["unresolved"], [])
        self.assertEqual(self.edge_pairs(index), [("src.md", "real.md")])
        target = self.note_by_path(index, "real.md")
        # same source links twice, but backlinks dedupe (from,heading,alias,embed)
        self.assertEqual(backlink_summary(target["backlinks"]), [("src.md", "Real", "", "", False)])

    def test_title_priority_and_tags_syntax(self):
        self.put("u1", "fallback.md", "no headings here")
        self.put("u1", "中文 文件名.markdown", "plain")
        self.put("u1", "heading.md", "### Not level one\n\n# 一级标题\n# 第二个")
        self.put("u1", "fm.md", """---
title: 'Quoted Title'
aliases:
  - A1
  - "A2"
tags:
  - t1
  - "#t2"
---
# Ignored
#正文/标签1 #u_2 #x-y
文字 #末尾
""")
        index = NotesService(self.store).build_index("u1")
        self.assertEqual(self.note_by_path(index, "fallback.md")["title"], "fallback")
        self.assertEqual(self.note_by_path(index, "中文 文件名.markdown")["title"], "中文 文件名")
        self.assertEqual(self.note_by_path(index, "heading.md")["title"], "一级标题")
        fm = self.note_by_path(index, "fm.md")
        self.assertEqual(fm["title"], "Quoted Title")
        self.assertEqual(fm["aliases"], ["A1", "A2"])
        self.assertEqual(fm["tags"], ["t1", "t2", "正文/标签1", "u_2", "x-y", "末尾"])

    def test_inline_and_block_frontmatter_lists(self):
        self.put("u1", "a.md", "---\nalias: [One, 'Two']\ntags: inline\n---\nbody")
        self.put("u1", "b.md", "---\naliases: [Three]\ntags:\n- one\n- two\n---\n")
        index = NotesService(self.store).build_index("u1")
        a = self.note_by_path(index, "a.md")
        self.assertEqual(a["title"], "a")
        self.assertEqual(a["aliases"], ["One", "Two"])
        self.assertEqual(a["tags"], ["inline"])
        b = self.note_by_path(index, "b.md")
        self.assertEqual(b["aliases"], ["Three"])
        self.assertEqual(b["tags"], ["one", "two"])


class NotesResolutionTests(NotesTestBase):
    def test_relative_root_basename_same_directory_and_ambiguity(self):
        self.put("u1", "a/target.md", "# A target")
        self.put("u1", "b/target.md", "# B target")
        self.put("u1", "b/sub/target.md", "# B sub target")
        self.put("u1", "b/source.md", """[[target]]
[[sub/target]]
[[a/target]]
[[../a/target]]
""")
        self.put("u1", "c/source.md", "[[target]]")
        index = NotesService(self.store).build_index("u1")
        b_src = self.note_by_path(index, "b/source.md")
        self.assertEqual([o["resolved_path"] for o in b_src["outgoing"]], [
            "b/target.md", "b/sub/target.md", "a/target.md", "a/target.md",
        ])
        c_src = self.note_by_path(index, "c/source.md")
        self.assertEqual([o["resolved_path"] for o in c_src["outgoing"]], ["a/target.md"])

    def test_extension_attachment_and_case_insensitive_basename(self):
        self.put("u1", "notes/Pic.png")
        self.put("u1", "notes/pic.png")
        self.put("u1", "notes/Target.MD", "# Upper")
        self.put("u1", "sub/src.md", "[[TARGET]] [[notes/pic.png]] ![[PIC.PNG]]")
        index = NotesService(self.store).build_index("u1")
        src = self.note_by_path(index, "sub/src.md")
        self.assertEqual([(o["target"], o["resolved_path"], o["kind"], o["embed"]) for o in src["outgoing"]], [
            ("TARGET", "notes/Target.MD", "note", False),
            ("notes/pic.png", "notes/pic.png", "attachment", False),
            ("PIC.PNG", "notes/Pic.png", "attachment", True),
        ])
        # Same-dir preference applies to extension-less note basename.
        self.put("u1", "sub/Target.md", "# Sub")
        index2 = NotesService(self.store).build_index("u1")
        self.assertEqual(self.note_by_path(index2, "sub/src.md")["outgoing"][0]["resolved_path"],
                         "sub/Target.md")

    def test_alias_matching_and_deterministic_tie_break(self):
        self.put("u1", "notes/one.md", "---\naliases: [Shared, AA]\n---\n")
        self.put("u1", "deep/two.md", "---\naliases: [AA]\n---\n")
        self.put("u1", "other/three.md", "---\naliases: [Shared]\n---\n")
        self.put("u1", "deep/src.md", "[[AA]] [[Shared]] [[aa.md]]")
        index = NotesService(self.store).build_index("u1")
        src = self.note_by_path(index, "deep/src.md")
        self.assertEqual([o["resolved_path"] for o in src["outgoing"]], [
            "deep/two.md", "notes/one.md", "deep/two.md",
        ])

    def test_markdown_url_handling(self):
        self.put("u1", "my note.md", "# Space")
        self.put("u1", "b.md", "# B")
        self.put("u1", "assets/pic.png", b"png")
        self.put("u1", "assets/doc.pdf", b"pdf")
        self.put("u1", "a.md", """---
tags: []
---
[space](my%20note.md)
[query](b.md?raw=1#frag)
[data](data:text/plain,hi)
[mail](mailto:a@example.com)
[web](HTTPS://example.com/a.md)
[anchor](#top)
![img](assets/pic.png)
[pdf](assets/doc.pdf)
[bracket](<b.md> "title")
""")
        index = NotesService(self.store).build_index("u1")
        note = self.note_by_path(index, "a.md")
        self.assertEqual([(o["target"], o["resolved_path"], o["kind"], o["embed"]) for o in note["outgoing"]], [
            ("my note.md", "my note.md", "note", False),
            ("b.md", "b.md", "note", False),
            ("assets/pic.png", "assets/pic.png", "attachment", True),
            ("assets/doc.pdf", "assets/doc.pdf", "attachment", True),
            ("b.md", "b.md", "note", False),
        ])
        self.assertEqual(note["unresolved"], [])

    def test_self_links_block_heading_and_unresolved_not_in_graph(self):
        self.put("u1", "a.md", """[[#简介]]
[[#^block-1]]
[[b#第二节|别名]]
[[missing#x|M]]
![[missing.png]]
""")
        index = NotesService(self.store).build_index("u1")
        note = self.note_by_path(index, "a.md")
        self.assertEqual(
            [(o["target"], o["resolved_path"], o["kind"], o["heading"], o["block"], o["alias"], o["embed"])
             for o in note["outgoing"]],
            [
                ("", "a.md", "note", "简介", "", "", False),
                ("", "a.md", "note", "", "block-1", "", False),
            ],
        )
        self.assertEqual([(u["target"], u["heading"], u["block"], u["alias"], u["embed"])
                          for u in note["unresolved"]], [
            ("b", "第二节", "", "别名", False),
            ("missing", "x", "", "M", False),
            ("missing.png", "", "", "", True),
        ])
        self.assertEqual(self.edge_pairs(index), [])
        nodes = index["graph"]["nodes"]
        self.assertEqual([n["path"] for n in nodes], ["a.md"])
        self.assertEqual(nodes[0]["degree"], 0)
        self.assertEqual(index["unresolved"], [
            {
                "from": "a.md", "from_title": "a", "target": "b", "raw": "[[b#第二节|别名]]",
                "heading": "第二节", "block": "", "alias": "别名", "embed": False,
            },
            {
                "from": "a.md", "from_title": "a", "target": "missing", "raw": "[[missing#x|M]]",
                "heading": "x", "block": "", "alias": "M", "embed": False,
            },
            {
                "from": "a.md", "from_title": "a", "target": "missing.png", "raw": "![[missing.png]]",
                "heading": "", "block": "", "alias": "", "embed": True,
            },
        ])
        self.assertEqual(index["stats"]["unresolved"], 3)

    def test_attachment_only_in_graph_when_referenced(self):
        self.put("u1", "a.md", "# A")
        self.put("u1", "unused.png", b"unused")
        self.put("u1", "used.png", b"used")
        self.put("u1", "b.md", "![[used.png]]")
        index = NotesService(self.store).build_index("u1")
        paths = [n["path"] for n in index["graph"]["nodes"]]
        self.assertEqual(paths, ["a.md", "b.md", "used.png"])
        self.assertEqual(index["stats"]["attachments"], 2)
        self.assertEqual(index["stats"]["edges"], 1)

    def test_sorting_and_graph_degree_across_folders(self):
        self.put("u1", "z.md", "[[m]] [[a]] [[m]]")
        self.put("u1", "m.md", "[[a]]")
        self.put("u1", "a.md", "# A")
        self.put("u1", "sub/a.md", "# Sub A")
        index = NotesService(self.store).build_index("u1")
        self.assertEqual([n["path"] for n in index["notes"]], ["a.md", "m.md", "sub/a.md", "z.md"])
        self.assertEqual([n["path"] for n in index["graph"]["nodes"]], ["a.md", "m.md", "sub/a.md", "z.md"])
        self.assertEqual(self.edge_pairs(index), [
            ("m.md", "a.md"),
            ("z.md", "a.md"),
            ("z.md", "m.md"),
        ])
        nodes = {n["path"]: n for n in index["graph"]["nodes"]}
        self.assertEqual(nodes["a.md"]["degree"], 2)
        self.assertEqual(nodes["m.md"]["degree"], 2)
        self.assertEqual(nodes["z.md"]["degree"], 2)
        self.assertEqual(nodes["sub/a.md"]["degree"], 0)


class NotesCacheTests(NotesTestBase):
    def make_counting(self):
        reads = []
        manifests = []

        class CountingStore:
            def __init__(self, inner):
                self.inner = inner

            def manifest(self, user):
                manifests.append(user)
                return self.inner.manifest(user)

            def read_content(self, user, path, **kwargs):
                reads.append((user, path))
                return self.inner.read_content(user, path, **kwargs)

        return CountingStore(self.store), reads, manifests

    def test_cache_hit_and_invalidation_on_create_update_delete_move(self):
        store, reads, manifests = self.make_counting()
        service = NotesService(store, cache_size=4)
        self.put("u1", "a.md", "# A\n[[b]]")
        self.put("u1", "b.md", "# B")

        first = service.build_index("u1")
        self.assertEqual(len(manifests), 1)
        self.assertEqual(sorted(p for _, p in reads), ["a.md", "b.md"])
        self.assertEqual(self.note_by_path(first, "a.md")["outgoing"][0]["resolved_path"], "b.md")

        # Cache hit: manifest still read, note contents not re-read.
        second = service.build_index("u1")
        self.assertEqual(second, first)
        self.assertEqual(len(manifests), 2)
        self.assertEqual(len(reads), 2)

        # Mutating the returned value must not poison the cache.
        second["notes"][0]["title"] = "MUTATED"
        third = service.build_index("u1")
        self.assertNotEqual(third["notes"][0]["title"], "MUTATED")

        # Update content -> new version invalidates cache and re-parses.
        version_id = self.note_by_path(first, "a.md")["version_id"]
        updated_bytes = "# A2\n[[b]]\n[[missing]]".encode("utf-8")
        self.store.create_file_version(
            "u1", "a.md",
            blocks=self._blocks_for("u1", updated_bytes),
            size=len(updated_bytes),
            sha256=sha256_hex(updated_bytes),
            base_version_id=version_id,
            source="web",
        )
        updated = service.build_index("u1")
        a = self.note_by_path(updated, "a.md")
        self.assertEqual(a["title"], "A2")
        self.assertEqual(len(a["unresolved"]), 1)
        self.assertGreater(len(reads), 2)

        # Delete b.md -> cache invalidates, link becomes unresolved, backlinks drop.
        self.store.delete_path("u1", "b.md")
        after_delete = service.build_index("u1")
        self.assertEqual([n["path"] for n in after_delete["notes"]], ["a.md"])
        self.assertEqual(after_delete["stats"]["unresolved"], 2)

        # Move a.md -> path changes with same file_id/version/sha/size, must refresh.
        # First restore a state with a resolvable link: use a fresh note too.
        self.put("u1", "c.md", "# C\n[[a2]]")
        before_move = service.build_index("u1")
        self.assertEqual(self.note_by_path(before_move, "c.md")["unresolved"][0]["target"], "a2")
        self.store.move("u1", "a.md", "dir/a2.md")
        after_move = service.build_index("u1")
        paths = [n["path"] for n in after_move["notes"]]
        self.assertEqual(paths, ["c.md", "dir/a2.md"])
        c = self.note_by_path(after_move, "c.md")
        self.assertEqual(c["outgoing"][0]["resolved_path"], "dir/a2.md")
        self.assertEqual(c["unresolved"], [])

    def _blocks_for(self, user, data: bytes) -> list[dict]:
        from opendocs.common import chunk_bytes
        blocks = []
        for chunk in chunk_bytes(data):
            sha = sha256_hex(chunk)
            self.backend.write_block(user, sha, chunk)
            blocks.append({"sha256": sha, "size": len(chunk)})
        return blocks

    def test_multiuser_isolation_and_lru_eviction(self):
        store, reads, _ = self.make_counting()
        service = NotesService(store, cache_size=2)
        self.put("u1", "one.md", "[[u2]]")
        self.put("u2", "one.md", "[[u1]]")
        self.put("u3", "three.md", "# Three")

        i1 = service.build_index("u1")
        i2 = service.build_index("u2")
        self.assertEqual([n["path"] for n in i1["notes"]], ["one.md"])
        self.assertEqual([n["path"] for n in i2["notes"]], ["one.md"])
        self.assertEqual(i1["notes"][0]["unresolved"][0]["target"], "u2")
        self.assertEqual(i2["notes"][0]["unresolved"][0]["target"], "u1")
        self.assertEqual(len(reads), 2)

        # Touch u1 so recency is [u2, u1]; building u3 evicts u2, keeps u1.
        service.build_index("u1")
        self.assertEqual(len(reads), 2)
        service.build_index("u3")
        self.assertEqual(len(reads), 3)
        service.build_index("u1")
        self.assertEqual(len(reads), 3)
        # u2 was evicted, so building it again performs a fresh read.
        service.build_index("u2")
        self.assertEqual(len(reads), 4)
        self.assertEqual(service.build_index("u1")["notes"][0]["path"], "one.md")

    def test_thread_safety(self):
        service = NotesService(self.store, cache_size=4)
        self.put("u1", "a.md", "# A\n[[b]]")
        self.put("u1", "b.md", "# B")
        self.put("u2", "x.md", "# X")
        results: list[dict] = []
        errors: list[BaseException] = []
        lock = threading.Lock()

        def worker(user):
            try:
                for _ in range(8):
                    data = service.build_index(user)
                    with lock:
                        results.append((user, data))
            except BaseException as exc:  # pragma: no cover - failure path
                with lock:
                    errors.append(exc)

        threads = [
            threading.Thread(target=worker, args=("u1" if i % 2 == 0 else "u2",))
            for i in range(8)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 64)
        for user, data in results:
            if user == "u1":
                self.assertEqual([n["path"] for n in data["notes"]], ["a.md", "b.md"])
                self.assertEqual(self.edge_pairs(data), [("a.md", "b.md")])
            else:
                self.assertEqual([n["path"] for n in data["notes"]], ["x.md"])

    def test_invalid_cache_size_and_zero_cache(self):
        with self.assertRaises(NotesError) as cm:
            NotesService(self.store, cache_size=-1)
        self.assertEqual(cm.exception.status, 400)
        self.assertEqual(cm.exception.code, "invalid_cache_size")
        store, reads, _ = self.make_counting()
        service = NotesService(store, cache_size=0)
        self.put("u1", "a.md", "# A")
        service.build_index("u1")
        service.build_index("u1")
        self.assertEqual(len(reads), 2)


def backlink_summary(backlinks: list[dict]) -> list[tuple]:
    return [
        (b["from"], b["from_title"], b["alias"], b["heading"], b["embed"])
        for b in backlinks
    ]


if __name__ == "__main__":
    unittest.main()
