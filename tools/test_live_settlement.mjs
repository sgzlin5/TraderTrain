import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initLiveUi, startLiveFeed } from '../app/src/liveUi.js';

const minute = 60_000;
const bar = timestamp => ({ timestamp, open: 100, high: 100, low: 100, close: 100 });

class StubFeed {
  constructor(opts) { this.opts = opts; this.running = true; this.profile = opts.profile; }
  async start() {} status() { return { state: 'live' }; }
}

test('closed live candles do not settle a simulated account when chart is over ten minutes stale', async () => {
  const newest = 180_000_000;
  let fills = 0;
  const state = { profile: { id: 1, symbol: 'XAUUSD' }, replayMode: false,
    app: { lastTs: () => newest - 20 * minute, refreshLive: async () => true },
    trade: { onBar() { fills++; } } };
  initLiveUi({ state, LiveFeedClass: StubFeed, $: () => null });
  await startLiveFeed();
  await state.live.opts.onClosed([bar(newest)]);
  assert.equal(fills, 0);
});

test('closed live candles settle when chart follows the realtime edge', async () => {
  const newest = 180_000_000;
  let fills = 0;
  const state = { profile: { id: 2, symbol: 'XAUUSD' }, replayMode: false,
    app: { lastTs: () => newest - minute, refreshLive: async () => true },
    trade: { onBar() { fills++; } } };
  initLiveUi({ state, LiveFeedClass: StubFeed, $: () => null });
  await startLiveFeed();
  await state.live.opts.onClosed([bar(newest)]);
  assert.equal(fills, 1);
});
