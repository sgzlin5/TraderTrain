# -*- coding: utf-8 -*-
"""TraderTrain 离线注册码签发工具（发码机核心）。

- 私钥默认在本机 %LOCALAPPDATA%/TraderTrain-issuer/private.key，绝不进仓库/exe/服务器；
- 客户端只内置公钥 kid=k1，离线注册码绑定设备申请码（指纹）；
- 台账默认与私钥同目录 license-ledger.jsonl。
"""
import argparse
import datetime
import json
import os
import stat
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import license_gate as lg  # noqa: E402

REPO_ROOT = os.path.dirname(HERE)


def default_issuer_dir():
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "TraderTrain-issuer")


def default_key_path():
    return os.path.join(default_issuer_dir(), "private.key")


def default_ledger_path(key_path=None):
    return os.path.join(os.path.dirname(os.path.abspath(key_path or default_key_path())), "license-ledger.jsonl")


def _inside(path, root):
    try:
        return os.path.commonpath([os.path.abspath(path), os.path.abspath(root)]) == os.path.abspath(root)
    except Exception:
        return False


def save_private_key(path, seed_hex, kid, public_b64):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    data = {"alg": "ed25519", "kid": kid, "seed": seed_hex, "public": public_b64, "createdAt": int(time.time())}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
    except Exception:
        pass
    os.replace(tmp, path)


def load_private_key(path=None):
    path = path or default_key_path()
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    seed = data.get("seed") if isinstance(data, dict) else None
    if not isinstance(seed, str) or len(seed) != 64:
        raise ValueError("私钥文件格式不对")
    try:
        seed_bytes = bytes.fromhex(seed)
    except ValueError:
        raise ValueError("私钥文件格式不对")
    pub = lg._b64u_enc(lg.ed25519_public_key(seed_bytes))
    declared = data.get("public")
    if declared and declared != pub:
        raise ValueError("私钥与公钥不匹配")
    return {"alg": data.get("alg") or "ed25519", "kid": data.get("kid") or lg.OFFLINE_KID,
            "seed": seed, "public": pub, "path": os.path.abspath(path)}


def read_ledger(path=None):
    path = path or default_ledger_path()
    rows = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                    if isinstance(obj, dict):
                        rows.append(obj)
                except Exception:
                    continue
    except FileNotFoundError:
        pass
    return rows


def append_ledger(path, entry):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")


def _dt(ts):
    return datetime.datetime.fromtimestamp(int(ts), datetime.timezone.utc)


def parse_exp(exp_date=None, days=None):
    if exp_date and days:
        raise ValueError("--exp 与 --days 只能二选一")
    if exp_date:
        try:
            d = datetime.date.fromisoformat(str(exp_date).strip())
        except Exception:
            raise ValueError("--exp 需为 YYYY-MM-DD")
        return int(datetime.datetime(d.year, d.month, d.day, 23, 59, 59, tzinfo=datetime.timezone.utc).timestamp())
    if days is not None:
        days = int(days)
        if days <= 0:
            raise ValueError("--days 必须为正数")
        return int(time.time()) + days * 86400
    return None


def issue_code(fp, sid, name, exp=None, key_path=None, ledger_path=None, rebind=False, now=None):
    """签发离线注册码；返回 (code, payload)。"""
    key_path = key_path or default_key_path()
    ledger_path = ledger_path or default_ledger_path(key_path)
    key = load_private_key(key_path)
    kid = key.get("kid") or lg.OFFLINE_KID
    payload = lg.build_payload(sid, name, fp, exp=exp, kid=kid, now=now, public_keys={kid: key["public"]})
    code = lg.encode_license(payload, key["seed"])
    previous = [e for e in read_ledger(ledger_path) if e.get("sid") == payload["sid"]]
    if previous:
        last = previous[-1]
        if last.get("fp") and last.get("fp") != payload["fp"] and not rebind:
            raise ValueError(f"sid {payload['sid']} 已绑定申请码 {last.get('fp')}；换机重发请加 --rebind")
    append_ledger(ledger_path, {
        "at": int(time.time()), "action": "reissue" if previous else "issue",
        "rebind": bool(rebind and previous and previous[-1].get("fp") != payload["fp"]),
        "sid": payload["sid"], "name": payload["name"], "fp": payload["fp"],
        "kid": payload["kid"], "exp": payload["exp"], "code": code,
    })
    return code, payload


def cmd_keygen(args):
    out = os.path.abspath(args.out or default_key_path())
    if _inside(out, REPO_ROOT):
        raise SystemExit(f"拒绝对仓库目录写入私钥：{out}；请选仓库外路径，或显式 --out 到仓库外。")
    if args.kid != lg.OFFLINE_KID:
        raise SystemExit("目前只支持 kid=k1（如需轮换请先改 license_gate.PUBLIC_KEYS）")
    if os.path.exists(out) and not args.force:
        raise SystemExit(f"{out} 已存在；覆盖请加 --force（会作废已签发的旧注册码）")
    seed_hex, pub = lg.generate_keypair()
    save_private_key(out, seed_hex, args.kid, pub)
    print("私钥已保存：", out)
    print(f"公钥（kid={args.kid}）：{pub}")
    print(f'把公钥填进 tools/license_gate.py 的 PUBLIC_KEYS：\nPUBLIC_KEYS = {{"{args.kid}": "{pub}"}}')


def cmd_issue(args):
    try:
        exp = parse_exp(args.exp, args.days)
        code, payload = issue_code(args.fp, args.sid, args.name, exp=exp,
                                   key_path=args.key, ledger_path=args.ledger, rebind=args.rebind)
    except Exception as e:
        raise SystemExit(f"签发失败：{e}")
    print("sid : ", payload["sid"])
    print("name: ", payload["name"])
    print("fp  : ", payload["fp"])
    print("exp : ", "永久" if not payload.get("exp") else _dt(payload["exp"]).isoformat())
    print("注册码：", code)


def cmd_list(args):
    rows = read_ledger(args.ledger)
    if not rows:
        print("台账为空")
        return
    latest = {}
    for e in rows:
        latest[e.get("sid")] = e
    for sid in sorted(latest):
        e = latest[sid]
        exp = "永久" if not e.get("exp") else _dt(e["exp"]).date().isoformat()
        print(f"{sid}\t{exp}\t{e.get('name', '')}\t{e.get('fp', '')}\tlast={_dt(e.get('at', 0)).isoformat()}")


def cmd_check(args):
    res = lg.verify_code(args.code)
    print(json.dumps({"ok": res["ok"], "reason": res["reason"], "message": res["message"],
                      "payload": res["payload"]}, ensure_ascii=False, indent=2))
    print("申请码：", lg.fingerprint_code())


def main():
    ap = argparse.ArgumentParser(description="TraderTrain 注册码签发工具")
    sub = ap.add_subparsers(dest="cmd", required=True)
    k = sub.add_parser("keygen", help="生成 Ed25519 密钥对（私钥写到仓库外）")
    k.add_argument("--out", default=None)
    k.add_argument("--kid", default=lg.OFFLINE_KID)
    k.add_argument("--force", action="store_true")
    k.set_defaults(func=cmd_keygen)
    i = sub.add_parser("issue", help="签发注册码")
    i.add_argument("--fp", required=True, help="用户申请码（XXXX-XXXX-XXXX-XXXX）")
    i.add_argument("--sid", required=True)
    i.add_argument("--name", required=True)
    i.add_argument("--exp", default=None, help="到期日 YYYY-MM-DD（UTC 当日 23:59:59）")
    i.add_argument("--days", type=int, default=None, help="有效期天数")
    i.add_argument("--rebind", action="store_true", help="同一 sid 换机重绑申请码")
    i.add_argument("--key", default=None)
    i.add_argument("--ledger", default=None)
    i.set_defaults(func=cmd_issue)
    l = sub.add_parser("list", help="查看台账")
    l.add_argument("--ledger", default=None)
    l.set_defaults(func=cmd_list)
    c = sub.add_parser("check", help="校验注册码")
    c.add_argument("code")
    c.set_defaults(func=cmd_check)
    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
