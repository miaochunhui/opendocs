#!/usr/bin/env python3
"""Install/update OpenDocs server on the target host (root required).

Usage:
  sudo python3 deploy/install.py --check
  sudo python3 deploy/install.py --apply

Writes only:
  /opt/opendocs/app/                 (code copy, no secrets)
  /var/lib/opendocs/                 (server state dir, 0700)
  <storage-root>/         (3FS user data root, validated mount)
  /etc/systemd/system/opendocs.service
  /var/backups/opendocs/<stamp>/     (backup of previous code/unit, optional)
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

APP_DIR = "/opt/opendocs/app"
DATA_ROOT = "/var/lib/opendocs"
STORAGE_ROOT = "<storage-root>"
UNIT_PATH = "/etc/systemd/system/opendocs.service"
BACKUP_ROOT = "/var/backups/opendocs"
HOST = "<server-host>"
PORT = 18110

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


def check() -> int:
    ok = True
    mount = find_mount("<storage-mount>") or {}
    log(f"mount <storage-mount> -> {mount or 'none'}")
    if mount.get("fstype") != "fuse.hf3fs" or mount.get("source") != "hf3fs.research3fs":
        ok = False
        log("MOUNT_CHECK FAIL (expect fstype=fuse.hf3fs source=hf3fs.research3fs)")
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
    mount = find_mount("<storage-mount>") or {}
    if mount.get("fstype") != "fuse.hf3fs" or mount.get("source") != "hf3fs.research3fs":
        log(f"FAIL 3FS mount invalid: {mount}")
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
    shutil.copy2(unit_src, UNIT_PATH)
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
