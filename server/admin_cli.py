#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TraderTrain 账号中心管理 CLI（ECS 本机使用）。

用法：
    python server/admin_cli.py invite add --days 365 [--code XXXX-XXXX] [--max-uses 10] [--expires 2027-01-01] [--note ...]
    python server/admin_cli.py invite add --unlimited --code PANDAUNLIM       # 无限续期/永久账号
    python server/admin_cli.py invite list
    python server/admin_cli.py invite disable CODE
    python server/admin_cli.py user list
    python server/admin_cli.py user show USERNAME
    python server/admin_cli.py user ban|unban USERNAME
    python server/admin_cli.py user expire USERNAME --days 30    # 从今天起延长/设为 30 天
    python server/admin_cli.py user passwd USERNAME [--password NEWPASS]
    python server/admin_cli.py lease revoke-user USERNAME        # 吊销该用户全部租约（强制重登）
    python server/admin_cli.py keygen --out server.key
公共参数：--db 路径（默认 server/data/auth.db）
"""
import argparse
import json
import os
import secrets
import sys
import time
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import auth_server as auth  # noqa: E402
import license_gate as lg  # noqa: E402

DEFAULT_DB = os.environ.get("TT_AUTH_DB") or os.path.join(HERE, "data", "auth.db")


def _repo_root(path):
    cur = os.path.abspath(path)
    while True:
        if os.path.exists(os.path.join(cur, ".git")):
            return os.path.normcase(cur)
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


REPO_ROOT = _repo_root(HERE)


def _inside_repo(path):
    if not REPO_ROOT:
        return False
    target = os.path.normcase(os.path.abspath(path))
    try:
        return os.path.commonpath([target, REPO_ROOT]) == REPO_ROOT
    except ValueError:
        return False


def _default_keygen_out():
    default = os.path.join(HERE, "server.key")
    if not _inside_repo(default):
        return default
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "TraderTrain-server", "server.key")


def _plain_conn(db_path):
    _ensure_schema(db_path)
    conn = auth.sqlite3.connect(db_path, timeout=15)
    conn.row_factory = auth.sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _ensure_schema(db_path):
    os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
    conn = auth.sqlite3.connect(db_path, timeout=15)
    try:
        auth.ensure_schema(conn)
    finally:
        conn.close()


def _fmt(ts, *, permanent=False):
    if permanent or (ts and int(ts) >= auth.PERMANENT_EXP):
        return "永久"
    if not ts:
        return "-"
    return datetime.fromtimestamp(int(ts), timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def cmd_invite_add(args):
    _ensure_schema(args.db)
    code = (args.code or "").strip()
    if not code:
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        raw = "".join(secrets.choice(alphabet) for _ in range(8))
        code = f"{raw[:4]}-{raw[4:]}"
    norm = auth.normalize_invite(code)
    if not norm:
        raise SystemExit("邀请码无效")
    if args.unlimited:
        days = 0
    elif args.days is None:
        raise SystemExit("需要 --days N 或 --unlimited")
    elif args.days < 0:
        raise SystemExit("--days 不能为负数（0 或 --unlimited 表示无限续期）")
    else:
        days = args.days
    expires = auth.parse_exp_date(args.expires) if args.expires else None
    conn = _plain_conn(args.db)
    try:
        with conn:
            conn.execute(
                "INSERT INTO invite_codes(code_norm, code, duration_days, max_uses, used_count, expires_at, enabled, note, created_at)"
                " VALUES (?,?,?,?,0,?,?,?,?)"
                " ON CONFLICT(code_norm) DO UPDATE SET duration_days=excluded.duration_days,"
                " max_uses=excluded.max_uses, expires_at=excluded.expires_at, enabled=1, note=excluded.note",
                (norm, code, days, args.max_uses, expires, 1, args.note, int(time.time())))
    finally:
        conn.close()
    dur_text = "无限续期（永久）" if days <= 0 else f"有效 {days} 天"
    print(f"邀请码: {code} (规范形式 {norm}) · {dur_text}"
          + (f" · 最多 {args.max_uses} 次" if args.max_uses is not None else " · 不限次数")
          + (f" · 过期 {args.expires}" if args.expires else ""))


def cmd_invite_list(args):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        rows = conn.execute("SELECT * FROM invite_codes ORDER BY created_at DESC").fetchall()
    finally:
        conn.close()
    if not rows:
        print("暂无邀请码")
        return
    for r in rows:
        state = "启用" if r["enabled"] else "停用"
        uses = f"{r['used_count']}/{r['max_uses'] if r['max_uses'] is not None else '∞'}"
        dur = "永久" if int(r["duration_days"]) <= 0 else f"{r['duration_days']}天"
        print(f"{r['code']}\t{r['code_norm']}\t{dur}\t{uses}\t"
              f"{state}\t过期 {_fmt(r['expires_at'])}\t{r['note'] or ''}")


def cmd_invite_disable(args):
    _ensure_schema(args.db)
    norm = auth.normalize_invite(args.code)
    conn = _plain_conn(args.db)
    try:
        with conn:
            cur = conn.execute("UPDATE invite_codes SET enabled=0 WHERE code_norm=?", (norm,))
    finally:
        conn.close()
    if cur.rowcount != 1:
        raise SystemExit("未找到邀请码")
    print("已停用", norm)


def cmd_user_list(args):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        rows = conn.execute("SELECT * FROM users ORDER BY created_at DESC").fetchall()
        devs = {r["user_id"]: r["n"] for r in conn.execute(
            "SELECT user_id, COUNT(*) AS n FROM devices GROUP BY user_id").fetchall()}
    finally:
        conn.close()
    if not rows:
        print("暂无用户")
        return
    for u in rows:
        nick = u["nickname"] or "-"
        print(f"{u['sid']}\t{u['username']}\t昵称 {nick}\t{u['status']}\t到期 {_fmt(u['expires_at'])}\t"
              f"设备 {devs.get(u['sid'], 0)}\t最近登录 {_fmt(u['last_login'])}\t邀请码 {u['invite_code'] or '-'}")


def _find_user(conn, username):
    row = conn.execute("SELECT * FROM users WHERE username_norm=?", (username.casefold(),)).fetchone()
    if not row:
        raise SystemExit("未找到用户")
    return row


def cmd_user_show(args):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        u = _find_user(conn, args.username)
        devs = conn.execute("SELECT * FROM devices WHERE user_id=? ORDER BY last_seen DESC", (u["sid"],)).fetchall()
        leases = conn.execute("SELECT * FROM leases WHERE user_id=? ORDER BY issued_at DESC LIMIT 10",
                              (u["sid"],)).fetchall()
    finally:
        conn.close()
    print(json.dumps({
        "sid": u["sid"], "username": u["username"], "nickname": u["nickname"] or "",
        "status": u["status"], "expiresAt": _fmt(u["expires_at"]),
        "permanent": int(u["expires_at"]) >= auth.PERMANENT_EXP, "createdAt": _fmt(u["created_at"]),
        "lastLogin": _fmt(u["last_login"]), "inviteCode": u["invite_code"],
        "devices": [{"fp": d["fp"], "firstSeen": _fmt(d["first_seen"]), "lastSeen": _fmt(d["last_seen"]),
                     "loginCount": d["login_count"]} for d in devs],
        "recentLeases": [{"jti": l["jti"], "fp": l["fp"], "issuedAt": _fmt(l["issued_at"]),
                          "exp": _fmt(l["exp"]), "revoked": bool(l["revoked"])} for l in leases],
    }, ensure_ascii=False, indent=1))


def cmd_user_ban(args, banned=True):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        with conn:
            u = _find_user(conn, args.username)
            conn.execute("UPDATE users SET status=? WHERE sid=?", ("banned" if banned else "active", u["sid"]))
    finally:
        conn.close()
    print(("已停用 " if banned else "已恢复 ") + args.username)


def cmd_user_expire(args):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        with conn:
            u = _find_user(conn, args.username)
            new_exp = auth.PERMANENT_EXP if args.days == 0 else int(time.time()) + args.days * 86400
            conn.execute("UPDATE users SET expires_at=? WHERE sid=?", (new_exp, u["sid"]))
    finally:
        conn.close()
    print(f"{args.username} 到期时间 → {_fmt(new_exp)}")


def cmd_user_passwd(args):
    _ensure_schema(args.db)
    if args.password:
        pw = args.password
    else:
        import getpass
        pw = getpass.getpass("新密码: ")
        if getpass.getpass("重复新密码: ") != pw:
            raise SystemExit("两次输入不一致")
    if len(pw) < auth.PASSWORD_MIN:
        raise SystemExit(f"密码至少 {auth.PASSWORD_MIN} 位")
    conn = _plain_conn(args.db)
    try:
        with conn:
            u = _find_user(conn, args.username)
            conn.execute("UPDATE users SET password_hash=?, failed_attempts=0, locked_until=0 WHERE sid=?",
                         (auth.hash_password(pw), u["sid"]))
    finally:
        conn.close()
    print("已重置密码:", args.username)


def cmd_lease_revoke_user(args):
    _ensure_schema(args.db)
    conn = _plain_conn(args.db)
    try:
        with conn:
            u = _find_user(conn, args.username)
            cur = conn.execute("UPDATE leases SET revoked=1 WHERE user_id=? AND revoked=0", (u["sid"],))
    finally:
        conn.close()
    print(f"已吊销 {cur.rowcount} 个租约:", args.username)


def cmd_keygen(args):
    out = os.path.abspath(args.out)
    if _inside_repo(out):
        raise SystemExit("拒绝把服务器签名私钥写入代码仓库，请使用仓库外路径")
    if os.path.exists(out) and not args.force:
        raise SystemExit(f"{out} 已存在；覆盖请加 --force")
    seed_hex, pub_b64 = lg.generate_keypair()
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"alg": "ed25519", "kid": auth.LEASE_KID, "seed": seed_hex, "public": pub_b64}, f, indent=1)
    try:
        os.chmod(out, 0o600)
    except Exception:
        pass
    print("已写入:", out)
    print("公钥(填入 tools/license_gate.py PUBLIC_KEYS):", pub_b64)


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="TraderTrain 账号中心管理")
    ap.add_argument("--db", default=DEFAULT_DB)
    sub = ap.add_subparsers(dest="cmd", required=True)

    inv = sub.add_parser("invite").add_subparsers(dest="sub", required=True)
    p = inv.add_parser("add")
    p.add_argument("--days", type=int, default=None)
    p.add_argument("--unlimited", action="store_true")
    p.add_argument("--code", default=None)
    p.add_argument("--max-uses", type=int, default=None)
    p.add_argument("--expires", default=None)
    p.add_argument("--note", default=None)
    p.set_defaults(func=cmd_invite_add)
    p = inv.add_parser("list")
    p.set_defaults(func=cmd_invite_list)
    p = inv.add_parser("disable")
    p.add_argument("code")
    p.set_defaults(func=cmd_invite_disable)

    usr = sub.add_parser("user").add_subparsers(dest="sub", required=True)
    p = usr.add_parser("list")
    p.set_defaults(func=cmd_user_list)
    p = usr.add_parser("show")
    p.add_argument("username")
    p.set_defaults(func=cmd_user_show)
    p = usr.add_parser("ban")
    p.add_argument("username")
    p.set_defaults(func=lambda a: cmd_user_ban(a, True))
    p = usr.add_parser("unban")
    p.add_argument("username")
    p.set_defaults(func=lambda a: cmd_user_ban(a, False))
    p = usr.add_parser("expire")
    p.add_argument("username")
    p.add_argument("--days", type=int, required=True)
    p.set_defaults(func=cmd_user_expire)
    p = usr.add_parser("passwd")
    p.add_argument("username")
    p.add_argument("--password", default=None)
    p.set_defaults(func=cmd_user_passwd)

    lease = sub.add_parser("lease").add_subparsers(dest="sub", required=True)
    p = lease.add_parser("revoke-user")
    p.add_argument("username")
    p.set_defaults(func=cmd_lease_revoke_user)

    p = sub.add_parser("keygen")
    p.add_argument("--out", default=_default_keygen_out())
    p.add_argument("--force", action="store_true")
    p.set_defaults(func=cmd_keygen)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
