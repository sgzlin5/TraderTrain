import test from 'node:test';
import assert from 'node:assert/strict';
import { PropFirmController, acquireExamLease } from '../app/src/propFirmController.js';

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
  sim.openMarket('long', 2000, startBar);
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
  assert.equal(sim.openMarket('long', 2000, startBar).ok, false);
  await assert.rejects(controller.close(), /disk failed/);
});

test('terminal result is persisted before releasing the editing lease', async () => {
  const store = memoryStore(); let released = false;
  const controller = new PropFirmController({ store, acquire: async () => async () => {
    assert.equal(store.current.account.exam.status, 'failed');
    released = true;
  } });
  const sim = await controller.start({ id: 'exam', startTs, startPrice: 2000, profileId: 'XAUUSD-1m' });
  sim.openMarket('long', 2000, startBar);
  sim.onBar({ timestamp: startTs + 60000, open: 2000, high: 2001, low: 1979, close: 2000 });
  await controller.writer.flush();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(store.current.account.exam.status, 'failed');
  assert.equal(released, true);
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
