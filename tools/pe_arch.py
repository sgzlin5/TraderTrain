#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Inspect Windows PE executables and report their binary architecture.

Usage:
  python tools/pe_arch.py path\\to\\TraderTrain.exe
  python tools/pe_arch.py --require x64 path\\to\\TraderTrain.exe
"""
import argparse
import os
import struct
import sys

MACHINE_TO_ARCH = {
    0x014C: "x86",
    0x01C0: "arm",
    0x01C4: "arm",
    0x8664: "x64",
    0xAA64: "arm64",
}


class PEError(ValueError):
    pass


def pe_machine(path):
    """Return the IMAGE_FILE_HEADER Machine value from a Windows PE file."""
    try:
        with open(path, "rb") as f:
            dos = f.read(64)
            if len(dos) < 64 or dos[:2] != b"MZ":
                raise PEError(f"不是有效的 Windows PE 文件：{os.path.basename(path)}")
            e_lfanew = struct.unpack_from("<I", dos, 0x3C)[0]
            f.seek(e_lfanew)
            header = f.read(6)
            if len(header) < 6 or header[:4] != b"PE\0\0":
                raise PEError(f"缺少 PE 头：{os.path.basename(path)}")
            return struct.unpack_from("<H", header, 4)[0]
    except OSError as exc:
        raise PEError(f"无法读取文件：{path}（{exc}）") from exc


def pe_arch(path):
    machine = pe_machine(path)
    arch = MACHINE_TO_ARCH.get(machine)
    if not arch:
        raise PEError(f"未知 PE 架构：0x{machine:04x}")
    return arch


def require_arch(path, expected):
    got = pe_arch(path)
    if got != expected:
        raise PEError(f"PE 架构不匹配：{os.path.basename(path)} 为 {got}，期望 {expected}")
    return got


def _make_test_pe(machine):
    # Minimal valid DOS + PE headers, enough for parser tests.
    dos = bytearray(64)
    dos[:2] = b"MZ"
    struct.pack_into("<I", dos, 0x3C, 0x40)
    pe = b"PE\0\0" + struct.pack("<HH", machine, 0)
    return bytes(dos) + pe


def main(argv=None):
    ap = argparse.ArgumentParser(description="读取 Windows PE 文件架构")
    ap.add_argument("path")
    ap.add_argument("--require", choices=("x64", "arm64", "x86", "arm"), default=None)
    args = ap.parse_args(argv)
    try:
        arch = pe_arch(args.path)
        if args.require and arch != args.require:
            print(f"PE 架构不匹配：{os.path.basename(args.path)} 为 {arch}，期望 {args.require}", file=sys.stderr)
            return 1
    except PEError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(arch)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
