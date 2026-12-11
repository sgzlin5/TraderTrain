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
