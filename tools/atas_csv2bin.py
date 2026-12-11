#!/usr/bin/env python3
"""ATAS / Rithmic 导出 CSV -> 分年 bin（28 B/根，与应用 record.js 完全一致）。

ATAS 导出的表头是 `DateTime,Symbol,Open,High,Low,Close,Inc Volume,Total Volume`，
时间是**交易所本地时间（美东，含夏令时）且不带时区**。应用把无时区时间当 UTC，
直接导入会让整段行情偏 4–5 小时，所以这里先换算成 UTC 再落盘；成交量取 Inc Volume。

用法:
  python tools/atas_csv2bin.py <in.csv> --symbol ES --out data/bin
  python tools/atas_csv2bin.py <in.csv> --symbol GC --out data/bin --tz UTC

产物:
  <out>/<SYMBOL>-1m/<SYMBOL>-1m-<YYYY>.bin
  <out>/<SYMBOL>-1m/<SYMBOL>-1m.meta.json   （字段与 tools/csv2bin.py 一致，make_manifest 可直接吃）
"""
import argparse, datetime, json, os, struct, time

REC = struct.Struct("<qiiiif")          # 8 + 4*4 + 4 = 28 B
DEFAULT_SCALE = 1000
FIELDS = ["timestamp_ms:int64", "open:int32", "high:int32", "low:int32", "close:int32", "volume:float32"]


def zone(name):
    if name.upper() == "UTC":
        return datetime.timezone.utc
    from zoneinfo import ZoneInfo          # 3.9+；Windows 需要 tzdata
    return ZoneInfo(name)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("--symbol", required=True)
    ap.add_argument("--out", default="data/bin")
    ap.add_argument("--tz", default="America/New_York", help="源时间时区（默认美东，含夏令时）")
    ap.add_argument("--scale", type=int, default=DEFAULT_SCALE)
    ap.add_argument("--year-from", type=int, default=0)
    args = ap.parse_args()

    symbol = args.symbol.upper()
    tz = zone(args.tz)
    out_dir = os.path.join(args.out, f"{symbol}-1m")
    os.makedirs(out_dir, exist_ok=True)

    files, per_year, gaps = {}, {}, []
    total = zero_vol = skipped = 0
    prev = None
    t0 = time.time()

    def px(v):
        return int(round(float(v) * args.scale))

    with open(args.src, "r", encoding="utf-8", errors="replace", newline="") as f:
        header = f.readline()
        cols = [c.strip().lower() for c in header.split(",")]
        try:
            i_dt, i_o, i_h, i_l, i_c = (cols.index(k) for k in ("datetime", "open", "high", "low", "close"))
        except ValueError:
            raise SystemExit(f"表头不像 ATAS 行情导出：{header.strip()[:120]}")
        vol_key = next((i for i, c in enumerate(cols) if "inc volume" in c), None)
        if vol_key is None:
            vol_key = next((i for i, c in enumerate(cols) if c in ("volume", "vol", "v")), None)

        for line in f:
            if not line or line[0] == "\n":
                continue
            c = line.rstrip("\r\n").split(",")
            if len(c) <= max(i_dt, i_o, i_h, i_l, i_c):
                skipped += 1
                continue
            raw = c[i_dt].strip().strip('"')
            try:                                  # 'YYYY-MM-DD HH:MM:SS'
                dt = datetime.datetime(int(raw[0:4]), int(raw[5:7]), int(raw[8:10]),
                                       int(raw[11:13]), int(raw[14:16]), int(raw[17:19]), tzinfo=tz)
            except (ValueError, IndexError):
                skipped += 1
                continue
            ts = int(dt.timestamp() * 1000)
            if dt.year < args.year_from:
                continue
            try:
                o, h, l, cl = px(c[i_o]), px(c[i_h]), px(c[i_l]), px(c[i_c])
                v = float(c[vol_key]) if vol_key is not None else 0.0
            except (TypeError, ValueError):
                skipped += 1
                continue
            if v == 0:
                zero_vol += 1
            if prev is not None:
                if ts < prev:
                    raise SystemExit(f"时间倒序：{raw}（可能需要 --tz 或先排序）")
                if ts - prev > 60000:
                    gaps.append([prev, ts, (ts - prev) // 60000])
            prev = ts

            y = dt.year
            fh = files.get(y)
            if fh is None:
                fh = files[y] = open(os.path.join(out_dir, f"{symbol}-1m-{y}.bin"), "wb")
                per_year[y] = {"first": ts, "last": ts, "bars": 0}
            fh.write(REC.pack(ts, o, h, l, cl, v))
            m = per_year[y]
            m["last"] = ts
            m["bars"] += 1
            total += 1

    for fh in files.values():
        fh.close()
    if not total:
        raise SystemExit("没有解析出任何行情行")

    meta = {
        "symbol": symbol,
        "period": {"span": 1, "type": "minute"},
        "layout": {"record_bytes": 28, "endian": "little", "fields": FIELDS, "price_scale": args.scale},
        "bars": total,
        "first": min(m["first"] for m in per_year.values()),
        "last": max(m["last"] for m in per_year.values()),
        "years": {str(y): per_year[y] for y in sorted(per_year)},
        "gaps_over_1min": len(gaps),
        "gaps": gaps[:5000],
        "zero_volume_bars": zero_vol,
        "source_tz": f"converted to UTC (source {args.tz})",
        "generated_at": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    with open(os.path.join(out_dir, f"{symbol}-1m.meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, separators=(",", ":"))
    out_mb = sum(os.path.getsize(os.path.join(out_dir, n)) for n in os.listdir(out_dir)) / 1048576
    utc = datetime.timezone.utc
    print(json.dumps({"symbol": symbol, "bars": total, "years": len(per_year), "out_mb": round(out_mb, 1),
                      "gaps": len(gaps), "zero_volume": zero_vol, "skipped": skipped,
                      "first": datetime.datetime.fromtimestamp(meta["first"] / 1000, utc).isoformat(),
                      "last": datetime.datetime.fromtimestamp(meta["last"] / 1000, utc).isoformat(),
                      "seconds": round(time.time() - t0, 1)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
