// 用真实 bin 对拍聚合：独立实现一遍「按时间桶分组」，与 aggregateBuffer / aggregate 逐桶比对。
// 只读 data/bin，不写任何文件。
import fs from 'node:fs';
import path from 'node:path';
import { aggregate, aggregateBuffer } from '../app/src/aggregate.js';
import { RECORD_BYTES, PRICE_SCALE, FIELD, countOf, asDataView } from '../app/src/record.js';

const file = process.argv[2] || 'data/bin/ES-1m/ES-1m-2020.bin';
const buf = fs.readFileSync(file);
const dv = asDataView(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const n = countOf(buf);

// 独立解码（不复用项目代码）
const bars = [];
for (let i = 0; i < n; i++) {
  const o = i * RECORD_BYTES;
  bars.push({
    timestamp: Number(dv.getBigInt64(o + FIELD.TS, true)),
    open: dv.getInt32(o + FIELD.OPEN, true) / PRICE_SCALE,
    high: dv.getInt32(o + FIELD.HIGH, true) / PRICE_SCALE,
    low: dv.getInt32(o + FIELD.LOW, true) / PRICE_SCALE,
    close: dv.getInt32(o + FIELD.CLOSE, true) / PRICE_SCALE,
    volume: dv.getFloat32(o + FIELD.VOLUME, true)
  });
}

// 独立分桶（朴素写法，故意不参考 aggregate.js）
function naive(bars, span) {
  const out = [];
  for (const b of bars) {
    const ts = Math.floor(b.timestamp / span) * span;
    const cur = out.at(-1);
    if (!cur || cur.timestamp !== ts) {
      out.push({ timestamp: ts, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  return out;
}

const SPANS = [['5m', 300_000], ['15m', 900_000], ['1h', 3_600_000], ['4h', 14_400_000], ['1d', 86_400_000]];
const report = { file, bars1m: n, first: bars[0]?.timestamp, last: bars.at(-1)?.timestamp, spans: {} };

let bad1 = 0, bad2 = 0;
for (const [name, span] of SPANS) {
  const exp = naive(bars, span);
  const gotObj = aggregate(bars, span);
  const gotBuf = aggregateBuffer(buf, span, PRICE_SCALE);
  let diffObj = 0, diffBuf = 0;
  if (exp.length !== gotObj.length) diffObj = Math.abs(exp.length - gotObj.length);
  if (exp.length !== gotBuf.length) diffBuf = Math.abs(exp.length - gotBuf.length);
  const lim = Math.min(exp.length, gotObj.length, gotBuf.length);
  for (let i = 0; i < lim; i++) {
    const e = exp[i];
    for (const got of [gotObj[i], gotBuf[i]]) {
      const isObj = got === gotObj[i];
      const ok = got && got.timestamp === e.timestamp && Math.abs(got.open - e.open) < 1e-9
        && Math.abs(got.high - e.high) < 1e-9 && Math.abs(got.low - e.low) < 1e-9
        && Math.abs(got.close - e.close) < 1e-9 && got.volume === e.volume;
      if (!ok) { if (isObj) diffObj++; else diffBuf++; }
    }
  }
  // 结构不变量
  let inv = 0;
  for (const b of gotBag(gotObj)) {
    if (b.high < Math.max(b.open, b.close) || b.low > Math.min(b.open, b.close)) inv++;
    if (b.timestamp % span !== 0) inv++;
  }
  function gotBag(x) { return x; }
  bad1 += diffObj; bad2 += diffBuf;
  report.spans[name] = { buckets: exp.length, diffVsAggregate: diffObj, diffVsAggregateBuffer: diffBuf, invariants: inv };
}

// 1m 自身不变量：时间严格递增、无重复
let nonMono = 0, dup = 0;
for (let i = 1; i < bars.length; i++) {
  if (bars[i].timestamp < bars[i - 1].timestamp) nonMono++;
  if (bars[i].timestamp === bars[i - 1].timestamp) dup++;
}
report.checks = { nonMono, dup, allAggMatch: bad1 === 0 && bad2 === 0 };
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.checks.allAggMatch && nonMono === 0 && dup === 0 ? 0 : 1;
