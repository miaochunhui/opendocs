#!/usr/bin/env python3
"""Install/update OpenDocs server on the target host (root required).

Usage:
  sudo python3 deploy/install.py --check
  sudo python3 deploy/install.py --apply

Writes only (paths configurable via OPENDOCS_* environment variables):
  APP_DIR/                 (code copy, no secrets)
  DATA_ROOT/               (server state dir, 0700)
  STORAGE_ROOT/            (user data root; optional mount validation)
  UNIT_PATH                (generated systemd unit)
  BACKUP_ROOT/<stamp>/     (backup of previous code/unit, optional)
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request

APP_DIR = os.environ.get("OPENDOCS_APP_DIR", "/opt/opendocs/app")
DATA_ROOT = os.environ.get("OPENDOCS_DATA_ROOT", "/var/lib/opendocs")
STORAGE_ROOT = os.environ.get("OPENDOCS_STORAGE_ROOT", "/srv/opendocs/storage")
UNIT_PATH = os.environ.get("OPENDOCS_UNIT_PATH", "/etc/systemd/system/opendocs.service")
BACKUP_ROOT = os.environ.get("OPENDOCS_BACKUP_ROOT", "/var/backups/opendocs")
HOST = os.environ.get("OPENDOCS_HOST", "127.0.0.1")
PORT = int(os.environ.get("OPENDOCS_PORT", "18110"))
MOUNT_ROOT = os.environ.get("OPENDOCS_MOUNT_ROOT", "").strip()
EXPECT_FSTYPE = os.environ.get("OPENDOCS_EXPECT_FSTYPE", "").strip()
EXPECT_SOURCE = os.environ.get("OPENDOCS_EXPECT_SOURCE", "").strip()
REQUIRE_MOUNT = os.environ.get("OPENDOCS_REQUIRE_MOUNT", "0").strip().lower() in ("1", "true", "yes")
TRUST_FORWARDED_PROTO = os.environ.get("OPENDOCS_TRUST_FORWARDED_PROTO", "0").strip().lower() in ("1", "true", "yes")

SOURCE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COPY_ITEMS = ["opendocs", "client"]


def log(msg: str) -> None:
    print(msg, flush=True)


def run(cmd: list[str], *, check: bool = True) -> subprocess.CompletedProcess:
    log("+ " + " ".join(cmd))
    return subprocess.run(cmd, text=True, capture_output=True, check=check)


def parse_mountinfo(path: str = "/proc/self/mountinfo") -> list[dict]:
    out = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.strip().split(" ")
            if "-" not in parts:
                continue
            sep = parts.index("-")
            if sep + 3 >= len(parts) + 1 and sep + 2 >= len(parts):
                continue
            mountpoint = parts[4].replace("\\040", " ")
            out.append({
                "mountpoint": mountpoint,
                "fstype": parts[sep + 1] if sep + 1 < len(parts) else "",
                "source": parts[sep + 2] if sep + 2 < len(parts) else "",
            })
    return out


def find_mount(path: str) -> dict | None:
    real = os.path.realpath(path)
    matches = [m for m in parse_mountinfo()
               if real == m["mountpoint"] or real.startswith(m["mountpoint"].rstrip("/") + "/")]
    if not matches:
        return None
    return max(matches, key=lambda m: len(m["mountpoint"]))


def health_check(host: str = HOST, port: int = PORT, timeout: float = 5.0) -> tuple[int, dict | None]:
    try:
        with urllib.request.urlopen(f"http://{host}:{port}/api/v1/health", timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        return 0, {"error": str(exc)}


def _mount_ok() -> tuple[bool, dict | None]:
    if not MOUNT_ROOT:
        return True, None
    mount = find_mount(MOUNT_ROOT) or {}
    ok = True
    if REQUIRE_MOUNT and not mount:
        ok = False
    if EXPECT_FSTYPE and mount.get("fstype") != EXPECT_FSTYPE:
        ok = False
    if EXPECT_SOURCE and mount.get("source") != EXPECT_SOURCE:
        ok = False
    return ok, mount


def _exec_args() -> list[str]:
    args = [f"--data-root {DATA_ROOT}", f"--storage-root {STORAGE_ROOT}",
            f"--host {HOST}", f"--port {PORT}"]
    if MOUNT_ROOT:
        args.append("--require-mount")
        if EXPECT_FSTYPE:
            args.append(f"--expect-fstype {EXPECT_FSTYPE}")
        if EXPECT_SOURCE:
            args.append(f"--expect-source {EXPECT_SOURCE}")
    if TRUST_FORWARDED_PROTO:
        args.append("--trust-forwarded-proto")
    return args


def render_unit(template_path: str) -> str:
    text = pathlib.Path(template_path).read_text(encoding="utf-8")
    exec_args = " \\\n  ".join(_exec_args())
    for key, value in {
        "{{APP_DIR}}": APP_DIR,
        "{{DATA_ROOT}}": DATA_ROOT,
        "{{STORAGE_ROOT}}": STORAGE_ROOT,
        "{{HOST}}": HOST,
        "{{PORT}}": str(PORT),
        "{{EXEC_ARGS}}": exec_args,
        "{{READWRITE_PATHS}}": f"{DATA_ROOT} {STORAGE_ROOT}".strip(),
    }.items():
        text = text.replace(key, value)
    return text


def check() -> int:
    ok = True
    mount_ok, mount = _mount_ok()
    if MOUNT_ROOT:
        log(f"mount {MOUNT_ROOT} -> {mount or 'none'}")
        if not mount_ok:
            log(f"MOUNT_CHECK FAIL (require={REQUIRE_MOUNT} expect_fstype={EXPECT_FSTYPE or '-'} expect_source={EXPECT_SOURCE or '-'})")
        else:
            log("MOUNT_CHECK PASS")
    for path in (APP_DIR, DATA_ROOT, STORAGE_ROOT):
        log(f"path {path}: exists={os.path.isdir(path)}")
    log(f"unit {UNIT_PATH}: exists={os.path.isfile(UNIT_PATH)}")
    try:
        res = run(["systemctl", "is-active", "opendocs.service"], check=False)
        log(f"systemctl is-active: {res.stdout.strip() or res.stderr.strip()}")
    except Exception as exc:  # noqa: BLE001
        log(f"systemctl error: {exc}")
    status, body = health_check()
    log(f"health http={status} body={json.dumps(body, ensure_ascii=False)}")
    if status != 200 or not (body or {}).get("ok"):
        ok = False
    log(f"OPENDOCS_DEPLOY_CHECK verdict={'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


def copy_tree(src: str, dst: str) -> None:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in ("__pycache__", ".git", "node_modules", "tests")]
        rel = os.path.relpath(root, src)
        target_dir = dst if rel == "." else os.path.join(dst, rel)
        os.makedirs(target_dir, exist_ok=True)
        for fn in files:
            if fn.endswith((".pyc", ".pyo")):
                continue
            sp = os.path.join(root, fn)
            tp = os.path.join(target_dir, fn)
            if os.path.islink(sp):
                continue
            shutil.copy2(sp, tp)


def apply() -> int:
    if os.geteuid() != 0:
        log("FAIL must run as root")
        return 1
    if not os.environ.get("OPENDOCS_HOST") or not os.environ.get("OPENDOCS_STORAGE_ROOT"):
        log("FAIL set OPENDOCS_HOST and OPENDOCS_STORAGE_ROOT (see deploy/opendocs.env.example) before --apply")
        return 1
    mount_ok, mount = _mount_ok()
    if not mount_ok:
        log(f"FAIL mount invalid: {mount}")
        return 1
    stamp = datetime.datetime.now().strftime("%Y%m%dT%H%M%S")
    backup_dir = os.path.join(BACKUP_ROOT, stamp)
    os.makedirs(backup_dir, exist_ok=True)
    if os.path.isdir(APP_DIR):
        shutil.copytree(APP_DIR, os.path.join(backup_dir, "app"), symlinks=True)
    if os.path.isfile(UNIT_PATH):
        shutil.copy2(UNIT_PATH, os.path.join(backup_dir, "opendocs.service"))

    os.makedirs(APP_DIR, exist_ok=True)
    for item in COPY_ITEMS:
        src = os.path.join(SOURCE_ROOT, item)
        if not os.path.isdir(src):
            log(f"FAIL missing source dir {src}")
            return 1
        copy_tree(src, os.path.join(APP_DIR, item))
    os.makedirs(DATA_ROOT, mode=0o700, exist_ok=True)
    os.chmod(DATA_ROOT, 0o700)
    os.makedirs(STORAGE_ROOT, mode=0o750, exist_ok=True)
    unit_src = os.path.join(SOURCE_ROOT, "deploy", "opendocs.service")
    if not os.path.isfile(unit_src):
        log(f"FAIL missing unit template {unit_src}")
        return 1
    os.makedirs(os.path.dirname(UNIT_PATH), exist_ok=True)
    pathlib.Path(UNIT_PATH).write_text(render_unit(unit_src), encoding="utf-8")
    os.chmod(UNIT_PATH, 0o644)
    for cmd in (["systemctl", "daemon-reload"], ["systemctl", "enable", "opendocs.service"],
                ["systemctl", "restart", "opendocs.service"]):
        res = run(cmd, check=False)
        if res.returncode != 0:
            log(f"FAIL {' '.join(cmd)}: {res.stderr.strip()}")
            return 1
    ok = False
    body = None
    status = 0
    for _ in range(60):
        status, body = health_check()
        if status == 200 and (body or {}).get("ok"):
            ok = True
            break
        time.sleep(0.5)
    log(f"health http={status} body={json.dumps(body, ensure_ascii=False)}")
    log(f"OPENDOCS_DEPLOY_APPLY verdict={'PASS' if ok else 'FAIL'} backup={backup_dir}")
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="OpenDocs deploy installer")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--check", action="store_true")
    g.add_argument("--apply", action="store_true")
    args = p.parse_args(argv)
    return check() if args.check else apply()


if __name__ == "__main__":
    sys.exit(main())
