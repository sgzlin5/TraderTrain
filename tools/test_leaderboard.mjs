import test from 'node:test';
import assert from 'node:assert/strict';
import { submitDailyScore, fetchLeaderboard } from '../app/src/leaderboard.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

test('submitDailyScore posts score payload and parses response', async () => {
  let seen = null;
  const fetchImpl = async (url, opts) => {
    seen = { url, opts, body: JSON.parse(opts.body) };
    return { ok: true, status: 200, json: async () => ({ ok: true, duplicate: false, score: { r: 2 } }) };
  };
  const out = await submitDailyScore({
    issueDay: '2026-12-16', questionVersion: 1, symbol: 'ES', tradeDay: '2015-05-01',
    attemptId: 'attempt', trades: [{ side: 'long', entry: 100, exit: 104.07, qty: 1, initialStop: 98, pnl: 200,
      entryOrder: { kind: 'market' }, stopHistory: [{ ts: 1000, price: 97 }] }],
  }, { fetchImpl });
  assert.equal(seen.url, '/api/scores');
  assert.equal(seen.opts.method, 'POST');
  assert.deepEqual(seen.body, {
    issueDay: '2026-12-16', questionVersion: 1, symbol: 'ES', tradeDay: '2015-05-01',
    attemptId: 'attempt', trades: [{ side: 'long', entry: 100, exit: 104.07, qty: 1, initialStop: 98,
      entryOrder: { kind: 'market' }, stopHistory: [{ ts: 1000, price: 97 }] }],
  });
  assert.equal(out.ok, true);
});

test('submitDailyScore surfaces server and network errors', async () => {
  const badServer = async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: 'issue_day_mismatch', message: '只能提交当天' }) });
  await assert.rejects(() => submitDailyScore({ issueDay: 'x' }, { fetchImpl: badServer }), /只能提交当天/);
  const offline = async () => { throw new Error('network'); };
  await assert.rejects(() => submitDailyScore({ issueDay: 'x' }, { fetchImpl: offline }), /未上榜/);
});

test('fetchLeaderboard builds scope/day query', async () => {
  let seen = '';
  const fetchImpl = async url => {
    seen = url;
    return { ok: true, status: 200, json: async () => ({ ok: true, scope: 'week', entries: [] }) };
  };
  const out = await fetchLeaderboard('week', '2026-12-16', { fetchImpl });
  assert.equal(seen, '/api/leaderboard?scope=week&day=2026-12-16');
  assert.equal(out.scope, 'week');
});
