import test from 'node:test';
import assert from 'node:assert/strict';
import { VelaChartApp } from '../app/src/vela.js';
import { TTFeed } from '../app/src/vela-data.js';

const bar = (time, close) => ({ time, open: close, high: close, low: close, close, volume: 0 });
function fakeApp({ period = '1m', forming = null } = {}) {
  const app = Object.create(VelaChartApp.prototype);
  app.feed = { mirror: [bar(60000, 1), bar(120000, 2), bar(180000, 9)] };
  app.periodKey = period;
  app.chart = { replay: { state: { active: true, cursorTime: 120000 } } };
  app.replayParked = false;
  app.anchor = 180000;
  app.replayRef = { _rendered: forming };
  return app;
}

test('business candle queries exclude the undisclosed replay runway', () => {
  const app = fakeApp();
  assert.equal(app.bars.length, 2);
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1, 2]);
  assert.equal(app.bars.barAt(180000), null);
  assert.equal(app.bars.barAtOrAfter(180000), null);
  assert.equal(app.bars.barAtOrBefore(180000).close, 2);
  assert.deepEqual(app.bars.barsInRange(120000, 180000).map(b => b.close), [2]);
});

test('forming higher-timeframe candle is partial or excluded, never the full future bucket', () => {
  const app = fakeApp({ period: '5m' });
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1]);
  app.replayRef._rendered = { timestamp: 120000, open: 1, high: 1.5, low: 1, close: 1.5, volume: 0 };
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1, 1.5]);
  app.replayRef._rendered.timestamp = 60000;
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1]);
});

test('business queries stay capped when native replay deactivates at a window boundary', () => {
  const app = fakeApp();
  app.chart.replay.state.active = false;
  app.replayRef = { _rendered: null, _startTs: 60000, cursor: 120000 };
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1, 2]);
  app.replayParked = true;
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1, 2, 9]);
});

test('history prepend and overlapping updates preserve the newest copy of each candle', () => {
  const feed = new TTFeed({ profile: {} });
  feed.mirror = [bar(3, 3), bar(5, 5), bar(7, 7)];
  feed._mergeMirror([bar(1, 1), bar(3, 30)]);
  feed._mergeMirror([bar(2, 2), bar(5, 50), bar(8, 8)]);
  assert.deepEqual(feed.mirror.map(c => [c.time, c.close]), [[1, 1], [2, 2], [3, 30], [5, 50], [7, 7], [8, 8]]);
});
