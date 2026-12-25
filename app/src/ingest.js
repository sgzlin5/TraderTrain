import { t as tr } from './i18n.js';
// 把 CSV（单个文件或 zip 里的多个）吃成 28B/根 的年分片，写进 IndexedDB
// 两个入口：
//   importCsvSources  —— 整段导入（替换该品种档案）
//   appendCsvSources  —— 增量续传（只重写受影响的年份分片，其余年份沿用旧 key）
import { checkImportBudget, chunkKey, getChunk, getProfile, listChunkKeys, replaceProfileChunks, withProfileWriteLock } from './db.js';
import { RECORD_BYTES, PRICE_SCALE, FIELD, countOf, firstTs, lastTs, tsAt, quantizePrice } from './record.js';

/** 自动长块的紧凑行缓冲：ts(Float64) + 4×价格(Int32) + 量(Float32)，约 28 B/行 */
class RowSink {
  constructor(cap = 1 << 16) {
    this.n = 0;
    this._alloc(cap);
  }
  _alloc(cap) {
    const ts = new Float64Array(cap);
    const px = new Int32Array(cap * 4);
    const vol = new Float32Array(cap);
    if (this.ts) { ts.set(this.ts.subarray(0, this.n)); px.set(this.px.subarray(0, this.n * 4)); vol.set(this.vol.subarray(0, this.n)); }
    this.ts = ts; this.px = px; this.vol = vol; this.cap = cap;
  }
  push(ts, o, h, l, c, v, scale) {
    if (this.n === this.cap) this._alloc(this.cap * 2);
    const i = this.n++;
    this.ts[i] = ts;
    this.px[i * 4] = quantizePrice(o, scale);
    this.px[i * 4 + 1] = quantizePrice(h, scale);
    this.px[i * 4 + 2] = quantizePrice(l, scale);
    this.px[i * 4 + 3] = quantizePrice(c, scale);
    this.vol[i] = v;
  }
}

/** 从文件名/压缩包名猜品种：XAUUSD_2024.csv → XAUUSD */
export function inferSymbol(names, fallback = 'DATA') {
  for (const raw of names) {
    const base = String(raw).split(/[\\/]/).pop().replace(/\.(zip|csv|txt|tsv)$/i, '');
    const m = base.match(/^([A-Za-z][A-Za-z0-9._-]{1,20}?)(?:[-_ .]?(?:19|20)\d{2}\b|[-_ .]?1m\b|$)/);
    if (m && m[1]) return m[1].toUpperCase().replace(/[^A-Z0-9._-]/g, '');
  }
  return fallback;
}

function ymdUTC(ts) { return new Date(ts).getUTCFullYear(); }

/**
 * 解析 + 按年分桶（内存里只有本轮新数据）
 * @returns {{sym,id,years:number[],bufs:Map<number,Uint8Array>,counts:Map<number,number>,
 *   yearFirst:Map<number,number>,yearLast:Map<number,number>,bars:number,bytes:number,
 *   first:number,last:number,dupes:number,skipped:number,zeroVol:number}}
 */
async function buildFromSources(sources, { symbol, onProgress = () => {}, signal, scale = PRICE_SCALE } = {}) {
  if (!sources.length) throw new Error(tr('ingest.err.noCsv'));
  const sink = new RowSink(1 << 18);
  const { parseCsv } = await import('./csvparse.js');

  let filesDone = 0, skipped = 0;
  for (const src of sources) {
    if (signal?.aborted) throw new DOMException(tr('ingest.err.cancelled'), 'AbortError');
    onProgress({ phase: 'parse', file: src.name, fileIndex: filesDone, fileCount: sources.length, rows: sink.n });
    const text = await src.getText();
    const r = parseCsv(text, { onRow: (b) => sink.push(b.ts, b.o, b.h, b.l, b.c, b.v, scale), signal });
    skipped += r.skipped;
    filesDone++;
    if (!r.rows) throw new Error(tr('ingest.err.noRows', { name: src.name }));
  }
  const n = sink.n;
  if (!n) throw new Error(tr('ingest.err.noData'));

  // 排序（多数源本来就有序，先验证一遍，避免白排）
  const idx = new Uint32Array(n);
  let sorted = true;
  for (let i = 0; i < n; i++) { idx[i] = i; if (i && sink.ts[i] < sink.ts[i - 1]) sorted = false; }
  if (!sorted) {
    onProgress({ phase: 'sort', rows: n });
    idx.sort((a, b) => sink.ts[a] - sink.ts[b]);
  }

  // 按年统计（去重：同 ts 只留最后一根）
  const counts = new Map();
  let prevTs = -Infinity, dupes = 0;
  const kept = [];
  for (let k = 0; k < n; k++) {
    const i = idx[k];
    const ts = sink.ts[i];
    if (ts === prevTs) { dupes++; kept[kept.length - 1] = i; continue; }
    prevTs = ts;
    const y = ymdUTC(ts);
    counts.set(y, (counts.get(y) || 0) + 1);
    kept.push(i);
  }
  const bars = kept.length;

  // 周期校验：基础数据必须是 1 分钟，否则图表按 1m 聚合会全错
  let gap60 = 0, gapOther = 0, gapMin = Infinity;
  for (let k = 1; k < bars; k++) {
    const d = sink.ts[kept[k]] - sink.ts[kept[k - 1]];
    if (d === 60000) gap60++; else gapOther++;
    if (d > 0 && d < gapMin) gapMin = d;
  }
  if (bars > 2) {
    if (gapMin < 60000) throw new Error(tr('ingest.err.subMinute', { seconds: gapMin / 1000 }));
    const share = gap60 / Math.max(1, gap60 + gapOther);
    if (share < 0.5) throw new Error(tr('ingest.err.not1m', { pct: (share * 100).toFixed(0) }));
  }

  const years = [...counts.keys()].sort((a, b) => a - b);
  const bufs = new Map(), offs = new Map();
  for (const y of years) { bufs.set(y, new Uint8Array(counts.get(y) * RECORD_BYTES)); offs.set(y, 0); }

  const yearFirst = new Map(), yearLast = new Map();
  let first = Infinity, last = -Infinity, zeroVol = 0;
  for (let k = 0; k < bars; k++) {
    if ((k & 0x3ffff) === 0 && signal?.aborted) throw new DOMException(tr('ingest.err.cancelled'), 'AbortError');
    const i = kept[k];
    const ts = sink.ts[i];
    const y = ymdUTC(ts);
    const buf = bufs.get(y);
    const o = offs.get(y);
    const dv = new DataView(buf.buffer);
    dv.setBigInt64(o + FIELD.TS, BigInt(Math.trunc(ts)), true);
    dv.setInt32(o + FIELD.OPEN, sink.px[i * 4], true);
    dv.setInt32(o + FIELD.HIGH, sink.px[i * 4 + 1], true);
    dv.setInt32(o + FIELD.LOW, sink.px[i * 4 + 2], true);
    dv.setInt32(o + FIELD.CLOSE, sink.px[i * 4 + 3], true);
    dv.setFloat32(o + FIELD.VOLUME, sink.vol[i], true);
    offs.set(y, o + RECORD_BYTES);
    if (!yearFirst.has(y)) yearFirst.set(y, ts);
    yearLast.set(y, ts);
    if (ts < first) first = ts;
    if (ts > last) last = ts;
    if (sink.vol[i] === 0) zeroVol++;
  }

  const sym = (symbol || inferSymbol(sources.map(s => s.name))).toUpperCase();
  return {
    sym, id: `${sym}-1m`, years, bufs, counts, yearFirst, yearLast,
    bars, bytes: bars * RECORD_BYTES, first, last, dupes, skipped, zeroVol, scale
  };
}

/** 两个同年的有序分片按 ts 归并；同 ts 用新的一根（可能是被修正的边界 K 线） */
/** 把视图裁成真正的 ArrayBuffer —— subarray 的 .buffer 是整块 backing buffer，
 *  直接 putChunk(buf.buffer) 会把未使用容量（全 0 记录）一起写进分片，
 *  表现为：chunk 末尾一堆 ts=0 的假记录、meta.last 变 0、按时间二分读不到数据。 */
function exactBuffer(buf) {
  if (!(buf instanceof Uint8Array)) return buf;
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength) return buf.buffer;
  return buf.slice().buffer;
}

function mergeYearBuffers(oldBuf, newBuf) {
  const rec = RECORD_BYTES;
  // 兼容两种入参：ArrayBuffer（IndexedDB 取出）与 Uint8Array（本轮新数据）
  const oArr = oldBuf instanceof Uint8Array ? oldBuf : new Uint8Array(oldBuf);
  const nArr = newBuf instanceof Uint8Array ? newBuf : new Uint8Array(newBuf);
  const dvOld = new DataView(oArr.buffer, oArr.byteOffset, oArr.byteLength);
  const dvNew = new DataView(nArr.buffer, nArr.byteOffset, nArr.byteLength);
  const nOld = Math.floor(oArr.byteLength / rec);
  const nNew = Math.floor(nArr.byteLength / rec);
  const out = new Uint8Array((nOld + nNew) * rec);
  let i = 0, j = 0, o = 0;
  const copy = (arr, idx) => { out.set(arr.subarray(idx * rec, idx * rec + rec), o); o += rec; };
  const tsOld = (i) => tsAt(dvOld, i);
  const tsNew = (j) => tsAt(dvNew, j);
  while (i < nOld && j < nNew) {
    const a = tsOld(i);
    const b = tsNew(j);
    if (a <= 0) { i++; continue; }          // 旧分片里的 ts=0 占位直接丢弃
    if (b <= 0) { j++; continue; }          // 新数据里的占位同理
    if (a < b) { copy(oArr, i); i++; }
    else if (b < a) { copy(nArr, j); j++; }
    else { copy(nArr, j); i++; j++; }       // 同 ts 以新数据为准
  }
  while (i < nOld) { const a = tsOld(i); if (a > 0) copy(oArr, i); i++; }
  while (j < nNew) { const b = tsNew(j); if (b > 0) copy(nArr, j); j++; }
  return o === out.byteLength ? out : out.subarray(0, o);
}

function chunkMeta(buf) {
  return { bars: countOf(buf), first: firstTs(buf), last: lastTs(buf) };
}

/** 整段导入（替换该品种的档案） */
export function importCsvSources(sources, opt = {}) {
  return withProfileWriteLock(() => importCsvSourcesUnlocked(sources, opt));
}

async function importCsvSourcesUnlocked(sources, opt = {}) {
  const built = await buildFromSources(sources, opt);
  const gate = checkImportBudget(built.bytes);
  if (!gate.ok) throw new Error(gate.message);

  const { onProgress = () => {}, signal } = opt;
  const importId = Date.now().toString(36);

  const plan = built.years.map((y) => ({
    year: y,
    key: chunkKey(built.id, y, importId),
    describe: () => ({ bars: built.counts.get(y), first: built.yearFirst.get(y), last: built.yearLast.get(y) }),
    write: async () => exactBuffer(built.bufs.get(y))
  }));

  return replaceProfileChunks(built.id, (chunks) => ({
    id: built.id, symbol: built.sym, period: { span: 1, type: 'minute' }, recordBytes: RECORD_BYTES,
    priceScale: built.scale, zeroVolume: built.zeroVol === built.bars,
    bars: built.bars, bytes: built.bytes, importedBytes: built.bytes,
    first: built.first, last: built.last, gaps: 0, dir: '(csv)',
    source: opt?.source || 'csv',            // 数据源记进档案：补洞时按同一源拉（dukascopy / binance）
    ...(opt?.price ? { price: opt.price } : {}),   // 价格类型（BID/ASK）也记下来，避免后续把 ASK 混进 BID 历史
    skipped: built.skipped, dupeTimestamps: built.dupes,
    importedAt: new Date().toISOString(), importId, chunks
  }), plan, {
    signal,
    onProgress: (i, n, it) => onProgress({ phase: 'write', file: `${it.year}`, fileIndex: i - 1, fileCount: n, doneBytes: 0, totalBytes: built.bytes })
  });
}

/**
 * 增量续传：只把新数据并进档案
 *  - 新的一年 → 直接写新分片
 *  - 已存在的年份 → 读出旧分片，与新的按 ts 归并，写新分片
 *  - 没被碰到年份 → 继续沿用旧 key（不重写，省 IO）
 */
export function appendCsvSources(sources, opt = {}) {
  return withProfileWriteLock(() => appendCsvSourcesUnlocked(sources, opt));
}

async function appendCsvSourcesUnlocked(sources, opt = {}) {
  const { onProgress = () => {}, signal } = opt;
  const id = `${(opt.symbol || inferSymbol(sources.map(s => s.name))).toUpperCase()}-1m`;
  const prev = await getProfile(id);
  if (!prev) throw new Error(tr('ingest.err.noProfile', { id }));
  if (opt.scale != null && opt.scale !== (prev.priceScale || PRICE_SCALE)) throw new Error(tr('ingest.err.scaleMismatch'));
  const price = opt.price ? String(opt.price).toUpperCase() : null;
  if (price && prev.price && price !== String(prev.price).toUpperCase()) {
    throw new Error(tr('ingest.err.priceMismatch', { price, prev: prev.price }));
  }
  const built = await buildFromSources(sources, { ...opt, scale: prev.priceScale || PRICE_SCALE });
  const gate = checkImportBudget(built.bytes);          // 单次上限只算这次新增的字节
  if (!gate.ok) throw new Error(gate.message);

  const importId = Date.now().toString(36);
  const prevByYear = new Map(prev.chunks.map(c => [String(c.year), c]));
  const allYears = [...new Set([...prev.chunks.map(c => String(c.year)), ...built.years.map(String)])]
    .map(Number).sort((a, b) => a - b);

  let oldKeysCache = null;
  const resolveOldKey = async (chunk, year) => {
    if (chunk.key) return chunk.key;
    if (!oldKeysCache) oldKeysCache = await listChunkKeys(built.id);
    const prefix = built.id + '/', versionPrefix = built.id + '@';
    const matches = oldKeysCache.filter(k => (k.startsWith(prefix) || k.startsWith(versionPrefix)) && k.endsWith('/' + year));
    return matches.length === 1 ? matches[0] : null;
  };
  const plan = allYears.map((y) => {
    const newBuf = built.bufs.get(y);
    const oldChunk = prevByYear.get(String(y));
    if (!newBuf && oldChunk) return { reuse: oldChunk };   // 没动过：沿用旧分片
    return {
      year: y,
      key: chunkKey(built.id, y, importId),
      describe: (buf) => chunkMeta(buf),
      write: async () => {
        if (!newBuf) throw new Error(tr('ingest.err.emptyYear', { year: y }));
        if (!oldChunk) return exactBuffer(newBuf);
        const oldKey = await resolveOldKey(oldChunk, y);
        if (!oldKey) throw new Error(tr('ingest.err.oldKeyMissing', { year: y }));
        const oldBuf = await getChunk(oldKey);
        if (!oldBuf) throw new Error(tr('ingest.err.oldChunkMissing', { year: y }));
        return exactBuffer(mergeYearBuffers(oldBuf, newBuf));
      }
    };
  });

  // 旧分片里被替换的那些，由 replaceProfileChunks 按「没被沿用」统一清掉
  return replaceProfileChunks(built.id, (chunks) => {
    const bars = chunks.reduce((s, c) => s + (c.bars || 0), 0);
    const bytes = chunks.reduce((s, c) => s + (c.bytes || 0), 0);
    const first = Math.min(prev.first ?? Infinity, built.first);
    const last = Math.max(prev.last ?? -Infinity, built.last);
    return {
      ...prev,
      bars, bytes, first, last,
      importedBytes: bytes,
      source: opt?.source || prev.source || 'csv',       // 续传记录本次源；老档案没有就沿用
      ...(price || prev.price ? { price: price || prev.price } : {}),
      appendedAt: new Date().toISOString(),
      appendedBars: built.bars,
      importId, chunks
    };
  }, plan, {
    signal,
    onProgress: (i, n, it) => onProgress({ phase: 'write', file: `${it.year}`, fileIndex: i - 1, fileCount: n, doneBytes: 0, totalBytes: built.bytes })
  });
}
