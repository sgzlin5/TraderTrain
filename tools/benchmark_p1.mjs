// node --expose-gc tools/benchmark_p1.mjs .cache/p0-baseline-80042e0
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder } from '../app/src/record.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const baseline = resolve(process.argv[2] || '.cache/p0-baseline-80042e0');
const load = (checkout, file) => import(pathToFileURL(resolve(checkout, 'app/src', file)).href);
const round = n => Number(n.toFixed(2));
const decoder = createDecoder(readFileSync(resolve(root, 'data/bin/NQ-1m/NQ-1m-2012.bin')));
const bars = decoder.slice(decoder.total - 22000, 20000);

function history(count, minutes = 2) {
  return Array.from({ length: count }, (_, i) => ({ side: 'long', entry: 3000, exit: 3000, qty: 1, pnl: 0,
    openTs: 1 + i * minutes * 60000, closeTs: 60001 + i * minutes * 60000, risk: 100, rMultiple: 0, why: 'manual',
    entryOrder: { kind: 'limit', price: 3000, ts: 1 + i * minutes * 60000 },
    stopHistory: [{ ts: 1 + i * minutes * 60000, price: 2995 }] }));
}

async function pfProbe(checkout, count, incremental) {
  const { PropFirmTrade } = await load(checkout, 'propFirmTrade.js');
  const { PropFirmController } = await load(checkout, 'propFirmController.js');
  const { validateExamUpdate } = await load(checkout, 'propFirmStore.js');
  const sim = new PropFirmTrade({ symbol: 'NQ', startTs: bars[0].timestamp, startPrice: bars[0].close });
  sim.trades = history(count);
  sim.orders = Array.from({ length: count }, (_, i) => ({ id: i + 1, done: true, price: 3000, qty: 1,
    kind: 'limit', side: 'long', sl: 2995, tp: 3010 }));
  const account = sim.accountSnapshot();
  let stored = { id: 'benchmark', profileId: 'NQ-1m', revision: 1, account };
  const store = {
    getActiveExam: async () => structuredClone(stored),
    saveExam: async (record, revision) => {
      const next = structuredClone(record);
      validateExamUpdate(stored, next, revision);
      stored = { ...next, revision: revision + 1 };
      return stored;
    }
  };
  if (incremental) {
    const { mergeCheckpoint } = await load(checkout, 'propFirmCheckpoint.js');
    let pending = [];
    store.saveExamCheckpoint = async (meta, checkpoint, revision) => {
      const copy = structuredClone(checkpoint);
      validateExamUpdate(stored, { id: meta.id, account: copy.account }, revision);
      const merged = mergeCheckpoint(stored.account, copy, pending);
      pending = merged.pendingIndices;
      stored = { ...stored, account: merged.account, revision: revision + 1 };
      return { revision: stored.revision, schema: 3 };
    };
  }
  const controller = new PropFirmController({ store, acquire: async () => async () => {} });
  const { sim: active } = await controller.resume();
  await controller.prepareBar(bars[1]); await controller.acknowledgeBar(bars[1]);
  globalThis.gc?.();
  const start = performance.now();
  for (let i = 2; i < 122; i++) {
    await controller.prepareBar(bars[i]); await controller.acknowledgeBar(bars[i]);
  }
  const msPerBar = (performance.now() - start) / 120;
  const result = active.accountSnapshot();
  assert.deepEqual(result, stored.account);
  await controller.close();
  return { msPerBar: round(msPerBar), result };
}

async function ordersProbe(checkout, count) {
  const { TradeSim } = await load(checkout, 'trade.js');
  const sim = new TradeSim();
  sim.orders = Array.from({ length: count }, (_, i) => ({ id: i + 1, done: true }));
  sim.onBar(bars[0]);
  globalThis.gc?.();
  const start = performance.now();
  for (const bar of bars) sim.onBar(bar);
  return round(performance.now() - start);
}

async function reportProbe(checkout, count, incremental) {
  const report = await load(checkout, 'report.js');
  const trades = history(count);
  const initial = 50000, journal = { symbol: 'NQ', pointValue: 20, feePerSide: 0 };
  globalThis.gc?.();
  const start = performance.now();
  const result = incremental ? report.computeReportData(trades, initial, journal) : {
    summary: report.reportSummary(trades, initial), points: report.equityPoints(trades, initial),
    days: report.calendarByDay(trades), reconciliation: report.journalReconcile(trades, { ...journal, initialBalance: initial }), journalError: null
  };
  return { ms: round(performance.now() - start), result };
}

const pf = [], orders = [], reports = [];
for (const count of [0, 100, 1000, 5000]) {
  const before = await pfProbe(baseline, count, false), after = await pfProbe(root, count, true);
  assert.deepEqual(after.result, before.result);
  pf.push({ count, baselineMsPerBar: before.msPerBar, optimizedMsPerBar: after.msPerBar });
}
for (const count of [0, 1000, 10000]) orders.push({ count, baselineMs: await ordersProbe(baseline, count), optimizedMs: await ordersProbe(root, count) });
for (const count of [200, 2000, 10000]) {
  const before = await reportProbe(baseline, count, false), after = await reportProbe(root, count, true);
  assert.deepEqual(after.result, before.result);
  reports.push({ count, baselineMs: before.ms, optimizedMs: after.ms });
}
console.log(JSON.stringify({ pf, orders, reports }, null, 2));
