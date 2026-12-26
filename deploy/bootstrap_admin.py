#!/usr/bin/env python3
"""Create the initial OpenDocs admin account without printing credentials.

Root-only use on the server:
  sudo python3 deploy/bootstrap_admin.py --apply
Reads/writes the password only at --password-file (0600 root) and stores PBKDF2 hash in SQLite.
"""
from __future__ import annotations

import argparse
import os
import secrets
import sys

SOURCE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SOURCE_ROOT not in sys.path:
    sys.path.insert(0, SOURCE_ROOT)

from opendocs.auth import AuthService  # noqa: E402
from opendocs.common import atomic_write  # noqa: E402

DEFAULT_DATA_ROOT = os.environ.get("OPENDOCS_DATA_ROOT", "/var/lib/opendocs")
DEFAULT_DB = os.environ.get("OPENDOCS_DB", os.path.join(DEFAULT_DATA_ROOT, "opendocs.sqlite3"))
DEFAULT_PASSWORD_FILE = os.environ.get(
    "OPENDOCS_PASSWORD_FILE", os.path.join(DEFAULT_DATA_ROOT, "admin-password"))
DEFAULT_USERNAME = "admin"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Bootstrap OpenDocs admin account")
    p.add_argument("--apply", action="store_true")
    p.add_argument("--db", default=DEFAULT_DB)
    p.add_argument("--username", default=DEFAULT_USERNAME)
    p.add_argument("--password-file", default=DEFAULT_PASSWORD_FILE)
    args = p.parse_args(argv)
    if not args.apply:
        print("BOOTSTRAP_ADMIN verdict=DRY_RUN (pass --apply)")
        return 0
    if os.geteuid() != 0:
        print("BOOTSTRAP_ADMIN verdict=FAIL reason=must_run_as_root")
        return 1
    svc = AuthService(args.db)
    existing = svc.get_user_by_name(args.username)
    if existing:
        print(f"BOOTSTRAP_ADMIN verdict=EXISTS username={args.username} user_id={existing['id']}")
        return 0
    password = None
    if os.path.isfile(args.password_file):
        with open(args.password_file, "r", encoding="utf-8") as f:
            password = f.read().strip()
    if not password:
        password = secrets.token_urlsafe(24)
        os.makedirs(os.path.dirname(args.password_file), exist_ok=True)
        atomic_write(args.password_file, (password + "\n").encode("utf-8"), mode=0o600)
        os.chmod(args.password_file, 0o600)
    user = svc.create_user(args.username, password, is_admin=True)
    print(f"BOOTSTRAP_ADMIN verdict=PASS username={args.username} user_id={user['id']} "
          f"password_file={args.password_file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
