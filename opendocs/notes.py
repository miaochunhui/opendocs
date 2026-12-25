"""Obsidian-style notes index: wikilinks, tags, backlinks and graph.

This module is intentionally read-only: it reads the manifest and note contents
through the existing :class:`FileStore` API and never mutates the store.
"""
from __future__ import annotations

import copy
import re
import threading
import unicodedata
import urllib.parse
from collections import OrderedDict, defaultdict


class NotesError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message or "")


NOTE_EXTENSIONS = (".md", ".markdown")

_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*(.*)$")
_INLINE_CODE_RE = re.compile(r"(`+)(.*?)\1")
_HEADING_RE = re.compile(r"^ {0,3}#[ \t]+(.+?)\s*$")
_LINK_RE = re.compile(
    r"(!?)\[\[([^\]\n]+)\]\]"
    r"|(!?)\[([^\]\n]*)\]\(([^)\n]+)\)"
)
_TAG_RE = re.compile(r"(?:^|\s)#([\w\-/]+)")
_FM_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)?---[ \t]*(?:\n|\Z)", re.DOTALL)
_URL_TITLE_RE = re.compile(r"^(.*?)\s+(?:\"[^\"]*\"|'[^']*')\s*$")
_ALIAS_SEP_RE = re.compile(r"[,，]")


def _strip_quotes(value) -> str:
    text = str(value if value is not None else "").strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        return text[1:-1]
    return text


def _is_note_path(path: str) -> bool:
    lower = path.lower()
    return lower.endswith(NOTE_EXTENSIONS)


def _stem(name: str) -> str:
    lower = name.lower()
    for ext in NOTE_EXTENSIONS:
        if lower.endswith(ext):
            return name[: -len(ext)]
    return name


def _split_ext(name: str) -> tuple[str, str]:
    idx = name.rfind(".")
    if 0 < idx < len(name) - 1:
        return name[:idx], name[idx:]
    return name, ""


def _normalize_alias(value) -> str:
    text = unicodedata.normalize("NFKC", str(value if value is not None else "")).strip()
    text = text.replace("\\", "/")
    lower = text.lower()
    for ext in NOTE_EXTENSIONS:
        if lower.endswith(ext):
            text = text[: -len(ext)]
            break
    return text.lower()


def _mask_inline_code(line: str) -> str:
    return _INLINE_CODE_RE.sub(lambda m: " " * len(m.group(0)), line)


def _extract_frontmatter(source: str) -> tuple[dict, str]:
    match = _FM_RE.match(source)
    if not match:
        return {}, source
    raw = match.group(1) or ""
    data: dict = {}
    current_key: str | None = None
    for line in raw.split("\n"):
        stripped = line.strip()
        if not stripped or line.lstrip().startswith("#"):
            continue
        list_item = re.match(r"^\s*-\s*(.*)$", line)
        if list_item and current_key is not None:
            item = _strip_quotes(list_item.group(1).strip())
            existing = data.get(current_key)
            if not isinstance(existing, list):
                if existing in (None, ""):
                    existing = []
                else:
                    existing = [existing]
                data[current_key] = existing
            existing.append(item)
            continue
        field = re.match(r"^([^:#][^:]*):(?:\s*(.*))?$", line)
        if not field:
            continue
        key = field.group(1).strip().lower()
        value = (field.group(2) or "").strip()
        if value.startswith("[") and value.endswith("]"):
            inner = value[1:-1]
            items = [_strip_quotes(part.strip()) for part in _ALIAS_SEP_RE.split(inner)]
            data[key] = [item for item in items if item]
        else:
            data[key] = _strip_quotes(value)
        current_key = key
    return data, source[match.end():]


def _frontmatter_title(data: dict) -> str:
    value = data.get("title", "")
    if isinstance(value, list):
        value = value[0] if value else ""
    return _strip_quotes(value).strip()


def _frontmatter_aliases(data: dict) -> list[str]:
    aliases: list[str] = []
    seen: set[str] = set()
    for key in ("aliases", "alias"):
        raw = data.get(key)
        if raw is None or raw == "":
            continue
        if isinstance(raw, list):
            values = raw
        else:
            values = _ALIAS_SEP_RE.split(str(raw))
        for value in values:
            alias = _strip_quotes(value).strip()
            if not alias:
                continue
            norm = unicodedata.normalize("NFKC", alias).lower()
            if norm in seen:
                continue
            seen.add(norm)
            aliases.append(alias)
    return aliases


def _frontmatter_tags(data: dict) -> list[str]:
    raw = data.get("tags")
    if raw is None or raw == "" or raw == []:
        raw = data.get("tag")
    if raw is None or raw == "" or raw == []:
        return []
    if isinstance(raw, list):
        values = raw
    else:
        values = _ALIAS_SEP_RE.split(str(raw))
    tags: list[str] = []
    seen: set[str] = set()
    for value in values:
        tag = _strip_quotes(value).strip().lstrip("#")
        tag = re.sub(r"\s+", "", tag)
        if not tag or tag in seen:
            continue
        seen.add(tag)
        tags.append(tag)
    return tags


def _parse_wikilink(body: str, embed: bool, raw: str) -> dict:
    body = body.strip()
    alias = ""
    pipe = body.find("|")
    if pipe >= 0:
        alias = body[pipe + 1:].strip()
        body = body[:pipe]
    heading = ""
    block = ""
    hash_at = body.find("#")
    if hash_at >= 0:
        fragment = body[hash_at + 1:].strip()
        body = body[:hash_at]
        if fragment.startswith("^"):
            block = fragment[1:].strip()
        else:
            heading = fragment
    target = body.strip().replace("\\", "/")
    return {
        "target": target,
        "raw": raw,
        "heading": heading,
        "block": block,
        "alias": alias,
        "embed": bool(embed),
        "_wiki": True,
        "_image": bool(embed),
    }


def _parse_markdown_link(text: str, raw_url: str, image: bool, raw: str) -> dict | None:
    url = raw_url.strip()
    if url.startswith("<"):
        end = url.find(">")
        if end > 0:
            url = url[1:end].strip()
    else:
        title_match = _URL_TITLE_RE.match(url)
        if title_match:
            url = title_match.group(1).strip()
    if not url:
        return None
    decoded = urllib.parse.unquote(url).strip()
    if not decoded or decoded.startswith("#"):
        return None
    if decoded.startswith("//"):
        return None
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", decoded):
        return None
    fragment = ""
    if "#" in decoded:
        decoded, fragment = decoded.split("#", 1)
    if "?" in decoded:
        decoded = decoded.split("?", 1)[0]
    decoded = decoded.strip()
    fragment = fragment.strip()
    if not decoded:
        return None
    heading = fragment
    block = ""
    if fragment.startswith("^"):
        block = fragment[1:]
        heading = ""
    decoded = decoded.replace("\\", "/")
    _, ext = _split_ext(decoded.rsplit("/", 1)[-1])
    embed = bool(image) or (bool(ext) and ext.lower() not in NOTE_EXTENSIONS)
    if embed:
        heading = ""
        block = ""
    return {
        "target": decoded,
        "raw": raw,
        "heading": heading,
        "block": block,
        "alias": "",
        "embed": embed,
        "_wiki": False,
        "_image": bool(image),
    }


def _parse_note_text(content: str, path: str) -> dict:
    normalized = content.replace("\r\n", "\n").replace("\r", "\n")
    data, body = _extract_frontmatter(normalized)
    fm_title = _frontmatter_title(data)
    aliases = _frontmatter_aliases(data)
    tags = _frontmatter_tags(data)

    first_heading = ""
    links: list[dict] = []
    in_fence: tuple[str, int] | None = None
    for line in body.split("\n"):
        fence = _FENCE_RE.match(line)
        if in_fence is not None:
            if (fence is not None and fence.group(1)[0] == in_fence[0]
                    and len(fence.group(1)) >= in_fence[1]
                    and not fence.group(2).strip()):
                in_fence = None
            continue
        if fence is not None:
            char = fence.group(1)[0]
            info = fence.group(2)
            # Backtick fence info strings may not contain backticks; a line
            # such as ```code``` is inline code, not a fence.
            if not (char == "`" and "`" in info):
                in_fence = (char, len(fence.group(1)))
                continue

        if not first_heading:
            heading_match = _HEADING_RE.match(line)
            if heading_match:
                heading_text = heading_match.group(1).strip()
                heading_text = re.sub(r"[ \t]+#+[ \t]*$", "", heading_text).strip()
                heading_text = re.sub(r"[ \t]+\^[\w-]+$", "", heading_text).strip()
                if heading_text:
                    first_heading = heading_text

        masked = _mask_inline_code(line)
        for match in _LINK_RE.finditer(masked):
            raw = line[match.start():match.end()]
            if match.group(2) is not None:
                links.append(_parse_wikilink(match.group(2), bool(match.group(1)), raw))
            else:
                parsed = _parse_markdown_link(
                    match.group(4), match.group(5), bool(match.group(3)), raw
                )
                if parsed is not None:
                    links.append(parsed)
        for tag_match in _TAG_RE.finditer(masked):
            tag = tag_match.group(1)
            if tag and tag not in tags:
                tags.append(tag)

    title = fm_title or first_heading or _stem(path.rsplit("/", 1)[-1])
    return {"title": title, "aliases": aliases, "tags": tags, "links": links}


class _NoteRecord:
    __slots__ = ("path", "dir", "name", "stem", "title", "aliases", "tags",
                 "size", "sha256", "version_id", "created_at", "updated_at", "links")

    def __init__(self, entry: dict):
        path = str(entry.get("path", ""))
        self.path = path
        self.dir = path.rsplit("/", 1)[0] if "/" in path else ""
        self.name = path.rsplit("/", 1)[-1]
        self.stem = _stem(self.name)
        self.title = self.stem
        self.aliases: list[str] = []
        self.tags: list[str] = []
        self.size = int(entry.get("size") or 0)
        self.sha256 = str(entry.get("sha256") or "")
        self.version_id = entry.get("current_version_id") or ""
        self.created_at = str(entry.get("created_at") or "")
        self.updated_at = str(entry.get("updated_at") or "")
        self.links: list[dict] = []


class _AttachmentRecord:
    __slots__ = ("path", "dir", "name", "size", "sha256", "version_id", "updated_at")

    def __init__(self, entry: dict):
        path = str(entry.get("path", ""))
        self.path = path
        self.dir = path.rsplit("/", 1)[0] if "/" in path else ""
        self.name = path.rsplit("/", 1)[-1]
        self.size = int(entry.get("size") or 0)
        self.sha256 = str(entry.get("sha256") or "")
        self.version_id = entry.get("current_version_id") or ""
        self.updated_at = str(entry.get("updated_at") or "")


class NotesService:
    def __init__(self, store, *, cache_size: int = 16):
        if not isinstance(cache_size, int) or isinstance(cache_size, bool) or cache_size < 0:
            raise NotesError(400, "invalid_cache_size", "cache_size must be a non-negative integer")
        self.store = store
        self.cache_size = int(cache_size)
        self._lock = threading.RLock()
        self._cache: OrderedDict[str, tuple[tuple, dict]] = OrderedDict()

    @staticmethod
    def _fingerprint(entries: list[dict]) -> tuple:
        rows = []
        for entry in entries:
            rows.append((
                str(entry.get("file_id") or ""),
                str(entry.get("path") or ""),
                str(entry.get("kind") or ""),
                str(entry.get("current_version_id") or ""),
                str(entry.get("sha256") or ""),
                int(entry.get("size") or 0),
            ))
        rows.sort()
        return tuple(rows)

    def build_index(self, user_id: str) -> dict:
        with self._lock:
            if not isinstance(user_id, str) or not user_id:
                raise NotesError(400, "invalid_user_id", "invalid user id")
            manifest = self.store.manifest(user_id)
            entries = manifest.get("entries") or []
            fingerprint = self._fingerprint(entries)
            if self.cache_size > 0:
                cached = self._cache.get(user_id)
                if cached is not None and cached[0] == fingerprint:
                    self._cache.move_to_end(user_id)
                    return copy.deepcopy(cached[1])
            result = self._build_index(user_id, entries)
            if self.cache_size > 0:
                self._cache[user_id] = (fingerprint, result)
                self._cache.move_to_end(user_id)
                while len(self._cache) > self.cache_size:
                    self._cache.popitem(last=False)
            return copy.deepcopy(result)

    # ------------------------------------------------------------------
    # index construction
    # ------------------------------------------------------------------
    def _build_index(self, user_id: str, entries: list[dict]) -> dict:
        notes: dict[str, _NoteRecord] = {}
        attachments: dict[str, _AttachmentRecord] = {}
        for entry in entries:
            if entry.get("kind") != "file":
                continue
            path = str(entry.get("path") or "")
            if not path:
                continue
            if _is_note_path(path):
                notes[path] = _NoteRecord(entry)
            else:
                attachments[path] = _AttachmentRecord(entry)

        note_paths = sorted(notes)
        for path in note_paths:
            rec = notes[path]
            data = self.store.read_content(user_id, path)
            if isinstance(data, (bytes, bytearray, memoryview)):
                text = bytes(data).decode("utf-8", errors="replace")
            else:
                text = str(data or "")
            parsed = _parse_note_text(text, path)
            rec.title = parsed["title"]
            rec.aliases = parsed["aliases"]
            rec.tags = parsed["tags"]
            rec.links = parsed["links"]

        by_path: dict[str, tuple[str, object]] = {}
        by_lower: dict[str, list[tuple[str, object]]] = defaultdict(list)
        for path in note_paths:
            item = ("note", notes[path])
            by_path[path] = item
            by_lower[path.lower()].append(item)
        for path in sorted(attachments):
            item = ("attachment", attachments[path])
            by_path[path] = item
            by_lower[path.lower()].append(item)
        for key in by_lower:
            by_lower[key].sort(key=lambda it: it[1].path)

        alias_index: dict[str, list[_NoteRecord]] = defaultdict(list)
        for path in note_paths:
            rec = notes[path]
            seen = set()
            for alias in rec.aliases:
                key = _normalize_alias(alias)
                if not key or key in seen:
                    continue
                seen.add(key)
                alias_index[key].append(rec)

        def lookup_path(candidate: str):
            if not candidate:
                return None
            hit = by_path.get(candidate)
            if hit is not None:
                return hit
            matches = by_lower.get(candidate.lower())
            if matches:
                return matches[0]
            return None

        def path_variants(candidate: str) -> list[str]:
            if not candidate:
                return []
            _, ext = _split_ext(candidate.rsplit("/", 1)[-1])
            if ext:
                return [candidate]
            return [candidate + ".md", candidate + ".markdown"]

        def join_relative(base_dir: str, target: str) -> str | None:
            if target.startswith("/"):
                parts: list[str] = []
                target = target.lstrip("/")
            else:
                parts = [p for p in base_dir.split("/") if p] if base_dir else []
            for seg in target.split("/"):
                if seg in ("", "."):
                    continue
                if seg == "..":
                    if not parts:
                        return None
                    parts.pop()
                else:
                    parts.append(seg)
            return "/".join(parts) if parts else None

        def normalize_root_target(target: str) -> str | None:
            return join_relative("", target)

        def pick_candidate(candidates: list[object], source_dir: str):
            if not candidates:
                return None
            return sorted(
                candidates,
                key=lambda rec: (
                    0 if rec.dir.lower() == source_dir.lower() else 1,
                    len(rec.path),
                    rec.path,
                ),
            )[0]

        def resolve(source: _NoteRecord, link: dict):
            target = link["target"]
            if link.get("_wiki") and target == "":
                return ("note", source)
            if not target:
                return None

            # 1) relative to source note directory
            rel = join_relative(source.dir, target)
            if rel:
                for cand in path_variants(rel):
                    hit = lookup_path(cand)
                    if hit is not None:
                        return hit

            # 2) from root
            root = normalize_root_target(target)
            if root and root != rel:
                for cand in path_variants(root):
                    hit = lookup_path(cand)
                    if hit is not None:
                        return hit

            # 3) basename match (case-insensitive)
            base_name = target.rsplit("/", 1)[-1]
            if base_name:
                _, ext = _split_ext(base_name)
                if ext:
                    hits = []
                    for path in note_paths:
                        if notes[path].name.lower() == base_name.lower():
                            hits.append(notes[path])
                    for path in sorted(attachments):
                        if attachments[path].name.lower() == base_name.lower():
                            hits.append(attachments[path])
                    picked = pick_candidate(hits, source.dir)
                    if picked is not None:
                        return ("attachment" if isinstance(picked, _AttachmentRecord) else "note", picked)
                else:
                    hits = [
                        notes[path] for path in note_paths
                        if notes[path].stem.lower() == base_name.lower()
                    ]
                    picked = pick_candidate(hits, source.dir)
                    if picked is not None:
                        return ("note", picked)

            # 4) alias match
            alias_key = _normalize_alias(target)
            if alias_key:
                hits = alias_index.get(alias_key) or []
                picked = pick_candidate(hits, source.dir)
                if picked is not None:
                    return ("note", picked)
            return None

        note_payload: dict[str, dict] = {}
        unresolved_global: list[dict] = []
        edge_map: OrderedDict[tuple[str, str], dict] = OrderedDict()
        referenced_attachments: set[str] = set()

        for path in note_paths:
            rec = notes[path]
            outgoing: list[dict] = []
            unresolved: list[dict] = []
            seen_out: set[tuple] = set()
            seen_unresolved: set[tuple] = set()
            for link in rec.links:
                target = link["target"]
                resolved = resolve(rec, link)
                if resolved is None:
                    unc = {
                        "target": target,
                        "raw": link["raw"],
                        "heading": link["heading"],
                        "block": link["block"],
                        "alias": link["alias"],
                        "embed": bool(link["embed"]),
                    }
                    key = (
                        unc["target"], unc["raw"], unc["heading"], unc["block"],
                        unc["alias"], unc["embed"],
                    )
                    if key in seen_unresolved:
                        continue
                    seen_unresolved.add(key)
                    unresolved.append(unc)
                    unresolved_global.append({
                        "from": rec.path,
                        "from_title": rec.title,
                        **unc,
                    })
                    continue

                kind, target_rec = resolved
                embed = bool(link["embed"])
                if kind == "attachment":
                    embed = True if not link.get("_wiki") or link.get("_image") else embed
                    referenced_attachments.add(target_rec.path)

                out_key = (
                    target, link["raw"], link["heading"], link["block"],
                    link["alias"], embed,
                )
                if out_key in seen_out:
                    continue
                seen_out.add(out_key)
                outgoing.append({
                    "target": target,
                    "raw": link["raw"],
                    "resolved_path": target_rec.path,
                    "kind": kind,
                    "heading": link["heading"],
                    "block": link["block"],
                    "alias": link["alias"],
                    "embed": embed,
                })

                if target_rec.path != rec.path:
                    edge_key = (rec.path, target_rec.path)
                    if edge_key not in edge_map:
                        edge_map[edge_key] = {
                            "source": rec.path,
                            "target": target_rec.path,
                            "kind": kind,
                            "embed": embed,
                            "alias": link["alias"],
                            "heading": link["heading"],
                        }

            note_payload[path] = {
                "path": rec.path,
                "title": rec.title,
                "aliases": list(rec.aliases),
                "tags": list(rec.tags),
                "size": rec.size,
                "sha256": rec.sha256,
                "version_id": rec.version_id,
                "created_at": rec.created_at,
                "updated_at": rec.updated_at,
                "outgoing": outgoing,
                "unresolved": unresolved,
                "backlinks": [],
            }

        # backlinks (notes only, deduped by from/heading/alias/embed)
        backlink_seen: dict[str, set[tuple]] = defaultdict(set)
        for path in note_paths:
            rec = notes[path]
            payload = note_payload[path]
            for out in payload["outgoing"]:
                if out["kind"] != "note":
                    continue
                dest = out["resolved_path"]
                if dest == path or dest not in note_payload:
                    continue
                key = (path, out["heading"], out["alias"], out["embed"])
                if key in backlink_seen[dest]:
                    continue
                backlink_seen[dest].add(key)
                note_payload[dest]["backlinks"].append({
                    "from": path,
                    "from_title": rec.title,
                    "alias": out["alias"],
                    "heading": out["heading"],
                    "embed": out["embed"],
                })

        notes_list = [note_payload[path] for path in note_paths]

        graph_nodes: list[dict] = []
        for path in note_paths:
            rec = notes[path]
            payload = note_payload[path]
            graph_nodes.append({
                "id": rec.path,
                "path": rec.path,
                "title": rec.title,
                "kind": "note",
                "tags": list(rec.tags),
                "aliases": list(rec.aliases),
                "degree": 0,
                "size": rec.size,
            })
        for path in sorted(referenced_attachments):
            arec = attachments[path]
            graph_nodes.append({
                "id": arec.path,
                "path": arec.path,
                "title": arec.name,
                "kind": "attachment",
                "tags": [],
                "aliases": [],
                "degree": 0,
                "size": arec.size,
            })
        node_by_id = {node["id"]: node for node in graph_nodes}

        edges = sorted(edge_map.values(), key=lambda e: (e["source"], e["target"]))
        for edge in edges:
            src_node = node_by_id.get(edge["source"])
            dst_node = node_by_id.get(edge["target"])
            if src_node is not None:
                src_node["degree"] += 1
            if dst_node is not None:
                dst_node["degree"] += 1
        graph_nodes.sort(key=lambda node: node["path"])

        unresolved_global.sort(key=lambda u: (
            u["from"], u["target"], u["raw"], u["heading"], u["block"],
            u["alias"], u["embed"],
        ))
        backlinks_total = sum(len(n["backlinks"]) for n in notes_list)
        return {
            "version": 1,
            "stats": {
                "notes": len(notes_list),
                "attachments": len(attachments),
                "edges": len(edges),
                "unresolved": len(unresolved_global),
                "backlinks": backlinks_total,
            },
            "notes": notes_list,
            "graph": {
                "nodes": graph_nodes,
                "edges": edges,
            },
            "unresolved": unresolved_global,
        }
