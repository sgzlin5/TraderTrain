import { t as tr } from './i18n.js';
// 从 IndexedDB 的年分片里按需读窗口（年块常驻缓存，窗口解码）
import { getChunk } from './db.js';
import { createDecoder, asDataView, RECORD_BYTES, FIELD } from './record.js';
import { aggregate, aggregateBuffer } from './aggregate.js';
import { readLiveRange } from './liveStore.js';

const MIN = 60_000;
// Coarse aggregates are small enough to keep across many years. Give them
// a separate budget so loading fine-grained periods cannot evict them all.
const AGG_CACHE_BUDGET = [24 * 1024 * 1024, 8 * 1024 * 1024];
const AGG_CACHE_ENTRY_LIMIT = 128;
const AGG_BAR_BYTES = 128; // estimated JS candle object and array slot
const NQ_BAD_BAR = 1191506220000; // 2007-10-04 13:57 UTC，原始最低价高于开高收。
let reportedBadNqBar = false;

/** 合并历史与实时：同一时间戳以历史为准（Dukascopy > biquote） */
function mergePreferHist(hist, live) {
  if (!live || !live.length) return hist;
  if (!hist || !hist.length) return live;
  const seen = new Set(hist.map(b => b.timestamp));
  const extra = live.filter(b => !seen.has(b.timestamp));
  if (!extra.length) return hist;
  return hist.concat(extra).sort((a, b) => a.timestamp - b.timestamp);
}

export class BarSource {
  constructor(profile) {
    this.profile = profile;
    this.chunks = [...(profile.chunks || [])].sort((a, b) => a.year - b.year);
    this.hasLive = !!(profile.live && (profile.live.days || []).length);
    this.scale = profile.priceScale || 1000;
    this.bufCache = new Map();       // year -> ArrayBuffer
    this.decCache = new Map();       // year -> decoder
    this.aggCache = new Map();       // year/span -> aggregated candles (independent LRU)
    this.aggCacheBytes = [0, 0];
    this.aggCacheEntries = [0, 0];
    this.order = [];
    this.lastReadMs = 0;
  }

  _touch(year) {
    this.order = this.order.filter(y => y !== year);
    this.order.push(year);
    while (this.order.length > 3) {
      const ev = this.order.shift();
      this.bufCache.delete(ev);
      this.decCache.delete(ev);
    }
  }

  async bufFor(year) {
    if (this.bufCache.has(year)) { this._touch(year); return this.bufCache.get(year); }
    const ch = this.chunks.find(c => String(c.year) === String(year));
    if (!ch) throw new Error(tr('source.err.missingChunk', { year }));
    const buf = await getChunk(ch.key);
    if (!buf) throw new Error(tr('source.err.chunkNotFound', { year }));
    if (buf.byteLength % RECORD_BYTES) throw new Error(tr('source.err.chunkIncomplete', { year }));
    const dv = asDataView(buf);
    let excluded = -1;
    for (let o = 0; o < dv.byteLength; o += RECORD_BYTES) {
      const open = dv.getInt32(o + FIELD.OPEN, true), high = dv.getInt32(o + FIELD.HIGH, true);
      const low = dv.getInt32(o + FIELD.LOW, true), close = dv.getInt32(o + FIELD.CLOSE, true);
      const volume = dv.getFloat32(o + FIELD.VOLUME, true);
      if (high < Math.max(open, low, close) || low > Math.min(open, high, close) || !Number.isFinite(volume) || volume < 0) {
        const ts = Number(dv.getBigInt64(o + FIELD.TS, true));
        if (this.profile.symbol === 'NQ' && this.scale === 1000 && ts === NQ_BAD_BAR && excluded < 0 &&
            open === 5864250 && high === open && low === 5867500 && close === open && volume === 2567) {
          excluded = o;
          continue;
        }
        throw new Error(tr('source.err.badBar', { symbol: this.profile.symbol, year, ts }));
      }
    }
    let validated = buf;
    if (excluded >= 0) {
      const raw = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
      const filtered = new Uint8Array(raw.length - RECORD_BYTES);
      filtered.set(raw.subarray(0, excluded));
      filtered.set(raw.subarray(excluded + RECORD_BYTES), excluded);
      validated = filtered.buffer;
      if (!reportedBadNqBar) {
        console.warn('[行情] NQ 2007-10-04 13:57 UTC 的已知无效 K 线已按缺口处理');
        reportedBadNqBar = true;
      }
    }
    this.bufCache.set(year, validated);
    this._touch(year);
    return validated;
  }

  async decoder(year) {
    if (this.decCache.has(year)) { this._touch(year); return this.decCache.get(year); }
    const buf = await this.bufFor(year);
    const dec = createDecoder(buf, this.scale);
    if (this.bufCache.get(year) === buf) this.decCache.set(year, dec);
    return dec;
  }

  chunkIndexFor(ts) {
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i];
      if (c.first == null) continue;
      if (ts >= c.first) return i;
    }
    return 0;
  }

  /** 取以 anchorTs（含）结尾、向回最多 count 根的升序 1m 数组 */
  async frame1m(anchorTs, count) {
    const t0 = performance.now();
    const segs = [];              // 按时间倒序收集，最后拼接（避免大数组 spread 爆栈）
    let got = 0;
    let ci = this.chunkIndexFor(anchorTs);
    let guard = 0;
    while (ci >= 0 && got < count && guard++ < 64) {
      const year = this.chunks[ci].year;
      const dec = await this.decoder(year);
      let idx = dec.lowerBound(anchorTs + 1);
      const parts = [];
      while (idx > 0 && got < count) {
        const take = Math.min(idx, count - got);
        parts.unshift(dec.slice(idx - take, take));
        got += take;
        idx -= take;
      }
      for (const pt of parts) segs.unshift(pt);
      ci--;
    }
    let out = [];
    for (const s of segs) out = out.concat(s);
    // 实时段：覆盖同一时间范围，同 ts 以历史为准
    if (this.hasLive) {
      const from = out.length ? out[0].timestamp : anchorTs - count * MIN;
      const live = await this._liveRange(from, anchorTs);
      out = mergePreferHist(out, live);
      if (out.length > count) out = out.slice(out.length - count);
    }
    this.lastReadMs = performance.now() - t0;
    return out;
  }

  async _liveRange(from, to) {
    let bars = [];
    try { bars = await readLiveRange(this.profile.id, from, to, this.scale); }
    catch (e) { console.warn('[live] 读取失败', e?.message); return []; }
    // biquote 给的是 tick 计数，不是成交量：整条成交量维度（VP/订单墙/无成交量标签）都不该被它污染
    const kind = this.profile.live?.volumeKind || 'tickCount';
    if (kind === 'tickCount' && bars.length) bars = bars.map(b => ({ ...b, volume: 0 }));
    return bars;
  }

  /** 取以 anchorTs 结尾的聚合窗口（升序）；聚合按年块缓存，切周期后是二分+切片 */
  async frame(anchorTs, spanMs, page, fromTs = null) {
    if (spanMs === 60_000) return this.frame1m(anchorTs, page);
    const t0 = performance.now();
    const segs = [];
    let count = 0;
    let ci = this.chunkIndexFor(anchorTs);
    let guard = 0;
    while (ci >= 0 && count < page && guard++ < 32) {
      const chunk = this.chunks[ci];
      if (fromTs != null && chunk.last != null && chunk.last < fromTs) break;
      const agg = this._cachedAggregate?.(`${chunk.year}:${spanMs}`) || await this.aggFor(chunk.year, spanMs);
      // 二分：最后一个 timestamp <= anchorTs 的位置
      let lo = 0, hi = agg.length - 1, idx = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (agg[mid].timestamp <= anchorTs) { idx = mid + 1; lo = mid + 1; } else hi = mid - 1;
      }
      const take = Math.min(idx, page - count);
      if (take > 0) { segs.push({ agg, start: idx - take, end: idx }); count += take; }
      ci--;
    }
    let out = [];
    if (segs.length) {
      let total = 0;
      for (let si = segs.length - 1; si >= 0; si--) total += segs[si].end - segs[si].start;
      out = new Array(total);
      let k = 0;
      for (let si = segs.length - 1; si >= 0; si--) {
        const seg = segs[si], src = seg.agg;
        for (let j = seg.start; j < seg.end; j++) out[k++] = src[j];   // 段间按年升序，段内本身升序
      }
    }
    if (this.hasLive) {
      const from = out.length ? out[0].timestamp : anchorTs - page * spanMs;
      const live1m = await this._liveRange(from, anchorTs);
      if (live1m.length) {
        const liveAgg = aggregate(live1m, spanMs);
        out = mergePreferHist(out, liveAgg);
        if (out.length > page) out = out.slice(out.length - page);
      }
    }
    // 末尾不完整桶必须按 anchorTs 截断：年块聚合是整个年块算的，直接切到 anchorTs
    // 会把桶内 anchorTs 之后的 1m 根也算进去 —— 回放时就是前视泄漏。
    const tail = out.at(-1);
    if (tail && anchorTs < tail.timestamp + spanMs - MIN) {
      const need = Math.ceil(spanMs / MIN);
      const tail1m = await this.frame1m(anchorTs, need);
      const clipped = aggregate(tail1m.filter(b => b.timestamp >= tail.timestamp && b.timestamp <= anchorTs), spanMs);
      out = clipped.length ? out.slice(0, -1).concat(clipped) : out.slice(0, -1);
    }
    this.lastReadMs = performance.now() - t0;
    return out;
  }

  /** 年块聚合缓存：直接从 ArrayBuffer 聚合，不建中间 1m 对象 */
  async aggFor(year, spanMs) {
    const key = `${year}:${spanMs}`;
    const cached = this._cachedAggregate(key);
    if (cached) return cached;
    const buf = await this.bufFor(year);
    const loaded = this._cachedAggregate(key);
    if (loaded) return loaded;
    const agg = aggregateBuffer(buf, spanMs, this.scale);
    // Chunks in a BarSource are immutable; the aggregate can survive raw-buffer eviction.
    this._cacheAggregate(key, spanMs, agg);
    return agg;
  }

  _cachedAggregate(key) {
    const cache = this.aggCache;
    if (!cache) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    cache.delete(key);
    cache.set(key, entry);
    return entry.bars;
  }

  _cacheAggregate(key, spanMs, bars) {
    const tier = spanMs >= 4 * 60 * MIN ? 1 : 0;
    const bytes = 256 + bars.length * AGG_BAR_BYTES;
    const budget = AGG_CACHE_BUDGET[tier];
    const existing = this.aggCache.get(key);
    if (existing) {
      this.aggCache.delete(key);
      this.aggCacheBytes[existing.tier] -= existing.bytes;
      this.aggCacheEntries[existing.tier]--;
    }
    if (bytes > budget) return;
    this.aggCache.set(key, { bars, tier, bytes });
    this.aggCacheBytes[tier] += bytes;
    this.aggCacheEntries[tier]++;
    while (this.aggCacheBytes[tier] > budget || this.aggCacheEntries[tier] > AGG_CACHE_ENTRY_LIMIT) {
      for (const [oldKey, entry] of this.aggCache) {
        if (entry.tier !== tier) continue;
        this.aggCache.delete(oldKey);
        this.aggCacheBytes[tier] -= entry.bytes;
        this.aggCacheEntries[tier]--;
        break;
      }
    }
  }

  /** 时间戳之后（不含）的下一批 1m 根，升序 */
  async nextBars(ts, count = 1) {
    const out = [];
    let ci = this.chunkIndexFor(ts);
    let guard = 0;
    while (ci < this.chunks.length && out.length < count && guard++ < 64) {
      const dec = await this.decoder(this.chunks[ci].year);
      let idx = dec.lowerBound(ts + 1);           // 第一个 > ts
      while (idx < dec.total && out.length < count) {
        out.push(dec.at(idx));
        idx++;
      }
      ci++;
    }
    if (out.length < count && this.hasLive) {
      const from = (out.length ? out[out.length - 1].timestamp : ts) + 1;
      const live = await this._liveRange(from, from + count * MIN * 4);
      const seen = new Set(out.map(b => b.timestamp));
      for (const b of live) {
        if (out.length >= count) break;
        if (!seen.has(b.timestamp)) out.push(b);
      }
    }
    return out;
  }

  /** ts 之前（不含）的最后一根 1m */
  async prevBar(ts) {
    let hist = null;
    let ci = this.chunkIndexFor(ts);
    let guard = 0;
    while (ci >= 0 && guard++ < 64) {
      const dec = await this.decoder(this.chunks[ci].year);
      const idx = dec.lowerBound(ts) - 1;         // 第一个 >= ts 的位置 -1
      if (idx >= 0) { hist = dec.at(idx); break; }
      ci--;
    }
    if (!this.hasLive) return hist;
    const live = await this._liveRange(ts - 8 * 86400000, ts - 1);
    const cand = live.length ? live[live.length - 1] : null;
    if (!cand) return hist;
    if (!hist) return cand;
    return cand.timestamp > hist.timestamp ? cand : hist;
  }
}
