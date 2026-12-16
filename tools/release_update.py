#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成并可选上传 TraderTrain 在线升级清单（Ed25519 签名）。

私钥默认在 %LOCALAPPDATA%\\TraderTrain-update\\update_key.json（绝不放仓库）。
用法:
  python3 tools/release_update.py --exe packaging/dist/TraderTrain-0.2.0-beta.exe \
      --version 0.2.0-beta --build 0.2.0-beta+20261216-180000 --notes "修复..." "新增..." --upload
"""
import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import license_gate as lg
import update_gate


def b64u(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def default_key_path():
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "TraderTrain-update", "update_key.json")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def sign_manifest(manifest, key):
    body = {k: v for k, v in manifest.items() if k != "signature"}
    body["kid"] = key.get("kid") or update_gate.UPDATE_KID
    seed = bytes.fromhex(key["seed"])
    sig = lg.ed25519_sign(seed, update_gate.canonical_manifest(body))
    body["signature"] = b64u(sig)
    return body


def main():
    ap = argparse.ArgumentParser(description="生成 TraderTrain 在线升级清单")
    ap.add_argument("--exe", required=True)
    ap.add_argument("--version", default="")
    ap.add_argument("--build", default="")
    ap.add_argument("--min-version", default="")
    ap.add_argument("--notes", nargs="*", default=[])
    ap.add_argument("--key", default=default_key_path())
    ap.add_argument("--out", default=os.path.join(ROOT, "packaging", "dist", "update-manifest.json"))
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--ssh-target", default="AliCloud")
    ap.add_argument("--remote-dir", default="~/trainer-api/data/update")
    args = ap.parse_args()

    key_path = os.path.abspath(args.key)
    try:
        inside_repo = os.path.commonpath([key_path, os.path.abspath(ROOT)]) == os.path.abspath(ROOT)
    except ValueError:  # 不同盘符
        inside_repo = False
    if inside_repo:
        raise SystemExit("拒绝使用仓库内的私钥文件")
    with open(key_path, encoding="utf-8") as f:
        key = json.load(f)
    public_expected = update_gate.UPDATE_PUBLIC_KEYS.get(key.get("kid") or update_gate.UPDATE_KID)
    if not public_expected or key.get("public") != public_expected:
        raise SystemExit("更新私钥与客户端内置公钥不匹配")

    exe = os.path.abspath(args.exe)
    if not os.path.isfile(exe) or not exe.lower().endswith(".exe"):
        raise SystemExit("exe 文件不存在")
    filename = os.path.basename(exe)
    if not re.match(r"^[A-Za-z0-9._-]+\.exe$", filename):
        raise SystemExit("exe 文件名不合法")
    build = args.build.strip()
    if not build:
        try:
            with open(os.path.join(ROOT, "app", "BUILD"), encoding="utf-8") as f:
                build = f.read().strip()
        except Exception:
            raise SystemExit("请通过 --build 指定构建号")
    version = args.version.strip() or build.split("+", 1)[0]
    size = os.path.getsize(exe)
    manifest = {
        "version": version,
        "build": build,
        "file": filename,
        "url": "/api/update/download/" + filename,
        "size": size,
        "sha256": sha256_file(exe),
        "notes": args.notes or [],
        "publishedAt": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
    }
    if args.min_version:
        manifest["minVersion"] = args.min_version
    manifest = sign_manifest(manifest, key)
    # 自检：客户端验签路径必须通过
    update_gate.verify_manifest(manifest)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    print(f"manifest: {args.out}")
    print(json.dumps({k: manifest[k] for k in ("version", "build", "file", "size", "sha256")}, ensure_ascii=False))

    if args.upload:
        remote = args.remote_dir.rstrip("/")
        target = args.ssh_target
        subprocess.run(["ssh", target, f"mkdir -p {remote}"], check=True)
        subprocess.run(["scp", exe, f"{target}:{remote}/{filename}"], check=True)
        tmp = args.out + ".tmp"
        subprocess.run(["scp", args.out, f"{target}:{remote}/manifest.json.tmp"], check=True)
        subprocess.run(["ssh", target, f"mv {remote}/manifest.json.tmp {remote}/manifest.json"], check=True)
        print(f"uploaded: {remote}/{filename} + manifest.json")


if __name__ == "__main__":
    main()
