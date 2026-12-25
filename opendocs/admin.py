"""OpenDocs admin CLI (stdlib only)."""
from __future__ import annotations

import argparse
import json
import sys

from .auth import AuthError, AuthService


def _add_common(parser: argparse.ArgumentParser, *, suppress: bool = False) -> None:
    default = argparse.SUPPRESS if suppress else None
    parser.add_argument("--db", default=default, help="path to opendocs.sqlite3")
    parser.add_argument("--secret", default=default,
                        help="ignored compatibility option (reserved)")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python3 -m opendocs.admin",
                                     description="OpenDocs administration CLI")
    _add_common(parser)
    sub = parser.add_subparsers(dest="command", required=True)

    common_tail = argparse.ArgumentParser(add_help=False)
    _add_common(common_tail, suppress=True)

    p = sub.add_parser("create-user", parents=[common_tail],
                       help="create a local user")
    p.add_argument("--username", required=True)
    pw = p.add_mutually_exclusive_group(required=True)
    pw.add_argument("--password")
    pw.add_argument("--password-stdin", action="store_true")
    p.add_argument("--admin", action="store_true")

    p = sub.add_parser("list-users", parents=[common_tail],
                       help="list users without secrets")
    p = sub.add_parser("set-password", parents=[common_tail],
                       help="set a user's password")
    p.add_argument("--username")
    p.add_argument("--user-id")
    pw = p.add_mutually_exclusive_group(required=True)
    pw.add_argument("--password")
    pw.add_argument("--password-stdin", action="store_true")

    p = sub.add_parser("setup-totp", parents=[common_tail],
                       help="start TOTP enrollment and print secret/URI")
    p.add_argument("--username")
    p.add_argument("--user-id")

    p = sub.add_parser("disable-totp", parents=[common_tail],
                       help="disable TOTP for a user")
    p.add_argument("--username")
    p.add_argument("--user-id")

    p = sub.add_parser("delete-user", parents=[common_tail],
                       help="delete a user (requires --yes)")
    p.add_argument("--username")
    p.add_argument("--user-id")
    p.add_argument("--yes", action="store_true")

    return parser


def _read_password(args) -> str:
    if args.password_stdin:
        data = sys.stdin.read()
        return data.rstrip("\r\n")
    return args.password


def _resolve_user(svc: AuthService, args) -> dict:
    if getattr(args, "user_id", None):
        user = svc.get_user(args.user_id)
    else:
        username = getattr(args, "username", None)
        if not username:
            raise AuthError(400, "invalid_arguments", "provide --username or --user-id")
        user = svc.get_user_by_name(username)
    if user is None:
        raise AuthError(404, "user_not_found", "user not found")
    return user


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "db", None):
        parser.error("--db is required")
    svc = AuthService(args.db)

    try:
        if args.command == "create-user":
            password = _read_password(args)
            user = svc.create_user(args.username, password, is_admin=args.admin)
            print(json.dumps(user, ensure_ascii=False, sort_keys=True))
        elif args.command == "list-users":
            print(json.dumps(svc.list_users(), ensure_ascii=False, sort_keys=True))
        elif args.command == "set-password":
            user = _resolve_user(svc, args)
            password = _read_password(args)
            svc.set_password(user["id"], password)
            print(json.dumps({"ok": True, "user_id": user["id"]}, sort_keys=True))
        elif args.command == "setup-totp":
            user = _resolve_user(svc, args)
            data = svc.setup_totp(user["id"])
            print(json.dumps(data, ensure_ascii=False, sort_keys=True))
        elif args.command == "disable-totp":
            user = _resolve_user(svc, args)
            svc.disable_totp(user["id"])
            print(json.dumps({"ok": True, "user_id": user["id"], "totp_enabled": False},
                             sort_keys=True))
        elif args.command == "delete-user":
            if not args.yes:
                print("refusing to delete user without --yes", file=sys.stderr)
                return 2
            user = _resolve_user(svc, args)
            svc.delete_user(user["id"])
            print(json.dumps({"ok": True, "deleted": user["username"]},
                             ensure_ascii=False, sort_keys=True))
        else:  # pragma: no cover - argparse enforces choices
            parser.error("unknown command")
    except AuthError as exc:
        print(f"error: {exc.code}: {exc.message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
