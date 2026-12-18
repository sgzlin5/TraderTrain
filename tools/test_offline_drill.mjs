// 离线全流程演练：同一页面里跑完「回放 → 括号单 → 平仓报告 → Journal 对账 → 旧记录迁移」。
// 由 tools/test_prop_firm_store_browser.py --drill 在隔离 Chrome + 本地 IndexedDB 上驱动（无任何网络取数）。
// 数据形状与 test_prop_firm_app_browser.setup() 一致（两年分片、零成交量），确保应用能正常启动。
if (typeof window === 'undefined') process.exit(0);

import { encode } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet } from '../app/src/db.js';

const M = 60000;
export const start = Date.parse('2026-02-02T14:30:00Z');

const assert = (ok, text) => { if (!ok) throw Error(text); };
const waitFor = async (fn, label) => {
  for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 50)); }
  throw Error(`timeout: ${label}`);
};

/** 前 300 根横盘，之后正弦波动：入场后 12 根内必触 SL 或 TP */
export const genBars = (origin = start) => Array.from({ length: 1500 }, (_, i) => {
  const swing = i < 300 ? 0 : Math.sin((i - 300) / 6) * 1.6;
  const p = 2000 + swing;
  return { timestamp: origin + i * M, open: p, high: p + 0.5, low: p - 0.5, close: p + (i % 2 ? 0.1 : -0.1), volume: 0 };
});

export async function setup() {
  const bars = genBars();
  const buffer = encode(bars);
  const chunk = { year: 2026, key: 'drill/2026', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  const laterStart = Date.parse('2027-01-05T15:00:00Z');
  const laterBars = genBars(laterStart);
  const laterBuffer = encode(laterBars);
  const later = { year: 2027, key: 'drill/2027', bars: laterBars.length, first: laterBars[0].timestamp, last: laterBars.at(-1).timestamp };
  await putChunk(chunk.key, buffer);
  await putChunk(later.key, laterBuffer);
  await saveProfile({ id: 'GC-1m', symbol: 'GC', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: bars.length + laterBars.length,
    bytes: buffer.byteLength + laterBuffer.byteLength, first: chunk.first, last: later.last, chunks: [chunk, later] });
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
  return 'drill fixture ready';
}

export async function run() {
  try { return await drill(); }
  catch (error) { throw new Error(`${window.__DRILL_STAGE}: ${error?.message || error}`); }
}

async function drill() {
  const stage = name => { window.__DRILL_STAGE = name; };
  stage('boot');
  await waitFor(() => window.__UI_READY__, 'boot');
  const app = window.__APP__;
  assert(app.profile?.symbol === 'GC', `drill profile not loaded: ${app.profile?.symbol}`);

  const bars = genBars();
  const anchor = 300;                       // 波动起点，前面都是横盘
  const cursor = bars[anchor].timestamp;
  stage('setStart');
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'cursor');

  // 1) 括号单：限价买入 + SL/TP，几根内走完
  stage('bracket');
  const current = app.app.lastBar();
  const entry = current.close;
  const res = app.trade.placeBracket('long', 'limit', current, { price: entry, sl: entry - 1, tp: entry + 1, qty: 1 });
  assert(res?.ok !== false, `bracket order rejected: ${JSON.stringify(res)}`);
  await app.replay.step(12);
  const closed = app.trade.trades.at(-1);
  assert(closed, 'bracket order never closed');
  assert(['SL', 'TP'].includes(closed.why), `unexpected close reason: ${closed.why}`);
  assert(closed.risk > 0 && closed.rMultiple != null, 'close record lost its initial risk');

  // 2) 报告 + Journal 复算一致
  stage('report');
  const { reportSummary, equityPoints, journalReconcile, journalReportSpec } = await import('/app/src/report.js');
  const initial = app.trade.equity;
  const summary = reportSummary(app.trade.trades, initial);
  const pts = equityPoints(app.trade.trades, initial);
  assert(summary.count === app.trade.trades.length, 'summary trade count differs');
  assert(pts.length === app.trade.trades.length + 1, 'equity curve missing a point');
  const rec = journalReconcile(app.trade.trades, { ...journalReportSpec(app.trade, app.profile), initialBalance: initial });
  assert(rec.ok === true, `journal reconciliation failed: ${JSON.stringify(rec)}`);

  // 3) 旧考试记录迁移 + 备份 + 回退
  stage('migration');
  const db = await import('/app/src/db.js');
  const store = await import('/app/src/propFirmStore.js');
  await db.kvSet('pf:exam:drill-legacy', {
    id: 'drill-legacy', revision: 3,
    account: { micro: false, balance: 50000, trades: [], orders: [],
      exam: { version: 1, symbol: 'GC', status: 'active', startTs: start, cursor: start + M, mode: 'current', endTs: null } }
  });
  const migrated = await store.getExam('drill-legacy');
  assert(migrated?.schema === 2 && migrated.migratedFrom === 1, 'legacy exam was not migrated');
  assert((await db.kvGet('pf:backup:drill-legacy'))?.revision === 3, 'migration backup missing');
  const restored = await store.restoreExamBackup('drill-legacy');
  assert((restored?.schema ?? 1) === 1 && restored.revision === 5, 'backup restore did not roll back');
  await db.kvSet('pf:exam:drill-legacy', null);
  await db.kvSet('pf:backup:drill-legacy', null);

  stage('done');
  return { trades: summary.count, net: summary.net, journal: rec.journalNet, closeWhy: closed.why,
    equityPoints: pts.length, migratedFrom: migrated.migratedFrom, restoredRevision: restored.revision };
}
