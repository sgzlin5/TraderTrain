import { t as tr } from './i18n.js';
import { getBlob, kvGet, kvTransaction } from './db.js';
import { detectDelimiter, parseTs } from './csvparse.js';
import { pfSymbolSupported } from './propFirm.js';
import { validateTickDataDescriptor } from './btArchive.js';

const PAGE = 65_536;
const PREFIX = 'ticks:';
const keyFor = symbol => PREFIX + symbol;
const fields = 2; // UTC timestamp in milliseconds, actual transaction price
export const MAX_TICK_FILE_BYTES = 256 * 1024 * 1024;

function cell(value) { return String(value ?? '').trim().replace(/^["']|["']$/g, ''); }

async function* fileLines(file) {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
      pending = lines.pop();
      for (const line of lines) yield line;
    }
    pending += decoder.decode();
    if (pending) yield pending;
  } finally { reader.releaseLock(); }
}

/** Validate before publishing anything. Equal timestamps retain source order;
 * an OHLC row cannot accidentally be imported as one actual transaction. */
export async function parseTickFile(file, onProgress) {
  if (!file || file.size > MAX_TICK_FILE_BYTES) throw new Error(tr('tick.err.tooLarge'));
  let timeColumn, priceColumn, delimiter, last = -Infinity, first = null, count = 0;
  let page = new Float64Array(PAGE * fields), used = 0;
  const pages = [];
  const flush = () => {
    if (!used) return;
    const data = used === page.length ? page : page.slice(0, used);
    pages.push({ data, first: data[0], last: data[data.length - 2], count: data.length / fields });
    page = new Float64Array(PAGE * fields); used = 0;
  };
  for await (const raw of fileLines(file)) {
    const line = raw.trim();
    if (!line) continue;
    if (delimiter == null) {
      delimiter = detectDelimiter(line);
      const cols = line.split(delimiter).map(v => cell(v.replace(/^\ufeff/, '')).toLowerCase());
      if (['open', 'high', 'low', 'close'].every(v => cols.includes(v))) throw new Error(tr('tick.err.ohlc'));
      timeColumn = cols.findIndex(v => ['timestamp', 'time', 'datetime'].includes(v));
      priceColumn = cols.findIndex(v => ['price', 'last'].includes(v));
      if (timeColumn < 0 || priceColumn < 0) throw new Error(tr('tick.err.header'));
      continue;
    }
    const cols = line.split(delimiter);
    const time = parseTs(cell(cols[timeColumn]));
    const price = Number(cell(cols[priceColumn]));
    if (!Number.isSafeInteger(time) || time <= 0 || !Number.isFinite(price) || price <= 0)
      throw new Error(tr('tick.err.badRow', { line: count + 2 }));
    if (time < last) throw new Error(tr('tick.err.unsorted'));
    first ??= time; last = time; count++;
    page[used++] = time; page[used++] = price;
    if (used === page.length) { flush(); onProgress?.(count); }
  }
  flush();
  if (!count) throw new Error(tr('tick.err.empty'));
  return { first, last, count, pages };
}

export async function tickArchives(symbol) { return await kvGet(keyFor(symbol)) || []; }

export async function importTickFile(symbol, file, onProgress) {
  if (!pfSymbolSupported(symbol)) throw new Error(tr('tick.err.unsupported'));
  const parsed = await parseTickFile(file, onProgress);
  const id = globalThis.crypto.randomUUID();
  const record = { id, name: file.name, first: parsed.first, last: parsed.last, count: parsed.count,
    pages: parsed.pages.map((p, i) => ({ key: `${PREFIX}${symbol}:${id}:${i}`, first: p.first, last: p.last, count: p.count })) };
  await kvTransaction(async db => {
    const current = await db.get(keyFor(symbol)) || [];
    if (current.some(r => r.first <= record.last && record.first <= r.last)) throw new Error(tr('tick.err.overlap'));
    for (let i = 0; i < record.pages.length; i++) await db.blobs.set(record.pages[i].key, parsed.pages[i].data.buffer);
    await db.set(keyFor(symbol), [...current, record].sort((a, b) => a.first - b.first));
  }, { withBlobs: true });
  return record;
}

export async function removeTickArchive(symbol, id) {
  return kvTransaction(async db => {
    const current = await db.get(keyFor(symbol)) || [];
    const record = current.find(r => r.id === id);
    if (!record) return false;
    for (const p of record.pages) await db.blobs.remove(p.key);
    await db.set(keyFor(symbol), current.filter(r => r.id !== id));
    return true;
  }, { withBlobs: true });
}

export async function createTickReader(symbol, snapshot = null) {
  // A backtest passes a frozen descriptor/page-key snapshot from the main
  // thread. Never re-read the live ticks:<symbol> index in that case.
  const archives = snapshot == null ? await tickArchives(symbol) : snapshot.map(record => {
    validateTickDataDescriptor(record);
    return record;
  });
  const pages = archives.flatMap(r => r.pages);
  const cache = new Map();
  let cursor = 0;
  return {
    archives,
    async read(from, to) {
      if (cursor && pages[cursor - 1]?.last >= from) cursor = 0;
      while (cursor < pages.length && pages[cursor].last < from) cursor++;
      const result = [];
      for (let i = cursor; i < pages.length && pages[i].first < to; i++) {
        const p = pages[i];
        let data = cache.get(p.key);
        if (!data) {
          const raw = await getBlob(p.key);
          if (!raw) throw new Error(tr('tick.err.missingPage', { key: p.key }));
          data = new Float64Array(raw);
          cache.set(p.key, data);
          if (cache.size > 4) cache.delete(cache.keys().next().value);
        }
        let lo = 0, hi = data.length / fields;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (data[mid * fields] < from) lo = mid + 1; else hi = mid;
        }
        for (let j = lo * fields; j < data.length && data[j] < to; j += fields)
          result.push({ timestamp: data[j], price: data[j + 1] });
      }
      return result;
    }
  };
}
