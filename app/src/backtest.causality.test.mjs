import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, fetchRange } from './backtest.js';

const MIN = 60_000;
const bar = (minute, close, high = close) => ({ timestamp: minute * MIN, open: close, high, low: close, close, volume: 1 });

// The source's cached 5m bars are fully aggregated over the entire bucket, even when
// requested with an anchor inside that bucket.
test('5m backtest ending mid-bucket never requests or returns its future-completed candle', async () => {
  const anchors = [];
  const source = { async frame(anchor) {
    anchors.push(anchor);
    return [bar(-5, 9), bar(0, 10, 999)].filter(b => b.timestamp <= anchor);
  } };
  const result = await fetchRange({ first: -5 * MIN, last: 4 * MIN, __btSource: source },
    { startTs: -5 * MIN, endTs: 2 * MIN, spanMs: 5 * MIN });
  assert.deepEqual(result.bars.map(b => b.timestamp), [-5 * MIN]);
  assert.deepEqual(anchors, [-MIN]);
  assert.equal(result.to, -5 * MIN);
});

test('5m includes a bucket only after its final 1m timestamp is included', async () => {
  const source = { async frame(anchor) {
    return [bar(-5, 9), bar(0, 10, 15)].filter(b => b.timestamp <= anchor);
  } };
  const profile = { first: -5 * MIN, last: 4 * MIN, __btSource: source };
  const before = await fetchRange(profile, { startTs: -5 * MIN, endTs: 4 * MIN - 1, spanMs: 5 * MIN });
  const after = await fetchRange(profile, { startTs: -5 * MIN, endTs: 4 * MIN, spanMs: 5 * MIN });
  assert.deepEqual(before.bars.map(b => b.timestamp), [-5 * MIN]);
  assert.deepEqual(after.bars.map(b => b.timestamp), [-5 * MIN, 0]);
});

test('5m backtest passes the last included 1m timestamp to live aggregation', async () => {
  const anchors = [];
  const source = { async frame(anchor) {
    anchors.push(anchor);
    // Live data is only read through anchor; at bucket start it is incomplete.
    return anchor >= 4 * MIN ? [bar(0, 10, 15)] : [];
  } };
  const result = await fetchRange({ first: 0, last: 4 * MIN, __btSource: source },
    { startTs: 0, endTs: 4 * MIN, spanMs: 5 * MIN });
  assert.deepEqual(anchors, [4 * MIN]);
  assert.deepEqual(result.bars.map(b => b.timestamp), [0]);
});

test('1m end timestamp is inclusive, without applying multi-minute bucket cutoff', async () => {
  const source = { async frame(anchor) { return [bar(0, 1), bar(1, 2), bar(2, 3)].filter(b => b.timestamp <= anchor); } };
  const result = await fetchRange({ first: 0, last: 2 * MIN, __btSource: source },
    { startTs: 0, endTs: 2 * MIN, spanMs: MIN });
  assert.deepEqual(result.bars.map(b => b.timestamp), [0, MIN, 2 * MIN]);
});

test('open trade with null exit_time remains marked to market through final bar', () => {
  const bars = [bar(0, 100), bar(1, 110), bar(2, 120)];
  const result = analyze({ bars, strategy: {
    initial_capital: 1000, equity: null, netprofit: 0,
    closed: [], open: [{ entry_time: 0, exit_time: null, entry_price: 100, size: 2, profit: null }]
  } });
  assert.deepEqual(result.equityByBar, [1000, 1020, 1040]);
  assert.equal(result.equity, 1040);
  assert.equal(result.exposure, 1);
  assert.equal(result.openTrades, 1);
});
