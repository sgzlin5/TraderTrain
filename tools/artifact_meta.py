#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build metadata helpers for TraderTrain Windows installer/update releases.

Commands:
  make-layout --out dist/install-layout.json --version 0.3.20 --build ... --arch x64 --app-src app/src
  record --out dist/release-0.3.20-x64.json --version ... --build ... --arch x64 \
         --portable dist/TraderTrain-0.3.20.exe --setup dist/TraderTrain-0.3.20-x64-setup.exe
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from pe_arch import pe_arch, PEError


def sha256_file(path):
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            size += len(chunk)
            h.update(chunk)
    return size, h.hexdigest()


def _read_int_constant(path, name, default):
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except Exception:
        return default
    m = re.search(rf"\b{re.escape(name)}\s*=\s*(\d+)", text)
    return int(m.group(1)) if m else default


def read_data_schema(app_src):
    """Read the local data structure versions used for rollback compatibility."""
    return {
        "dbVersion": _read_int_constant(os.path.join(app_src, "db.js"), "DB_VERSION", 3),
        "btArchiveSchema": _read_int_constant(os.path.join(app_src, "btArchive.js"), "BT_ARCHIVE_SCHEMA_VERSION", 1),
        "factorStoreSchema": _read_int_constant(os.path.join(app_src, "factorVersion.js"), "FACTOR_STORE_SCHEMA_VERSION", 1),
    }


def write_json(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def artifact_info(path, arch, require_arch=True):
    if not os.path.isfile(path):
        raise RuntimeError(f"构建产物不存在：{path}")
    got = pe_arch(path)
    if require_arch and got != arch:
        raise RuntimeError(f"PE 架构不匹配：{os.path.basename(path)} 为 {got}，期望 {arch}")
    size, sha = sha256_file(path)
    return {
        "file": os.path.basename(path),
        "size": size,
        "sha256": sha,
        "arch": arch,
        "peArch": got,
    }


def cmd_make_layout(args):
    schema = read_data_schema(args.app_src)
    layout = {
        "kind": "setup",
        "arch": args.arch,
        "version": args.version,
        "build": args.build,
        "dataSchema": schema,
        "installedBy": "TraderTrain Setup",
    }
    write_json(args.out, layout)
    print(json.dumps(layout, ensure_ascii=False))
    return 0


def cmd_record(args):
    artifacts = {}
    if args.portable:
        info = artifact_info(args.portable, args.arch)
        info["kind"] = "portable"
        artifacts["portable"] = info
    if args.setup:
        # Setup 引导程序本身可为 32 位 PE；arch 字段表示安装后的客户端架构。
        info = artifact_info(args.setup, args.arch, require_arch=False)
        info["kind"] = "setup"
        artifacts["setup"] = info
    if not artifacts:
        raise RuntimeError("至少指定 --portable 或 --setup")
    record = {
        "version": args.version,
        "build": args.build,
        "arch": args.arch,
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "artifacts": artifacts,
    }
    write_json(args.out, record)
    print(json.dumps(record, ensure_ascii=False))
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="TraderTrain 构建元数据")
    sub = ap.add_subparsers(dest="action", required=True)
    p = sub.add_parser("make-layout")
    p.add_argument("--out", required=True)
    p.add_argument("--version", required=True)
    p.add_argument("--build", required=True)
    p.add_argument("--arch", default="x64")
    p.add_argument("--app-src", default=os.path.join(os.path.dirname(HERE), "app", "src"))
    p.set_defaults(func=cmd_make_layout)
    p = sub.add_parser("record")
    p.add_argument("--out", required=True)
    p.add_argument("--version", required=True)
    p.add_argument("--build", required=True)
    p.add_argument("--arch", default="x64")
    p.add_argument("--portable", default="")
    p.add_argument("--setup", default="")
    p.set_defaults(func=cmd_record)
    args = ap.parse_args(argv)
    try:
        return args.func(args)
    except (RuntimeError, PEError) as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
