import test from 'node:test';
import assert from 'node:assert/strict';
import { PropFirmController, acquireExamLease } from '../app/src/propFirmController.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

function memoryStore() {
  let record = null;
  return {
    async createExam(data) { if (record?.account.exam.status === 'active') throw Error('active'); record = { ...structuredClone(data), revision: 1 }; return structuredClone(record); },
    async getActiveExam() { return record?.account.exam.status === 'active' ? structuredClone(record) : null; },
    async saveExam(data, revision) { if (record.revision !== revision) throw Error('conflict'); record = { ...structuredClone(data), revision: revision + 1 }; return structuredClone(record); },
    get current() { return record; }
  };
}
const startTs = Date.parse('2026-01-05T15:00:00Z');
const startBar = { timestamp: startTs, open: 2000, high: 2000, low: 2000, close: 2000 };

test('create, save, close and resume restore the same contract position', async () => {
  const store = memoryStore(); let leases = 0;
  const acquire = async () => { leases++; return async () => { leases--; }; };
  const first = new PropFirmController({ store, acquire });
  const sim = await first.start({ id: 'exam', startTs, startPrice: 2000, micro: true, profileId: 'XAUUSD-1m' });
  sim.setQtyMode('contracts', 3);
  sim.openMarket('long', 2000, startBar, { sl: 1900 });
  await first.close();
  assert.equal(leases, 0);
  assert.equal(store.current.account.pos.qty, 3);
  assert.equal(store.current.account.realized, -2.88);
  const second = new PropFirmController({ store, acquire });
  const resumed = await second.resume();
  assert.equal(resumed.sim.pos.qty, 3);
  assert.equal(resumed.sim.exam.cursor, startTs);
  await second.close();
});

test('save failure suspends trading and reports the error', async () => {
  const store = memoryStore();
  store.saveExam = async () => { throw Error('disk failed'); };
  let reported = null;
  const controller = new PropFirmController({ store, acquire: async () => async () => {}, onError: e => { reported = e; } });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  sim.setQtyMode('contracts', 2);
  await assert.rejects(controller.writer.flush(), /disk failed/);
  assert.equal(reported.message, 'disk failed');
  assert.equal(sim.openMarket('long', 2000, startBar, { sl: 1900 }).ok, false);
  await assert.rejects(controller.close(), /disk failed/);
});

test('terminal result is persisted before releasing the editing lease', async () => {
  const store = memoryStore(); let released = false;
  const controller = new PropFirmController({ store, acquire: async () => async () => {
    assert.equal(store.current.account.exam.status, 'failed');
    released = true;
  } });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  sim.openMarket('long', 2000, startBar, { sl: 1900 });
  sim.onBar({ timestamp: startTs + 60000, open: 2000, high: 2001, low: 1979, close: 2000 });
  await controller.writer.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.current.account.exam.status, 'failed');
  assert.equal(released, true);
});

test('a prepared bar is saved before it is acknowledged and blocks concurrent trading', async () => {
  const store = memoryStore();
  let allowSave, signalSave;
  const started = new Promise(resolve => { signalSave = resolve; });
  const gate = new Promise(resolve => { allowSave = resolve; });
  const save = store.saveExam.bind(store);
  store.saveExam = async (...args) => { signalSave(); await gate; return save(...args); };
  const controller = new PropFirmController({ store, acquire: async () => async () => {} });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  const next = { timestamp: startTs + 60000, open: 2000, high: 2001, low: 1999, close: 2000 };
  const prepared = controller.prepareBar(next);
  await started;
  assert.equal(sim.exam.cursor, startTs);
  assert.equal(sim.openMarket('long', 2000, startBar, { sl: 1900 }).ok, false);
  assert.equal(sim.resetAccount().ok, false);
  assert.equal(sim.markPrice(1000).ok, false);
  await assert.rejects(controller.prepareBar(next), /不能推进/);
  next.close = 2001; // The caller cannot alter the captured candle during the write.
  allowSave();
  const result = await prepared;
  assert.equal(result.timestamp, next.timestamp);
  assert.equal(store.current.account.exam.cursor, next.timestamp);
  assert.equal(store.current.account.exam.lastBar.close, 2000);
  assert.equal(sim.exam.cursor, next.timestamp);
  assert.equal(sim.suspended, true);
  await assert.rejects(controller.acknowledgeBar(next), /不一致/);
  assert.equal(sim.suspended, true);
  await controller.acknowledgeBar({ ...next, close: 2000 });
  assert.equal(sim.suspended, false);
  await controller.close();
});

test('a failed precommit leaves the old cursor and freezes the account', async () => {
  const store = memoryStore();
  store.saveExam = async () => { throw Error('disk failed'); };
  const controller = new PropFirmController({ store, acquire: async () => async () => {} });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  await assert.rejects(controller.prepareBar({ ...startBar, timestamp: startTs + 60000 }), /disk failed/);
  assert.equal(sim.exam.cursor, startTs);
  assert.equal(store.current.account.exam.cursor, startTs);
  assert.equal(sim.suspended, true);
  await assert.rejects(controller.close(), /disk failed/);
});

test('a committed but undisclosed bar is restored without being matched twice', async () => {
  const store = memoryStore();
  const acquire = async () => async () => {};
  const first = new PropFirmController({ store, acquire });
  const sim = await first.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  sim.openMarket('long', 2000, startBar, { sl: 1900 });
  const next = { timestamp: startTs + 60000, open: 2000, high: 2001, low: 1999, close: 2000 };
  await first.prepareBar(next);
  await first.close();
  const second = new PropFirmController({ store, acquire });
  const restored = (await second.resume()).sim;
  assert.equal(restored.exam.cursor, next.timestamp);
  assert.equal(restored.realized, -2.3);
  restored.onBar(next);
  assert.equal(restored.realized, -2.3);
  assert.equal(restored.pos.qty, 1);
  await second.close();
});

test('a terminal prepared bar retains the lease until the committed reveal is acknowledged', async () => {
  const store = memoryStore(); let released = false;
  const controller = new PropFirmController({ store, acquire: async () => async () => { released = true; } });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  sim.openMarket('long', 2000, startBar, { sl: 1900 });
  const next = { timestamp: startTs + 60000, open: 2000, high: 2001, low: 1979, close: 2000 };
  const result = await controller.prepareBar(next);
  assert.equal(result.status, 'failed');
  assert.equal(store.current.account.exam.status, 'failed');
  assert.equal(released, false);
  assert.equal(sim.suspended, true);
  await controller.acknowledgeBar(next);
  assert.equal(released, true);
  assert.equal(sim.suspended, true);
  await controller.close();
});

test('closing while a bar is being saved waits for the committed state', async () => {
  const store = memoryStore(); let allowSave, signalSave, released = false;
  const gate = new Promise(resolve => { allowSave = resolve; });
  const started = new Promise(resolve => { signalSave = resolve; });
  const save = store.saveExam.bind(store);
  store.saveExam = async (...args) => { signalSave(); await gate; return save(...args); };
  const controller = new PropFirmController({ store, acquire: async () => async () => { released = true; } });
  await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  const next = { ...startBar, timestamp: startTs + 60000 };
  const preparing = controller.prepareBar(next);
  await started;
  const closing = controller.close();
  assert.equal(released, false);
  allowSave();
  await preparing; await closing;
  assert.equal(released, true);
  assert.equal(store.current.account.exam.cursor, next.timestamp);
});

test('lease rejects concurrent editor and releases cleanly', async () => {
  let held = false;
  const locks = { async request(_name, _options, fn) {
    if (held) return fn(null);
    held = true;
    try { return await fn({ name: 'test' }); } finally { held = false; }
  } };
  const release = await acquireExamLease(locks);
  await assert.rejects(acquireExamLease(locks), /其他窗口/);
  await release();
  const again = await acquireExamLease(locks);
  await again();
});
