// 1m → 多周期聚合（UTC 桶对齐；缺口不补空桶）
import { RECORD_BYTES, PRICE_SCALE, FIELD, countOf, asDataView, tsAt, decode } from './record.js';

export const PERIODS = [
  { key: '1m', label: '1m', spanMs: 60_000, page: 1200 },
  { key: '5m', label: '5m', spanMs: 300_000, page: 900 },
  { key: '15m', label: '15m', spanMs: 900_000, page: 700 },
  { key: '30m', label: '30m', spanMs: 1_800_000, page: 600 },
  { key: '1h', label: '1H', spanMs: 3_600_000, page: 500 },
  { key: '4h', label: '4H', spanMs: 14_400_000, page: 360 },
  { key: '1d', label: '1D', spanMs: 86_400_000, page: 300 }
];

/** 把升序 1m 数组按 spanMs 分桶聚合；不补空桶 */
export function aggregate(m1, spanMs) {
  const out = [];
  let cur = null;
  for (let i = 0; i < m1.length; i++) {
    const b = m1[i];
    const bucket = Math.floor(b.timestamp / spanMs) * spanMs;
    if (!cur || cur.timestamp !== bucket) {
      if (cur) out.push(cur);
      cur = { timestamp: bucket, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function periodSpanMs(key) {
  const p = PERIODS.find(x => x.key === key);
  return p ? p.spanMs : 60_000;
}

/** 直接从 ArrayBuffer 聚合（不建中间 1m 对象，比 aggregate 快数倍） */
export function aggregateBuffer(buf, spanMs, scale = PRICE_SCALE) {
  if (!(Number.isSafeInteger(spanMs) && spanMs > 0 && Number.isFinite(scale) && scale > 0)) {
    return aggregate(decode(buf, scale), spanMs);
  }
  const dv = asDataView(buf);
  const n = countOf(buf);
  const out = [];
  let bucket = 0, open = 0, high = 0, low = 0, close = 0, volume = 0;
  const finish = () => out.push({ timestamp: bucket, open: open / scale, high: high / scale,
    low: low / scale, close: close / scale, volume });
  for (let i = 0; i < n; i++) {
    const o = i * RECORD_BYTES;
    const ts = tsAt(dv, i);
    const hi = dv.getInt32(o + FIELD.HIGH, true);
    const lo = dv.getInt32(o + FIELD.LOW, true);
    const vol = dv.getFloat32(o + FIELD.VOLUME, true);
    if (i === 0 || ts < bucket || ts >= bucket + spanMs) {
      if (i) finish();
      bucket = Math.floor(ts / spanMs) * spanMs;
      open = dv.getInt32(o + FIELD.OPEN, true);
      high = hi; low = lo; volume = vol;
    } else {
      if (hi > high) high = hi;
      if (lo < low) low = lo;
      volume += vol;
    }
    close = dv.getInt32(o + FIELD.CLOSE, true);
  }
  if (n) finish();
  return out;
}
