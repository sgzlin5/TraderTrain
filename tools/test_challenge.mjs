import test from 'node:test';
import assert from 'node:assert/strict';
import { pfEasternTime } from '../app/src/propFirm.js';
import { seedFrom, rngFrom, dailyChallengeClock, makeChallenge, validateChallengeTrades, scoreChallenge, challengeBoundary, challengeTradeGuard } from '../app/src/challenge.js';
import { TradeSim } from '../app/src/trade.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const first = Date.parse('2026-01-02T00:00:00Z');
const last = Date.parse('2026-03-31T23:59:00Z');
const profile = { id: 'GC-1m', symbol: 'GC', first, last };
const source = { async nextBars(after, n = 1) { return [{ timestamp: Math.floor(after / 60000) * 60000 + 60000 }]; } };

test('daily challenge resets at Beijing midnight, independently of New York daylight saving time', () => {
  const winter = Date.parse('2026-12-17T16:00:00Z');
  assert.deepEqual(dailyChallengeClock(winter - 1), { issueDay: '2026-12-17', nextResetAt: winter });
  assert.deepEqual(dailyChallengeClock(winter), { issueDay: '2026-12-18', nextResetAt: winter + 86400000 });
  const summer = Date.parse('2026-06-17T16:00:00Z');
  assert.deepEqual(dailyChallengeClock(summer - 1), { issueDay: '2026-06-17', nextResetAt: summer });
  assert.deepEqual(dailyChallengeClock(summer), { issueDay: '2026-06-18', nextResetAt: summer + 86400000 });
  const newYear = Date.parse('2026-12-31T16:00:00Z');
  assert.equal(dailyChallengeClock(newYear).issueDay, '2027-01-01');
});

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

test('random challenge samples a different historical date independently of the daily seed', async () => {
  const early = await makeChallenge({ profile, source, mode: 'random', random: () => 0 });
  const later = await makeChallenge({ profile, source, mode: 'random', random: () => .5 });
  assert.ok(early.startTs < later.startTs);
  assert.equal(pfEasternTime(later.startTs).minutes, 9 * 60 + 30);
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

test('sparse data after the close cannot become a challenge start', async () => {
  const p = { id: 'sparse', symbol: 'GC', first: Date.parse('2026-01-01T00:00:00Z'), last: Date.parse('2026-02-01T00:00:00Z') };
  const late = Date.parse('2026-01-31T22:00:00Z'); // 17:00 New York
  assert.equal(await makeChallenge({ profile: p, source: { nextBars: async () => [{ timestamp: late }] }, day: '2026-01-10' }), null);
});

test('a challenge cannot start if the source cannot establish the cutoff', async () => {
  const p = { id: 'truncated', symbol: 'GC', first: Date.parse('2026-01-01T00:00:00Z'), last: Date.parse('2026-02-01T00:00:00Z') };
  const src = { nextBars: async after => {
    const next = Math.floor(after / 60000) * 60000 + 60000;
    return pfEasternTime(next).minutes === 16 * 60 ? [] : [{ timestamp: next }];
  } };
  assert.equal(await makeChallenge({ profile: p, source: src, day: '2026-01-10' }), null);
});

test('challenge ends before the first bar at or after the cutoff', async () => {
  const cutoff = Date.parse('2026-01-05T21:00:00Z');
  const source = { nextBars: async () => [{ timestamp: cutoff }] };
  assert.equal(await challengeBoundary(source, cutoff - 60000, cutoff), true);
  assert.equal(await challengeBoundary({ nextBars: async () => [{ timestamp: cutoff - 60000 }] }, cutoff - 120000, cutoff), false);
  await assert.rejects(challengeBoundary({ nextBars: async () => [] }, cutoff - 60000, cutoff), /不可用/);
});

test('challenge settles on its known final minute even when the source has no following bar', async () => {
  const cutoff = Date.parse('2026-02-03T21:00:00Z');
  const final = cutoff - 60000;
  const source = { nextBars: async () => { throw new Error('must not read past the final minute'); } };
  assert.equal(await challengeBoundary(source, final, cutoff, final), true);
  await assert.rejects(challengeBoundary({ nextBars: async () => [] }, final - 60000, cutoff, final), /不可用/);
});

test('challenge guard protects entries and prevents removing or expanding a stop', () => {
  const sim = new TradeSim(); sim.setEquity(500); sim.setQty(10); sim.tradeGuard = challengeTradeGuard;
  const bar = { timestamp: 1, open: 100, high: 100, low: 100, close: 100 };
  assert.equal(sim.openMarket('long', 100, bar).ok, false);
  assert.equal(sim.openMarket('long', 100, bar, { sl: 90 }).ok, true);
  assert.equal(sim.setStop(null).ok, false);
  assert.equal(sim.setStop(1).ok, false);
  assert.equal(sim.setStop(89).ok, true);
  assert.equal(sim.setStop(100).ok, false);
  assert.equal(sim.pos.sl, 89);
});

test('a gap cannot fill a challenge order whose actual entry would exceed account risk', () => {
  const sim = new TradeSim(); sim.setEquity(1000); sim.setQty(20); sim.tradeGuard = challengeTradeGuard;
  const start = { timestamp: 1, open: 100, high: 100, low: 100, close: 100 };
  const order = sim.placeOrder('long', 'stop', start, { price: 100, sl: 80 });
  assert.ok(order.id);
  sim.onBar({ timestamp: 2, open: 200, high: 201, low: 199, close: 200 });
  assert.equal(sim.pos, null);
  assert.equal(order.cancelled, true);
  assert.match(order.cancelReason, /超过权益/);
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
  assert.equal(scoreChallenge([{ pnl: 10, risk: null }, { pnl: 100, risk: 100 }]).rankable, false, '违规交易不该上榜');
  assert.equal(scoreChallenge([], { initial: 50000 }).r, null);
});
