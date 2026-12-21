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
  assert.equal(app.bars.barAt(120000).close, 1.5);
  assert.equal(app.bars.barAtOrBefore(150000).close, 1.5);
  assert.equal(app.bars.barAtOrAfter(90000).close, 1.5);
  assert.deepEqual(app.bars.barsInRange(90000, 180000).map(b => b.close), [1.5]);
  assert.equal(app.bars.barAtOrBefore(59999), null);
  assert.equal(app.bars.barAtOrAfter(120001), null);
  assert.deepEqual(app.bars.barsInRange(180000, 60000), []);
  const copy = app.bars.barAt(120000);
  copy.close = 999;
  assert.equal(app.bars.barAt(120000).close, 1.5);
  app.replayRef._rendered.timestamp = 60000;
  assert.deepEqual(app.bars.allBars().map(b => b.close), [1]);
});

test('stored business view follows cursor, mirror replacement and controlled rebuild', () => {
  const app = fakeApp();
  const view = app.bars;
  app.feed.mirror = [bar(60000, 10), bar(120000, 20), bar(180000, 30)];
  assert.equal(view.barAt(120000).close, 20);
  app.chart.replay.state.cursorTime = 180000;
  assert.equal(view.length, 3);
  app._controlledRebuild = true;
  assert.deepEqual(view.allBars(), []);
  assert.equal(view.barAt(120000), null);
  app._controlledRebuild = false;
  app.feed = { mirror: [bar(60000, 42)] };
  assert.equal(app.bars.barAt(60000).close, 42);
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

test('live tail remains inside the same bounded mirror window as history loads', () => {
  const feed = new TTFeed({ profile: {}, periodKey: '1m' });
  feed._resetMirror(Array.from({ length: 40000 }, (_, i) => bar(i * 60000, i)));
  const revision = feed.mirrorRevision;
  feed.pushLiveBar({ timestamp: 40000 * 60000, open: 5, high: 5, low: 5, close: 5, volume: 0 });
  assert.equal(feed.length, 40000);
  assert.equal(feed.mirror[0].time, 60000);
  assert.equal(feed.mirrorRevision, revision + 1);
});


test('coarse period older-history watch reloads an earlier window and restores the view', async () => {
  for (const [period, page, span] of [['4h', 360, 14_400_000], ['1d', 300, 86_400_000]]) {
    const app = Object.create(VelaChartApp.prototype);
    const first = Date.UTC(2010, 0, 1);
    const visible = { from: first + 10 * span, to: first + (page + 2) * span };
    let requested = null, restored = null;
    app.periodKey = period;
    app.profile = { first: first - 3000 * span, last: Date.UTC(2026, 0, 1) };
    app.feed = { mirror: [{ time: first }] };
    app.chart = {
      replay: { state: { playing: false } },
      getVisibleRange: () => visible,
      setVisibleRange: range => { restored = range; }
    };
    app._suppressOlder = false; app._olderBusy = false; app._reloading = 0; app._draggingHistory = false;
    app._userPanAt = performance.now() - 300;
    app.reloadWindow = async anchorTs => {
      requested = anchorTs;
      app.feed.mirror = [{ time: anchorTs - page * span }];
    };
    await app._checkOlder();
    assert.equal(requested, Math.max(app.profile.first, visible.from - span * page * 2), `${period} older anchor`);
    assert.ok(app.feed.mirror[0].time < first, `${period} window did not move earlier`);
    assert.equal(restored, visible, `${period} view was not restored`);
  }
});
