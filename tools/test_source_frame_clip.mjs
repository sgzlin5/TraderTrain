// BarSource.frame() 末尾不完整桶必须按 anchorTs 截断。
// 反例（修复前）：年块聚合是全年一起算的，直接切到 anchorTs 会把桶内 anchorTs
// 之后的 1m 根也算进 high/low/close/volume —— 回放时就是前视泄漏。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BarSource } from '../app/src/source.js';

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
