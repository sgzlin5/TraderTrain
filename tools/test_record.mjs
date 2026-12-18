// record 模块的离线自检：不依赖浏览器、不依赖 IndexedDB，`node tools/test_record.mjs` 直接跑。
// 覆盖 28 字节格式最要紧的两件事：定点价零损失、视图（subarray）能正确解码。
// 改 app/src/record.js 之后必须重跑；这是格式契约的唯一自动化证据。
import {
  RECORD_BYTES, FIELD, PRICE_SCALE, countOf, firstTs, lastTs,
  encode, decode, createDecoder
} from '../app/src/record.js';

let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { console.log(`ok   ${name}${extra ? ' ' + extra : ''}`); return; }
  fail++;
  console.log(`FAIL ${name}${extra ? ' ' + extra : ''}`);
};

const bars = [
  { timestamp: 1712981760000, open: 2336.245, high: 2337.695, low: 2336.245, close: 2337.318, volume: 0 },
  { timestamp: 1712981820000, open: 2337.318, high: 2338.001, low: 2337.0, close: 2337.5, volume: 12 },
  { timestamp: 1712981880000, open: 2337.5, high: 2337.6, low: 2336.9, close: 2336.95, volume: 3 }
];

// 布局常量与实际编码必须一致
ok('FIELD 偏移', FIELD.TS === 0 && FIELD.OPEN === 8 && FIELD.CLOSE === 20 && FIELD.VOLUME === 24 && RECORD_BYTES === 28);

const buf = encode(bars);
ok('encode 长度', buf.byteLength === bars.length * RECORD_BYTES, `${buf.byteLength}`);

const back = decode(buf);
ok('decode 根数', back.length === 3);
ok('定点价零损失', back[0].open === 2336.245, `${back[0].open}`);
ok('ts 精确', back[0].timestamp === 1712981760000);
ok('volume 浮点', back[1].volume === 12 && back[0].volume === 0);

// 视图：subarray 的 backing buffer 是整块，解码必须只看自己的区间
const view = new Uint8Array(buf).subarray(RECORD_BYTES, RECORD_BYTES * 2);
ok('视图 countOf', countOf(view) === 1, `${countOf(view)}`);
const vb = decode(view);
ok('视图 decode', vb.length === 1 && vb[0].timestamp === 1712981820000 && vb[0].close === 2337.5);

ok('firstTs / lastTs', firstTs(buf) === 1712981760000 && lastTs(buf) === 1712981880000);
ok('空缓冲', firstTs(new ArrayBuffer(0)) === null && lastTs(new ArrayBuffer(0)) === null && countOf(new ArrayBuffer(0)) === 0);

// 二分（BarSource 的窗口定位靠它）
const dec = createDecoder(buf);
ok('lowerBound 命中', dec.lowerBound(1712981820000) === 1, `${dec.lowerBound(1712981820000)}`);
ok('lowerBound 夹在中间', dec.lowerBound(1712981820001) === 2);
ok('lowerBound 超尾', dec.lowerBound(1712981880001) === 3);
ok('lowerBound 超头', dec.lowerBound(0) === 0);
ok('slice 裁剪语义', dec.slice(0, 2).length === 2 && dec.slice(2, 10).length === 1 && dec.slice(-5, 2).length === 0);

// 非默认精度（5 位小数外汇用得到）
const alt = decode(encode([{ timestamp: 1, open: 1.23456, high: 2, low: 1, close: 2, volume: 0 }], 100000), 100000);
ok('scale 参数', Math.abs(alt[0].open - 1.23456) < 1e-9, `${alt[0].open}`);

// 默认精度是 1000（档案里的 priceScale 缺省值）
ok('默认精度', PRICE_SCALE === 1000);

// Signed timestamps and underlying buffer views use the same int64 contract.
const signed = [-86400001, -1, 0, 0xffffffff, 0x100000000, 1712981760000];
const signedBuffer = encode(signed.map(timestamp => ({ ...bars[0], timestamp })));
ok('int64 timestamps across sign and word boundaries', decode(signedBuffer).every((b, i) => b.timestamp === signed[i]));

console.log(fail ? `\n${fail} FAILED` : '\nALL OK');
process.exit(fail ? 1 : 0);
