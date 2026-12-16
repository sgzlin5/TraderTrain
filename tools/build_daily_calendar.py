#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 data/manifest.json + data/bin 生成服务端每日挑战日历 server/daily-calendar.json。

只收录满足以下条件的交易日（ET 日），保证客户端能完整跑一局 09:30–16:00：
  - 09:30 ET 有精确的 1m bar（开局落位）
  - 09:30–16:00 之间有行情，且 15:55–16:00 有行情（非半日市）
  - 16:00 ET 之后还有 bar（挑战截止判定能正常结束）
日历按年份打包 day 列表 + 该年分片 sha256；snapshotId 由 ES/NQ/GC 的年份分片校验和统一算出。
"""
import calendar
import hashlib
import json
import os
import struct
import sys
import time
from bisect import bisect_right
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RECORD = 28
SYMBOLS = ("ES", "NQ", "GC")
OPEN_MIN = 9 * 60 + 30
CLOSE_MIN = 16 * 60
REC = struct.Struct("<qiiiif")


def _second_sunday(year, month):
    # weekday(): Mon=0..Sun=6
    first_weekday = datetime(year, month, 1).weekday()
    first_sunday = 1 + (6 - first_weekday) % 7
    return first_sunday + 7


def _first_sunday(year, month):
    first_weekday = datetime(year, month, 1).weekday()
    return 1 + (6 - first_weekday) % 7


def _build_transitions(y0=2005, y1=2030):
    events = []
    for y in range(y0, y1 + 1):
        # 2007+ 美国夏令时：3 月第二个周日 02:00 本地 -> 07:00 UTC；11 月第一个周日 02:00 本地 -> 06:00 UTC
        d_start = datetime(y, 3, _second_sunday(y, 3), 7, tzinfo=timezone.utc)
        d_end = datetime(y, 11, _first_sunday(y, 11), 6, tzinfo=timezone.utc)
        events.append((int(d_start.timestamp()), -4 * 3600))
        events.append((int(d_end.timestamp()), -5 * 3600))
    events.sort()
    return events


_EVENTS = _build_transitions()
_EVENT_TS = [e[0] for e in _EVENTS]


def et_offset(ts_sec):
    i = bisect_right(_EVENT_TS, ts_sec) - 1
    return _EVENTS[i][1] if i >= 0 else -5 * 3600


def et_utc_ms(day, minutes):
    """ET 墙上时间 day+minutes -> UTC 毫秒（09:30/16:00 不会落在 DST 切换点上）。"""
    y, m, d = (int(x) for x in day.split("-"))
    wall = calendar.timegm((y, m, d, minutes // 60, minutes % 60, 0, 0, 0, 0))
    # 判断该本地日期是否处于夏令时：DST 起止日当天 02:00 切换，09:30/16:00 均已完成切换
    dst_start = datetime(y, 3, _second_sunday(y, 3)).date()
    dst_end = datetime(y, 11, _first_sunday(y, 11)).date()
    off = -4 * 3600 if dst_start <= datetime(y, m, d).date() < dst_end else -5 * 3600
    return (wall - off) * 1000


def compute_snapshot_id(manifest):
    lines = []
    profs = {p.get("id"): p for p in manifest.get("profiles", [])}
    for sym in SYMBOLS:
        p = profs.get(f"{sym}-1m")
        if not p:
            continue
        for ch in sorted(p.get("chunks", []), key=lambda c: int(c["year"])):
            lines.append(f"{sym}:{ch['year']}:{ch['sha256']}")
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def scan_symbol(profile):
    """扫描一个品种的 bin 分片，返回按年份分组的合格交易日列表。"""
    states = {}
    order = []
    cur_day = None
    path_dir = os.path.join(ROOT, "data", "bin", profile["id"])
    chunk_files = [(ch["year"], os.path.join(path_dir, ch["file"])) for ch in profile["chunks"]]
    for _year, path in chunk_files:
        with open(path, "rb") as f:
            data = f.read()
        if len(data) % RECORD:
            raise SystemExit(f"{path} 不是 {RECORD} 字节整数倍")
        for ts, _o, _h, _l, _c, _v in REC.iter_unpack(data):
            ts_ms = int(ts)
            if ts_ms <= 0:
                continue
            sec = ts_ms // 1000
            off = et_offset(sec)
            tm = time.gmtime(sec + off)
            day = f"{tm.tm_year:04d}-{tm.tm_mon:02d}-{tm.tm_mday:02d}"
            if day != cur_day:
                if cur_day is not None:
                    prev = states[cur_day]
                    if ts_ms >= prev["end_ts"]:
                        prev["after_close"] = True
                cur_day = day
                order.append(day)
                st = states.get(day)
                if st is None:
                    st = {"open_ts": et_utc_ms(day, OPEN_MIN), "end_ts": et_utc_ms(day, CLOSE_MIN),
                          "open": False, "session": False, "late": False, "after_close": False}
                    states[day] = st
            st = states[day]
            if ts_ms == st["open_ts"]:
                st["open"] = True
            if st["open_ts"] <= ts_ms < st["end_ts"]:
                st["session"] = True
                if ts_ms >= st["end_ts"] - 5 * 60000:
                    st["late"] = True
            elif ts_ms >= st["end_ts"]:
                st["after_close"] = True
    years = {}
    for day in order:
        st = states[day]
        if st["open"] and st["session"] and st["late"] and st["after_close"]:
            years.setdefault(day[:4], []).append(day)
    return years


def main():
    manifest_path = os.path.join(ROOT, "data", "manifest.json")
    manifest = json.load(open(manifest_path, encoding="utf-8"))
    snapshot_id = compute_snapshot_id(manifest)
    profs = {p.get("symbol"): p for p in manifest.get("profiles", [])}
    out = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "snapshotId": snapshot_id,
        "openMin": OPEN_MIN,
        "closeMin": CLOSE_MIN,
        "symbols": {},
    }
    for sym in SYMBOLS:
        p = profs.get(sym)
        if not p:
            raise SystemExit(f"manifest 缺少 {sym}")
        years_days = scan_symbol(p)
        chunks = {str(ch["year"]): ch["sha256"] for ch in p["chunks"]}
        years_out = {}
        total = 0
        days_all = []
        for y in sorted(years_days, key=int):
            days = years_days[y]
            if not days:
                continue
            if y not in chunks:
                raise SystemExit(f"{sym} 缺少 {y} 年分片")
            total += len(days)
            days_all.extend(days)
            years_out[y] = {"dataSha": chunks[y], "days": days}
        out["symbols"][sym] = {"profileId": p["id"], "years": years_out, "count": total}
        print(f"{sym}: {total} days ({days_all[0] if days_all else '-'} → {days_all[-1] if days_all else '-'})")
    out_path = os.path.join(ROOT, "server", "daily-calendar.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    size = os.path.getsize(out_path)
    print(f"snapshotId={snapshot_id}")
    print(f"calendar -> {out_path} ({size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
