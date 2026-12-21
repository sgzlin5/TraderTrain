// node --expose-gc tools/benchmark_p0.mjs [archived-baseline-root]
// Real ES/NQ data, in-memory storage/render boundaries. No changes to market data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countOf, firstTs, lastTs, createDecoder } from '../app/src/record.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const day = 86400000;
const round = n => +n.toFixed(2);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const appModule = (checkout, file) => import(pathToFileURL(resolve(checkout, 'app/src', file)).href);

async function cacheProbe(checkout) {
  const { BarSource } = await appModule(checkout, 'source.js');
  const { TTFeed } = await appModule(checkout, 'vela-data.js');
  const folder = resolve(root, 'data/bin/ES-1m');
  const chunks = readdirSync(folder).filter(f => /^ES-1m-\d{4}\.bin$/.test(f)).map(file => {
    const key = resolve(folder, file), buffer = readFileSync(key);
    return { key, year: Number(file.match(/(\d{4})\.bin$/)[1]), first: firstTs(buffer),
      last: lastTs(buffer), bars: countOf(buffer) };
  }).sort((a, b) => a.year - b.year);
  const paths = new Set(chunks.map(c => c.key));
  const profile = { id: 'ES-1m', symbol: 'ES', first: chunks[0].first, last: chunks.at(-1).last, chunks };
  let reads = 0, bytes = 0;
  function request(result) {
    const req = { result };
    globalThis.queueMicrotask(() => req.onsuccess());
    return req;
  }
  const db = { transaction() { return { objectStore() { return { get(key) {
    if (!paths.has(key)) throw new Error('Unexpected year file');
    const buffer = readFileSync(key);
    reads++; bytes += buffer.byteLength;
    return request(buffer);
  } }; } }; } };
  // Only the IndexedDB byte retrieval is substituted. All validation, aggregation
  // and feed windowing are the actual checkout's code.
  globalThis.indexedDB = { open: () => request(db) };
  const source = new BarSource(profile);
  const feed = new TTFeed({ profile, periodKey: '1d' }, source);
  const anchor = Date.parse('2007-06-15T14:00:00Z');
  const visibleRange = { from: anchor - 600 * day, to: anchor };
  const end = Math.floor(profile.last / day) * day + day - 60000;
  async function trial(load, select) {
    const before = reads, byteBefore = bytes, start = performance.now();
    const bars = await load();
    return { ms: round(performance.now() - start), readYears: reads - before,
      readMiB: round((bytes - byteBefore) / 1048576), bars: bars.length, checksum: digest(select(bars)) };
  }
  const window = [];
  for (let i = 0; i < 3; i++) {
    window.push(await trial(() => feed.load({ symbol: 'ES', timeframe: '1d', bars: 20000, visibleRange }),
      bars => bars.filter(b => b.time >= visibleRange.from && b.time <= anchor)));
  }
  const full = [];
  for (let i = 0; i < 2; i++) full.push(await trial(() => source.frame(end, day, 20000), bars => bars));
  assert.ok(window.every(t => t.checksum === window[0].checksum), 'window changed during warm loads');
  assert.equal(full[0].checksum, full[1].checksum, 'warm full archive changed');
  return { years: chunks.length, window, full };
}

async function nativeProbe(checkout) {
  const { registerNativeVelaIndicators } = await appModule(checkout, 'vela-ind.js');
  const decoder = createDecoder(readFileSync(resolve(root, 'data/bin/NQ-1m/NQ-1m-2012.bin')));
  const data = decoder.slice(decoder.total - 21000, 20001);
  const defs = new Map();
  globalThis.window = { VelaSDK: { registerNativeIndicator: def => defs.set(def.type, def) } };
  registerNativeVelaIndicators();
  const result = [];
  for (const count of [2404, 8000, 20000]) {
    const bars = data.slice(0, count).map(({ timestamp, ...b }) => ({ ...b, time: timestamp }));
    const scope = {}, outputs = new Map(), instances = [];
    for (const def of defs.values()) {
      const instance = def.create();
      instance.start({ bars: () => bars, data: scope, emit: output => outputs.set(def.type, output) },
        def.defaultInputs());
      instances.push(instance);
    }
    const timings = [];
    globalThis.gc?.();
    for (let i = 0; i < 30; i++) {
      bars[bars.length - 1] = { ...bars.at(-1), close: bars.at(-1).close + 0.01 };
      const start = performance.now();
      for (const instance of instances) instance.onBars();
      timings.push(performance.now() - start);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    result.push({ bars: count, indicators: instances.length, updates: timings.length,
      averageMs: round(timings.reduce((sum, t) => sum + t, 0) / timings.length),
      p50Ms: round(sorted[14]), p95Ms: round(sorted[28]),
      checksum: digest([...outputs.values()].map(output => output.series.map(series => series.points))) });
    instances.forEach(instance => instance.stop());
  }
  return result;
}

const measure = async checkout => ({ cache: await cacheProbe(checkout), native: await nativeProbe(checkout) });
const before = process.argv[2] ? await measure(resolve(process.argv[2])) : null;
const after = await measure(root);
if (before) {
  assert.equal(after.cache.window[0].checksum, before.cache.window[0].checksum, 'disclosed daily window changed');
  assert.equal(after.cache.full[0].checksum, before.cache.full[0].checksum, 'full daily series changed');
  for (let i = 0; i < after.native.length; i++) {
    assert.equal(after.native[i].checksum, before.native[i].checksum, 'indicator points changed');
  }
}
console.log(JSON.stringify({ before, after }, null, 2));
