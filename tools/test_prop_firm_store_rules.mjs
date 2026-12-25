import test from 'node:test';
import assert from 'node:assert/strict';
import { validateExamUpdate } from '../app/src/propFirmStore.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const record = (over = {}) => ({
  id: 'e1',
  revision: 1,
  account: {
    micro: false,
    trades: [],
    orders: [],
    exam: { version: 1, symbol: 'GC', status: 'active', startTs: 1000, cursor: 2000, mode: 'random', endTs: null, ...over }
  }
});

test('an exam record must name its symbol', () => {
  assert.throws(() => validateExamUpdate(record(), record({ symbol: '' }), 1), /考试记录无效/);
});

test('a symbol switch must append one switch record', () => {
  const prev = record();
  const bare = record({ cursor: 2500 });
  bare.account.exam.symbol = 'ES';
  assert.throws(() => validateExamUpdate(prev, bare, 1), /换品种必须记录切换点/);

  const withSwitch = record({ cursor: 2500, switches: [{ ts: 2400, from: 'GC', to: 'ES' }] });
  withSwitch.account.exam.symbol = 'ES';
  assert.doesNotThrow(() => validateExamUpdate(prev, withSwitch, 1));
});

test('a switch must start from the current symbol', () => {
  const prev = record();
  const wrong = record({ cursor: 2500, switches: [{ ts: 2400, from: 'NQ', to: 'ES' }] });
  wrong.account.exam.symbol = 'ES';
  assert.throws(() => validateExamUpdate(prev, wrong, 1), /换品种必须记录切换点/);
});

test('switch history cannot be edited after the fact', () => {
  const prev = record({ cursor: 2000, switches: [{ ts: 1000, from: 'GC', to: 'ES' }] });
  prev.account.exam.symbol = 'ES';
  const tampered = record({ cursor: 3000, switches: [{ ts: 1000, from: 'GC', to: 'NQ' }] });
  tampered.account.exam.symbol = 'ES';
  assert.throws(() => validateExamUpdate(prev, tampered, 1), /不能改写/);
});

test('a normal forward update still passes', () => {
  const prev = record();
  const next = record({ cursor: 3000 });
  assert.doesNotThrow(() => validateExamUpdate(prev, next, 1));
});

test('risk rules cannot change during an active exam, including legacy exams', () => {
  assert.throws(() => validateExamUpdate(record(), record({ cursor: 3000, riskPolicy: 'stop-first-v2' }), 1), /不能回退或修改/);
  assert.throws(() => validateExamUpdate(record({ riskPolicy: 'stop-first-v2' }), record({ cursor: 3000 }), 1), /不能回退或修改/);
  assert.doesNotThrow(() => validateExamUpdate(record({ riskPolicy: 'stop-first-v2' }), record({ cursor: 3000, riskPolicy: 'stop-first-v2' }), 1));
});

test('a stale revision is rejected before anything else', () => {
  const prev = record();
  assert.throws(() => validateExamUpdate(prev, record({ cursor: 3000 }), 2), /其他窗口更新/);
});
