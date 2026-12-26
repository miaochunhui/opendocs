#!/usr/bin/env python3
"""Production smoke test for OpenDocs (reads credential from root-only file; prints no secrets)."""
from __future__ import annotations

import argparse
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

SOURCE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SOURCE_ROOT not in sys.path:
    sys.path.insert(0, SOURCE_ROOT)

from opendocs.common import sha256_hex  # noqa: E402


def req(base: str, method: str, path: str, *, body: bytes | None = None, token: str | None = None,
        headers: dict | None = None) -> tuple[int, dict, bytes]:
    h = dict(headers or {})
    if token:
        h["Authorization"] = "Bearer " + token
    r = urllib.request.Request(base.rstrip("/") + path, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()
        finally:
            exc.close()


def jreq(base, method, path, *, obj=None, token=None, headers=None):
    h = dict(headers or {})
    data = None
    if obj is not None:
        data = json.dumps(obj).encode("utf-8")
        h["Content-Type"] = "application/json"
    status, rh, raw = req(base, method, path, body=data, token=token, headers=h)
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except Exception:
        parsed = raw
    return status, parsed


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser()
    data_root = os.environ.get("OPENDOCS_DATA_ROOT", "/var/lib/opendocs")
    p.add_argument("--base", default=os.environ.get("OPENDOCS_BASE_URL", "http://127.0.0.1:18110"))
    p.add_argument("--username", default="admin")
    p.add_argument("--password-file",
                   default=os.environ.get("OPENDOCS_PASSWORD_FILE", os.path.join(data_root, "admin-password")))
    p.add_argument("--storage-root",
                   default=os.environ.get("OPENDOCS_STORAGE_ROOT", "/srv/opendocs/storage"))
    args = p.parse_args(argv)
    with open(args.password_file, "r", encoding="utf-8") as f:
        password = f.read().strip()
    problems = []
    status, health = jreq(args.base, "GET", "/api/v1/health")
    if status != 200 or not (health or {}).get("ok"):
        problems.append(f"health status={status}")
    status, login = jreq(args.base, "POST", "/api/v1/auth/login",
                         obj={"username": args.username, "password": password,
                              "device_name": "prod-smoke", "client": "smoke"})
    if status != 200:
        print(f"SMOKE verdict=FAIL reason=login status={status}")
        return 1
    token = login["access_token"]
    uid = login["user"]["id"]
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    rel = f"selftest/smoke-{stamp}.txt"
    payload = f"opendocs 3fs smoke {stamp}\n".encode("utf-8") + os.urandom(4096)
    q = urllib.parse.quote(rel, safe="")
    status, rh, raw = req(args.base, "PUT", f"/api/v1/files/upload?path={q}", body=payload, token=token,
                          headers={"Content-Type": "application/octet-stream"})
    if status != 201:
        problems.append(f"upload status={status} body={raw[:120]!r}")
    status, rh, got = req(args.base, "GET", f"/api/v1/files/download?path={q}", token=token)
    if status != 200 or got != payload:
        problems.append(f"download status={status} match={got == payload}")
    status, rh, part = req(args.base, "GET", f"/api/v1/files/download?path={q}", token=token,
                           headers={"Range": "bytes=0-9"})
    if status != 206 or part != payload[:10]:
        problems.append(f"range status={status}")
    status, rh, zdata = req(args.base, "GET", "/api/v1/export", token=token)
    if status != 200:
        problems.append(f"export status={status}")
    else:
        with zipfile.ZipFile(io.BytesIO(zdata)) as z:
            if f"files/{rel}" not in z.namelist() or z.read(f"files/{rel}") != payload:
                problems.append("export content mismatch")
    # notes/wikilink/graph index endpoint
    status, nidx = jreq(args.base, "GET", "/api/v1/notes/index", token=token)
    if status != 200 or not isinstance(nidx, dict) or "graph" not in nidx:
        problems.append(f"notes_index status={status}")
    # docx editing through the reused Office 2019 Word module (needs LibreOffice/soffice)
    docx_rel = f"selftest/smoke-{stamp}.docx"
    docx_ok = False
    status, docres = jreq(args.base, "POST", "/api/v1/docs/new", token=token, obj={"path": docx_rel})
    if status != 201:
        problems.append(f"docx_new status={status} body={str(docres)[:100]}")
    else:
        doc_id = docres["doc_id"]
        status, d = jreq(args.base, "GET", f"/office-api/documents/{doc_id}", token=token)
        if status != 200:
            problems.append(f"docx_get status={status}")
        else:
            document = d["document"]
            payload_doc = document["payload"]
            payload_doc["pages"][0]["body"] = "<p>OpenDocs 3FS docx smoke</p>"
            status, upd = jreq(args.base, "PUT", f"/office-api/documents/{doc_id}", token=token,
                               obj={"name": document["name"], "payload": payload_doc})
            if status != 200:
                problems.append(f"docx_update status={status}")
            status, rh, blob = req(args.base, "GET", f"/office-api/documents/{doc_id}/export?format=docx", token=token)
            if status != 200 or not blob.startswith(b"PK"):
                problems.append(f"docx_export status={status}")
            qd = urllib.parse.quote(docx_rel, safe="")
            status, vers = jreq(args.base, "GET", f"/api/v1/files/versions?path={qd}", token=token)
            if status != 200 or len((vers or {}).get("versions") or []) < 2:
                problems.append(f"docx_versions status={status} n={len((vers or {}).get('versions') or [])}")
            else:
                docx_ok = True
    # confirm bytes physically live under the 3FS user root
    user_root = os.path.join(args.storage_root, "users", uid)
    on_3fs = os.path.isdir(user_root)
    if not on_3fs:
        problems.append("3fs user root missing")
    blocks_on_disk = 0
    if on_3fs:
        for root, dirs, files in os.walk(os.path.join(user_root, "blocks")):
            blocks_on_disk += len(files)
    # cleanup: delete + purge
    for cleanup_path in (rel, docx_rel):
        status, deleted = jreq(args.base, "POST", "/api/v1/files/delete", token=token, obj={"path": cleanup_path})
        if status == 200 and isinstance(deleted, dict) and deleted.get("batch_id"):
            jreq(args.base, "POST", "/api/v1/trash/purge", token=token, obj={"batch_id": deleted["batch_id"]})
    jreq(args.base, "POST", "/api/v1/auth/logout", token=token)
    ok = not problems
    print(json.dumps({"verdict": "PASS" if ok else "FAIL", "path": rel, "user_id": uid,
                      "storage_ok": bool((health or {}).get("storage", {}).get("ok")),
                      "mounted": (health or {}).get("storage", {}).get("mounted"),
                      "on_3fs": on_3fs, "blocks_on_disk": blocks_on_disk,
                      "docx_ok": docx_ok, "problems": problems}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
