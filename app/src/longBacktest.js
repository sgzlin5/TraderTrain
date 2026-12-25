import { t as tr } from './i18n.js';
import { BarSource } from './source.js';
import { createFingerprintStream } from './factorVersion.js';

const MIN = 60_000;
const STRIDE = 6;
const PAGE = 50_000;
export const BT_LONG_MAX_BARS = 12_000_000;
export const BT_HISTORY_WINDOW = 65_536;

export function packMinutePage(bars) {
  const data = new Float64Array(bars.length * STRIDE);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], j = i * STRIDE;
    data[j] = b.timestamp;
    data[j + 1] = b.open; data[j + 2] = b.high;
    data[j + 3] = b.low; data[j + 4] = b.close; data[j + 5] = b.volume ?? 0;
  }
  return data;
}

const indexKey = key => typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key);

/** Paged, immutable minute data. Keep numeric columns in typed buffers;
 * candle objects are only materialised when the engine actually reads one. */
export function compactMinuteBars(pages, historyLimit = BT_HISTORY_WINDOW) {
  const offsets = [];
  let length = 0;
  for (const page of pages) {
    if (!(page instanceof Float64Array) || page.length % STRIDE) throw new TypeError(tr('longBt.err.badPage'));
    offsets.push(length);
    length += page.length / STRIDE;
  }
  let pageIndex = 0;
  function locate(index) {
    if (index < 0 || index >= length || !Number.isInteger(index)) return null;
    if (index < offsets[pageIndex] || index >= offsets[pageIndex] + pages[pageIndex].length / STRIDE) {
      let lo = 0, hi = offsets.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (offsets[mid] <= index) lo = mid;
        else hi = mid - 1;
      }
      pageIndex = lo;
    }
    return (index - offsets[pageIndex]) * STRIDE;
  }
  function read(index, field) {
    const offset = locate(index);
    if (offset == null) return undefined;
    const p = pages[pageIndex];
    switch (field) {
      case 'openTime': return p[offset];
      case 'closeTime': return p[offset] + MIN;
      case 'open': return p[offset + 1];
      case 'high': return p[offset + 2];
      case 'low': return p[offset + 3];
      case 'close': return p[offset + 4];
      case 'volume': return p[offset + 5];
      case 'hl2': return (p[offset + 2] + p[offset + 3]) / 2;
      case 'hlc3': return (p[offset + 2] + p[offset + 3] + p[offset + 4]) / 3;
      case 'ohlc4': return (p[offset + 1] + p[offset + 2] + p[offset + 3] + p[offset + 4]) / 4;
      case 'hlcc4': return (p[offset + 2] + p[offset + 3] + 2 * p[offset + 4]) / 4;
      default: throw new Error(tr('longBt.err.unknownField', { field }));
    }
  }
  function at(index) {
    const offset = locate(index < 0 ? length + index : index);
    if (offset == null) return undefined;
    const p = pages[pageIndex], t = p[offset];
    return { timestamp: t, openTime: t, closeTime: t + MIN, open: p[offset + 1],
      high: p[offset + 2], low: p[offset + 3], close: p[offset + 4], volume: p[offset + 5] };
  }
  function column(field) {
    return new Proxy({ length }, {
      get(target, key) { return indexKey(key) ? read(Number(key), field) : target[key]; }
    });
  }
  /** 把分页紧凑数据一次性展开成列式 Float64Array，供因子长区间管线顺序计算。 */
  function exportColumns() {
    const out = {
      timestamp: new Float64Array(length), open: new Float64Array(length),
      high: new Float64Array(length), low: new Float64Array(length),
      close: new Float64Array(length), volume: new Float64Array(length),
    };
    let base = 0;
    for (const page of pages) {
      const count = page.length / STRIDE;
      for (let i = 0; i < count; i++) {
        const j = i * STRIDE;
        out.timestamp[base + i] = page[j];
        out.open[base + i] = page[j + 1];
        out.high[base + i] = page[j + 2];
        out.low[base + i] = page[j + 3];
        out.close[base + i] = page[j + 4];
        out.volume[base + i] = page[j + 5];
      }
      base += count;
    }
    return out;
  }
  /** 直接按分页内容计算指纹，不展开列式副本。 */
  function fingerprint() {
    const stream = createFingerprintStream();
    for (const page of pages) {
      const count = page.length / STRIDE;
      for (let i = 0; i < count; i++) {
        const j = i * STRIDE;
        stream.push(page[j], page[j + 1], page[j + 2], page[j + 3], page[j + 4], page[j + 5]);
      }
    }
    return stream.finish();
  }
  const data = { length, at, column, exportColumns, fingerprint, traderTrainPacked: true, historyLimit,
    map: fn => Array.from({ length }, (_, i) => fn(at(i), i)) };
  return new Proxy(data, { get(target, key) { return indexKey(key) ? at(Number(key)) : target[key]; } });
}

/** Read the full selected 1m interval into packed pages in the worker. */
export async function fetchLongMinuteRange(profile, { startTs, endTs, onProgress, maxBars = BT_LONG_MAX_BARS, shouldCancel = null } = {}) {
  if (!profile || !Number.isFinite(startTs) || !Number.isFinite(endTs) || startTs > endTs)
    throw new Error(tr('longBt.err.badRange'));
  const source = profile.__btSource || new BarSource(profile);
  const t0 = performance.now();
  const pages = [];
  let count = 0, anchor = endTs;
  while (anchor >= startTs) {
    if (shouldCancel?.()) throw new DOMException(tr('longBt.cancel'), 'AbortError');
    const rows = await source.frame(anchor, MIN, PAGE);
    if (shouldCancel?.()) throw new DOMException(tr('longBt.cancel'), 'AbortError');
    if (!rows.length) break;
    const first = rows[0].timestamp;
    if (rows.at(-1).timestamp > anchor || !Number.isFinite(first)) throw new Error(tr('longBt.err.badOrder'));
    const selected = rows.filter(b => b.timestamp >= startTs && b.timestamp <= endTs);
    if (count + selected.length > maxBars) throw new Error(tr('longBt.err.maxBars', { max: maxBars.toLocaleString() }));
    if (selected.length) {
      pages.push(packMinutePage(selected));
      count += selected.length;
      onProgress?.({ got: count, from: selected[0].timestamp });
    }
    if (first <= startTs || first <= (profile.first ?? -Infinity) || rows.length < PAGE) break;
    anchor = first - 1;
  }
  const bars = compactMinuteBars(pages.reverse());
  return { bars, total: bars.length, from: bars[0]?.timestamp ?? null, to: bars.at(-1)?.timestamp ?? null,
    spanMs: MIN, truncated: false, ms: Math.round(performance.now() - t0) };
}
