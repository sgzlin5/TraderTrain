// liveFold 的离线自检：`node tools/test_live_fold.mjs`。
// 实时根折桶是「5m/1h 图上出现 M1 时间戳」的唯一入口（自检 #1 的 switch_5m 断言），
// 改 app/src/liveFold.js 之后必须重跑。
import { applyLiveBar, bucketTime } from '../app/src/liveFold.js';

let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { console.log(`ok   ${name}${extra ? ' ' + extra : ''}`); return; }
  fail++;
  console.log(`FAIL ${name}${extra ? ' ' + extra : ''}`);
};

const M1 = 60_000, M5 = 300_000, H1 = 3_600_000;
const base = Date.UTC(2026, 10, 27, 12, 0, 0);       // 12:00:00Z，正好落在 5m/1h 桶起点
const barAt = (ts, o, h, l, c, v = 0) => ({ timestamp: ts, open: o, high: h, low: l, close: c, volume: v });

ok('bucketTime 1m 不动', bucketTime(base + 90_000, M1) === base + 90_000);
ok('bucketTime 5m 向下取整', bucketTime(base + 90_000, M5) === base);
ok('bucketTime 1h 向下取整', bucketTime(base + 42 * M1, H1) === base);

// —— 1m：同 ts 覆盖，新根追加 ——
{
  const m = [];
  ok('空镜像首根', applyLiveBar(m, barAt(base, 10, 11, 9, 10.5), M1) === base && m.length === 1);
  ok('新根追加', applyLiveBar(m, barAt(base + M1, 10.5, 12, 10, 11), M1) === base + M1 && m.length === 2);
  const before = m.length;
  ok('同 ts 覆盖整根', applyLiveBar(m, barAt(base + M1, 10.5, 15, 8, 9), M1) === base + M1
    && m.length === before && m[1].high === 15 && m[1].close === 9);
}

// —— 5m：同桶合并（high/low 取极值、close 覆盖、open 保留第一根）——
{
  const m = [{ time: base, open: 10, high: 11, low: 9, close: 10.5, volume: 0 }];
  const t = applyLiveBar(m, barAt(base + M1, 10.5, 13, 10, 12), M5);
  ok('5m 同桶合并', t === base && m.length === 1);
  ok('5m open 保留', m[0].open === 10);
  ok('5m high 取高', m[0].high === 13);
  ok('5m low 保留低', m[0].low === 9);
  ok('5m close 覆盖', m[0].close === 12);
  applyLiveBar(m, barAt(base + 2 * M1, 12, 12, 7, 8), M5);
  ok('5m low 下探', m[0].low === 7 && m[0].high === 13);

  // 下一次跳桶：时间必须落在桶起点，而不是 M1 时间戳
  const t2 = applyLiveBar(m, barAt(base + 5 * M1, 8, 9, 8, 8.5), M5);
  ok('5m 新桶对齐', t2 === base + M5 && m.length === 2);
  ok('5m 全序列对齐', m.every(b => b.time % M5 === 0), JSON.stringify(m.map(b => b.time)));
}

// —— 落在历史里不回改 ——
{
  const m = [{ time: base + M5, open: 1, high: 1, low: 1, close: 1, volume: 0 }];
  const t = applyLiveBar(m, barAt(base, 9, 9, 9, 9), M5);   // 比尾根更老的桶
  ok('老桶被丢', t === null && m.length === 1 && m[0].time === base + M5);
}

// —— 1h：跨小时边界 ——
{
  const m = [];
  ok('1h 首根对齐到整点', applyLiveBar(m, barAt(base + 42 * M1, 5, 6, 4, 5.5), H1) === base);
  ok('1h 同小时合并', applyLiveBar(m, barAt(base + 59 * M1, 5.5, 9, 5, 8), H1) === base && m[0].high === 9);
  ok('1h 跨小时新桶', applyLiveBar(m, barAt(base + 60 * M1, 8, 8.5, 7, 7.5), H1) === base + H1);
  ok('1h 全序列对齐', m.every(b => b.time % H1 === 0));
}

// —— volume：tickCount 源恒为 0，累加不能变成 NaN ——
{
  const m = [{ time: base, open: 1, high: 1, low: 1, close: 1 }];
  applyLiveBar(m, barAt(base + M1, 1, 2, 1, 2), M5);
  ok('volume 缺失按 0 累加', m[0].volume === 0);
}

if (fail) { console.log(`\n${fail} 条失败`); process.exit(1); }
console.log('\nALL OK');
