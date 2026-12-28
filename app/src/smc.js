import { t as tr } from './i18n.js';
// SMC / ICT 指标：FVG·IFVG、聪明钱概念（BOS/CHoCH/OB/EQH·EQL）、ICT 杀区、波段与中期结构
// 口径参考 LuxAlgo Smart Money Concepts / ICT Killzones 这一类开源 Pine 脚本，用 K 线 OHLC 自算，
// 不依赖任何 Pine 运行时。绘制用 indicator 的 draw 回调（实测：模板必须至少有一个 figure，否则 draw 不会被调用）
const BULL = '#5fe3c0';
const BEAR = '#ff6f85';
const ICE = '#aceaff';
const WARN = '#ffc36b';
const DAY = 86400000;
const HOUR = 3600000;
const barTime = bar => bar.timestamp ?? bar.time;
const EMPTY_ROW = Object.freeze({ v: null });
/** All-null placeholder series for payload-only overlay indicators. */
export function emptyRows(n) { return new Array(n).fill(EMPTY_ROW); }

/* ---------------------------------- 工具 ---------------------------------- */

/** 拆成各自独立的一根柱子时间桶（用于把 1m 聚合成 1h 等） */
function appendBuckets(list, span, out, start) {
  let cur = null, tailStart = start, bucketStart = 0, bucketEnd = 0;
  for (let i = start; i < list.length; i++) {
    const b = list[i];
    const ts = b.timestamp ?? b.time;
    if (!cur || ts < bucketStart || ts >= bucketEnd) {
      const k = Math.floor(ts / span);
      bucketStart = k * span;
      bucketEnd = bucketStart + span;
      cur = { k, timestamp: bucketStart, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0, i0: out.length };
      out.push(cur);
      tailStart = i;
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume || 0;
    }
  }
  return tailStart;
}

function bucket(list, span) {
  const out = [];
  appendBuckets(list, span, out, 0);
  return out;
}

/** 摆动点：左右各 lb 根都不超过它；在右侧第 lb 根出现时确认。 */
function pivotKind(list, i, lb) {
  const { high, low } = list[i];
  let hi = true, lo = true;
  for (let k = 1; k <= lb; k++) {
    const left = list[i - k], right = list[i + k];
    if (hi && (left.high >= high || right.high >= high)) hi = false;
    if (lo && (left.low <= low || right.low <= low)) lo = false;
    if (!hi && !lo) return 0;
  }
  return (hi ? 1 : 0) | (lo ? 2 : 0);
}

/** 简易 ATR（用 SMA 近似，够做容差） */
function atr(list, n = 14) {
  if (!list.length) return 0;
  const start = Math.max(1, list.length - n);
  let sum = 0, cnt = 0;
  for (let i = start; i < list.length; i++, cnt++) {
    const b = list[i], prevClose = list[i - 1].close;
    sum += Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  }
  const last = list[list.length - 1];
  return cnt ? sum / cnt : last.high - last.low;
}

/** FVG：第 i 根与第 i-2 根之间的缺口。 */
function fvgAt(list, i) {
  const a = list[i - 2], c = list[i];
  if (c.low > a.high) return { dir: 1, top: c.low, bottom: a.high, from: i - 2, to: i };
  if (c.high < a.low) return { dir: -1, top: a.low, bottom: c.high, from: i - 2, to: i };
  return null;
}

/** 回填：被完全填补 → 记为 inverse（IFVG）；inverse 再被反向吃掉 → 关闭 */
function resolveFvg(z, list) {
  for (let i = z.to + 1; i < list.length; i++) {
    const b = list[i];
    const touched = z.dir === 1 ? b.low <= z.bottom : b.high >= z.top;
    if (!touched) continue;
    if (!z.touched) z.touched = i;
    const eaten = z.dir === 1 ? b.close < z.bottom : b.close > z.top;
    if (eaten && !z.filled) { z.filled = i; z.inverse = true; z.flip = i; }
    if (z.inverse) {
      const back = z.dir === 1 ? b.close > z.top : b.close < z.bottom;
      if (back) { z.closed = i; break; }
    }
  }
  return z;
}

// The payload only displays the newest zones. Walk backwards and stop once
// the requested number of qualifying zones is known.
function recentFvgs(list, minTo, limit, openOnly = false) {
  const zones = [];
  for (let i = list.length - 1; i >= Math.max(2, minTo) && zones.length < limit; i--) {
    const z = fvgAt(list, i);
    if (!z) continue;
    resolveFvg(z, list);
    if (!openOnly || !z.closed) zones.push(z);
  }
  return zones.reverse();
}

/** 订单块：突破前最后一根反向 K 线（多头取最后一根阴线） */
function findOb(list, from, to, dir) {
  for (let i = to; i >= from; i--) {
    const b = list[i];
    if (dir === 1 ? b.close < b.open : b.close > b.open) return { dir, top: b.high, bottom: b.low, from: i, to: null };
  }
  return null;
}

/** 结构：BOS / CHoCH 序列。已确认的历史仅在更正或回退时重算。 */
function structure(list, lb, cache, changedFrom = 0) {
  let state = cache?.structure;
  const tail = state?.length - 1;
  if (!state || state.lb !== lb || list.length < state.length || changedFrom < tail || !Number.isInteger(lb)) {
    state = { lb, length: 0, events: [], pivots: [], lastH: null, lastL: null, trend: 0, beforeTail: null };
  } else if (changedFrom === tail && state.beforeTail) {
    const saved = state.beforeTail;
    state.length = tail;
    state.events.length = saved.events;
    state.pivots.length = saved.pivots;
    state.lastH = saved.lastH;
    state.lastL = saved.lastL;
    state.trend = saved.trend;
  }
  const { events, pivots } = state;
  let { lastH, lastL, trend } = state;
  for (let i = state.length; i < list.length; i++) {
    if (i === list.length - 1) state.beforeTail = { events: events.length, pivots: pivots.length, lastH, lastL, trend };
    const center = i - lb;
    if (center >= lb) {
      const kind = pivotKind(list, center, lb);
      if (kind & 1) { lastH = { i: center, price: list[center].high, type: 'H' }; pivots.push(lastH); }
      if (kind & 2) { lastL = { i: center, price: list[center].low, type: 'L' }; pivots.push(lastL); }
    }
    const b = list[i];
    if (lastH && b.close > lastH.price) {
      events.push({ i, price: lastH.price, dir: 1, kind: trend === -1 ? 'CHoCH' : 'BOS', from: lastH.i });
      trend = 1; lastH = null;
    } else if (lastL && b.close < lastL.price) {
      events.push({ i, price: lastL.price, dir: -1, kind: trend === 1 ? 'CHoCH' : 'BOS', from: lastL.i });
      trend = -1; lastL = null;
    }
  }
  Object.assign(state, { length: list.length, lastH, lastL, trend });
  if (cache) cache.structure = state;
  return state;
}

// The active HTF bucket may still be forming. Rebuild that bucket and any
// appended buckets, keeping earlier ones stable for the structure checkpoint.
function htfBuckets(list, span, cache, changedFrom) {
  const previous = cache?.buckets;
  const reusable = previous && previous.span === span && previous.bars.length &&
    list.length >= previous.rawLength && changedFrom >= previous.rawLength - 1;
  const bars = reusable ? previous.bars : [];
  const from = reusable ? bars.length - 1 : 0;
  if (reusable) bars.pop();
  const tailStart = appendBuckets(list, span, bars, reusable ? previous.tailStart : 0);
  if (cache) cache.buckets = { span, rawLength: list.length, bars, tailStart };
  return { bars, from };
}

/* ------------------------------ 绘制工具 ------------------------------ */

function px(xAxis, i) {
  const v = xAxis.convertToPixel(i);
  return typeof v === 'number' && isFinite(v) ? v : null;
}
function py(yAxis, price) {
  const v = yAxis.convertToPixel(price);
  return typeof v === 'number' && isFinite(v) ? v : null;
}

/** 反推当前可见的数据下标区间（draw 里没有 visibleRange，用两点采样求斜率） */
function visibleIdx(xAxis, bounding) {
  const p0 = px(xAxis, 0), p1 = px(xAxis, 1);
  if (p0 == null || p1 == null) return null;
  const step = p1 - p0;
  if (!step) return null;
  return { from: Math.floor((0 - p0) / step) - 2, to: Math.ceil((bounding.width - p0) / step) + 2 };
}

/** 形状与可见区间有交集才画 */
function inView(v, from, to) {
  if (!v) return true;
  return to >= v.from && from <= v.to;
}

function drawRect(ctx, x1, y1, x2, y2, fill, stroke) {
  if ([x1, y1, x2, y2].some(v => v == null)) return;
  const x = Math.min(x1, x2), y = Math.min(y1, y2);
  const w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
  ctx.save();
  if (fill) { ctx.fillStyle = fill; ctx.fillRect(x, y, w, h); }
  if (stroke) {
    ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  }
  ctx.restore();
}

function drawLine(ctx, x1, y1, x2, y2, color, dash = [4, 3], width = 1) {
  if ([x1, y1, x2, y2].some(v => v == null)) return;
  ctx.save();
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash);
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  ctx.restore();
}

function drawTag(ctx, x, y, text, color, align = 'left') {
  if (x == null || y == null) return;
  ctx.save();
  ctx.font = '9px ui-monospace, Menlo, Consolas, monospace';
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.restore();
}

/** draw 里拿不到 dataList：calc 把结果挂在 result 上，这里回读（挂不上就退回按名字缓存） */
const _cache = new Map();
function payloadOf(indicator) {
  const r = indicator?.result;
  if (r && r.__smc) return r.__smc;
  return _cache.get(indicator?.name) || null;
}
function stash(list, result, payload) {
  result.__smc = payload;
  try { _cache.set(payload.name, payload); } catch {}
  return result;
}

/* ------------------------------ 1. FVG / IFVG ------------------------------ */

const FVG = {
  name: 'SMC_FVG',
  shortName: 'FVG/IFVG',
  series: 'price',
  precision: 2,
  calcParams: [8],
  figures: [{ key: 'v', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) }],
  calc: (list, indicator) => {
    const maxN = Math.max(2, Math.min(20, Number(indicator.calcParams?.[0]) || 8));
    const zones = recentFvgs(list, list.length - 600, Math.trunc(maxN));
    const result = indicator.payloadOnly ? [] : emptyRows(list.length);
    return stash(list, result, { name: FVG.name, zones, n: list.length });
  },
};

/* --------------------------- 2. 聪明钱概念 SMC --------------------------- */

const MST = {
  name: 'SMC_MST',
  shortName: 'SMC',
  series: 'price',
  precision: 2,
  calcParams: [5],
  figures: [{ key: 'v', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) }],
  calc: (list, indicator) => {
    const lb = Math.max(2, Math.min(20, Number(indicator.calcParams?.[0]) || 5));
    const { events, pivots: pv } = structure(list, lb, indicator.calculationState, indicator.changedFrom);
    const tol = atr(list) * 0.15;

    // 只留最近的结构事件 + 对应订单块
    const recent = events.slice(-8).map(e => {
      const ob = findOb(list, Math.max(0, e.from), e.i, e.dir);
      if (ob) {
        for (let k = e.i; k < list.length; k++) {
          if (ob.dir === 1 ? list[k].low <= ob.top : list[k].high >= ob.bottom) { ob.to = k; break; }
        }
      }
      return { ...e, ob };
    });

    // EQH / EQL：同型摆动点价格接近
    const eq = [];
    for (let i = pv.length - 1; i >= 1 && eq.length < 6; i--) {
      const a = pv[i - 1], b = pv[i];
      if (a.type === b.type && Math.abs(a.price - b.price) <= tol) eq.push({ type: b.type, price: (a.price + b.price) / 2, from: a.i, to: b.i });
    }

    const result = indicator.payloadOnly ? [] : emptyRows(list.length);
    return stash(list, result, { name: MST.name, events: recent, eq: eq.reverse(), n: list.length });
  },
};

/* ---------------------------- 3. ICT 杀区工具箱 ---------------------------- */

// 时间窗按 UTC（本地数据源是以 UTC 存的）：亚洲 00:00-04:00 / 伦敦 07:00-10:00 / 纽约早盘 12:30-15:00 / 纽约午盘 17:30-20:00
const KILLZONES = [
  { label: 'ASIA', from: 0, to: 4, color: 'rgba(160,170,200,.14)' },
  { label: 'LONDON', from: 7, to: 10, color: 'rgba(172,234,255,.13)' },
  { label: 'NY AM', from: 12.5, to: 15, color: 'rgba(255,195,107,.13)' },
  { label: 'NY PM', from: 17.5, to: 20, color: 'rgba(255,111,133,.12)' }
];

const ICT = {
  name: 'SMC_ICT',
  get shortName() { return tr('smc.short.ict'); },
  series: 'price',
  precision: 2,
  calcParams: [1],
  figures: [{ key: 'v', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) }],
  calc: (list, indicator) => {
    // 把可见区间按天切成杀区窗口（只针对最后一屏数据，避免几百个矩形）
    const n = list.length;
    const start = Math.max(0, n - 900);
    const zones = [];
    let day = -Infinity, zoneEnd = -Infinity, zoneStart = -Infinity;
    const kzAsia = KILLZONES[0], kzLondon = KILLZONES[1], kzNyAm = KILLZONES[2], kzNyPm = KILLZONES[3];
    for (let i = start; i < n; i++) {
      const b = list[i];
      const ts = b.timestamp ?? b.time;
      if (ts >= zoneStart && ts < zoneEnd) {
        zones[zones.length - 1].to = i;
        continue;
      }
      if (ts < day || ts >= day + DAY) day = Math.floor(ts / DAY) * DAY;
      const h = (ts - day) / HOUR;
      const kz = (h >= kzAsia.from && h < kzAsia.to) ? kzAsia
        : (h >= kzLondon.from && h < kzLondon.to) ? kzLondon
          : (h >= kzNyAm.from && h < kzNyAm.to) ? kzNyAm
            : (h >= kzNyPm.from && h < kzNyPm.to) ? kzNyPm : null;
      if (kz) {
        const lastZ = zones[zones.length - 1];
        if (lastZ && lastZ.day === day && lastZ.label === kz.label) lastZ.to = i;
        else zones.push({ key: day + '|' + kz.label, label: kz.label, color: kz.color, from: i, to: i, day });
        zoneStart = day + kz.from * HOUR;
        zoneEnd = day + kz.to * HOUR;
      }
    }
    const fvgs = recentFvgs(list, n - 300, 4, true);
    const result = indicator.payloadOnly ? [] : emptyRows(n);
    return stash(list, result, { name: ICT.name, zones: zones.slice(-12), fvgs, n });
  },
};

/* -------------------------- 4. 波段与中期结构（HTF） -------------------------- */

const HTF = {
  name: 'SMC_HTF',
  get shortName() { return tr('smc.short.htf'); },
  series: 'price',
  precision: 2,
  calcParams: [1],
  figures: [{ key: 'v', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) }],
  calc: (list, indicator) => {
    const hours = Math.max(1, Math.min(24, Number(indicator.calcParams?.[0]) || 1));
    const { bars: htf, from } = htfBuckets(list, hours * HOUR, indicator.calculationState, indicator.changedFrom);
    const { events, pivots: pv } = structure(htf, 3, indicator.calculationState, from);
    // HTF 时间 → 当前周期 index
    const tsToIndex = (ts) => {
      let lo = 0, hi = list.length - 1, best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (barTime(list[mid]) <= ts) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return best;
    };
    const swings = pv.slice(-6).map(p => ({ type: p.type, price: p.price, i: tsToIndex(htf[p.i].timestamp) }));
    const lastEv = events.slice(-3).map(e => ({
      kind: e.kind, dir: e.dir, price: e.price,
      from: tsToIndex(htf[e.from].timestamp), i: tsToIndex(htf[e.i].timestamp),
      ob: (() => {
        const ob = findOb(htf, Math.max(0, e.from), e.i, e.dir);
        if (!ob) return null;
        for (let k = e.i; k < htf.length; k++) {
          if (ob.dir === 1 ? htf[k].low <= ob.top : htf[k].high >= ob.bottom) { ob.to = k; break; }
        }
        return { ...ob, from: tsToIndex(htf[ob.from].timestamp), to: ob.to != null ? tsToIndex(htf[ob.to].timestamp) : null };
      })()
    }));
    const result = indicator.payloadOnly ? [] : emptyRows(list.length);
    return stash(list, result, { name: HTF.name, hours, swings, events: lastEv, n: list.length });
  },
};

export const SMC_INDS = [FVG, MST, ICT, HTF];
export { px, py, visibleIdx, inView, payloadOf, stash, drawRect, drawLine, drawTag, atr, bucket, DAY, HOUR };

let _done = false;
export function registerSmcIndicators(K) {
  if (_done || !K?.registerIndicator) return 0;
  let n = 0;
  for (const tpl of SMC_INDS) {
    try { K.registerIndicator(tpl); n++; } catch (e) { console.warn('[smc]', tpl.name, e?.message); }
  }
  _done = true;
  return n;
}
