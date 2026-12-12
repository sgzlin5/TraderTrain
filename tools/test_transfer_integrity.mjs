import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCsv, parseHeader } from '../app/src/csvparse.js';
import * as db from '../app/src/db.js';
import { importData, exportData, peekData } from '../app/src/transfer.js';
import { importCsvSources, appendCsvSources } from '../app/src/ingest.js';
import { decode, encode } from '../app/src/record.js';
import { BarSource } from '../app/src/source.js';

// Isolated, in-memory IndexedDB subset: never opens the user's browser profile.
const stores = { chunks: new Map(), kv: new Map(), live: new Map(), blobs: new Map() };
let failProfileCommit = false;
let failGc = false;
const fakeDB = {
  objectStoreNames: { contains: name => name in stores },
  transaction(name) {
    if (Array.isArray(name)) {
      if (failGc) { failGc = false; throw new Error('injected cleanup interruption'); }
      assert.deepEqual(name, ['kv', 'chunks']);
    }
    const state = stores[Array.isArray(name) ? 'chunks' : name];
    let pending = 0;
    const tx = { error: null, objectStore(storeName) {
      const selected = Array.isArray(name) ? stores[storeName] : state;
      const request = (method, key, value) => {
        pending++;
        const r = { result: undefined, error: null };
        globalThis.queueMicrotask(() => {
          try {
            if (method === 'get') r.result = structuredClone(selected.get(key));
            if (method === 'getAllKeys') r.result = [...selected.keys()];
            if (method === 'put') {
              if (name === 'kv' && key === 'profiles' && failProfileCommit) {
                failProfileCommit = false;
                throw new Error('injected profile commit failure');
              }
              selected.set(key, structuredClone(value));
            }
            if (method === 'delete') selected.delete(key);
            r.onsuccess?.();
            if (--pending === 0) globalThis.queueMicrotask(() => tx.oncomplete?.());
          } catch (e) {
            r.error = e; tx.error = e;
            r.onerror?.();
            globalThis.queueMicrotask(() => tx.onabort?.());
          }
        });
        return r;
      };
      return {
        get: key => request('get', key), getAllKeys: () => request('getAllKeys'),
        put: (v, key) => request('put', key, v), delete: key => request('delete', key)
      };
    } };
    return tx;
  }
};
globalThis.indexedDB = { open() {
  const r = { result: fakeDB };
  globalThis.queueMicrotask(() => r.onsuccess?.());
  return r;
} };
function reset() { for (const s of Object.values(stores)) s.clear(); failProfileCommit = false; failGc = false; }
const buf = (...bytes) => new Uint8Array(bytes).buffer;
async function pack(profiles, chunks) {
  const header = { app: 'TraderTrain', type: 'data', version: 2,
    profiles, chunks: chunks.map(c => ({ key: c.key, bytes: c.buf.byteLength })) };
  const h = new TextEncoder().encode(JSON.stringify(header));
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, h.length, true);
  return new Blob(['TTDATA1\n', length, h, ...chunks.map(c => c.buf)]);
}


test('separate Date and Time columns combine into UTC timestamp', () => {
  const rows = [];
  const text = 'Date,Time,Open,High,Low,Close,Volume\n2026.01.02,13:45:00,1,2,0,1.5,9\n';
  const result = parseCsv(text, { onRow: row => rows.push(row) });
  assert.equal(result.rows, 1);
  assert.equal(result.skipped, 0);
  assert.equal(rows[0].ts, Date.UTC(2026, 0, 2, 13, 45));
  assert.equal(parseHeader(text.split('\n')[0], ',').idx.time, 1);
});

test('time-only full datetime and separate Chinese columns remain compatible', () => {
  const rows = [];
  parseCsv('时间,开盘,最高,最低,收盘\n2026-01-02 03:04:05,1,2,0,1\n', { onRow: r => rows.push(r) });
  parseCsv('日期,时间,开盘,最高,最低,收盘\n2026.01.03,04:05:06,1,2,0,1\n', { onRow: r => rows.push(r) });
  assert.deepEqual(rows.map(r => r.ts), [Date.UTC(2026, 0, 2, 3, 4, 5), Date.UTC(2026, 0, 3, 4, 5, 6)]);
});

test('CSV rejects missing or inconsistent OHLC and negative volume', () => {
  const rows = [];
  const result = parseCsv('datetime,open,high,low,close,volume\n2026-01-02 00:00, ,2,0,1,1\n2026-01-02 00:01,1,0,2,1,1\n2026-01-02 00:02,1,2,0,1,-1\n2026-01-02 00:03,1,2,0,1,3', { onRow: row => rows.push(row) });
  assert.equal(result.skipped, 3);
  assert.equal(rows.length, 1);
});

test('price overflow is rejected before binary storage', async () => {
  assert.throws(() => encode([{ timestamp: 1, open: 2147483.648, high: 2147483.648, low: 1, close: 1 }]), /超出/);
  reset();
  await assert.rejects(importCsvSources([{ name: 'BIG.csv', getText: async () => 'datetime,open,high,low,close\n2026-01-02 00:00,2147483.648,2147483.648,1,1' }]), /超出/);
  assert.equal((await db.getProfiles()).length, 0);
});

test('duplicate minute retains last input row', async () => {
  reset();
  const csv = 'datetime,open,high,low,close\n2026-01-02 00:00,100,100,100,100\n2026-01-02 00:00,200,200,200,200\n2026-01-02 00:01,201,201,201,201';
  const profile = await importCsvSources([{ name: 'TEST.csv', getText: async () => csv }]);
  assert.equal(profile.dupeTimestamps, 1);
  assert.equal(decode(await db.getChunk(profile.chunks[0].key))[0].close, 200);
});

test('invalid persisted OHLC fails closed before loading or aggregation', async () => {
  reset();
  const bytes = encode([{ timestamp: Date.UTC(2007, 9, 4, 13, 57), open: 5864.25, high: 5864.25, low: 5867.5, close: 5864.25 }]);
  await db.putChunk('bad-nq', bytes);
  const source = new BarSource({ symbol: 'NQ', chunks: [{ year: 2007, key: 'bad-nq' }] });
  await assert.rejects(source.bufFor(2007), /无效 K 线/);
});

test('collision import stages keys then reclaims superseded bytes', async () => {
  reset();
  const key = 'TEST/2026', old = buf(1, 2), incoming = buf(9, 8);
  const previous = { id: 'TEST', symbol: 'OLD', chunks: [{ year: 2026, key }] };
  await db.putChunk(key, old);
  await db.saveProfile(previous);
  const file = await pack([{ id: 'TEST', symbol: 'NEW', chunks: [{ year: 2026, key, bars: 1 }] }], [{ key, buf: incoming }]);
  await importData(file);
  const current = await db.getProfile('TEST');
  assert.equal(current.symbol, 'NEW');
  assert.notEqual(current.chunks[0].key, key);
  assert.equal(await db.getChunk(key), undefined);
  assert.deepEqual(new Uint8Array(await db.getChunk(current.chunks[0].key)), new Uint8Array(incoming));
  assert.deepEqual(await db.listChunkKeys('TEST'), [current.chunks[0].key]);
});

test('successful retry reclaims orphaned transfer keys from an interrupted cleanup', async () => {
  reset();
  const oldKey = db.chunkKey('A', 2025, 'transfer-abandoned');
  await db.putChunk(oldKey, buf(1));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025, key: oldKey }] });
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  await importData(file);
  assert.equal(await db.getChunk(oldKey), undefined);
  const orphan = db.chunkKey('A', 2024, 'transfer-interrupted');
  await db.putChunk(orphan, buf(3));
  await importData(file);
  assert.equal(await db.getChunk(orphan), undefined);
  const current = await db.getProfile('A');
  assert.deepEqual(await db.listChunkKeys('A'), [current.chunks[0].key]);
});

test('GC preserves a superseded key still referenced by another published profile', async () => {
  reset();
  const shared = 'A/2025';
  await db.putChunk(shared, buf(1));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025, key: shared }] });
  await db.saveProfile({ id: 'B', chunks: [{ year: 2025, key: shared }] });
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  await importData(file);
  assert.deepEqual(new Uint8Array(await db.getChunk(shared)), new Uint8Array([1]));
  assert.equal((await db.getProfile('B')).chunks[0].key, shared);
});

test('GC protects legacy year-only references and unrelated ID prefixes', async () => {
  reset();
  const legacy = 'A/2025', other = 'A2/2025';
  await db.putChunk(legacy, buf(1));
  await db.putChunk(other, buf(4));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025, key: legacy }] });
  await db.saveProfile({ id: 'B', chunks: [{ year: 2025 }] });
  // B's legacy descriptor does not refer to A: verify the legacy prefix
  // is interpreted for its own owner below.
  await db.putChunk('B/2025', buf(5));
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  await importData(file);
  assert.equal(await db.getChunk(legacy), undefined);
  assert.deepEqual(new Uint8Array(await db.getChunk(other)), new Uint8Array([4]));
  assert.deepEqual(new Uint8Array(await db.getChunk('B/2025')), new Uint8Array([5]));
});

test('GC retains year-only legacy descriptors when evaluating candidates', async () => {
  reset();
  const key = 'A/2025';
  await db.putChunk(key, buf(1));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025 }] });
  assert.equal(await db.reclaimUnreferencedChunks([key]), 0);
  assert.deepEqual(new Uint8Array(await db.getChunk(key)), new Uint8Array([1]));
});

test('GC interruption does not fail published import and a later import retries cleanup', async () => {
  reset();
  const old = 'A/2025';
  await db.putChunk(old, buf(1));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025, key: old }] });
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  failGc = true;
  await importData(file);
  const first = (await db.getProfile('A')).chunks[0].key;
  assert.deepEqual(new Uint8Array(await db.getChunk(first)), new Uint8Array([2]));
  assert.deepEqual(new Uint8Array(await db.getChunk(old)), new Uint8Array([1]));
  await importData(file);
  assert.equal(await db.getChunk(old), undefined);
  assert.equal(await db.getChunk(first), undefined);
  assert.equal((await db.listChunkKeys('A')).length, 1);
});

test('failed import leaves old orphan and published data untouched', async () => {
  reset();
  const key = 'A/2025', orphan = db.chunkKey('A', 2024, 'transfer-orphan');
  await db.putChunk(key, buf(1));
  await db.putChunk(orphan, buf(3));
  const original = { id: 'A', chunks: [{ year: 2025, key }] };
  await db.saveProfile(original);
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  failProfileCommit = true;
  await assert.rejects(importData(file), /injected profile commit failure/);
  assert.deepEqual(await db.getProfile('A'), original);
  assert.deepEqual(await db.listChunkKeys('A'), [key, orphan]);
});

test('later payload read failure leaves original profiles and chunks unchanged', async () => {
  reset();
  const key = 'TEST/2026', other = 'TEST/2027';
  await db.putChunk(key, buf(1));
  const oldProfile = { id: 'TEST', symbol: 'OLD', chunks: [{ year: 2026, key }] };
  await db.saveProfile(oldProfile);
  const file = await pack([{ id: 'TEST', symbol: 'NEW', chunks: [{ year: 2026, key }, { year: 2027, key: other }] }],
    [{ key, buf: buf(7) }, { key: other, buf: buf(8) }]);
  const broken = { size: file.size, slice(start, end) {
    if (start >= (file.size - 1)) throw new Error('injected read failure');
    return file.slice(start, end);
  } };
  await assert.rejects(importData(broken), /injected read failure/);
  assert.deepEqual(await db.getProfile('TEST'), oldProfile);
  assert.deepEqual(new Uint8Array(await db.getChunk(key)), new Uint8Array([1]));
  assert.deepEqual(await db.listChunkKeys('TEST'), [key]);
});

test('profile commit failure rolls back staged chunks and does not expose half a batch', async () => {
  reset();
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] },
    { id: 'B', chunks: [{ year: 2026, key: 'B/2026' }] }],
  [{ key: 'A/2026', buf: buf(1) }, { key: 'B/2026', buf: buf(2) }]);
  failProfileCommit = true;
  await assert.rejects(importData(file), /injected profile commit failure/);
  assert.deepEqual(await db.getProfiles(), []);
  assert.deepEqual(await db.listAllChunkKeys(), []);
});

test('legacy profile descriptors without key get mapped and round-trip', async () => {
  reset();
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, bars: 1 }] }],
    [{ key: 'A/2026', buf: buf(1, 2) }]);
  await importData(file);
  const p = await db.getProfile('A');
  assert.equal(typeof p.chunks[0].key, 'string');
  assert.deepEqual(new Uint8Array(await db.getChunk(p.chunks[0].key)), new Uint8Array([1, 2]));
  const exported = await exportData(() => {}, { only: ['A'] });
  const { header } = await peekData(exported.blob);
  assert.equal(header.chunks.length, 1);
  assert.equal(header.profiles[0].chunks[0].key, header.chunks[0].key);
});

test('export excludes orphaned chunks not referenced by profile descriptors', async () => {
  reset();
  const id = 'ORPHAN';
  const key = db.chunkKey(id, 2026);
  await db.putChunk(key, new ArrayBuffer(28));
  await db.putChunk(db.chunkKey(id, 2025, 'abandoned'), new ArrayBuffer(28));
  await db.saveProfile({ id, symbol: id, chunks: [{ year: 2026, key, bytes: 28, bars: 1 }] });
  const exported = await exportData(() => {}, { only: [id] });
  const { header } = await peekData(exported.blob);
  assert.deepEqual(header.chunks.map(c => c.key), [key]);
});

test('progress callback failure rolls back every staged key and preserves old bytes', async () => {
  reset();
  const key = 'TEST/2026';
  await db.putChunk(key, buf(4));
  await db.saveProfile({ id: 'TEST', chunks: [{ year: 2026, key }] });
  const file = await pack([{ id: 'TEST', chunks: [{ year: 2026, key }] }], [{ key, buf: buf(5) }]);
  await assert.rejects(importData(file, () => { throw new Error('cancel via progress'); }), /cancel via progress/);
  assert.deepEqual(await db.listChunkKeys('TEST'), [key]);
  assert.deepEqual(new Uint8Array(await db.getChunk(key)), new Uint8Array([4]));
});

test('orphan package chunk is rejected before touching stored data', async () => {
  reset();
  const file = await pack([{ id: 'TEST', chunks: [] }], [{ key: 'TEST/2026', buf: buf(3) }]);
  await assert.rejects(importData(file), /无档案引用/);
  assert.deepEqual(await db.listAllChunkKeys(), []);
});

test('truncated package does not write any chunk', async () => {
  reset();
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }], [{ key: 'A/2026', buf: buf(1, 2) }]);
  await assert.rejects(importData(file.slice(0, file.size - 1)), /截断/);
  assert.deepEqual(await db.listAllChunkKeys(), []);
});

test('GC does not delete an unpublished CSV import chunk', async () => {
  reset();
  const oldKey = 'A/2024', csvStaged = db.chunkKey('A', 2025, 'csv-in-flight');
  await db.putChunk(oldKey, buf(1));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2024, key: oldKey }] });
  await db.putChunk(csvStaged, buf(9)); // CSV writer has not published its profile yet.
  const file = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(2) }]);
  await importData(file);
  assert.deepEqual(new Uint8Array(await db.getChunk(csvStaged)), new Uint8Array([9]));
  await db.saveProfile({ id: 'A', chunks: [{ year: 2025, key: csvStaged }] });
  assert.deepEqual(new Uint8Array(await db.getChunk(csvStaged)), new Uint8Array([9]));
});

test('CSV append and .ttdata replacement share one writer lock', async () => {
  reset();
  const row0 = 'datetime,open,high,low,close\n2024-01-01 00:00:00,100,100,100,100\n';
  const row1 = 'datetime,open,high,low,close\n2024-01-01 00:01:00,101,101,101,101\n';
  await importCsvSources([{ name: 'A.csv', getText: async () => row0 }], { symbol: 'A' });
  let entered, release;
  const atRead = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const append = appendCsvSources([{ name: 'A.csv', getText: async () => {
    entered(); await gate; return row1;
  } }], { symbol: 'A' });
  await atRead;
  const file = await pack([{ id: 'A-1m', chunks: [{ year: 2024, key: 'A-1m/2024' }] }],
    [{ key: 'A-1m/2024', buf: buf(7) }]);
  const replace = importData(file);
  const early = await Promise.race([replace.then(() => 'finished'),
    new Promise(resolve => setTimeout(() => resolve('pending'), 60))]);
  release();
  await append;
  await replace;
  assert.equal(early, 'pending', 'replacement must wait until append finishes reading its old chunk');
  const p = await db.getProfile('A-1m');
  for (const ch of p.chunks) assert.ok(await db.getChunk(ch.key));
});

test('concurrent imports cannot collect another import’s unpublished chunks', async () => {
  reset();
  const first = await pack([{ id: 'A', chunks: [
    { year: 2025, key: 'A/2025' }, { year: 2026, key: 'A/2026' }
  ] }], [{ key: 'A/2025', buf: buf(1) }, { key: 'A/2026', buf: buf(2) }]);
  const second = await pack([{ id: 'A', chunks: [{ year: 2026, key: 'A/2026' }] }],
    [{ key: 'A/2026', buf: buf(3) }]);
  const { payloadOffset } = await peekData(first);
  let enterSecond, releaseSecond;
  const entered = new Promise(resolve => { enterSecond = resolve; });
  const gate = new Promise(resolve => { releaseSecond = resolve; });
  const blocked = { size: first.size, slice(start, end) {
    if (start === payloadOffset + 1) return { async arrayBuffer() {
      enterSecond(); await gate; return first.slice(start, end).arrayBuffer();
    } };
    return first.slice(start, end);
  } };
  const a = importData(blocked);
  await entered;
  const b = importData(second);
  const early = await Promise.race([b.then(() => 'finished'),
    new Promise(resolve => setTimeout(() => resolve('pending'), 60))]);
  releaseSecond();
  await a;
  await b;
  assert.equal(early, 'pending', 'second import must wait until the first publishes and cleans up');
  const profile = await db.getProfile('A');
  for (const ch of profile.chunks) assert.ok(await db.getChunk(ch.key), `missing ${ch.year}`);
});
