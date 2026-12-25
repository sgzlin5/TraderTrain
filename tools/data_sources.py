#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Persisted local market-data source directories for TraderTrain desktop.

The installed edition lives under %LOCALAPPDATA%\\Programs\\TraderTrain, so a
portable EXE's sibling ``data`` folder is no longer an automatic candidate.
Users can keep that folder by passing TT_DATA / --data-dir once (persisted here)
or by adding it through the local Data page.
"""
import json
import os
import sys

CONFIG_NAME = "data-sources.json"


def _norm(path):
    return os.path.abspath(os.path.expanduser(str(path))).strip()


def _same(a, b):
    if os.name == "nt":
        return a.casefold() == b.casefold()
    return a == b


def config_path(home):
    return os.path.join(home, CONFIG_NAME)


def load_data_dirs(home):
    path = config_path(home)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return []
    if isinstance(data, dict):
        data = data.get("dirs")
    if not isinstance(data, list):
        return []
    out = []
    for item in data:
        if not isinstance(item, str) or not item.strip():
            continue
        norm = _norm(item)
        if not any(_same(norm, old) for old in out):
            out.append(norm)
    return out


def save_data_dirs(home, dirs):
    clean = []
    for item in dirs or []:
        if not isinstance(item, str) or not item.strip():
            continue
        norm = _norm(item)
        if not any(_same(norm, old) for old in clean):
            clean.append(norm)
    os.makedirs(home, exist_ok=True)
    path = config_path(home)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "dirs": clean}, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)
    return clean


def add_data_dir(home, path, require_exists=True):
    if not isinstance(path, str) or not path.strip():
        raise ValueError("数据目录不能为空")
    norm = _norm(path)
    if require_exists and not os.path.isdir(norm):
        raise ValueError(f"数据目录不存在：{norm}")
    dirs = load_data_dirs(home)
    if not any(_same(norm, old) for old in dirs):
        dirs.append(norm)
        save_data_dirs(home, dirs)
    return load_data_dirs(home)


def remove_data_dir(home, path):
    norm = _norm(path)
    dirs = [d for d in load_data_dirs(home) if not _same(d, norm)]
    save_data_dirs(home, dirs)
    return load_data_dirs(home)


def find_bin_dir(data_dir):
    """Return <data_dir>/bin when it contains at least one profile folder."""
    b = os.path.join(data_dir, "bin")
    try:
        for name in os.listdir(b):
            p = os.path.join(b, name)
            if os.path.isdir(p) and any(f.endswith(".meta.json") for f in os.listdir(p)):
                return b
    except Exception:
        pass
    return None


def data_candidates(home, exe_dir=None, bundle_dir=None, env_dirs=None, cli_dirs=None, persisted=None):
    out = []

    def add(path):
        if not path:
            return
        norm = _norm(path)
        if not any(_same(norm, old) for old in out):
            out.append(norm)

    if bundle_dir:
        add(os.path.join(bundle_dir, "data"))
    for d in env_dirs or []:
        add(d)
    for d in cli_dirs or []:
        add(d)
    for d in (load_data_dirs(home) if persisted is None else persisted):
        add(d)
    if exe_dir:
        add(os.path.join(exe_dir, "data"))
        for n in range(1, 5):
            add(os.path.join(exe_dir, *([os.pardir] * n), "data"))
    add(os.path.join(home, "data"))
    return out


def scan(home, exe_dir=None, bundle_dir=None, env_dirs=None, cli_dirs=None):
    """Return (primary_bin_dir_or_None, all_bin_dirs, manifest_dict_or_None)."""
    bins = []
    for d in data_candidates(home, exe_dir=exe_dir, bundle_dir=bundle_dir,
                             env_dirs=env_dirs, cli_dirs=cli_dirs):
        b = find_bin_dir(d)
        if b and not any(_same(b, old) for old in bins):
            bins.append(b)
    manifest = None
    if bins:
        tools_dir = os.path.dirname(os.path.abspath(__file__))
        if tools_dir not in sys.path:
            sys.path.insert(0, tools_dir)
        import make_manifest
        try:
            manifest = make_manifest.build(bins[0], dir_prefix="data/bin")
        except Exception:
            manifest = None
    return (bins[0] if bins else None), bins, manifest


def write_manifest(home, manifest):
    mf = os.path.join(home, "data", "manifest.json")
    os.makedirs(os.path.dirname(mf), exist_ok=True)
    if manifest is None:
        manifest = {"version": 1, "recordBytes": 28, "generatedAt": None, "profiles": []}
    tmp = mf + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    os.replace(tmp, mf)
    return mf
