import { createExam, saveExam, saveExamCheckpoint, getExam, getActiveExam, getActiveExamSummary, getExamSummary, listExamSummaries, listExams, restoreExamBackup } from '../app/src/propFirmStore.js';
import { PropFirmTrade } from '../app/src/propFirmTrade.js';
import { PropFirmController } from '../app/src/propFirmController.js';
import { kvGet, kvSet } from '../app/src/db.js';

const assert = (value, message) => { if (!value) throw Error(message); };
export async function run() {
  const startTs = Date.parse('2026-01-05T15:00:00Z');
  const record = id => ({ id, account: new PropFirmTrade({ startTs, startPrice: 2000 }).accountSnapshot() });
  const created = await Promise.allSettled([createExam(record('a')), createExam(record('b'))]);
  assert(created.filter(x => x.status === 'fulfilled').length === 1, 'concurrent creates must have one winner');
  const winner = created.find(x => x.status === 'fulfilled').value;
  assert(created.find(x => x.status === 'rejected').reason.code === 'ACTIVE', 'second create must report active exam');
  const readWinner = await getActiveExam();
  assert(readWinner.id === winner.id && readWinner.schema === 3 && readWinner.revision === winner.revision,
    'reading a newly created exam must not migrate it or change its revision');
  const activeSummary = await getActiveExamSummary();
  assert(activeSummary?.id === winner.id && activeSummary.summary === true && activeSummary.tradeCount === 0 &&
    activeSummary.account.trades.length === 0 && activeSummary.account.orders.length === 0, 'active summary is not header-only');
  const winnerSummary = await getExamSummary(winner.id);
  assert(winnerSummary?.summary === true && winnerSummary.tradeCount === 0, 'exam summary missing');
  const resumedFromSummary = new PropFirmController();
  const preloaded = await getActiveExam();
  const reused = await resumedFromSummary.resume(preloaded);
  assert(reused.record.id === winner.id && reused.record.revision === winner.revision, 'preloaded active record was not reused');
  await resumedFromSummary.close();
  const first = structuredClone(winner), second = structuredClone(winner);
  first.account.exam.cursor += 60000;
  second.account.exam.cursor += 120000;
  const writes = await Promise.allSettled([saveExam(first, 1), saveExam(second, 1)]);
  assert(writes.filter(x => x.status === 'fulfilled').length === 1, 'stale concurrent write must fail');
  assert(writes.find(x => x.status === 'rejected').reason.code === 'CONFLICT', 'stale write must report conflict');
  const latest = writes.find(x => x.status === 'fulfilled').value;
  const backwards = structuredClone(latest); backwards.account.exam.cursor = startTs;
  try { await saveExam(backwards, latest.revision); throw Error('backwards write accepted'); }
  catch (e) { assert(e.code === 'INVALID_TRANSITION', 'backwards write must be rejected'); }
  const finished = structuredClone(latest); finished.account.exam.status = 'failed';
  await saveExam(finished, latest.revision);
  assert(await getActiveExam() === null, 'terminal status must release active slot atomically');
  await createExam(record('c'));
  assert((await listExams()).length === 2, 'history must retain both exams');
  const controller = new PropFirmController();
  const { sim } = await controller.resume();
  const secondController = new PropFirmController();
  try { await secondController.resume(); throw Error('second controller acquired lease'); }
  catch (e) { assert(/其他窗口/.test(e.message), 'second controller must not edit concurrently'); }
  sim.setQtyMode('contracts', 2);
  sim.openMarket('long', 2000, { timestamp: startTs }, { sl: 1900 });
  await controller.close();
  const resumed = await secondController.resume();
  assert(resumed.sim.pos?.qty === 2 && resumed.sim.realized === -4.6, 'position and fees must survive controller restart');
  const next = { timestamp: startTs + 60000, open: 2000, high: 2001, low: 1999, close: 2000 };
  await secondController.prepareBar(next);
  assert((await getActiveExam()).account.exam.cursor === next.timestamp, 'precommit must persist the next cursor before reveal');
  assert(resumed.sim.suspended, 'account must remain frozen until the committed candle is acknowledged');
  await secondController.close();
  const thirdController = new PropFirmController();
  const restored = await thirdController.resume();
  assert(restored.sim.exam.cursor === next.timestamp && restored.sim.realized === -4.6, 'committed undisclosed bar must survive reopen without duplicate fees');
  await thirdController.close();
  const current = await getActiveExam();
  current.account.exam.status = 'failed';
  await saveExam(current, current.revision);
  const detail = await checkIncrementalLedger(startTs);
  const report = await checkLargeReport();
  return `PASS: atomic creation, conflict, rewind guard, completion, history, lease, precommit and resume; ${detail}; ${report}`;
}

async function checkIncrementalLedger(startTs) {
  const id = 'incremental';
  const sim = new PropFirmTrade({ startTs, startPrice: 2000 });
  const start = { timestamp: startTs, open: 2000, high: 2000, low: 2000, close: 2000 };
  const first = sim.placeLimit('long', 1999, start, { sl: 1990, tp: 2005, qty: 1 });
  const second = sim.placeLimit('long', 1980, start, { sl: 1975, qty: 1 });
  assert(first.id && second.id, 'fixture pending orders');
  const account = sim.accountSnapshot();
  const historical = Array.from({ length: 1000 }, (_, i) => ({ id: i + 100, done: true, side: 'long', price: 2000, qty: 1 }));
  account.orders = [...historical.slice(0, 500), account.orders[0], ...historical.slice(500), account.orders[1]];
  account.seq = 1100;
  account.trades = Array.from({ length: 1000 }, (_, i) => ({ pnl: 0, openTs: startTs - (1001 - i) * 60000, closeTs: startTs - (1000 - i) * 60000 }));
  // Seed a schema-2 account and verify its migration retains its full backup.
  const original = { id, schema: 2, revision: 7, account };
  await kvSet(`pf:exam:${id}`, original);
  await kvSet('pf:active', id);
  const changes = [];
  const controller = new PropFirmController({ onChange: (_, meta) => changes.push(meta?.tradeChanged) });
  const { sim: active } = await controller.resume();
  assert((await kvGet(`pf:backup-v2:${id}`)).revision === 7, 'schema-2 backup missing');
  const base = JSON.stringify(await kvGet(`pf:ledger:${id}`));
  let cursor = startTs;
  const prepare = async (open, high, low, close) => {
    cursor += 60000;
    const bar = { timestamp: cursor, open, high, low, close };
    await controller.prepareBar(bar);
    await controller.acknowledgeBar(bar);
  };
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) await prepare(2000, 2001, 2000, 2000);
  const quietMs = (performance.now() - t0) / 20;
  assert(changes.length === 20 && changes.every(value => value === false), 'quiet bars requested structural UI rebuilds');
  const header = await kvGet(`pf:exam:${id}`);
  assert(header.ledger.deltaCount === 0 && header.account.orders.length === 2 && !header.account.trades.length, 'quiet bars wrote full history');
  assert(JSON.stringify(await kvGet(`pf:ledger:${id}`)) === base, 'quiet bar changed historical ledger');
  await prepare(2000, 2001, 1998, 2000);
  assert(active.pos?.entry === 1999 && active.pendingOrders().length === 1, 'checkpoint did not fill only first order');
  await prepare(2000, 2006, 2000, 2005);
  assert(!active.pos && active.trades.length === 1001, 'checkpoint did not append closed trade');
  assert(changes.slice(-2).every(value => value === true), 'fill or close did not notify structural UI change');
  const persisted = await getExam(id);
  assert(persisted.account.orders.length === 1002 && persisted.account.orders[500].id === first.id && persisted.account.orders[500].done &&
    persisted.account.orders[1001].id === second.id && !persisted.account.orders[1001].done, 'merged ledger lost order sequence');
  assert(JSON.stringify(persisted.account.trades) === JSON.stringify(active.trades), 'persisted trades differ from simulator');
  assert(JSON.stringify(await kvGet(`pf:ledger:${id}`)) === base, 'new events rewrote historical base');
  await controller.close();
  const reloaded = new PropFirmController();
  const { sim: resumed } = await reloaded.resume();
  assert(resumed.trades.length === 1001 && resumed.pendingOrders()[0].id === second.id, 'incremental ledger reload lost events');
  const hot = resumed.checkpointSnapshot();
  await reloaded.close();
  let revision = persisted.revision;
  // Exercise compaction across the delta limit with one new trade per checkpoint.
  for (let i = 0; i < 130; i++) {
    hot.exam.cursor += 60000;
    hot.trades = [{ pnl: i, closeTs: hot.exam.cursor }];
    revision = (await saveExamCheckpoint({ id }, { account: hot, orderIndices: [0] }, revision)).revision;
  }
  const compactSummary = await getExamSummary(id);
  assert(compactSummary.summary === true && compactSummary.tradeCount === 1131 && compactSummary.account.trades.length === 0,
    'header summary did not track compacted trade count');
  const summaries = await listExamSummaries();
  assert(summaries.length >= 2 && summaries.every(item => item.summary && Number.isInteger(item.tradeCount) && !item.account.trades.length),
    'exam list summaries were not header-only');
  const compact = await getExam(id);
  assert(compact.account.trades.length === 1131 && compact.account.trades.at(-1).pnl === 129, 'compaction lost or duplicated events');
  assert((await kvGet(`pf:exam:${id}`)).ledger.deltaCount < 128, 'historical deltas did not compact');
  try { await saveExamCheckpoint({ id }, { account: hot, orderIndices: [0] }, revision - 1); throw Error('stale checkpoint accepted'); }
  catch (e) { assert(e.code === 'CONFLICT', 'stale checkpoint must be rejected'); }
  const restored = await restoreExamBackup(id);
  assert(restored.schema === 2 && restored.account.trades.length === 1000, 'schema-2 rollback did not restore original ledger');
  assert(!(await kvGet(`pf:ledger:${id}`)), 'rollback left obsolete ledger');
  return `incremental ledger, ordering, reload, compaction and migration (${quietMs.toFixed(2)} ms/min incl. IndexedDB)`;
}

async function checkLargeReport() {
  const { renderSessionReport, cancelReport } = await import('../app/src/reportUi.js');
  const fixture = document.createElement('section');
  fixture.innerHTML = '<div id="reportStats"></div><canvas id="reportEquity"></canvas><div id="reportHint"></div><div id="reportCal"></div><span id="reportCount"></span><div id="reportTrades"></div>';
  document.body.append(fixture);
  const $ = id => fixture.querySelector(`#${id}`);
  const startTs = Date.parse('2020-01-01T14:00:00Z');
  const trades = Array.from({ length: 10000 }, (_, i) => ({ side: 'long', qty: 1, entry: 100, exit: 101 + i % 10,
    openTs: startTs + i * 3600000, closeTs: startTs + i * 3600000 + 60000, pnl: 1 + i % 10, rMultiple: 1 }));
  const input = { trades, initial: 100000, journal: { symbol: 'ES', pointValue: 1, feePerSide: 0 } };
  const start = performance.now();
  renderSessionReport($, input);
  const firstMs = performance.now() - start;
  assert($('reportStats').textContent.includes('正在计算'), 'large report did not return before computation');
  assert($('reportTrades').querySelectorAll('tbody tr').length === 100, 'large report must render only one page');
  const tradeControls = $('reportTrades').previousElementSibling;
  tradeControls.querySelector('button:last-child').click();
  assert(tradeControls.textContent.includes('2 / 100'), 'pagination did not advance');
  const sort = tradeControls.querySelector('select');
  sort.value = 'pnl'; sort.dispatchEvent(new Event('change'));
  assert(tradeControls.textContent.includes('1 / 100') && $('reportTrades').querySelector('tbody tr [data-col="pnl"]').textContent === '$10.00', 'sorting did not include all pages');
  const end = performance.now() + 15000;
  while ($('reportStats').textContent.includes('正在计算') && performance.now() < end) await new Promise(resolve => setTimeout(resolve, 15));
  assert($('reportStats').textContent.includes('一致') && $('reportStats').textContent.includes('$55,000.00'), `worker report differs from ledger: ${$('reportStats').textContent}`);
  assert($('reportCal').children.length === 90, 'large calendar must render one page');
  const existingTable = $('reportTrades').firstElementChild;
  const cachedStart = performance.now();
  renderSessionReport($, input);
  const cachedMs = performance.now() - cachedStart;
  assert($('reportTrades').firstElementChild === existingTable, 'unchanged report rebuilt table');
  trades[0].pnl = 1000;
  renderSessionReport($, input);
  assert($('reportStats').textContent.includes('正在计算'), 'same-length trade edit failed to invalidate cached metrics');
  renderSessionReport($, { ...input, trades: [] });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert($('reportCount').textContent === '' && !$('reportStats').textContent.includes('$55,000.00'), 'stale worker report overwrote new session');
  cancelReport($);
  fixture.remove();
  return `10k-trade worker report, paging, sort, cache and stale result (${firstMs.toFixed(2)} ms initial, ${cachedMs.toFixed(2)} ms cached)`;
}

export async function setupPrecommitReload() {
  const startTs = Date.parse('2026-01-05T15:00:00Z');
  const controller = new PropFirmController();
  const sim = await controller.start({ id: 'precommit-reload', startTs, startPrice: 2000, profileId: 'fixture' });
  const start = { timestamp: startTs, open: 2000, high: 2000, low: 2000, close: 2000 };
  const placed = sim.placeLimit('long', 1999, start, { sl: 1900 });
  assert(placed.id, 'limit order was not placed');
  const next = { timestamp: startTs + 60000, open: 2000, high: 2000, low: 1998, close: 1998 };
  await controller.prepareBar(next);
  assert(sim.suspended && sim.pos?.entry === 1999, 'prepared account must stay frozen with the filled position');
  const record = await getActiveExam();
  assert(record.account.exam.cursor === next.timestamp && record.account.realized === -2.3, 'prepared fill and cursor must already be stored');
  window.__precommitController = controller; // Reload terminates this lease without calling close().
  return 'PASS: next bar committed before simulated reveal';
}

export async function afterPrecommitReload() {
  const startTs = Date.parse('2026-01-05T15:00:00Z');
  const controller = new PropFirmController();
  const { sim } = await controller.resume();
  const next = { timestamp: startTs + 60000, open: 2000, high: 2000, low: 1998, close: 1998 };
  assert(sim.exam.cursor === next.timestamp && sim.pos?.entry === 1999, 'reload did not restore committed candle and fill');
  assert(sim.realized === -2.3, 'reload changed the entry fee');
  sim.onBar(next);
  assert(sim.realized === -2.3 && sim.trades.length === 0 && sim.pos?.entry === 1999, 'already committed candle was matched twice');
  await controller.close();
  return 'PASS: browser reload restores committed candle without duplicate fill';
}
