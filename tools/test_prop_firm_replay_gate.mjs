import test from 'node:test';
import assert from 'node:assert/strict';
import { PropFirmController } from '../app/src/propFirmController.js';
import { PropFirmReplayGate } from '../app/src/propFirmReplayGate.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const t = Date.parse('2026-01-05T15:00:00Z');
const first = { timestamp: t, open: 2000, high: 2000, low: 2000, close: 2000, volume: 0 };
const next = { timestamp: t + 60000, open: 2000, high: 2001, low: 1999, close: 2000, volume: 0 };

function memoryStore() {
  let record;
  return {
    async createExam(value) { record = { ...structuredClone(value), revision: 1 }; return structuredClone(record); },
    async saveExam(value, revision) { assert.equal(revision, record.revision); record = { ...structuredClone(value), revision: revision + 1 }; return structuredClone(record); },
    async getActiveExam() { return record?.account.exam.status === 'active' ? structuredClone(record) : null; },
    get current() { return record; }
  };
}

async function setup(options = {}) {
  const store = memoryStore();
  const controller = new PropFirmController({ store, acquire: async () => async () => {} });
  const sim = await controller.start({ id: 'gate', startTs: t, startPrice: 2000, profileId: 'fixture', ...options });
  return { store, controller, sim };
}

test('gate reveals only after persisted state contains the same bar', async () => {
  const { store, controller, sim } = await setup();
  sim.placeLimit('long', 1999, first, { sl: 1900 });
  let revealed = 0;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] }, peek: async () => next,
    reveal: () => { revealed++; assert.equal(store.current.account.exam.cursor, next.timestamp); return next; } });
  const result = await gate.advance(t);
  assert.equal(result.timestamp, next.timestamp);
  assert.equal(revealed, 1);
  assert.equal(sim.pos.entry, 1999);
  assert.equal(sim.realized, -2.3);
  assert.equal(sim.suspended, false);
  await controller.close();
});

test('gate never reveals when the writer rejects the commit', async () => {
  const { store, controller, sim } = await setup();
  controller.writer.save = async () => { throw Error('disk failed'); };
  let revealed = false;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] }, peek: async () => next,
    reveal: () => { revealed = true; return next; } });
  await assert.rejects(gate.advance(t), /disk failed/);
  assert.equal(revealed, false);
  assert.equal(store.current.account.exam.cursor, t);
  assert.equal(sim.suspended, true);
  await assert.rejects(controller.close(), /disk failed/);
});

test('a changed buffer after save freezes the account without revealing', async () => {
  const { store, controller, sim } = await setup(); let peeks = 0, revealed = false;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] },
    peek: async () => ++peeks === 1 ? next : { ...next, close: 2001 },
    reveal: () => { revealed = true; return next; } });
  await assert.rejects(gate.advance(t), /发生变化/);
  assert.equal(revealed, false);
  assert.equal(store.current.account.exam.cursor, next.timestamp);
  assert.equal(sim.suspended, true);
  await controller.close();
});

test('a mismatched buffer before save does not commit or disclose', async () => {
  const { store, controller, sim } = await setup(); let revealed = false;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] },
    peek: () => ({ ...next, close: 2001 }), reveal: () => { revealed = true; return next; } });
  await assert.rejects(gate.advance(t), /不一致/);
  assert.equal(store.current.account.exam.cursor, t);
  assert.equal(sim.suspended, true);
  assert.equal(revealed, false);
  await controller.close();
});

test('closing during the post-commit buffer check prevents disclosure', async () => {
  const { store, controller } = await setup();
  let releasePeek, peeks = 0, revealed = false, notify;
  const entered = new Promise(resolve => { notify = resolve; });
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] },
    peek: async () => {
      if (++peeks === 1) return next;
      notify(); await new Promise(resolve => { releasePeek = resolve; }); return next;
    }, reveal: () => { revealed = true; return next; } });
  const advancing = gate.advance(t);
  await entered;
  assert.equal(store.current.account.exam.cursor, next.timestamp);
  const closing = controller.close();
  releasePeek();
  await assert.rejects(advancing, /状态已变化/);
  await closing;
  assert.equal(revealed, false);
});

test('an absent chart buffer is rebuilt only after the bar is committed', async () => {
  const { store, controller, sim } = await setup();
  let rebuilt = false;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] },
    peek: () => null, reveal: () => { throw Error('unexpected native step'); },
    revealAfterReload: async bar => {
      assert.equal(store.current.account.exam.cursor, bar.timestamp);
      assert.equal(sim.suspended, true);
      rebuilt = true;
      return bar;
    } });
  await gate.advance(t);
  assert.equal(rebuilt, true);
  assert.equal(sim.suspended, false);
  await controller.close();
});

test('closing waits for an in-flight post-commit rebuild to stop', async () => {
  const { controller } = await setup();
  let release, notify;
  const entered = new Promise(resolve => { notify = resolve; });
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] },
    peek: () => null, reveal: () => next,
    revealAfterReload: async bar => { notify(); await new Promise(resolve => { release = resolve; }); return bar; } });
  const advancing = gate.advance(t);
  await entered;
  let closed = false;
  const closing = controller.close().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  await assert.rejects(advancing, /状态已变化/);
  await closing;
  assert.equal(closed, true);
});

test('range expiry settles and saves without disclosing the boundary bar', async () => {
  const { store, controller, sim } = await setup({ mode: 'range', endTs: next.timestamp });
  sim.openMarket('long', 2000, first, { sl: 1900 });
  let revealed = false;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [next] }, peek: async () => next,
    reveal: () => { revealed = true; return next; } });
  const result = await gate.advance(t);
  assert.equal(result.expired, true);
  assert.equal(revealed, false);
  assert.equal(store.current.account.exam.status, 'failed');
  assert.equal(store.current.account.exam.cursor, t);
  assert.equal(store.current.account.trades[0].exit, 2000);
  await controller.close();
});

test('a failed exam is committed before its terminal candle is revealed', async () => {
  const { store, controller, sim } = await setup();
  sim.openMarket('long', 2000, first, { sl: 1900 });
  const adverse = { ...next, low: 1900, close: 1950 };
  let revealed = 0;
  const gate = new PropFirmReplayGate({ controller, source: { nextBars: async () => [adverse] }, peek: () => adverse,
    reveal: () => {
      revealed++;
      assert.equal(store.current.account.exam.status, 'failed');
      assert.equal(store.current.account.exam.cursor, adverse.timestamp);
      assert.ok(controller.releaseLease);
      return adverse;
    } });
  const result = await gate.advance(t);
  assert.equal(result.status, 'failed');
  assert.equal(revealed, 1);
  assert.equal(sim.suspended, true);
  assert.equal(controller.releaseLease, null);
  await controller.close();
});
