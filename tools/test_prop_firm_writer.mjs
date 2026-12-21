import test from 'node:test';
import assert from 'node:assert/strict';
import { PropFirmWriter } from '../app/src/propFirmWriter.js';

test('writer captures snapshots and serializes revisions even during slow saves', async () => {
  const calls = [];
  const writer = new PropFirmWriter({ id: 'a', revision: 1 }, { save: async (record, revision) => {
    calls.push([record.account.cursor, revision]);
    await new Promise(resolve => setTimeout(resolve, 2));
    return { ...record, revision: revision + 1 };
  } });
  const account = { cursor: 1 };
  const one = writer.enqueue(account);
  account.cursor = 2;
  const two = writer.enqueue(account);
  account.cursor = 3;
  await Promise.all([one, two]);
  assert.deepEqual(calls, [[1, 1], [2, 2]]);
  assert.equal((await writer.flush()).revision, 3);
});

test('a failed write stops subsequent writes and is reported on flush', async () => {
  let calls = 0, errors = 0;
  const failure = new Error('conflict');
  const writer = new PropFirmWriter({ id: 'a', revision: 1 }, { save: async () => { calls++; throw failure; }, onError: () => { errors++; } });
  const first = writer.enqueue({ cursor: 1 });
  const second = writer.enqueue({ cursor: 2 });
  await assert.rejects(first, /conflict/);
  await assert.rejects(second, /conflict/);
  await assert.rejects(writer.flush(), /conflict/);
  assert.equal(calls, 1);
  assert.equal(errors, 1);
});

test('checkpoint writer updates active orders without copying completed history', async () => {
  const completed = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, done: true }));
  const pending = { id: 5001, done: false, triggered: false, price: 100 };
  const orders = [...completed, pending];
  const writer = new PropFirmWriter({ id: 'a', revision: 1, profileId: 'p', account: { orders, trades: [] } }, {
    save: async () => { throw Error('unexpected full save'); },
    saveCheckpoint: async (_meta, _checkpoint, revision) => ({ revision: revision + 1, schema: 3 })
  });
  const before = writer.record.account.orders;
  const trade = { pnl: 12, closeTs: 60000 };
  const updated = { ...pending, triggered: true };
  await writer.enqueueCheckpoint({
    account: { ...writer.record.account, orders: [updated], trades: [trade], cursor: 2 }, orderIndices: [0]
  });
  assert.equal(writer.record.account.orders, before, 'completed order array must not be copied');
  assert.equal(before.length, 5001);
  assert.equal(before[5000].triggered, true);
  assert.deepEqual(writer.record.account.trades, [trade]);
  assert.equal(writer.record.revision, 2);
});

test('failed checkpoint save leaves the writer order history untouched', async () => {
  const pending = { id: 1, done: false, triggered: false };
  const writer = new PropFirmWriter({ id: 'a', revision: 1, account: { orders: [pending], trades: [] } }, {
    save: async () => { throw Error('unexpected full save'); },
    saveCheckpoint: async () => { throw Error('disk failed'); }
  });
  const before = writer.record.account.orders;
  const updated = { ...pending, triggered: true };
  await assert.rejects(writer.enqueueCheckpoint({
    account: { ...writer.record.account, orders: [updated], trades: [], cursor: 2 }, orderIndices: [0]
  }), /disk failed/);
  assert.equal(writer.record.account.orders, before);
  assert.equal(before[0].triggered, false);
});
