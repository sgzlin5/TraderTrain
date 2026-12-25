#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成并可选上传 TraderTrain 在线升级清单（Ed25519 签名）。

支持分别发布便携版 EXE（kind=portable）与安装版 Setup（kind=setup）清单；
清单签名覆盖 kind/arch 字段。旧客户端访问 /api/update/manifest 仍取得
manifest.json（兼容的便携版清单）。

私钥默认在 %LOCALAPPDATA%\\TraderTrain-update\\update_key.json（绝不放仓库）。
用法:
  python3 tools/release_update.py --exe packaging/dist/TraderTrain-0.3.20.exe \
      --setup packaging/dist/TraderTrain-0.3.20-x64-setup.exe \
      --version 0.3.20 --build 0.3.20+20261224-141307 --arch x64 \
      --notes "修复..." "新增..." --upload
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
import pe_arch
import sign_windows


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


def make_manifest(exe, kind, arch, version, build, notes=None, min_version=""):
    exe = os.path.abspath(exe)
    if not os.path.isfile(exe):
        raise SystemExit(f"{kind} 产物不存在：{exe}")
    filename = os.path.basename(exe)
    if not file_name_ok(filename):
        raise SystemExit(f"{kind} 文件名不合法：{filename}")
    if kind == "setup" and not filename.lower().endswith("-setup.exe"):
        raise SystemExit(f"安装版产物名应以 -setup.exe 结尾：{filename}")
    got_arch = pe_arch.pe_arch(exe)
    if kind == "portable" and got_arch != arch:
        raise SystemExit(f"{kind} 产物 PE 架构不匹配：{filename} 是 {got_arch}，期望 {arch}")
    if kind == "setup" and got_arch not in ("x86", "x64", "arm64"):
        raise SystemExit(f"{kind} 产物不是可识别的 Windows PE：{filename}")
    manifest = {
        "version": version,
        "build": build,
        "kind": kind,
        "arch": arch,
        "file": filename,
        "url": "/api/update/download/" + filename,
        "size": os.path.getsize(exe),
        "sha256": sha256_file(exe),
        "notes": list(notes or []),
        "publishedAt": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
    }
    if min_version:
        manifest["minVersion"] = min_version
    return manifest


def file_name_ok(filename):
    return bool(re.match(r"^[A-Za-z0-9._-]+\.exe$", filename or ""))


def write_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, path)


def _run_remote(cmd, attempts=4):
    last = None
    for i in range(attempts):
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if proc.returncode == 0:
            return proc
        last = proc
        if i + 1 < attempts:
            time.sleep(1.5 * (i + 1))
    raise SystemExit(f"远端命令失败：{' '.join(cmd)}\n{(last.stderr or last.stdout or '').strip()}")


def remote_sha256(target, remote_path):
    proc = _run_remote(["ssh", target, f"sha256sum {remote_path}"])
    first = (proc.stdout or "").strip().split()
    if not first or not re.match(r"^[0-9a-fA-F]{64}$", first[0]):
        raise SystemExit(f"远端 SHA-256 核验失败：{remote_path}")
    return first[0].lower()


def upload_artifacts(target, remote_dir, artifacts):
    """Upload artifacts first and verify remote SHA-256 before touching manifests."""
    remote = remote_dir.rstrip("/")
    _run_remote(["ssh", target, f"mkdir -p {remote}"])
    for item in artifacts:
        exe, manifest = item["exe"], item["manifest"]
        remote_file = f"{remote}/{manifest['file']}"
        _run_remote(["scp", exe, f"{target}:{remote_file}"])
        remote_sha = remote_sha256(target, remote_file)
        if remote_sha != manifest["sha256"].lower():
            raise SystemExit(f"远端产物校验失败：{manifest['file']} 期望 {manifest['sha256']} 实际 {remote_sha}")
    return remote


def upload_manifest(target, remote, local_path, remote_name):
    tmp_name = remote_name + ".tmp"
    _run_remote(["scp", local_path, f"{target}:{remote}/{tmp_name}"])
    _run_remote(["ssh", target, f"mv {remote}/{tmp_name} {remote}/{remote_name}"])


def main():
    ap = argparse.ArgumentParser(description="生成 TraderTrain 在线升级清单")
    ap.add_argument("--exe", default="", help="便携版 EXE（kind=portable）")
    ap.add_argument("--setup", default="", help="安装版 Setup（kind=setup）")
    ap.add_argument("--version", default="")
    ap.add_argument("--build", default="")
    ap.add_argument("--arch", default="x64")
    ap.add_argument("--min-version", default="")
    ap.add_argument("--notes", nargs="*", default=[])
    ap.add_argument("--key", default=default_key_path())
    ap.add_argument("--out", default="", help="兼容旧用法：主清单输出路径")
    ap.add_argument("--out-dir", default=os.path.join(ROOT, "packaging", "dist"))
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--ssh-target", default="AliCloud")
    ap.add_argument("--remote-dir", default="~/trainer-api/data/update")
    args = ap.parse_args()

    if not args.exe and not args.setup:
        raise SystemExit("至少指定 --exe（便携版）或 --setup（安装版）")
    arch = args.arch.strip().lower()
    if arch not in ("x64", "arm64"):
        raise SystemExit(f"不支持的架构：{arch}")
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

    build = args.build.strip()
    if not build:
        try:
            with open(os.path.join(ROOT, "app", "BUILD"), encoding="utf-8") as f:
                build = f.read().strip()
        except Exception:
            raise SystemExit("请通过 --build 指定构建号")
    version = args.version.strip() or build.split("+", 1)[0]

    if args.out:
        out_path = os.path.abspath(args.out)
        out_dir = os.path.dirname(out_path)
    else:
        out_dir = os.path.abspath(args.out_dir)
        out_path = ""
    os.makedirs(out_dir, exist_ok=True)

    manifests = {}
    if args.exe:
        m = make_manifest(args.exe, "portable", arch, version, build, args.notes, args.min_version)
        manifests["portable"] = sign_manifest(m, key)
    if args.setup:
        m = make_manifest(args.setup, "setup", arch, version, build, args.notes, args.min_version)
        manifests["setup"] = sign_manifest(m, key)

    # 自检：客户端验签路径必须通过（含 kind/arch 匹配）。
    for kind, manifest in manifests.items():
        update_gate.verify_manifest(manifest, expect_kind=kind, expect_arch=arch)
        exe = args.exe if kind == "portable" else args.setup
        if sign_windows.signing_configured() or sign_windows.require_signing():
            sign_windows.verify_file(exe, require=sign_windows.require_signing())

    uploaded = []
    for kind, manifest in manifests.items():
        specific = os.path.join(out_dir, f"manifest-{kind}-{arch}.json")
        archive = os.path.join(out_dir, f"update-manifest-{version}-{kind}-{arch}.json")
        write_json(specific, manifest)
        write_json(archive, manifest)
        uploaded.append((specific, os.path.basename(specific)))
        uploaded.append((archive, os.path.basename(archive)))
        print(f"manifest[{kind}]: {specific}")
        print(json.dumps({k: manifest[k] for k in ("version", "build", "kind", "arch", "file", "size", "sha256")},
                         ensure_ascii=False))
        if kind == "portable" and arch == "x64":
            for legacy_name in ("manifest.json", "update-manifest.json"):
                legacy = os.path.join(out_dir, legacy_name)
                write_json(legacy, manifest)
                uploaded.append((legacy, legacy_name))
        if out_path and (kind == "portable" or not args.exe):
            write_json(out_path, manifest)
            exact = os.path.basename(out_path)
            if not any(remote_name == exact for _, remote_name in uploaded):
                uploaded.append((out_path, exact))
        print(f"manifest[{kind}] archive: {archive}")

    if args.upload:
        artifacts = []
        if args.exe:
            artifacts.append({"exe": os.path.abspath(args.exe), "manifest": manifests["portable"]})
        if args.setup:
            artifacts.append({"exe": os.path.abspath(args.setup), "manifest": manifests["setup"]})
        remote = upload_artifacts(args.ssh_target, args.remote_dir, artifacts)
        # 所有产物在远端核验通过后，才切换各自清单。
        for local, remote_name in uploaded:
            upload_manifest(args.ssh_target, remote, local, remote_name)
        print(f"uploaded: {remote}/<artifacts> + manifests")
        for item in artifacts:
            print(f"  artifact {item['manifest']['file']} sha256={item['manifest']['sha256']}")
        for _, remote_name in uploaded:
            print(f"  manifest {remote}/{remote_name}")


if __name__ == "__main__":
    main()
