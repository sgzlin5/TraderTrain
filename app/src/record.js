import { t as tr } from './i18n.js';
// 全应用唯一的「28 字节一根」记录格式：
//   int64 ts + int32×4 定点价（open/high/low/close）+ float32 volume，全部小端。
// 编码、解码、二分、切片、字段偏移都从这里走 —— 其它模块不再自己数偏移量。
//
// 为什么定点价：0.001 精度的价格乘 1000 后是整数，int32 存得下且零损失
// （2336.245 能精确还原）；float32 会引入 ~1.2e-4 的误差。
export const RECORD_BYTES = 28;
export const PRICE_SCALE = 1000;
export const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function quantizePrice(price, scale = PRICE_SCALE) {
  const value = Math.round(price * scale);
  if (!Number.isFinite(price) || !Number.isFinite(scale) || scale <= 0 || value < -2147483648 || value > 2147483647)
    throw new RangeError(tr('record.err.priceOutOfRange', { price, scale }));
  return value;
}

/** 字段字节偏移（热循环里直接用，避免每根建对象） */
export const FIELD = { TS: 0, OPEN: 8, HIGH: 12, LOW: 16, CLOSE: 20, VOLUME: 24 };

/** ArrayBuffer（或它的视图）→ DataView，视图也能正确取到自己的区间 */
export function asDataView(buf) {
  if (!buf) return new DataView(new ArrayBuffer(0));
  if (ArrayBuffer.isView(buf)) return new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return new DataView(buf);
}

/** 缓冲区里有多少根完整记录 */
export const countOf = (buf) => Math.floor((buf?.byteLength || 0) / RECORD_BYTES);

/** 第 i 根的时间戳 */
export const tsAt = (dv, i) => {
  const offset = i * RECORD_BYTES + FIELD.TS;
  // Signed high word and unsigned low word reconstruct the int64 as a Number.
  return dv.getInt32(offset + 4, true) * 0x100000000 + dv.getUint32(offset, true);
};

/** 第 i 根（i 以「记录」为单位） */
export function readAt(dv, i, scale = PRICE_SCALE) {
  const o = i * RECORD_BYTES;
  return {
    timestamp: dv.getInt32(o + FIELD.TS + 4, true) * 0x100000000 + dv.getUint32(o + FIELD.TS, true),
    open: dv.getInt32(o + FIELD.OPEN, true) / scale,
    high: dv.getInt32(o + FIELD.HIGH, true) / scale,
    low: dv.getInt32(o + FIELD.LOW, true) / scale,
    close: dv.getInt32(o + FIELD.CLOSE, true) / scale,
    volume: dv.getFloat32(o + FIELD.VOLUME, true)
  };
}

/** bars[] → 28B/根。纯布局：排序与去重由调用方决定（各入口的语义不同） */
export function encode(bars, scale = PRICE_SCALE) {
  const buf = new ArrayBuffer(bars.length * RECORD_BYTES);
  const dv = new DataView(buf);
  bars.forEach((b, i) => {
    const o = i * RECORD_BYTES;
    dv.setBigInt64(o + FIELD.TS, BigInt(Math.trunc(b.timestamp)), true);
    dv.setInt32(o + FIELD.OPEN, quantizePrice(b.open, scale), true);
    dv.setInt32(o + FIELD.HIGH, quantizePrice(b.high, scale), true);
    dv.setInt32(o + FIELD.LOW, quantizePrice(b.low, scale), true);
    dv.setInt32(o + FIELD.CLOSE, quantizePrice(b.close, scale), true);
    const volume = b.volume == null ? 0 : Number(b.volume);
    if (!Number.isFinite(volume) || volume < 0 || !Number.isFinite(Math.fround(volume))) throw new RangeError(tr('record.err.invalidVolume'));
    dv.setFloat32(o + FIELD.VOLUME, volume, true);
  });
  return buf;
}

/** 28B/根 → bars[] */
export function decode(buf, scale = PRICE_SCALE) {
  if (!buf) return [];
  const dv = asDataView(buf);
  const n = countOf(buf);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = readAt(dv, i, scale);
  return out;
}

/** 首根 / 末根时间戳（空缓冲返回 null） */
export function firstTs(buf) { const n = countOf(buf); return n ? tsAt(asDataView(buf), 0) : null; }
export function lastTs(buf) { const n = countOf(buf); return n ? tsAt(asDataView(buf), n - 1) : null; }

/** 顺序解码器：窗口切片 + 二分（chunk 内按 ts 单调递增），BarSource 用 */
export function createDecoder(buf, scale = PRICE_SCALE) {
  const dv = asDataView(buf);
  const total = countOf(buf);
  const typed = LITTLE_ENDIAN && (dv.byteOffset & 3) === 0;
  const ints = typed ? new Int32Array(dv.buffer, dv.byteOffset, total * 7) : null;
  const floats = typed ? new Float32Array(dv.buffer, dv.byteOffset, total * 7) : null;
  return {
    total,
    at(i) {
      if (!ints) return readAt(dv, i, scale);
      const b = i * 7;
      return {
        timestamp: ints[b + 1] * 0x100000000 + (ints[b] >>> 0),
        open: ints[b + 2] / scale,
        high: ints[b + 3] / scale,
        low: ints[b + 4] / scale,
        close: ints[b + 5] / scale,
        volume: floats[b + 6]
      };
    },
    tsAt(i) {
      if (!ints) return tsAt(dv, i);
      const b = i * 7;
      return ints[b + 1] * 0x100000000 + (ints[b] >>> 0);
    },
    // 第一个 >= ts 的下标
    lowerBound(ts) {
      let lo = 0, hi = total - 1, ans = total;
      if (ints) {
        while (lo <= hi) {
          const mid = (lo + hi) >> 1, b = mid * 7;
          const t = ints[b + 1] * 0x100000000 + (ints[b] >>> 0);
          if (t >= ts) { ans = mid; hi = mid - 1; }
          else lo = mid + 1;
        }
      } else {
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (tsAt(dv, mid) >= ts) { ans = mid; hi = mid - 1; }
          else lo = mid + 1;
        }
      }
      return ans;
    },
    slice(start, count) {
      const from = Math.max(0, start);
      const end = Math.min(start + count, total);
      const out = new Array(Math.max(0, end - from));
      if (ints) {
        for (let i = from; i < end; i++) {
          const b = i * 7;
          out[i - from] = {
            timestamp: ints[b + 1] * 0x100000000 + (ints[b] >>> 0),
            open: ints[b + 2] / scale,
            high: ints[b + 3] / scale,
            low: ints[b + 4] / scale,
            close: ints[b + 5] / scale,
            volume: floats[b + 6]
          };
        }
      } else {
        for (let i = from; i < end; i++) out[i - from] = readAt(dv, i, scale);
      }
      return out;
    }
  };
}
