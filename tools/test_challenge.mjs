import test from 'node:test';
import assert from 'node:assert/strict';
import { pfEasternTime } from '../app/src/propFirm.js';
import { seedFrom, rngFrom, makeChallenge, validateChallengeTrades, scoreChallenge } from '../app/src/challenge.js';

const first = Date.parse('2026-01-02T00:00:00Z');
const last = Date.parse('2026-03-31T23:59:00Z');
const profile = { id: 'GC-1m', symbol: 'GC', first, last };
const source = { async nextBars(after, n = 1) { return [{ timestamp: Math.floor(after / 60000) * 60000 + 60000 }]; } };

test('seed and rng are stable for the same input', () => {
  assert.equal(seedFrom('2026-06-01|GC|GC-1m'), seedFrom('2026-06-01|GC|GC-1m'));
  assert.notEqual(seedFrom('2026-06-01|GC'), seedFrom('2026-06-02|GC'));
  const a = rngFrom(42), b = rngFrom(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const seq = Array.from({ length: 5 }, rngFrom(7));
  assert.ok(seq.every(v => v >= 0 && v < 1));
});

test('same day + symbol always yields the same challenge', async () => {
  const a = await makeChallenge({ profile, source, day: '2026-06-01', symbol: 'GC' });
  const b = await makeChallenge({ profile, source, day: '2026-06-01', symbol: 'GC' });
  assert.deepEqual(a, b);
});

test('challenge starts at 09:30 ET and ends at 16:00 ET', async () => {
  const c = await makeChallenge({ profile, source, day: '2026-06-01', symbol: 'GC' });
  assert.equal(pfEasternTime(c.startTs).minutes, 9 * 60 + 30);
  assert.equal(pfEasternTime(c.endTs).minutes, 16 * 60);
  assert.equal(pfEasternTime(c.startTs).day, pfEasternTime(c.endTs).day);
});

test('a challenge needs a profile with data', async () => {
  assert.equal(await makeChallenge({ profile: null, source }), null);
  assert.equal(await makeChallenge({ profile: { first: 10, last: 5 }, source }), null);
});

test('validation rejects trades without a stop or over the equity', () => {
  const ok = validateChallengeTrades([
    { pnl: 50, risk: 100 }, { pnl: -100, risk: 100 }
  ], { initial: 1000 });
  assert.equal(ok.ok, true);

  const noStop = validateChallengeTrades([{ pnl: 10, risk: null }], { initial: 1000 });
  assert.equal(noStop.ok, false);
  assert.match(noStop.problems[0], /没有止损/);

  const tooBig = validateChallengeTrades([{ pnl: 0, risk: 5000 }], { initial: 1000 });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.problems[0], /超过权益/);
});

test('R is net P&L over the sum of risks, and needs $100 of risk to rank', () => {
  const score = scoreChallenge([
    { pnl: 300, risk: 100 }, { pnl: -100, risk: 100 }
  ], { initial: 50000 });
  assert.equal(score.net, 200);
  assert.equal(score.riskSum, 200);
  assert.equal(score.r, 1);
  assert.equal(score.rankable, true);

  const small = scoreChallenge([{ pnl: 20, risk: 50 }], { initial: 50000 });
  assert.equal(small.rankable, false, '风险合计不足 $100 不该上榜');
  assert.equal(scoreChallenge([], { initial: 50000 }).r, null);
});
