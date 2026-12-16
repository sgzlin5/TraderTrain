import { createExam, saveExam, getActiveExam, listExams } from '../app/src/propFirmStore.js';
import { PropFirmTrade } from '../app/src/propFirmTrade.js';
import { PropFirmController } from '../app/src/propFirmController.js';

const assert = (value, message) => { if (!value) throw Error(message); };
export async function run() {
  const startTs = Date.parse('2026-01-05T15:00:00Z');
  const record = id => ({ id, account: new PropFirmTrade({ startTs, startPrice: 2000 }).accountSnapshot() });
  const created = await Promise.allSettled([createExam(record('a')), createExam(record('b'))]);
  assert(created.filter(x => x.status === 'fulfilled').length === 1, 'concurrent creates must have one winner');
  const winner = created.find(x => x.status === 'fulfilled').value;
  assert(created.find(x => x.status === 'rejected').reason.code === 'ACTIVE', 'second create must report active exam');
  const readWinner = await getActiveExam();
  assert(readWinner.id === winner.id && readWinner.schema === 2 && readWinner.revision === winner.revision,
    'reading a newly created exam must not migrate it or change its revision');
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
  return 'PASS: atomic creation, conflict, rewind guard, completion, history, lease, precommit and resume';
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
