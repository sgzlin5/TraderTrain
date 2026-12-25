// 旧考试记录的版本化迁移：只补归一字段，不改写历史内容；不认识的新版本一律拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateRecord, needsMigration, EXAM_SCHEMA } from '../app/src/propFirmStore.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const legacy = () => ({
  id: 'e-legacy',
  revision: 7,
  account: {
    micro: false,
    balance: 50123.45,
    trades: [{ side: 'long', entry: 100, exit: 103, qty: 1, pnl: 300, openTs: 1000, closeTs: 2000, rMultiple: 1.5 }],
    orders: [],
    exam: { version: 1, symbol: 'GC', status: 'passed', startTs: 1000, cursor: 5000, mode: 'random', endTs: null }
  }
});

test('v1 record gains the current schema and the normalized fields', () => {
  const before = legacy();
  const after = migrateRecord(before);
  assert.equal(after.schema, 3);
  assert.equal(EXAM_SCHEMA, 3);
  assert.deepEqual(after.account.exam.switches, []);
  assert.equal(after.account.exam.riskPolicy, 'stop-first-v1');
  assert.equal(needsMigration(before), true);
  assert.equal(needsMigration(after), false);
});

test('history is preserved byte-for-byte and the input is not mutated', () => {
  const before = legacy();
  const snapshot = JSON.stringify(before);
  const after = migrateRecord(before);
  assert.equal(JSON.stringify(before), snapshot, '入参不能被改写');
  assert.deepEqual(after.account.trades, before.account.trades);
  assert.deepEqual(after.account.orders, before.account.orders);
  assert.equal(after.account.balance, before.account.balance);
  assert.equal(after.account.exam.cursor, before.account.exam.cursor);
  assert.equal(after.account.exam.status, 'passed');
});

test('existing switches list survives the upgrade', () => {
  const rec = legacy();
  rec.account.exam.switches = [{ ts: 3000, from: 'ES', to: 'GC' }];
  const after = migrateRecord(rec);
  assert.deepEqual(after.account.exam.switches, [{ ts: 3000, from: 'ES', to: 'GC' }]);
});

test('a newer schema is refused instead of being rewritten', () => {
  const rec = { ...legacy(), schema: 4 };
  assert.throws(() => migrateRecord(rec), /不认识的考试记录版本/);
});

test('a broken record fails loudly rather than migrating half-way', () => {
  const rec = legacy();
  delete rec.account.exam;
  assert.throws(() => migrateRecord(rec), /缺少 exam/);
});
