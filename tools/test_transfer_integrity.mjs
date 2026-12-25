import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCsv, parseHeader } from '../app/src/csvparse.js';
import * as db from '../app/src/db.js';
import { importData, exportData, peekData, importConfig, loadConfigBackup, restoreConfigBackup } from '../app/src/transfer.js';
import { importCsvSources, appendCsvSources } from '../app/src/ingest.js';
import { decode, encode } from '../app/src/record.js';
import { BarSource } from '../app/src/source.js';
import { readBtArchive, readBtArchives, marketDataSnapshot, tickDataSnapshot, BT_KV } from '../app/src/btArchive.js';
import { createTickReader } from '../app/src/tickStore.js';
import { localMarketData } from '../app/src/pineWorker.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

// Isolated, in-memory IndexedDB subset: never opens the user's browser profile.
const stores = { chunks: new Map(), kv: new Map(), live: new Map(), blobs: new Map() };
let failProfileCommit = false;
let failGc = false;
let failKvKey = null;
const fakeDB = {
  objectStoreNames: { contains: name => name in stores },
  transaction(name) {
    if (Array.isArray(name)) {
      if (failGc) { failGc = false; throw new Error('injected cleanup interruption'); }
      assert.deepEqual(name, ['kv', 'chunks']);
    }
    const storeNames = Array.isArray(name) ? name : [name];
    const snapshots = new Map(storeNames.map(store => [store, new Map(stores[store])]));
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      for (const [store, snapshot] of snapshots) {
        stores[store].clear();
        for (const [key, value] of snapshot) stores[store].set(key, value);
      }
    };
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
              if (name === 'kv' && failKvKey && key === failKvKey) {
                failKvKey = null;
                throw new Error('injected kv write failure');
              }
              selected.set(key, structuredClone(value));
            }
            if (method === 'delete') selected.delete(key);
            r.onsuccess?.();
            if (--pending === 0) globalThis.queueMicrotask(() => tx.oncomplete?.());
          } catch (e) {
            r.error = e; tx.error = e;
            restore();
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
function reset() { for (const s of Object.values(stores)) s.clear(); failProfileCommit = false; failGc = false; failKvKey = null; }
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


function configFile(kv) {
  const text = JSON.stringify({ app: 'TraderTrain', type: 'config', version: 1, kv });
  return { text: async () => text };
}
function tradeRow(overrides = {}) {
  return { i: 1, side: '\u591a', qty: 1, entryTime: 1700000000000, entryPrice: 100,
    exitTime: 1700000060000, exitPrice: 101, pnl: 1, commission: 0, entryCommission: 0,
    bars: 1, id: 'L', exitId: 'X', ...overrides };
}
function archiveDetail(rows = [tradeRow()], extra = {}) {
  return { schemaVersion: 2, src: 'strategy("s")', summary: { rows }, ...extra };
}
function archiveRecord(id, extra = {}) {
  return { id, schemaVersion: 2, name: '\u7b56\u7565', symbol: 'ES', hasDetail: true, ...extra };
}

test('market and tick snapshots freeze descriptors and tick reader uses snapshot pages', async () => {
  reset();
  const profile = { id: 'ES-1m', symbol: 'ES', first: 100, last: 200, priceScale: 1000, zeroVolume: false,
    chunks: [{ year: '2020', key: 'ES/2020', bars: 1, bytes: 28, first: 100, last: 200 }],
    live: { days: ['2020-01-02'], last: 200, volumeKind: 'tickCount' } };
  const snap = marketDataSnapshot(profile);
  assert.equal(snap.chunks[0].year, 2020);
  profile.chunks[0].key = 'ES/new';
  profile.live.days.push('changed');
  assert.equal(snap.chunks[0].key, 'ES/2020');
  assert.equal(snap.live.days.length, 1);
  assert.equal(snap.first, 100);
  assert.equal(snap.priceScale, 1000);
  assert.equal(snap.zeroVolume, false);
  const data = new Float64Array([1000, 100, 2000, 101]);
  stores.blobs.set('ticks:ES:old:0', data.buffer);
  const snapshot = tickDataSnapshot([{ id: 'old', name: 'old.csv', first: 1000, last: 2000, count: 2,
    pages: [{ key: 'ticks:ES:old:0', first: 1000, last: 2000, count: 2 }] }]);
  await db.kvSet('ticks:ES', [{ id: 'new', name: 'new.csv', first: 1000, last: 2000, count: 2,
    pages: [{ key: 'ticks:ES:new:0', first: 1000, last: 2000, count: 2 }] }]);
  const reader = await createTickReader('ES', snapshot);
  assert.equal(reader.archives[0].id, 'old');
  assert.deepEqual(await reader.read(1000, 3000),
    [{ timestamp: 1000, price: 100 }, { timestamp: 2000, price: 101 }]);
  stores.blobs.delete('ticks:ES:old:0');
  const broken = await createTickReader('ES', snapshot);
  await assert.rejects(broken.read(1000, 3000), /Tick/);
  await assert.rejects(createTickReader('ES', [{ id: 'bad', first: 1, last: 0, count: 0, pages: [] }]), /Tick/);
});

test('config import validates archive pairing, duplicate ids, and trade row fields atomically', async () => {
  reset();
  const goodRecord = archiveRecord('bt-1', { name: '\u7b56\u7565<&>', metrics: { trades: 1, net: 1 } });
  const goodDetail = archiveDetail([tradeRow({ side: '\u591a', id: '=1+1' })], {
    executionRange: null,
    marketData: [marketDataSnapshot({ id: 'ES-1m', symbol: 'ES', first: 1, last: 2,
      priceScale: 1000, zeroVolume: false, chunks: [{ year: 2020, key: 'ES/2020' }], live: null })]
  });
  await importConfig(configFile({ [BT_KV]: [goodRecord], 'bt:detail:bt-1': goodDetail }));
  assert.deepEqual(await db.kvGet(BT_KV), [goodRecord]);
  assert.equal((await readBtArchive('bt-1')).detail.summary.rows[0].id, '=1+1');
  const before = stores.kv.get(BT_KV);
  const cases = [
    { [BT_KV]: [archiveRecord('a'), archiveRecord('a')], 'bt:detail:a': archiveDetail() },
    { 'bt:detail:a': archiveDetail() },
    { [BT_KV]: [archiveRecord('a', { hasDetail: true })] },
    { [BT_KV]: [archiveRecord('a', { hasDetail: true })], 'bt:detail:b': archiveDetail() },
    { [BT_KV]: [archiveRecord('a', { hasDetail: false })], 'bt:detail:a': archiveDetail() },
    { [BT_KV]: [archiveRecord('a')], 'bt:detail:a': archiveDetail([tradeRow({ side: '<img src=x onerror=alert(1)>' })]) },
    { [BT_KV]: [archiveRecord('a')], 'bt:detail:a': archiveDetail([tradeRow({ i: '<img>' })]) },
    { [BT_KV]: [archiveRecord('a')], 'bt:detail:a': archiveDetail([tradeRow({ pnl: '1' })]) },
    { [BT_KV]: [archiveRecord('a')], 'bt:detail:a': archiveDetail([tradeRow({ entryTime: '2020-01-01' })]) }
  ];
  for (const kv of cases) await assert.rejects(importConfig(configFile(kv)));
  assert.deepEqual(stores.kv.get(BT_KV), before);
  assert.deepEqual(await db.kvGet('bt:detail:bt-1'), goodDetail);
  await importConfig(configFile({ [BT_KV]: [{ id: 'legacy', name: 'old', schemaVersion: 1, hasDetail: false }] }));
  assert.equal((await readBtArchive('legacy')).detail, null);
});

test('archive config import backs up and restores cleaned details and rolls back on write failure', async () => {
  reset();
  const oldRecord = archiveRecord('old', { name: 'old' });
  const oldDetail = archiveDetail([tradeRow({ id: 'old' })]);
  const newRecord = archiveRecord('new', { name: 'new' });
  const newDetail = archiveDetail([tradeRow({ id: 'new' })]);
  await db.kvSet(BT_KV, [oldRecord]);
  await db.kvSet('bt:detail:old', oldDetail);
  await importConfig(configFile({ [BT_KV]: [newRecord], 'bt:detail:new': newDetail }));
  assert.deepEqual(await db.kvGet(BT_KV), [newRecord]);
  assert.equal(await db.kvGet('bt:detail:old'), undefined);
  assert.ok(await db.kvGet('bt:detail:new'));
  const backup = await loadConfigBackup();
  assert.equal(backup.kv[BT_KV][0].id, 'old');
  assert.equal(backup.kv['bt:detail:old'].summary.rows[0].id, 'old');
  await restoreConfigBackup();
  assert.equal((await db.kvGet(BT_KV))[0].id, 'old');
  assert.equal((await db.kvGet('bt:detail:old')).summary.rows[0].id, 'old');
  assert.equal(await db.kvGet('bt:detail:new'), undefined);
  const beforeIndex = await db.kvGet(BT_KV);
  const beforeDetail = await db.kvGet('bt:detail:old');
  const beforeBackup = await loadConfigBackup();
  failKvKey = BT_KV;
  await assert.rejects(importConfig(configFile({
    'bt:detail:third': archiveDetail([tradeRow({ id: 'third' })]),
    [BT_KV]: [archiveRecord('third')]
  })));
  assert.deepEqual(await db.kvGet(BT_KV), beforeIndex);
  assert.deepEqual(await db.kvGet('bt:detail:old'), beforeDetail);
  assert.equal(await db.kvGet('bt:detail:third'), undefined);
  assert.deepEqual(await loadConfigBackup(), beforeBackup);
});

test('archive reads reject malformed details and duplicate index ids', async () => {
  reset();
  await db.kvSet(BT_KV, [archiveRecord('bad')]);
  await db.kvSet('bt:detail:bad', archiveDetail([tradeRow({ side: '<img src=x onerror=alert(1)>' })]));
  await assert.rejects(readBtArchive('bad'));
  await db.kvSet('bt:detail:bad', archiveDetail([tradeRow({ id: 'safe<&>' })]));
  assert.equal((await readBtArchive('bad')).detail.summary.rows[0].id, 'safe<&>');
  await db.kvSet(BT_KV, [archiveRecord('dup'), archiveRecord('dup')]);
  await assert.rejects(readBtArchives());
});


test('worker auxiliary market loader reads only the frozen profile snapshot', async () => {
  reset();
  const t0 = 1700000000000;
  const bars = [
    { timestamp: t0, open: 100, high: 101, low: 99, close: 100, volume: 1 },
    { timestamp: t0 + 60000, open: 100, high: 102, low: 100, close: 101, volume: 1 },
    { timestamp: t0 + 120000, open: 101, high: 103, low: 101, close: 102, volume: 1 }
  ];
  const newer = bars.map(b => ({ ...b, close: b.close + 50 }));
  const oldKey = 'ES@old/2020', newKey = 'ES@new/2020';
  await db.putChunk(oldKey, encode(bars));
  await db.putChunk(newKey, encode(newer));
  await db.saveProfile({ id: 'ES-1m', symbol: 'ES', first: t0, last: t0 + 120000, priceScale: 1000,
    zeroVolume: false, chunks: [{ year: 2020, key: newKey, first: t0, last: t0 + 120000, bars: 3 }], live: null });
  const snapshot = marketDataSnapshot({ id: 'ES-1m', symbol: 'ES', first: t0, last: t0 + 120000,
    priceScale: 1000, zeroVolume: false, chunks: [{ year: 2020, key: oldKey, first: t0, last: t0 + 120000, bars: 3 }], live: null });
  const load = localMarketData('ES-1m', [snapshot]);
  const rows = await load({ symbol: 'ES', spanMs: 60000, timeframe: '1', startTs: t0, endTs: t0 + 180000 });
  assert.deepEqual(rows.map(b => b.close), [100, 101, 102]);
  assert.equal(load.profilesUsed()[0].chunks[0].key, oldKey);
  await db.delChunk(oldKey);
  const broken = localMarketData('ES-1m', [snapshot]);
  await assert.rejects(broken({ symbol: 'ES', spanMs: 60000, timeframe: '1', startTs: t0, endTs: t0 + 180000 }));
});
