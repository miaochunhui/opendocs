#!/usr/bin/env python3
"""Static self-check for opendocs/web (stdlib only, no server required).

Checks:
  * required files and relative asset references
  * HTML id uniqueness and every JS getElementById target exists in HTML
  * no external URLs / CDN, no inline script or event handlers
  * no localStorage/sessionStorage, no innerHTML/document.write/eval sinks
  * all api/v1 paths used by the UI are in the documented allowlist
  * required feature markers (CSRF header, credential mode, endpoints)
  * notes/graph feature markers and required view ids
  * `node --check app.js` and `node --check notes.js` when node is available
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent

ALLOWED_ENDPOINTS = {
    "api/v1/auth/login",
    "api/v1/auth/me",
    "api/v1/auth/refresh",
    "api/v1/auth/logout",
    "api/v1/devices",
    "api/v1/files",
    "api/v1/files/mkdir",
    "api/v1/files/upload",
    "api/v1/files/meta",
    "api/v1/files/download",
    "api/v1/files/versions",
    "api/v1/files/restore",
    "api/v1/files/delete",
    "api/v1/trash",
    "api/v1/trash/restore",
    "api/v1/trash/purge",
    "api/v1/export",
    "api/v1/docs/open",
    "api/v1/docs/new",
    "api/v1/health",
    "api/v1/notes/index",
}

REQUIRED_ENDPOINTS = {
    "api/v1/auth/login",
    "api/v1/auth/me",
    "api/v1/auth/refresh",
    "api/v1/auth/logout",
    "api/v1/devices",
    "api/v1/files",
    "api/v1/files/mkdir",
    "api/v1/files/upload",
    "api/v1/files/meta",
    "api/v1/files/download",
    "api/v1/files/versions",
    "api/v1/files/restore",
    "api/v1/files/delete",
    "api/v1/trash",
    "api/v1/trash/restore",
    "api/v1/trash/purge",
    "api/v1/export",
    "api/v1/docs/open",
    "api/v1/docs/new",
    "api/v1/health",
    "api/v1/notes/index",
}


class PageParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.ids: list[str] = []
        self.scripts: list[str] = []
        self.asset_refs: list[str] = []
        self.errors: list[str] = []
        self._inline_script = False
        self._inline_script_data: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if "id" in attr_map:
            self.ids.append(attr_map["id"])
        for name in attr_map:
            if name.startswith("on"):
                self.errors.append(f"inline event handler: <{tag} {name}>")
        if tag == "script":
            src = attr_map.get("src", "")
            if src:
                self.scripts.append(src)
                self.asset_refs.append(src)
            else:
                self._inline_script = True
                self._inline_script_data = []
        elif tag == "link":
            href = attr_map.get("href", "")
            if href:
                self.asset_refs.append(href)
        elif tag in {"img", "iframe", "audio", "video", "source"}:
            src = attr_map.get("src", "")
            if src:
                self.asset_refs.append(src)
        elif tag == "a" and attr_map.get("href"):
            self.asset_refs.append(attr_map["href"])

    def handle_endtag(self, tag: str) -> None:
        if tag == "script" and self._inline_script:
            self._inline_script = False
            if "".join(self._inline_script_data).strip():
                self.errors.append("inline script content found")

    def handle_data(self, data: str) -> None:
        if self._inline_script:
            self._inline_script_data.append(data)


def main() -> int:
    errors: list[str] = []
    for name in ("index.html", "app.js", "notes.js", "style.css"):
        if not (HERE / name).is_file():
            errors.append(f"missing file: {name}")
    if errors:
        print("\n".join(errors))
        return 1

    html = (HERE / "index.html").read_text(encoding="utf-8")
    js_files = {
        "app.js": (HERE / "app.js").read_text(encoding="utf-8"),
        "notes.js": (HERE / "notes.js").read_text(encoding="utf-8"),
    }
    app_js = js_files["app.js"]
    notes_js = js_files["notes.js"]
    js = app_js + "\n" + notes_js
    css = (HERE / "style.css").read_text(encoding="utf-8")

    parser = PageParser()
    parser.feed(html)
    errors.extend(parser.errors)

    # Duplicate ids and unique id set.
    seen: set[str] = set()
    for ident in parser.ids:
        if ident in seen:
            errors.append(f"duplicate HTML id: {ident}")
        seen.add(ident)
    if not seen:
        errors.append("index.html has no ids")

    # Every JS element lookup must exist in index.html.
    js_ids = set(re.findall(r"getElementById\(\s*['\"]([^'\"]+)['\"]\s*\)", js))
    js_ids |= set(re.findall(r"querySelector(?:All)?\(\s*['\"]#([A-Za-z0-9_-]+)['\"]\s*\)", js))
    # The app uses a local `$('id')` helper; collect its literal lookups too.
    js_ids |= set(re.findall(r"\$\(\s*['\"]([^'\"]+)['\"]\s*\)", js))
    # Confirm each file's `$` helper delegates to getElementById.
    for fname, source in js_files.items():
        if not re.search(r"function\s+\$\([^)]*\)\s*\{\s*return\s+document\.getElementById\(", source):
            errors.append(f"{fname} `$` helper must use document.getElementById")
    if len(js_ids) < 20:
        errors.append(f"unexpectedly few JS id references: {len(js_ids)}")
    for ident in sorted(js_ids - seen):
        errors.append(f"app.js references missing HTML id: {ident}")

    # Relative assets only; no external URLs/CDN.
    for ref in parser.asset_refs:
        if ref.startswith(("http://", "https://", "//", "/")):
            if ref.startswith("/api/v1/"):
                errors.append(f"HTML asset/API reference must be relative: {ref}")
            else:
                errors.append(f"HTML reference must be relative: {ref}")
    if "style.css" not in parser.asset_refs:
        errors.append("index.html must reference style.css")
    if "app.js" not in parser.asset_refs:
        errors.append("index.html must reference app.js")
    if "notes.js" not in parser.asset_refs:
        errors.append("index.html must reference notes.js")
    if not parser.scripts or parser.scripts != ["notes.js", "app.js"]:
        errors.append(f"unexpected script tags: {parser.scripts}")
    if re.search(r"https?://", html + "\n" + js + "\n" + css):
        errors.append("external http(s) URL found in web assets")
    if re.search(r"url\(\s*['\"]?(?:https?:)?//", css, re.I):
        errors.append("external CSS url() found")
    if re.search(r"['\"`]/api/v1/", js):
        errors.append("app.js must use relative api/v1 paths (no leading slash)")
    if re.search(r"<script[^>]*>\s*[^<\s]", html, re.I):
        errors.append("inline script content found")

    # Security checks (apply to every web script).
    if re.search(r"\b(?:localStorage|sessionStorage)\b", js):
        errors.append("web scripts must not use localStorage/sessionStorage")
    if re.search(r"\b(?:localStorage|sessionStorage)\b", html):
        errors.append("index.html must not use localStorage/sessionStorage")
    for fname, source in js_files.items():
        for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("):
            if sink in source:
                errors.append(f"unsafe DOM/JS sink in {fname}: {sink}")
    if "X-CSRF-Token" not in js:
        errors.append("web scripts must send X-CSRF-Token")
    if "credentials: 'same-origin'" not in js:
        errors.append("web scripts must use same-origin credentials for cookie session")
    if "textContent" not in js:
        errors.append("web scripts must use textContent for dynamic text")
    if "target = '_blank'" not in notes_js or "noopener noreferrer" not in notes_js:
        errors.append("notes.js external links must use target=_blank with noopener noreferrer")

    # API endpoints allowlist check.
    found_js = set()
    for raw in re.findall(r"api/v1/[A-Za-z0-9_\-/]*", js):
        found_js.add(raw.rstrip("/"))
    found_html = set()
    for raw in re.findall(r"api/v1/[A-Za-z0-9_\-/]*", html):
        found_html.add(raw.rstrip("/"))
    found = found_js | found_html
    unknown = sorted(p for p in found if p not in ALLOWED_ENDPOINTS)
    if unknown:
        errors.append(f"unknown api/v1 paths: {', '.join(unknown)}")
    missing = sorted(REQUIRED_ENDPOINTS - found)
    if missing:
        errors.append(f"missing required api/v1 paths: {', '.join(missing)}")

    # Required login fields and features.
    for ident in ("login-username", "login-password", "login-totp", "login-device"):
        if ident not in seen:
            errors.append(f"missing login field id: {ident}")
    for marker in ("api/v1/docs/open", "api/v1/docs/new", "office_url", "window.open",
                   "api/v1/trash/restore", "api/v1/trash/purge", "api/v1/devices/"):
        if marker not in js:
            errors.append(f"missing feature marker in app.js: {marker}")

    # Notes / graph feature markers and ids.
    for ident in ("btn-view-notes", "btn-view-graph", "files-view", "notes-view",
                  "notes-list", "notes-content", "notes-editor", "notes-backlinks",
                  "notes-outgoing", "notes-tags", "notes-search", "graph-view",
                  "graph-canvas", "graph-search", "graph-unresolved", "dlg-new-note"):
        if ident not in seen:
            errors.append(f"missing notes/graph feature id: {ident}")
    for marker in ("api/v1/notes/index", "api/v1/files/meta", "X-OpenDocs-Base-Version",
                   "err.status === 409", "renderMarkdown", "textContent", "getContext(",
                   "requestAnimationFrame", "cancelAnimationFrame", "removeEventListener",
                   "ResizeObserver", "confirm(", "scrollIntoView"):
        if marker not in notes_js:
            errors.append(f"missing notes/graph feature marker in notes.js: {marker}")
    for marker in ("btn-view-notes", "btn-view-graph", "notesModule", "isNoteName",
                   "dlg-new-note", "rawFetch"):
        if marker not in app_js:
            errors.append(f"missing notes view bridge marker in app.js: {marker}")

    # Optional node syntax check.
    node = shutil.which("node")
    if node:
        for fname in js_files:
            proc = subprocess.run([node, "--check", str(HERE / fname)],
                                  capture_output=True, text=True)
            if proc.returncode != 0:
                errors.append(f"node --check {fname} failed: " + (proc.stderr or proc.stdout).strip())
    else:
        print("WARN: node not found; skipped node --check")

    if errors:
        for err in errors:
            print("FAIL:", err)
        return 1
    print(f"OK: web static checks passed (ids={len(seen)}, js_ids={len(js_ids)}, "
          f"endpoints={len(found)}, css={len(css)} bytes, "
          f"app.js={len(app_js)} bytes, notes.js={len(notes_js)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
