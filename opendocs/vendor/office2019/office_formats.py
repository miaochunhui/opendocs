#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""office2019/office_formats.py —— Office 文件兼容层（DOCX/XLSX/PPTX 导入导出）。

设计：
- DOCX 导出：Word 页面 HTML → LibreOffice（MS Word 2007 XML）；
- XLSX 导出：生成 flat ODS（.fods）→ LibreOffice（Calc MS Excel 2007 XML）；
- PPTX 导出：生成 flat ODP（.fodp）→ LibreOffice（Impress MS PowerPoint 2007 XML）；
- DOCX 导入：DOCX → HTML；XLSX/PPTX 导入：zipfile + XML 直接解析；
- 所有转换使用独立临时 profile，失败 loud，不伪造成功。
"""
from __future__ import annotations

import base64
import html
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import uuid
import zipfile
from xml.etree import ElementTree as ET

SOFFICE = os.environ.get("OPEN_DOCS_SOFFICE") or shutil.which("soffice") or "/usr/bin/soffice"
CONVERT_TIMEOUT = 90
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_ZIP_MEMBERS = 4096
MAX_ZIP_UNCOMPRESSED = 200 * 1024 * 1024

NS = {
    "office": "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
    "style": "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
    "text": "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
    "table": "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
    "fo": "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
    "draw": "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0",
    "svg": "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0",
    "presentation": "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0",
    "number": "urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0",
}
for prefix, uri in NS.items():
    ET.register_namespace(prefix, uri)


class FormatError(RuntimeError):
    def __init__(self, code: str, detail: str = ""):
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


def _esc(value: object) -> str:
    return html.escape(str(value if value is not None else ""), quote=True)


def _cm(px: float) -> str:
    return f"{max(0.0, float(px)) / 96.0 * 2.54:.3f}cm"


def _pt(px: float) -> str:
    return f"{max(1.0, float(px)) * 0.75:.1f}pt"


def _soffice_convert(src: pathlib.Path, out_dir: pathlib.Path, target: str, infilter: str | None = None) -> pathlib.Path:
    if not pathlib.Path(SOFFICE).is_file():
        raise FormatError("soffice_missing", SOFFICE)
    ext = target.split(":", 1)[0]
    profile = out_dir / ("profile-" + uuid.uuid4().hex[:10])
    cmd = [SOFFICE, "--headless", "--norestore", "--invisible", "--nolockcheck",
           "-env:UserInstallation=" + profile.as_uri(), "--convert-to", target,
           "--outdir", str(out_dir)]
    if infilter:
        cmd += ["--infilter=" + infilter]
    cmd.append(str(src))
    env = os.environ.copy()
    env["HOME"] = str(out_dir)
    env["TMPDIR"] = str(out_dir)
    env["LC_ALL"] = "C.UTF-8"
    env["LANG"] = "C.UTF-8"
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=CONVERT_TIMEOUT, env=env)
    except subprocess.TimeoutExpired as exc:
        raise FormatError("convert_timeout", f"{target} {exc}") from exc
    if proc.returncode != 0:
        raise FormatError("convert_failed", (proc.stderr or proc.stdout or "")[-600:])
    out = out_dir / (src.stem + "." + ext)
    if not out.is_file():
        candidates = sorted([p for p in out_dir.glob("*." + ext) if p.is_file()], key=lambda p: p.stat().st_mtime, reverse=True)
        if not candidates:
            raise FormatError("convert_no_output", (proc.stderr or proc.stdout or "")[-600:])
        out = candidates[0]
    if out.stat().st_size <= 0:
        raise FormatError("convert_empty", str(out))
    return out


def _word_html(payload: dict, work: pathlib.Path) -> str:
    pages = payload.get("pages") if isinstance(payload.get("pages"), list) else []
    page = payload.get("page") if isinstance(payload.get("page"), dict) else {}
    size = "A4" if page.get("size") == "a4" else "Letter"
    m = page.get("margins") or {}
    margin = " ".join(f"{float(m.get(k, 1)):.2f}in" for k in ("top", "right", "bottom", "left"))
    body_parts = []
    image_no = 0
    for p in pages:
        body = str(p.get("body") or "")
        def repl(match):
            nonlocal image_no
            mime = (match.group(1) or "png").lower().split("+")[0]
            data = match.group(2)
            ext = {"jpeg": "jpg", "jpg": "jpg", "png": "png", "gif": "gif", "webp": "webp"}.get(mime, "png")
            try:
                blob = base64.b64decode(data, validate=False)
            except Exception:
                return match.group(0)
            if len(blob) > 12 * 1024 * 1024:
                return ""
            image_no += 1
            name = f"image{image_no}.{ext}"
            (work / name).write_bytes(blob)
            return '<img src="' + name + '" />'
        body = re.sub(r'<img[^>]+src="data:image/([^;"]+);base64,([^"]+)"[^>]*>', repl, body, flags=re.I)
        body = re.sub(r'<script[^>]*>.*?</script>', "", body, flags=re.I | re.S)
        body_parts.append('<div class="page">' + body + '</div>')
    css = ("@page { size: %s; margin: %s; } body { font-family: Calibri, 'Noto Sans SC', sans-serif; "
           "font-size: 11pt; line-height: 1.5; color: #000; } .page { page-break-after: always; } "
           ".page:last-child { page-break-after: auto; } h1 { color: #2b579a; font-size: 22pt; } "
           "h2 { color: #2b579a; font-size: 16pt; } h3 { color: #2b579a; font-size: 12pt; } "
           "table { border-collapse: collapse; width: 100%%; } td, th { border: 1px solid #bfbfbf; padding: 5pt 7pt; } "
           "blockquote { border-left: 3px solid #2b579a; padding-left: 12pt; color: #595959; } "
           "img { max-width: 100%%; }") % (size, margin)
    return ("<!doctype html><html><head><meta charset='utf-8'><style>" + css + "</style></head><body>"
            + "".join(body_parts) + "</body></html>")


def export_docx(payload: dict) -> bytes:
    if not isinstance(payload, dict):
        raise FormatError("bad_payload")
    with tempfile.TemporaryDirectory(prefix="office2019-docx-") as td:
        work = pathlib.Path(td)
        src = work / "document.html"
        src.write_text(_word_html(payload, work), encoding="utf-8")
        out = _soffice_convert(src, work, "docx:MS Word 2007 XML", "HTML (StarWriter)")
        data = out.read_bytes()
        if not data.startswith(b"PK"):
            raise FormatError("bad_docx", "not a zip")
        return data


def _odf_formula(formula: str) -> str:
    text = str(formula or "").strip()
    if not text:
        return ""
    text = re.sub(r"([A-Za-z]{1,3}[0-9]+):([A-Za-z]{1,3}[0-9]+)", r"[.\1:.\2]", text)
    text = re.sub(r"(?<![.\w\]])([A-Za-z]{1,3}[0-9]+)(?![.\w\]])", r"[.\1]", text)
    out = []
    quoted = False
    for ch in text:
        if ch == '"':
            quoted = not quoted
        if ch == "," and not quoted:
            out.append(";")
        else:
            out.append(ch)
    return "".join(out)


def _fods(payload: dict) -> str:
    sheets = payload.get("sheets") if isinstance(payload.get("sheets"), list) else []
    if not sheets:
        sheets = [{"name": "Sheet1", "cells": {}}]
    cell_styles: dict[str, str] = {}
    style_defs: list[str] = []
    col_styles: dict[str, str] = {}
    row_styles: dict[str, str] = {}

    def cell_style(style: dict) -> str:
        key = json.dumps(style or {}, sort_keys=True, ensure_ascii=False)
        if key in cell_styles:
            return cell_styles[key]
        name = "ce" + str(len(cell_styles) + 1)
        cell_styles[key] = name
        parts = []
        if style.get("bg"):
            parts.append('<style:table-cell-properties fo:background-color="%s"/>' % _esc(style["bg"]))
        if style.get("align"):
            parts.append('<style:paragraph-properties fo:text-align="%s"/>' % _esc(style["align"]))
        tp = []
        if style.get("b"): tp.append('fo:font-weight="bold"')
        if style.get("i"): tp.append('fo:font-style="italic"')
        if style.get("u"): tp.append('style:text-underline-style="solid"')
        if style.get("st"): tp.append('style:text-line-through-style="solid"')
        if style.get("color"): tp.append('fo:color="%s"' % _esc(style["color"]))
        if style.get("size"): tp.append('fo:font-size="%s"' % _pt(style["size"]))
        if style.get("font"): tp.append('fo:font-family="%s"' % _esc(style["font"]))
        if style.get("border"): parts.append('<style:table-cell-properties fo:border="%s"/>' % _esc(style["border"]))
        if tp: parts.append('<style:text-properties ' + " ".join(tp) + '/>')
        style_defs.append('<style:style style:name="%s" style:family="table-cell">%s</style:style>' % (name, "".join(parts)))
        return name

    def col_style(width: float) -> str:
        key = f"{float(width):.2f}"
        if key in col_styles: return col_styles[key]
        name = "co" + str(len(col_styles) + 1)
        col_styles[key] = name
        style_defs.append('<style:style style:name="%s" style:family="table-column"><style:table-column-properties style:column-width="%s"/></style:style>' % (name, _cm(width)))
        return name

    def row_style(height: float) -> str:
        key = f"{float(height):.2f}"
        if key in row_styles: return row_styles[key]
        name = "ro" + str(len(row_styles) + 1)
        row_styles[key] = name
        style_defs.append('<style:style style:name="%s" style:family="table-row"><style:table-row-properties style:row-height="%s"/></style:style>' % (name, _cm(height)))
        return name

    tables = []
    for sheet in sheets:
        name = str(sheet.get("name") or "Sheet1")[:31]
        cells = sheet.get("cells") or {}
        widths = sheet.get("colWidths") or {}
        heights = sheet.get("rowHeights") or {}
        cols = []
        for c in range(26):
            letter = chr(65 + c)
            cols.append('<table:table-column table:style-name="%s"/>' % col_style(float(widths.get(letter) or 88)))
        rows = []
        for r in range(100):
            row_cells = []
            for c in range(26):
                ref = chr(65 + c) + str(r + 1)
                cell = cells.get(ref) if isinstance(cells, dict) else None
                if not cell:
                    row_cells.append("<table:table-cell/>")
                    continue
                style_name = cell_style(cell.get("style") or {})
                f = cell.get("f")
                value = cell.get("v")
                if f is not None and str(f).strip() != "":
                    try:
                        cached = float(value)
                        attrs = 'office:value-type="float" office:value="%s" table:formula="%s"' % (cached, _esc(_odf_formula(f)))
                    except (TypeError, ValueError):
                        cached = ""
                        attrs = 'office:value-type="string" table:formula="%s"' % _esc(_odf_formula(f))
                    text = _esc(value if value is not None else cached)
                elif isinstance(value, bool):
                    attrs = 'office:value-type="boolean" office:boolean-value="%s"' % ("true" if value else "false")
                    text = "TRUE" if value else "FALSE"
                elif isinstance(value, (int, float)):
                    attrs = 'office:value-type="float" office:value="%s"' % value
                    text = _esc(value)
                elif value is None or value == "":
                    attrs = ""
                    text = ""
                else:
                    attrs = 'office:value-type="string"'
                    text = _esc(value).replace("\n", "<text:line-break/>")
                row_cells.append('<table:table-cell table:style-name="%s" %s><text:p>%s</text:p></table:table-cell>' % (style_name, attrs, text))
            style_name = row_style(float(heights.get(str(r + 1)) or 21))
            rows.append('<table:table-row table:style-name="%s">%s</table:table-row>' % (style_name, "".join(row_cells)))
        tables.append('<table:table table:name="%s">%s%s</table:table>' % (_esc(name), "".join(cols), "".join(rows)))
    return ('<?xml version="1.0" encoding="UTF-8"?><office:document '
            'xmlns:office="%s" xmlns:style="%s" xmlns:text="%s" xmlns:table="%s" xmlns:fo="%s" '
            'xmlns:number="%s" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">'
            '<office:automatic-styles>%s</office:automatic-styles>'
            '<office:body><office:spreadsheet>%s</office:spreadsheet></office:body></office:document>'
            % (NS["office"], NS["style"], NS["text"], NS["table"], NS["fo"], NS["number"], "".join(style_defs), "".join(tables)))


def export_xlsx(payload: dict) -> bytes:
    if not isinstance(payload, dict):
        raise FormatError("bad_payload")
    with tempfile.TemporaryDirectory(prefix="office2019-xlsx-") as td:
        work = pathlib.Path(td)
        src = work / "workbook.fods"
        src.write_text(_fods(payload), encoding="utf-8")
        out = _soffice_convert(src, work, "xlsx:Calc MS Excel 2007 XML")
        data = out.read_bytes()
        if not data.startswith(b"PK"):
            raise FormatError("bad_xlsx", "not a zip")
        return data


def _fodp(payload: dict) -> str:
    slides = payload.get("slides") if isinstance(payload.get("slides"), list) else []
    if not slides:
        slides = [{"elements": []}]
    text_styles: dict[str, str] = {}
    graphic_styles: dict[str, str] = {}
    page_styles: dict[str, str] = {}
    defs: list[str] = []

    def text_style(style: dict) -> str:
        key = json.dumps(style or {}, sort_keys=True, ensure_ascii=False)
        if key in text_styles: return text_styles[key]
        name = "P" + str(len(text_styles) + 1)
        text_styles[key] = name
        tp = []
        if style.get("bold"): tp.append('fo:font-weight="bold"')
        if style.get("italic"): tp.append('fo:font-style="italic"')
        if style.get("color"): tp.append('fo:color="%s"' % _esc(style["color"]))
        if style.get("size"): tp.append('fo:font-size="%s"' % _pt(style["size"]))
        if style.get("font"): tp.append('fo:font-family="%s"' % _esc(style["font"]))
        align = ' fo:text-align="%s"' % _esc(style.get("align")) if style.get("align") else ""
        defs.append('<style:style style:name="%s" style:family="paragraph"><style:paragraph-properties%s/><style:text-properties %s/></style:style>' % (name, align, " ".join(tp)))
        return name

    def graphic_style(style: dict) -> str:
        key = json.dumps(style or {}, sort_keys=True, ensure_ascii=False)
        if key in graphic_styles: return graphic_styles[key]
        name = "G" + str(len(graphic_styles) + 1)
        graphic_styles[key] = name
        attrs = []
        if style.get("fill"):
            attrs += ['draw:fill="solid"', 'draw:fill-color="%s"' % _esc(style["fill"])]
        else:
            attrs.append('draw:fill="none"')
        if style.get("stroke") and style.get("stroke") != "none":
            attrs += ['draw:stroke="solid"', 'draw:stroke-color="%s"' % _esc(style["stroke"])]
            if style.get("strokeWidth"):
                attrs.append('svg:stroke-width="%s"' % _cm(style["strokeWidth"]))
        else:
            attrs.append('draw:stroke="none"')
        defs.append('<style:style style:name="%s" style:family="graphic"><style:graphic-properties %s/></style:style>' % (name, " ".join(attrs)))
        return name

    def page_style(bg: str) -> str:
        key = bg or "#ffffff"
        if key in page_styles: return page_styles[key]
        name = "DP" + str(len(page_styles) + 1)
        page_styles[key] = name
        defs.append('<style:style style:name="%s" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="%s"/></style:style>' % (name, _esc(key)))
        return name

    def frame(el: dict, inner: str) -> str:
        x, y, w, h = (float(el.get(k, 0)) for k in ("x", "y", "w", "h"))
        return ('<draw:frame svg:x="%s" svg:y="%s" svg:width="%s" svg:height="%s">%s</draw:frame>'
                % (_cm(x), _cm(y), _cm(w), _cm(h), inner))

    pages = []
    for slide in slides:
        bg = str(slide.get("bg") or "#ffffff")
        content = []
        for el in slide.get("elements") or []:
            typ = el.get("type")
            style = el.get("style") or {}
            text = str(el.get("text") or "")
            if typ == "image" and el.get("src"):
                m = re.match(r"data:image/[^;]+;base64,(.*)", str(el["src"]), re.S)
                if m:
                    content.append(frame(el, '<draw:image><office:binary-data>%s</office:binary-data></draw:image>' % m.group(1)))
                continue
            if typ in ("rect", "roundRect", "ellipse"):
                gs = graphic_style({"fill": style.get("fill") or "#b7472a", "stroke": style.get("stroke") or "none", "strokeWidth": style.get("strokeWidth") or 0})
                tag = "draw:ellipse" if typ == "ellipse" else "draw:rect"
                content.append('<%s draw:style-name="%s" svg:x="%s" svg:y="%s" svg:width="%s" svg:height="%s"><text:p text:style-name="%s">%s</text:p></%s>'
                               % (tag, gs, _cm(el.get("x", 0)), _cm(el.get("y", 0)), _cm(el.get("w", 0)), _cm(el.get("h", 0)),
                                  text_style({**style, "color": style.get("color") or "#ffffff", "align": style.get("align") or "center"}), _esc(text).replace("\n", "<text:line-break/>"), tag))
                continue
            if typ == "line":
                content.append('<draw:line draw:style-name="%s" svg:x1="%s" svg:y1="%s" svg:x2="%s" svg:y2="%s"/>'
                               % (graphic_style({"fill": None, "stroke": style.get("stroke") or "#b7472a", "strokeWidth": style.get("strokeWidth") or 3}),
                                  _cm(el.get("x", 0)), _cm(el.get("y", 0)), _cm(float(el.get("x", 0)) + float(el.get("w", 0))), _cm(el.get("y", 0))))
                continue
            ts = text_style(style)
            para = '<text:p text:style-name="%s">%s</text:p>' % (ts, _esc(text).replace("\n", "<text:line-break/>"))
            content.append(frame(el, '<draw:text-box>%s</draw:text-box>' % para))
        pages.append('<draw:page draw:name="Slide%d" draw:master-page-name="Default" draw:style-name="%s">%s</draw:page>'
                     % (len(pages) + 1, page_style(bg), "".join(content)))
    return ('<?xml version="1.0" encoding="UTF-8"?><office:document '
            'xmlns:office="%s" xmlns:style="%s" xmlns:text="%s" xmlns:draw="%s" xmlns:svg="%s" '
            'xmlns:presentation="%s" xmlns:fo="%s" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation">'
            '<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="33.867cm" fo:page-height="19.05cm" style:print-orientation="landscape"/></style:page-layout>%s</office:automatic-styles>'
            '<office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles>'
            '<office:body><office:presentation>%s</office:presentation></office:body></office:document>'
            % (NS["office"], NS["style"], NS["text"], NS["draw"], NS["svg"], NS["presentation"], NS["fo"], "".join(defs), "".join(pages)))


def export_pptx(payload: dict) -> bytes:
    if not isinstance(payload, dict):
        raise FormatError("bad_payload")
    with tempfile.TemporaryDirectory(prefix="office2019-pptx-") as td:
        work = pathlib.Path(td)
        src = work / "deck.fodp"
        src.write_text(_fodp(payload), encoding="utf-8")
        out = _soffice_convert(src, work, "pptx:Impress MS PowerPoint 2007 XML")
        data = out.read_bytes()
        if not data.startswith(b"PK"):
            raise FormatError("bad_pptx", "not a zip")
        return data


# ---------------------------------------------------------------------------
# 导入：OOXML -> 本应用 JSON
# ---------------------------------------------------------------------------

P = {"p": "http://schemas.openxmlformats.org/presentationml/2006/main",
     "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
     "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
S = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
     "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
W = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
     "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}


def _safe_zip(data: bytes) -> zipfile.ZipFile:
    if not data or len(data) > MAX_FILE_BYTES:
        raise FormatError("file_too_large", f"max={MAX_FILE_BYTES}")
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise FormatError("bad_zip", str(exc)) from exc
    infos = z.infolist()
    if len(infos) > MAX_ZIP_MEMBERS:
        raise FormatError("zip_too_many_members", str(len(infos)))
    total = 0
    for info in infos:
        name = info.filename.replace("\\", "/")
        if name.startswith("/") or ".." in name.split("/"):
            raise FormatError("zip_path_traversal", name)
        total += max(0, int(info.file_size))
        if total > MAX_ZIP_UNCOMPRESSED:
            raise FormatError("zip_uncompressed_too_large", str(total))
        if info.flag_bits & 0x1:
            raise FormatError("zip_encrypted", name)
    return z


def _xml(z: zipfile.ZipFile, name: str):
    try:
        return ET.fromstring(z.read(name))
    except KeyError:
        return None
    except ET.ParseError as exc:
        raise FormatError("bad_ooxml", f"{name}: {exc}") from exc


def _text(el) -> str:
    return "".join(el.itertext()) if el is not None else ""


def _color(el) -> str | None:
    if el is None:
        return None
    for node in el.iter():
        tag = node.tag.split("}")[-1]
        if tag in ("srgbClr", "rgb"):
            val = (node.get("val") or "").strip()
            if re.fullmatch(r"[0-9A-Fa-f]{6}", val):
                return "#" + val.upper()
            if re.fullmatch(r"[0-9A-Fa-f]{8}", val):
                return "#" + val[-6:].upper()
    return None


def import_docx(data: bytes) -> dict:
    if not data.startswith(b"PK"):
        raise FormatError("bad_docx", "not a zip")
    _safe_zip(data)
    with tempfile.TemporaryDirectory(prefix="office2019-import-docx-") as td:
        work = pathlib.Path(td)
        src = work / "input.docx"
        src.write_bytes(data)
        out = _soffice_convert(src, work, "html")
        text = out.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"<body[^>]*>(.*?)</body>", text, re.S | re.I)
        body = m.group(1) if m else text
        body = re.sub(r"<script[^>]*>.*?</script>", "", body, flags=re.I | re.S)
        body = re.sub(r"<style[^>]*>.*?</style>", "", body, flags=re.I | re.S)
        def repl_img(match):
            raw = match.group(1)
            name = pathlib.PurePosixPath(raw.split("?")[0]).name
            p = work / name
            if not p.is_file():
                return match.group(0)
            ext = p.suffix.lower().lstrip(".") or "png"
            if ext == "jpeg": ext = "jpg"
            blob = p.read_bytes()
            if len(blob) > 12 * 1024 * 1024:
                return ""
            return 'src="data:image/%s;base64,%s"' % (ext, base64.b64encode(blob).decode("ascii"))
        body = re.sub(r'src="([^"]+)"', repl_img, body, flags=re.I)
        return {"schema": 1, "pages": [{"body": body, "header": "", "footer": ""}],
                "page": {"size": "letter", "orientation": "portrait",
                         "margins": {"top": 1, "bottom": 1, "left": 1, "right": 1},
                         "header": "", "footer": "", "pageNumbers": True},
                "view": "page", "zoom": 100, "settings": {"ruler": True, "grid": False, "spellcheck": True},
                "template": "imported"}


def _xlsx_styles(z: zipfile.ZipFile) -> list[dict]:
    root = _xml(z, "xl/styles.xml")
    if root is None:
        return []
    ns = S["s"]
    fonts = []
    for f in root.findall("{%s}fonts/{%s}font" % (ns, ns)):
        st = {}
        b = f.find("{%s}b" % ns)
        i = f.find("{%s}i" % ns)
        u = f.find("{%s}u" % ns)
        if b is not None: st["b"] = True
        if i is not None: st["i"] = True
        if u is not None: st["u"] = True
        color = _color(f)
        if color: st["color"] = color
        sz = f.find("{%s}sz" % ns)
        if sz is not None and sz.get("val"):
            try: st["size"] = round(float(sz.get("val")) * 1.333, 1)
            except ValueError: pass
        name = f.find("{%s}name" % ns)
        if name is not None and name.get("val"): st["font"] = name.get("val")
        fonts.append(st)
    fills = []
    for fill in root.findall("{%s}fills/{%s}fill" % (ns, ns)):
        pattern = fill.find("{%s}patternFill" % ns)
        color = _color(pattern) if pattern is not None else None
        fills.append({"bg": color} if color else {})
    xfs = []
    for xf in root.findall("{%s}cellXfs/{%s}xf" % (ns, ns)):
        st = {}
        try:
            fi = int(xf.get("fontId") or 0)
            if 0 <= fi < len(fonts): st.update(fonts[fi])
        except ValueError: pass
        try:
            bi = int(xf.get("fillId") or 0)
            if 0 <= bi < len(fills): st.update(fills[bi])
        except ValueError: pass
        num = xf.get("numFmtId")
        if num:
            try:
                n = int(num)
                if n in (9, 10): st["numFmt"] = "percent"
                elif n in (44, 164, 165): st["numFmt"] = "currency"
                elif n in (2, 4, 3): st["numFmt"] = "number"
                elif n in (14, 15, 16, 17, 22): st["numFmt"] = "date"
            except ValueError: pass
        al = xf.find("{%s}alignment" % ns)
        if al is not None and al.get("horizontal"):
            st["align"] = al.get("horizontal")
        xfs.append(st)
    return xfs


def import_xlsx(data: bytes) -> dict:
    if not data.startswith(b"PK"):
        raise FormatError("bad_xlsx", "not a zip")
    z = _safe_zip(data)
    ns = S["s"]
    shared = []
    sst = _xml(z, "xl/sharedStrings.xml")
    if sst is not None:
        for si in sst.findall("{%s}si" % ns):
            shared.append(_text(si))
    xfs = _xlsx_styles(z)
    wb = _xml(z, "xl/workbook.xml")
    rels = _xml(z, "xl/_rels/workbook.xml.rels")
    rel_map = {}
    if rels is not None:
        for rel in rels:
            rel_map[rel.get("Id")] = rel.get("Target")
    sheet_defs = []
    if wb is not None:
        for sh in wb.findall("{%s}sheets/{%s}sheet" % (ns, ns)):
            rid = sh.get("{%s}id" % S["r"])
            target = rel_map.get(rid, "")
            if target.startswith("/"):
                target = target.lstrip("/")
            elif not target.startswith("xl/"):
                target = "xl/" + target.lstrip("/")
            sheet_defs.append((sh.get("name") or "Sheet1", target))
    if not sheet_defs:
        sheet_defs = [("Sheet1", "xl/worksheets/sheet1.xml")]
    sheets = []
    for name, target in sheet_defs:
        root = _xml(z, target)
        if root is None:
            continue
        cells = {}
        widths = {}
        heights = {}
        cols = root.find("{%s}cols" % ns)
        if cols is not None:
            for col in cols.findall("{%s}col" % ns):
                try:
                    lo = int(col.get("min") or 1); hi = int(col.get("max") or lo)
                    w = float(col.get("width") or 8.43)
                except ValueError:
                    continue
                for ci in range(lo - 1, min(hi, 26)):
                    widths[chr(65 + ci)] = round(w * 7 + 5)
        for row in root.findall("{%s}sheetData/{%s}row" % (ns, ns)):
            try:
                r = int(row.get("r") or 0) - 1
            except ValueError:
                continue
            if r < 0 or r >= 100:
                continue
            try:
                ht = float(row.get("ht") or 0)
                if ht: heights[str(r + 1)] = round(ht * 1.333)
            except ValueError:
                pass
            for c in row.findall("{%s}c" % ns):
                ref = c.get("r") or ""
                m = re.match(r"^([A-Z]+)(\d+)$", ref)
                if not m:
                    continue
                ci = 0
                for ch in m.group(1):
                    ci = ci * 26 + ord(ch) - 64
                ci -= 1
                if ci < 0 or ci >= 26:
                    continue
                t = c.get("t") or ""
                v = c.find("{%s}v" % ns)
                f = c.find("{%s}f" % ns)
                inline = c.find("{%s}is" % ns)
                value = None
                if t == "s" and v is not None:
                    try: value = shared[int(v.text or "0")]
                    except (ValueError, IndexError): value = ""
                elif t == "inlineStr" and inline is not None:
                    value = _text(inline)
                elif t == "b":
                    value = bool(v is not None and (v.text or "") == "1")
                elif t == "str":
                    value = (v.text if v is not None else "") or ""
                elif t == "e":
                    value = (v.text if v is not None else "#VALUE!") or "#VALUE!"
                else:
                    raw = (v.text if v is not None else "") or ""
                    if raw != "":
                        try:
                            num = float(raw)
                            value = int(num) if num.is_integer() else num
                        except ValueError:
                            value = raw
                if value is None and f is None:
                    continue
                cell = {}
                if f is not None and (f.text or "").strip() and not (f.get("t") == "shared"):
                    cell["f"] = (f.text or "").strip().lstrip("=")
                elif value is not None:
                    cell["v"] = value
                elif f is not None:
                    cell["f"] = (f.text or "").strip().lstrip("=")
                try:
                    si = int(c.get("s") or 0)
                    if 0 <= si < len(xfs) and xfs[si]:
                        cell["style"] = dict(xfs[si])
                except ValueError:
                    pass
                cells[ref] = cell
        sheets.append({"id": "sh-" + uuid.uuid4().hex[:8], "name": name[:31], "color": "#217346",
                       "cells": cells, "colWidths": widths, "rowHeights": heights, "charts": [],
                       "freeze": False, "showGrid": True})
    if not sheets:
        raise FormatError("empty_workbook", "no worksheets")
    return {"schema": 1, "sheets": sheets, "active": 0, "zoom": 100, "showGrid": True, "template": "imported"}


def _emu(value: object, total: int, out: int) -> int:
    try:
        return int(round(float(value) / float(total) * out))
    except (TypeError, ValueError, ZeroDivisionError):
        return 0


def _pptx_text(sp) -> tuple[str, dict]:
    body = sp.find("{%s}txBody" % P["p"])
    if body is None:
        return "", {}
    paras = []
    style = {}
    for para in body.findall("{%s}p" % P["a"]):
        runs = []
        for r in para.findall("{%s}r" % P["a"]):
            t = r.find("{%s}t" % P["a"])
            runs.append(_text(t))
            rp = r.find("{%s}rPr" % P["a"])
            if rp is not None and not style:
                if rp.get("b") in ("1", "true"): style["bold"] = True
                if rp.get("i") in ("1", "true"): style["italic"] = True
                if rp.get("sz"):
                    try: style["size"] = round(float(rp.get("sz")) / 100 * 1.333, 1)
                    except ValueError: pass
                color = _color(rp)
                if color: style["color"] = color
                latin = rp.find("{%s}latin" % P["a"])
                if latin is not None and latin.get("typeface"): style["font"] = latin.get("typeface")
        paras.append("".join(runs))
    return "\n".join(paras).strip(), style


def import_pptx(data: bytes) -> dict:
    if not data.startswith(b"PK"):
        raise FormatError("bad_pptx", "not a zip")
    z = _safe_zip(data)
    pres = _xml(z, "ppt/presentation.xml")
    if pres is None:
        raise FormatError("bad_pptx", "missing presentation.xml")
    sld_sz = pres.find("{%s}sldSz" % P["p"])
    try:
        cx = int(sld_sz.get("cx") or 12192000)
        cy = int(sld_sz.get("cy") or 6858000)
    except ValueError:
        cx, cy = 12192000, 6858000
    if cx <= 0 or cy <= 0:
        cx, cy = 12192000, 6858000
    rels = _xml(z, "ppt/_rels/presentation.xml.rels")
    rel_map = {}
    if rels is not None:
        for rel in rels:
            rel_map[rel.get("Id")] = rel.get("Target")
    slide_targets = []
    lst = pres.find("{%s}sldIdLst" % P["p"])
    if lst is not None:
        for sld in lst.findall("{%s}sldId" % P["p"]):
            rid = sld.get("{%s}id" % P["r"])
            target = rel_map.get(rid, "")
            if not target:
                continue
            if target.startswith("/"):
                target = target.lstrip("/")
            elif not target.startswith("ppt/"):
                target = "ppt/" + target.lstrip("/")
            slide_targets.append(target)
    if not slide_targets:
        slide_targets = sorted(p for p in z.namelist() if re.match(r"ppt/slides/slide\d+\.xml$", p))
    slides = []
    for target in slide_targets:
        root = _xml(z, target)
        if root is None:
            continue
        rel_path = target.rsplit("/", 1)[0] + "/_rels/" + target.rsplit("/", 1)[1] + ".rels"
        sr = _xml(z, rel_path)
        rels_slide = {}
        if sr is not None:
            for rel in sr:
                rels_slide[rel.get("Id")] = rel.get("Target")
        bg = "#ffffff"
        bg_el = root.find("{%s}cSld/{%s}bg" % (P["p"], P["p"]))
        if bg_el is not None:
            c = _color(bg_el)
            if c: bg = c
        elements = []
        tree = root.find("{%s}cSld/{%s}spTree" % (P["p"], P["p"]))
        if tree is None:
            continue
        for node in list(tree):
            tag = node.tag.split("}")[-1]
            xfrm = node.find("{%s}spPr/{%s}xfrm" % (P["p"], P["a"]))
            if xfrm is None:
                xfrm = node.find("{%s}spPr/{%s}xfrm" % (P["p"], P["a"]))
            off = xfrm.find("{%s}off" % P["a"]) if xfrm is not None else None
            ext = xfrm.find("{%s}ext" % P["a"]) if xfrm is not None else None
            x = _emu(off.get("x") if off is not None else 0, cx, 960)
            y = _emu(off.get("y") if off is not None else 0, cy, 540)
            w = _emu(ext.get("cx") if ext is not None else 0, cx, 960)
            h = _emu(ext.get("cy") if ext is not None else 0, cy, 540)
            if tag == "sp":
                text, style = _pptx_text(node)
                geom = node.find("{%s}spPr/{%s}prstGeom" % (P["p"], P["a"]))
                prst = geom.get("prst") if geom is not None else "rect"
                fill = _color(node.find("{%s}spPr" % P["p"]))
                typ = "text"
                if fill and prst in ("rect", "roundRect", "ellipse"):
                    typ = "ellipse" if prst == "ellipse" else "roundRect" if prst == "roundRect" else "rect"
                el = {"id": "el-" + uuid.uuid4().hex[:8], "type": typ, "x": x, "y": y, "w": max(20, w), "h": max(20, h),
                      "text": text, "style": style}
                if typ != "text":
                    el["style"].update({"fill": fill, "stroke": "none"})
                elements.append(el)
            elif tag == "pic":
                blip = node.find("{%s}blipFill/{%s}blip" % (P["p"], P["a"]))
                if blip is None:
                    continue
                rid = blip.get("{%s}embed" % P["r"])
                media = rels_slide.get(rid, "")
                if media.startswith("/"):
                    media = media.lstrip("/")
                elif not media.startswith("ppt/"):
                    media = "ppt/media/" + pathlib.PurePosixPath(media).name
                try:
                    blob = z.read(media)
                except KeyError:
                    continue
                ext = pathlib.PurePosixPath(media).suffix.lower().lstrip(".") or "png"
                if ext == "jpeg": ext = "jpg"
                elements.append({"id": "el-" + uuid.uuid4().hex[:8], "type": "image", "x": x, "y": y,
                                 "w": max(20, w), "h": max(20, h),
                                 "src": "data:image/%s;base64,%s" % (ext, base64.b64encode(blob).decode("ascii")),
                                 "style": {}})
        slides.append({"id": "s-" + uuid.uuid4().hex[:8], "layout": "blank", "elements": elements,
                       "notes": "", "transition": "fade", "bg": bg})
    if not slides:
        raise FormatError("empty_presentation", "no slides")
    return {"schema": 1, "slides": slides, "active": 0, "theme": "office", "zoom": 100, "template": "imported"}


IMPORT_FUNCS = {"word": import_docx, "excel": import_xlsx, "powerpoint": import_pptx}

