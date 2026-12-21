// BarSource.frame() 末尾不完整桶必须按 anchorTs 截断。
// 反例（修复前）：年块聚合是全年一起算的，直接切到 anchorTs 会把桶内 anchorTs
// 之后的 1m 根也算进 high/low/close/volume —— 回放时就是前视泄漏。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BarSource } from '../app/src/source.js';
import { encode } from '../app/src/record.js';

const M = 60000;
const bar = (min, price) => ({ timestamp: min * M, open: price, high: price + 1, low: price - 1, close: price, volume: 1 });

function fakeSource(m1, aggCache) {
  const src = Object.create(BarSource.prototype);
  src.chunks = [{ year: 2026 }];
  src.hasLive = false;
  src.lastReadMs = 0;
  src.chunkIndexFor = () => 0;
  src.aggFor = async () => aggCache;
  src.frame1m = async (anchorTs, count) => m1.filter(b => b.timestamp <= anchorTs).slice(-count);
  return src;
}

test('trailing partial 5m bucket is clipped to the anchor bar', () => {
  const m1 = [bar(0, 10), bar(1, 11), bar(2, 12), bar(3, 13), bar(4, 14),
    bar(5, 20), bar(6, 21), bar(7, 22), bar(8, 23), bar(9, 24)];
  // 年块聚合：第二桶把 5..9 分钟全算进去了（含 anchor 之后的 8、9 分钟）
  const agg = [
    { timestamp: 0, open: 10, high: 15, low: 9, close: 14, volume: 5 },
    { timestamp: 5 * M, open: 20, high: 25, low: 19, close: 24, volume: 5 }
  ];
  const src = fakeSource(m1, agg);
  return src.frame(7 * M, 5 * M, 100).then(out => {
    assert.equal(out.length, 2);
    const last = out.at(-1);
    assert.equal(last.timestamp, 5 * M);
    assert.equal(last.close, 22, 'close 必须取 anchor 那根（7 分钟 = 22）');
    assert.equal(last.high, 23, 'high 不能包含 8/9 分钟');
    assert.equal(last.low, 19);
    assert.equal(last.volume, 3, '成交量只算 5..7 三根');
  });
});

test('complete trailing bucket is left untouched', () => {
  const m1 = [bar(0, 10), bar(1, 11), bar(2, 12), bar(3, 13), bar(4, 14), bar(5, 20)];
  const agg = [
    { timestamp: 0, open: 10, high: 15, low: 9, close: 14, volume: 5 },
    { timestamp: 5 * M, open: 20, high: 21, low: 19, close: 20, volume: 1 }
  ];
  const src = fakeSource(m1, agg);
  return src.frame(5 * M, 5 * M, 100).then(out => {
    assert.deepEqual(out.map(b => b.close), [14, 20]);
    assert.equal(out.at(-1).volume, 1);
  });
});

test('coarse aggregation retains all twenty years independently of the raw cache', async () => {
  const source = new BarSource({});
  const buffer = encode([bar(0, 10), bar(1, 11)]);
  let reads = 0;
  // Simulate IndexedDB loading on a cold year while keeping the real eviction logic.
  source.bufFor = async year => {
    reads++;
    source.bufCache.set(year, buffer);
    source._touch(year);
    return buffer;
  };
  const day = 1440 * M, aggregates = [];
  for (let year = 2007; year <= 2026; year++) aggregates.push(await source.aggFor(year, day));
  assert.equal(reads, 20);
  assert.deepEqual(source.order, [2024, 2025, 2026]);
  assert.equal(source.aggCache.size, 20);
  for (let year = 2007; year <= 2026; year++) assert.equal(await source.aggFor(year, day), aggregates[year - 2007]);
  assert.equal(reads, 20);
  assert.deepEqual(source.order, [2024, 2025, 2026], 'aggregate hits must not displace raw years');
  for (let year = 2007; year <= 2026; year++) {
    await source.decoder(year);
    assert.ok(source.bufCache.size <= 3 && source.decCache.size <= 3);
  }
});

test('fine aggregates are evicted within their own byte budget and leave coarse data cached', async () => {
  const source = new BarSource({});
  const coarse = [bar(0, 10)];
  source._cacheAggregate('daily', 1440 * M, coarse);
  const fine = Array(90000).fill(bar(0, 10));
  source._cacheAggregate('fine-1', 5 * M, fine);
  source._cacheAggregate('fine-2', 5 * M, fine);
  source._cachedAggregate('fine-1');
  source._cacheAggregate('fine-3', 5 * M, fine);
  assert.equal(source._cachedAggregate('fine-2'), null);
  assert.equal(source._cachedAggregate('fine-1'), fine);
  assert.equal(source._cachedAggregate('daily'), coarse);
  assert.ok(source.aggCacheBytes[0] <= 24 * 1024 * 1024);
  assert.ok(source.aggCacheBytes[1] <= 8 * 1024 * 1024);
});

test('bounded aggregation stops reading years before the requested range', async () => {
  const day = 1440 * M, old = Date.UTC(2024, 0, 1), next = Date.UTC(2025, 0, 1);
  const source = new BarSource({ chunks: [
    { year: 2024, first: old, last: next - M },
    { year: 2025, first: next, last: next + day }
  ] });
  const readYears = [];
  source.aggFor = async year => {
    readYears.push(year);
    return [{ ...bar(0, 10), timestamp: year === 2024 ? old : next }];
  };
  const out = await source.frame(next + day - M, day, 20000, next);
  assert.deepEqual(readYears, [2025]);
  assert.equal(out.length, 1);
});
// 跨年边界：anchor 在 1 月 1 日，尾桶属于新年份，聚合必须跨年取块且仍按 anchor 截断。
test('cross-year trailing bucket is clipped and reads both chunks', async () => {
  const M5 = 5 * M;
  const t = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi);
  const m1 = [
    { timestamp: t(2025, 12, 31, 23, 55), open: 100, high: 101, low: 99, close: 100, volume: 1 },
    { timestamp: t(2025, 12, 31, 23, 56), open: 100, high: 102, low: 99, close: 101, volume: 1 },
    { timestamp: t(2025, 12, 31, 23, 59), open: 101, high: 103, low: 100, close: 102, volume: 1 },
    { timestamp: t(2026, 1, 1, 0, 0), open: 200, high: 201, low: 199, close: 200, volume: 1 },
    { timestamp: t(2026, 1, 1, 0, 1), open: 200, high: 205, low: 198, close: 204, volume: 1 },
    { timestamp: t(2026, 1, 1, 0, 2), open: 204, high: 206, low: 203, close: 205, volume: 1 },
    { timestamp: t(2026, 1, 1, 0, 3), open: 205, high: 230, low: 204, close: 229, volume: 9 },  // anchor 之后，必须排除
    { timestamp: t(2026, 1, 1, 0, 4), open: 229, high: 240, low: 228, close: 239, volume: 9 }
  ];
  const agg2025 = [{ timestamp: t(2025, 12, 31, 23, 55), open: 100, high: 103, low: 99, close: 102, volume: 3 }];
  const agg2026 = [{ timestamp: t(2026, 1, 1, 0, 0), open: 200, high: 240, low: 198, close: 239, volume: 20 }];

  const src = Object.create(BarSource.prototype);
  src.chunks = [{ year: 2025 }, { year: 2026 }];
  src.hasLive = false;
  src.lastReadMs = 0;
  src.chunkIndexFor = ts => (new Date(ts).getUTCFullYear() >= 2026 ? 1 : 0);
  src.aggFor = async year => (year === 2026 ? agg2026 : agg2025);
  src.frame1m = async (anchorTs, count) => m1.filter(b => b.timestamp <= anchorTs).slice(-count);

  const out = await src.frame(t(2026, 1, 1, 0, 2), M5, 100);
  assert.equal(out.length, 2, '应含 2025 末桶与 2026 首桶');
  assert.equal(out[0].timestamp, t(2025, 12, 31, 23, 55));
  const last = out.at(-1);
  assert.equal(last.timestamp, t(2026, 1, 1, 0, 0), '尾桶起点应是 00:00');
  assert.equal(last.close, 205, 'close 取 anchor（00:02）');
  assert.equal(last.high, 206, 'high 不能吃到 00:03/00:04 的 230/240');
  assert.equal(last.low, 198);
  assert.equal(last.volume, 3, '只算 00:00..00:02 三根');
});

test('re-caching an aggregate key replaces its accounting instead of double counting', () => {
  const source = new BarSource({});
  const bars = Array(90000).fill(bar(0, 10));
  source._cacheAggregate('same-key', 5 * M, bars);
  const bytes = source.aggCacheBytes[0], entries = source.aggCacheEntries[0];
  source._cacheAggregate('same-key', 5 * M, bars);
  assert.equal(source.aggCacheBytes[0], bytes);
  assert.equal(source.aggCacheEntries[0], entries);
  assert.equal(source._cachedAggregate('same-key'), bars);
});
