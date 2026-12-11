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
  assert((await getActiveExam()).id === winner.id, 'active exam must be readable');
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
  sim.openMarket('long', 2000, { timestamp: startTs });
  await controller.close();
  const resumed = await secondController.resume();
  assert(resumed.sim.pos?.qty === 2 && resumed.sim.realized === -4.6, 'position and fees must survive controller restart');
  await secondController.close();
  return 'PASS: atomic creation, conflict, rewind guard, completion, history, lease and resume';
}
