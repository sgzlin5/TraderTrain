import { t as tr } from './i18n.js';
// 指标层（Vela 版，P4 第一批）：
// 1) 纯 calc 指标 → registerNativeIndicator 通用适配器（复用 customIndicators.js 的 calc，
//    figures → SeriesSpec，零重写）；
// 2) Pine 桥（D1）：registerEngine('pine', PineEngine) + D7 isconfirmed 预处理 +
//    D8 importResolver（接本项目「Pine 库」，见 VELA-PINETS-COVERAGE §5）。
// SMC×5 / flow×4 的 calc 返回 overlay 对象池（走 boxes/labels 输出分支）= P4 第二批。
import { CUSTOM_INDS } from './customIndicators.js';
import { SMC_INDS } from './smc.js';
import { FLOW_INDS } from './flow.js';
import { OSC_INDS } from './oscIndicators.js';
import { libList, rememberPine, forgetPine } from './pine.js';
import { kvGet } from './db.js';
import { setFlow, setCanvas, setArgs, canvasOf, argsOf, layer, flow, hasFlow, dropLayer, countFrame, pushTrace, setKick, tradeMarksOf, btTradesOf } from './layerBus.js';
import { itemsToPrimitives } from './smcNative.js';
import {
  addNativeType, nativeTypes, supportedNames, calcLen,
  setFigures, setLastValue, setRows, styleOverride,
  setPine, pineOf, dropPine
} from './indState.js';

const V = () => window.VelaSDK;
// Renderer mount supplies only a canvas. Associate it with the wired chart by
// walking DOM parents; WeakMap avoids retaining chart cells after disposal.
const chartRoots = new WeakMap();
/** Register the cell before app.mount(): Vela may mount layers in its constructor. */
export function registerChartRoot(app) {
  if (!app?.container) return;
  chartRoots.set(app.container, app);
  if (app.chart?.container) chartRoots.set(app.chart.container, app);
}
function chartForCanvas(canvas) {
  for (let node = canvas; node; node = node.parentNode || node.host) {
    const app = chartRoots.get(node);
    if (app) return app.chart || null;
  }
  return null;
}
const LINE_STYLE_MAP = { solid: 'solid', dashed: 'dashed', dotted: 'dotted', dash: 'dashed', dot: 'dotted' };

// All ordinary indicator instances on a chart share the normalized bar
// snapshot. Vela may replace or mutate the canonical array, so compare the
// actual fields even when it returns the same array reference.
const nativeInputs = new WeakMap();
function nativeInput(ctx, previous, bars = ctx.bars() || []) {
  const scope = ctx.data;
  const shared = scope && (typeof scope === 'object' || typeof scope === 'function');
  const old = shared ? nativeInputs.get(scope) : previous;
  const oldBars = old?.bars || [];
  const limit = Math.min(bars.length, oldBars.length);
  let from = 0;
  for (; from < limit; from++) {
    const a = bars[from], b = oldBars[from];
    if (a.time !== b.timestamp || a.open !== b.open || a.high !== b.high ||
        a.low !== b.low || a.close !== b.close || (a.volume || 0) !== b.volume) break;
  }
  if (old && from === bars.length && from === oldBars.length) return old;
  const normalized = oldBars.slice(0, from);
  let timeChanged = !old || bars.length !== oldBars.length;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    if (b.time !== oldBars[i]?.timestamp) timeChanged = true;
    normalized.push({ timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 });
  }
  const input = { bars: normalized, times: timeChanged ? normalized.map(b => b.timestamp) : old.times,
    revision: (old?.revision || 0) + 1, from };
  if (shared) nativeInputs.set(scope, input);
  return input;
}

// Vela 0.11's emit takes a full, index-aligned series. Reuse unchanged point
// objects and shallow-copy only a series whose data actually changed.
function seriesPoints(times, rows, key, previous, from) {
  const start = previous ? Math.min(from, previous.length, rows.length) : 0;
  let points = previous?.length === rows.length ? previous : (previous?.slice(0, start) || []);
  if (points !== previous) points.length = rows.length;
  for (let i = start; i < rows.length; i++) {
    const time = times[i], value = rows[i]?.[key] ?? null;
    const old = previous?.[i];
    if (old && old.time === time && Object.is(old.value, value)) {
      if (points !== previous) points[i] = old;
      continue;
    }
    if (points === previous) points = previous.slice();
    points[i] = { time, value };
  }
  return points;
}

/** klinecharts figure → SeriesSpec（线/圆点） */
function figToSeries(scope, tpl, fig, times, rows, paramsHash, previous, from) {
  const st = (typeof fig.styles === 'function' ? fig.styles(undefined, undefined) : fig.styles) || {};
  const kind = fig.type === 'circle' ? 'circles' : (fig.type === 'bar' ? 'histogram' : 'line');
  publishLast(scope, tpl, fig, rows);
  return {
    id: `tt-${tpl.name.toLowerCase()}-${fig.key}-${paramsHash}`,
    title: (fig.title || fig.key).replace(/:\s*$/, '').replace(/:\s*/, ''),
    kind,
    points: seriesPoints(times, rows, fig.key, previous, from),
    style: {
      color: styleOverride(scope, tpl.name, fig.key)?.color || st.color || '#8adeff',
      width: styleOverride(scope, tpl.name, fig.key)?.size ?? st.size ?? 1,
      lineStyle: LINE_STYLE_MAP[st.style] || 'solid'
    }
  };
}

/** 旧口径 calcParams 长度决定线数：只改了 1 个参数就只留第 1 条线 */
function sliceFigs(scope, tpl) {
  const all = tpl.figures || [];
  const n = calcLen(scope, tpl.name);
  return (Number.isFinite(n) && n > 0) ? all.slice(0, n) : all;
}

/** 发布「指标 → 图形 key / 默认色」，供覆盖与自检查证 */
function publishFigures(tpl) {
  const defs = (tpl.figures || []).filter((f) => f.key).map((f) => {
    const st = (typeof f.styles === 'function' ? f.styles(undefined, undefined) : f.styles) || {};
    const ty = f.type === 'bar' ? 'bar' : (f.type === 'circle' ? 'circle' : 'line');
    return { key: f.key, title: (f.title || '').trim(), type: ty, color: st.color || '#8adeff', size: st.size ?? 1 };
  });
  setFigures(tpl.name, defs);
}

/** 末根有效值快照：内核句柄不暴露 result，图例数值从这里取 */
function publishLast(scope, tpl, fig, rows) {
  let v = null;
  for (let i = rows.length - 1; i >= 0 && i >= rows.length - 400; i--) {
    const r = rows[i];
    if (r && r[fig.key] != null) { v = r[fig.key]; break; }
  }
  setLastValue(scope, tpl.name, fig.key, v);
}

let _registered = false;
/** 已注册的 native 指标类型（自检/面板用它回答「注册了吗」，替代旧 window.klinecharts 查询） */
export { nativeTypes };
/** 去掉 TT_ 前缀的旧名列表（旧口径断言用） */
export function supportedLegacyNames() { return supportedNames(); }
/** 把 CUSTOM_INDS（PDHL/ORB/AVWAP/EMA/RMA/ZLEMA）注册成 Vela native indicators */
export function registerNativeVelaIndicators() {
  const { registerNativeIndicator } = V() || {};
  if (_registered || typeof registerNativeIndicator !== 'function') return 0;
  let n = 0;
  for (const tpl of CUSTOM_INDS) {
    try {
      registerNativeIndicator({
        type: 'TT_' + tpl.name,
        title: tpl.shortName || tpl.name,
        paneHint: tpl.series === 'price' ? 'price' : 'new',
        overlay: tpl.series === 'price',
        multiInstance: false,
        inputsSchema() {
          return (tpl.calcParams || []).map((def, i) => ({
            key: 'p' + i, title: tr('velaInd.paramTitle', { n: i + 1 }), type: 'number', default: def
          }));
        },
        defaultInputs() {
          const o = {};
          (tpl.calcParams || []).forEach((d, i) => { o['p' + i] = d; });
          return o;
        },
        create() {
          return {
            start(ctx, inputs) { this.stop(); this._ctx = ctx; this._inputs = inputs; this._run(); },
            stop() {
              this._ctx = null; this._inputs = null; this._input = null;
              this._params = null; this._rows = null; this._points = null;
            },
            onBars() { if (this._ctx) this._run(); },
            setInputs(inputs) { this._inputs = inputs; this._run(true); },
            resume() { this._run(true); },
            _run(force = false) {
              const ctx = this._ctx;
              if (!ctx) return;
              const old = this._input;
              const input = nativeInput(ctx, old);
              const params = (tpl.calcParams || []).map((d, i) => this._inputs?.['p' + i] ?? d);
              const sameParams = this._params && params.length === this._params.length &&
                params.every((value, i) => Object.is(value, this._params[i]));
              if (!force && sameParams && old === input && this._rows) return;
              const options = { params, calcParams: params };
              let rows = [], from = 0, valid = false;
              try {
                if (sameParams && old === input && this._rows) {
                  rows = this._rows;
                  from = rows.length;
                } else if (sameParams && this._rows && old?.bars.length &&
                    typeof tpl.calcTail === 'function' && input.revision === old.revision + 1 &&
                    input.bars.length >= old.bars.length && input.from >= old.bars.length - 1 &&
                    input.from < input.bars.length && input.times[old.bars.length - 1] === old.times.at(-1)) {
                  ({ rows, from } = tpl.calcTail(input.bars, options, this._rows, input.from));
                } else {
                  rows = tpl.calc(input.bars, options) || [];
                }
                valid = true;
              } catch (e) { console.warn('[vela-ind]', tpl.name, e?.message); }
              const ph = params.join('-').replace(/\./g, '_') || 'd';
              // 逐根结果快照：旧口径按 ind.result[i] 读值，内核句柄不给，这里自己留一份
              setRows(ctx.data, tpl.name, null, rows, input.times);
              const series = [];
              const points = new Map();
              for (const fig of sliceFigs(ctx.data, tpl)) {
                if (!fig?.key) continue;
                try {
                  const spec = figToSeries(ctx.data, tpl, fig, input.times, rows, ph, this._points?.get(fig.key), from);
                  points.set(fig.key, spec.points);
                  series.push(spec);
                } catch (e) { console.warn('[vela-ind:fig]', tpl.name, fig.key, e?.message); }
              }
              this._input = input; this._params = params;
              this._rows = valid ? rows : null; this._points = points;
              ctx.emit({ series });
            }
          };
        }
      });
      addNativeType('TT_' + tpl.name);
      publishFigures(tpl);
      n++;
    } catch (e) { console.warn('[vela-ind:reg]', tpl.name, e?.message); }
  }
  _registered = true;
  return n;
}

/* ---------------- SMC×4 + FLOW_VOL：payload → 原语 / 像素载荷 ---------------- */
// SMC 的 calc 返回 rows（含 __smc 载荷：zones/events/swings/eq/fvgs），旧方案由 smcRender
// 用 overlay 池画 rect/hline/tag；Vela 下直接 emit 数据空间原语（xloc=bar_time），坐标零换算。
const SMC_BULL = '#5fe3c0';
const SMC_BEAR = '#ff6f85';
const SMC_WARN = '#ffc36b';
let _smcSeq = 0;

/** payload → items（box/line/tag，绝对时间；逐条移植 smcRender 的 drawFvg/drawIct/drawHtf/drawMst） */
function smcPayloadToItems(name, p, biz) {
  const ts = (i) => biz[Math.max(0, Math.min(biz.length - 1, i))]?.time ?? 0;
  const lastI = p.n ? p.n - 1 : biz.length - 1;
  const items = [];
  const box = (t1, v1, t2, v2, bg, border) => {
    if (t1 == null || t2 == null || !Number.isFinite(v1) || !Number.isFinite(v2)) return;
    items.push({ t: 'box', x1: Math.min(t1, t2), y1: Math.max(v1, v2), x2: Math.max(t1, t2), y2: Math.min(v1, v2), bg, border: border ?? bg });
  };
  const line = (t1, p1, t2, p2, color, style, width) => {
    if (t1 == null || t2 == null) return;
    items.push({ t: 'line', x1: t1, y1: p1, x2: t2, y2: p2, color, dash: style === 'dotted' ? [1, 3] : [5, 4], w: width ?? 1 });
  };
  const tag = (t, price, text, color) => {
    if (t == null || !Number.isFinite(price)) return;
    items.push({ t: 'tag', x: t, y: price, text, color });
  };
  const fill = (dir) => (dir === 1 || dir === true ? 'rgba(95,227,192,.12)' : 'rgba(255,111,133,.12)');
  const bord = (dir) => (dir === 1 || dir === true ? SMC_BULL : SMC_BEAR);

  if (name === 'SMC_FVG') {
    for (const z of p.zones || []) {
      const bull = z.inverse ? z.dir === -1 : z.dir === 1;
      box(ts(z.from), z.top, ts(z.closed != null ? z.closed : lastI), z.bottom, fill(bull), bord(bull));
      tag(ts(z.from), Math.min(z.top, z.bottom), z.inverse ? 'IFVG' : 'FVG', bord(bull));
    }
  } else if (name === 'SMC_ICT') {
    let lo = Infinity, hi = -Infinity;
    for (const b of biz) { if (b.low < lo) lo = b.low; if (b.high > hi) hi = b.high; }
    const pad = (hi - lo) * 0.04 || 1;
    for (const z of p.zones || []) {
      box(ts(z.from), hi + pad, ts(z.to + 1), lo - pad, z.color, 'transparent');
      tag(ts(z.from + 1), hi + pad, z.label, 'rgba(205,218,230,.9)');
    }
    for (const z of p.fvgs || []) {
      box(ts(z.from), z.top, ts(lastI), z.bottom, fill(z.dir), bord(z.dir));
    }
  } else if (name === 'SMC_HTF') {
    for (const s of p.swings || []) {
      const c = s.type === 'H' ? 'rgba(255,111,133,.55)' : 'rgba(95,227,192,.55)';
      line(ts(s.i), s.price, ts(lastI), s.price, c, 'dotted', 1);
      tag(ts(s.i), s.price, `${p.hours}H ${s.type === 'H' ? 'SH' : 'SL'}`, c);
    }
    for (const e of p.events || []) {
      const c = e.dir === 1 ? SMC_BULL : SMC_BEAR;
      line(ts(e.from), e.price, ts(e.i), e.price, c, 'dashed', 1.4);
      tag(ts(e.i), e.price, `${p.hours}H ${e.kind}`, c);
      if (e.ob) box(ts(e.ob.from), e.ob.top, ts(e.ob.to != null ? e.ob.to : lastI), e.ob.bottom, fill(e.ob.dir), bord(e.ob.dir));
    }
  } else if (name === 'SMC_MST') {
    for (const e of p.events || []) {
      const c = e.dir > 0 ? SMC_BULL : SMC_BEAR;
      line(ts(e.from), e.price, ts(e.i), e.price, c, 'dashed', 1);
      tag(ts(e.i), e.price, e.kind, c);
      if (e.ob) {
        box(ts(e.ob.from), e.ob.top, ts(e.ob.to != null ? e.ob.to : lastI), e.ob.bottom, fill(e.ob.dir), bord(e.ob.dir));
        tag(ts(e.ob.from), e.ob.top, 'OB', bord(e.ob.dir));
      }
    }
    for (const q of p.eq || []) {
      line(ts(q.from), q.price, ts(q.to != null ? q.to : lastI), q.price, SMC_WARN, 'dashed', 1);
      tag(ts(q.from), q.price, q.type === 'H' ? 'EQH' : 'EQL', SMC_WARN);
    }
  }
  return items;
}

/** 交易标记层：host 通过 layerBus.setTradeMarks 写 { entry, sl, tp, side, qty }，层画
 *  入场/SL/TP 全宽虚线 + 右缘方向 chip（多绿/空红）。R14 同路自绘。 */
export function registerTradeMarksLayer() {
  const { registerRendererLayer } = V() || {};
  if (typeof registerRendererLayer !== 'function') return;
  try {
    registerRendererLayer({
      id: 'TT_TRADE_MARKS',
      placement: 'above-data',
      create() {
        let canvas = null, chart = null;
        return {
          mount(cv) { canvas = cv; chart = chartForCanvas(cv); if (chart) setCanvas('TT_TRADE_MARKS', cv, chart); },
          render(args) {
            if (!chart) { chart = chartForCanvas(canvas); if (chart) setCanvas('TT_TRADE_MARKS', canvas, chart); }
            if (!chart) return;
            try { paintTradeMarks(args, canvas, chart); } catch {}
          }
        };
      }
    });
  } catch (e) { console.warn('[vela:marks-layer]', e?.message); }
}

function paintTradeMarks(args, cv, chart) {
  const t = tradeMarksOf(chart);
  if (!cv) return;
  const ctx2 = cv.getContext('2d');
  const dpr = cv.clientWidth ? cv.width / cv.clientWidth : 1;
  ctx2.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2.clearRect(0, 0, cv.width, cv.height);
  const sc = args.scale, bd = args.bounds;
  if (!t || !sc || !bd) return;
  const Y = (v) => {
    const lo = sc.min, hi = sc.max;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) return NaN;
    return bd.top + (1 - (v - lo) / (hi - lo)) * bd.height;
  };
  const W = cv.clientWidth;
  const line = (v, color) => {
    const y = Y(v);
    if (!Number.isFinite(y)) return;
    ctx2.strokeStyle = color; ctx2.lineWidth = 1; ctx2.setLineDash([5, 4]);
    ctx2.beginPath(); ctx2.moveTo(0, y); ctx2.lineTo(W, y); ctx2.stroke(); ctx2.setLineDash([]);
  };
  const bull = t.side === 'long';
  const main = bull ? '#5fe3c0' : '#ff6f85';
  if (t.entry != null) line(t.entry, main);
  if (t.sl != null) line(t.sl, '#ff6f85');
  if (t.tp != null) line(t.tp, '#5fe3c0');
  if (t.entry != null) {
    const y = Y(t.entry);
    const text = `${bull ? tr('velaInd.trade.long') : tr('velaInd.trade.short')} ${t.qty ?? ''}`;
    ctx2.font = '10px ui-monospace, Menlo, Consolas, monospace';
    const w = ctx2.measureText(text).width + 8;
    ctx2.fillStyle = 'rgba(6,12,20,.78)'; ctx2.fillRect(W - w - 4, y - 9, w, 14);
    ctx2.strokeStyle = main; ctx2.strokeRect(W - w - 4, y - 9, w, 14);
    ctx2.fillStyle = main; ctx2.fillText(text, W - w, y + 2);
  }
}

/** 回测成交层：host 通过 layerBus.setBtTrades 写 { trades:[{t0,p0,t1,p1,side,pnl,open}] }
 *  画入场三角 + 出场方块 + 连线（盈绿亏红），时间轴用内核 coords.timeToX。 */
export function registerBtTradesLayer() {
  const { registerRendererLayer } = V() || {};
  if (typeof registerRendererLayer !== 'function') return;
  try {
    registerRendererLayer({
      id: 'TT_BT_TRADES',
      placement: 'above-data',
      create() {
        let canvas = null, chart = null;
        return {
          mount(cv) { canvas = cv; chart = chartForCanvas(cv); if (chart) setCanvas('TT_BT_TRADES', cv, chart); },
          render(args) {
            if (!chart) { chart = chartForCanvas(canvas); if (chart) setCanvas('TT_BT_TRADES', canvas, chart); }
            if (!chart) return;
            try {
              setArgs('TT_BT_TRADES', args, chart);
              paintBtTrades(args, canvas, chart);
            } catch {}
          }
        };
      }
    });
  } catch (e) { console.warn('[vela:bt-trades-layer]', e?.message); }
}

/** 手动重画（host 改了成交包后调用；没有渲染帧时也能立刻上屏） */
export function repaintBtTrades(chart) {
  const args = argsOf('TT_BT_TRADES', chart);
  const cv = canvasOf('TT_BT_TRADES', chart);
  if (!args || !cv) return false;
  try { paintBtTrades(args, cv, chart); return true; } catch { return false; }
}

function paintBtTrades(args, cv, chart) {
  const pack = btTradesOf(chart);
  if (!cv) return;
  const ctx2 = cv.getContext('2d');
  const dpr = cv.clientWidth ? cv.width / cv.clientWidth : 1;
  ctx2.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2.clearRect(0, 0, cv.width, cv.height);
  const list = pack && Array.isArray(pack.trades) ? pack.trades : null;
  if (!list || !list.length) return;
  const sc = args.scale, bd = args.bounds, co = args.coords;
  if (!sc || !bd || !co || typeof co.timeToX !== 'function') return;
  const lo = sc.min, hi = sc.max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) return;
  const Y = (v) => bd.top + (1 - (v - lo) / (hi - lo)) * bd.height;
  const X = (t) => { try { return co.timeToX(t); } catch { return NaN; } };
  const W = cv.clientWidth;
  const WIN = '#5fe3c0', LOSS = '#ff6f85', LONG = '#3fb6a3', SHORT = '#d9566c', EDGE = '#0d1117';
  ctx2.lineWidth = 1.4;
  const few = list.length <= 15;          // 笔数少时标盈亏数字，多时只画几何
  ctx2.font = '9px ui-monospace,Menlo,monospace';
  ctx2.textAlign = 'left'; ctx2.textBaseline = 'middle';
  for (const t of list) {
    const x0 = X(t.t0), y0 = Y(t.p0);
    const hasExit = t.t1 != null && t.p1 != null;
    const x1 = hasExit ? X(t.t1) : NaN;
    const y1 = hasExit ? Y(t.p1) : NaN;
    if (!Number.isFinite(x0) || !Number.isFinite(y0)) continue;
    const vis0 = x0 > -60 && x0 < W + 60;
    const vis1 = Number.isFinite(x1) && x1 > -60 && x1 < W + 60;
    if (!vis0 && !vis1) continue;
    const sideCol = t.side === 'short' ? SHORT : LONG;
    const ok = (Number(t.pnl) || 0) >= 0;
    if (hasExit && Number.isFinite(x1) && Number.isFinite(y1)) {
      // 持仓区间：入场 → 出场
      ctx2.strokeStyle = ok ? WIN : LOSS;
      ctx2.globalAlpha = 0.85;
      ctx2.beginPath(); ctx2.moveTo(x0, y0); ctx2.lineTo(x1, y1); ctx2.stroke();
      ctx2.globalAlpha = 1;
      // 出场方块（描边保证在浅色 K 线上也看得清）
      ctx2.fillStyle = ok ? WIN : LOSS;
      ctx2.fillRect(x1 - 3.2, y1 - 3.2, 6.4, 6.4);
      ctx2.strokeStyle = EDGE; ctx2.lineWidth = 1;
      ctx2.strokeRect(x1 - 3.2, y1 - 3.2, 6.4, 6.4);
      ctx2.lineWidth = 1.4;
      if (few && Number.isFinite(t.pnl)) {
        ctx2.fillStyle = ok ? WIN : LOSS;
        const txt = (ok ? '+' : '') + (Number(t.pnl)).toFixed(1);
        ctx2.fillText(txt, x1 + 6, y1);
      }
    }
    // 入场三角：多朝上（贴 K 线下沿）、空朝下（贴上沿）
    if (vis0) {
      const d = t.open ? 5.5 : 7;
      ctx2.beginPath();
      if (t.side === 'short') { ctx2.moveTo(x0, y0 - d * 0.25); ctx2.lineTo(x0 - d, y0 - d * 1.9); ctx2.lineTo(x0 + d, y0 - d * 1.9); }
      else { ctx2.moveTo(x0, y0 + d * 0.25); ctx2.lineTo(x0 - d, y0 + d * 1.9); ctx2.lineTo(x0 + d, y0 + d * 1.9); }
      ctx2.closePath();
      ctx2.fillStyle = sideCol; ctx2.fill();
      ctx2.strokeStyle = EDGE; ctx2.lineWidth = 1; ctx2.stroke(); ctx2.lineWidth = 1.4;
    }
  }
  ctx2.setTransform(1, 0, 0, 1, 0, 0);
}

/** SMC 自绘层：只剩 FLOW_VP/WALL/DEPTH 三块像素画派
 *  （SMC 结构已改由 native 原语 emit，见 smcNative.js —— 不再需要 host 侧重算） */
export function registerSmcLayers() {
  const { registerRendererLayer } = V() || {};
  if (typeof registerRendererLayer !== 'function') return 0;
  let n = 0;
  for (const type of ['TT_FLOW_VP', 'TT_FLOW_WALL', 'TT_FLOW_DEPTH']) {
    try {
      registerRendererLayer({
        id: type,
        placement: 'above-data',
        create() {
          const TYPE = type;                    // 闭包：本层的 native type
          let canvas = null, chart = null;
          // 绘制必须是闭包函数：渲染器会包装实例（mount/render），this 上没有自定义方法（实测）
          const paint = (args, cv2) => {
            if (!cv2) return;
            const ctx2 = cv2.getContext('2d');
            ctx2.setTransform(cv2.clientWidth ? cv2.width / cv2.clientWidth : 1, 0, 0, cv2.clientWidth ? cv2.width / cv2.clientWidth : 1, 0, 0);
            ctx2.clearRect(0, 0, cv2.width, cv2.height);
            // [R14] 载荷走 layerBus（0.9.3 的 pushData→scene.nativeData 通了，但层 args.data 装配拿不到）
            if (TYPE.indexOf('TT_FLOW') === 0) { paintFlow(TYPE, args, cv2, chart); return; }   // flow 像素画派
            const d = layer(TYPE, chart);
            if (!d?.items?.length) return;
            const co = args.coords;
            try {
              const s0 = d.items[0];
              pushTrace({
                n: d.items.length, x1: co.timeToX(s0.x1), y1: (() => { try { return Y(s0.y1); } catch (e) { return 'Y-ERR ' + e.message; } })(),
                cvW: cv2.width, cw: cv2.clientWidth, transform: ctx2.getTransform().a
              }, chart);
            } catch (e) { pushTrace('trace-err ' + e.message, chart); }
            const sc = args.scale, bd = args.bounds;
            const X = (t) => co.timeToX(t);
            // coords.priceToY 内部读未接线的 scale（.log undefined）会炸——用 scale(min/max)+bounds 手工映射
            const Y = (v) => {
              if (!sc || !bd) return NaN;
              const min = sc.min, max = sc.max;
              if (!Number.isFinite(min) || !Number.isFinite(max) || max === min) return NaN;
              let f;
              if (sc.log) {
                const lv = Math.log(Math.max(v, 1e-9));
                const lmin = Math.log(Math.max(min, 1e-9)), lmax = Math.log(Math.max(max, 1e-9));
                f = (lv - lmin) / ((lmax - lmin) || 1);
              } else {
                f = (v - min) / (max - min);
              }
              if (sc.invert) f = 1 - f;
              return bd.top + (1 - f) * bd.height;
            };
            ctx2.font = '10px ui-monospace, Menlo, Consolas, monospace';
            for (const it of d.items) {
              if (it.t === 'box') {
                const x1 = X(it.x1), x2 = X(it.x2), y1 = Y(it.y1), y2 = Y(it.y2);
                if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;
                ctx2.fillStyle = it.bg;
                ctx2.fillRect(x1, y1, x2 - x1, y2 - y1);
                ctx2.strokeStyle = it.border;
                ctx2.setLineDash([4, 3]);
                ctx2.lineWidth = 1;
                ctx2.strokeRect(x1, y1, x2 - x1, y2 - y1);
                ctx2.setLineDash([]);
              } else if (it.t === 'line') {
                const x1 = X(it.x1), y1 = Y(it.y1), x2 = X(it.x2), y2 = Y(it.y2);
                if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;
                ctx2.strokeStyle = it.color;
                ctx2.lineWidth = it.w;
                ctx2.setLineDash(it.dash);
                ctx2.beginPath(); ctx2.moveTo(x1, y1); ctx2.lineTo(x2, y2); ctx2.stroke();
                ctx2.setLineDash([]);
              } else if (it.t === 'tag') {
                const x = X(it.x), y = Y(it.y);
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                const w = ctx2.measureText(it.text).width + 8;
                ctx2.fillStyle = it.color;
                ctx2.fillRect(x + 4, y - 8, w, 14);
                ctx2.fillStyle = '#0b1a26';
                ctx2.fillText(it.text, x + 8, y + 3);
              }
            }
          };
          return {
            mount(cv) { canvas = cv; chart = chartForCanvas(cv); if (chart) setCanvas(TYPE, cv, chart); },
            render(args) {
              if (!chart) { chart = chartForCanvas(canvas); if (chart) setCanvas(TYPE, canvas, chart); }
              if (!chart) return;
              try {
                countFrame(TYPE, chart);
                paint(args, canvas);
              } catch (e) {
                // 早期帧 scale/coords 未就绪会炸——吞掉等下一帧，避免整层被拆
                if (!this._warned) { this._warned = true; console.warn('[vela-smc:layer]', e?.message); }
              }
            }
          };
        }
      });
      n++;
    } catch (e) { console.warn('[vela-smc:layer]', type, e?.message); }
  }
  return n;
}

/* ---------------- FLOW_VP/WALL/DEPTH：像素画派（右缘锚定剖面/订单墙/量差） ----------------
   载荷 = flow 模板的 calc __smc（prof/walls），绘制按语义在层内解析像素：
   右缘 = 画布 CSS 宽 - 价格轴余量；Y = args.scale/bounds 手工映射（R14 同款）。 */
const FLOW_C = { WARN: '#ffc36b', ICE: 'rgba(172,234,255,.9)', BULL: '#5fe3c0', BEAR: '#ff6f85' };

function paintFlow(TYPE, args, cv2, chart) {
  const payload = flow(TYPE, chart);
  const ctx2 = cv2.getContext('2d');
  const dpr = cv2.clientWidth ? cv2.width / cv2.clientWidth : 1;
  ctx2.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx2.clearRect(0, 0, cv2.width, cv2.height);
  if (!payload) return;
  const W = cv2.clientWidth, H = cv2.clientHeight;
  const sc = args.scale, bd = args.bounds;
  if (!sc || !bd || max(sc) === min(sc)) return;
  const Y = (v) => {
    const lo = sc.min, hi = sc.max;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) return NaN;
    let f = (v - lo) / (hi - lo);
    if (sc.log) { const lv = Math.log(Math.max(v, 1e-9)); f = (lv - Math.log(Math.max(lo, 1e-9))) / ((Math.log(Math.max(hi, 1e-9)) - Math.log(Math.max(lo, 1e-9))) || 1); }
    if (sc.invert) f = 1 - f;
    return bd.top + (1 - f) * bd.height;
  };
  const line = (x1, y1, x2, y2, color, dash, w) => {
    ctx2.strokeStyle = color; ctx2.lineWidth = w ?? 1; ctx2.setLineDash(dash || []);
    ctx2.beginPath(); ctx2.moveTo(x1, y1); ctx2.lineTo(x2, y2); ctx2.stroke(); ctx2.setLineDash([]);
  };
  const chip = (x, y, text, color, align = 'left') => {
    ctx2.font = '10px ui-monospace, Menlo, Consolas, monospace';
    const w = ctx2.measureText(text).width + 8;
    const x0 = align === 'right' ? x - w : x;
    ctx2.fillStyle = color; ctx2.fillRect(x0, y - 8, w, 14);
    ctx2.fillStyle = '#0b1a26'; ctx2.fillText(text, x0 + 4, y + 3);
  };
  const axisW = 62;

  if (TYPE === 'TT_FLOW_VP') {
    const { prof, hasVolume } = payload;
    if (!prof?.rows?.length) return;
    const width = Math.min(120, Math.max(70, W * 0.12));
    const xRight = W - axisW;
    const weight = hasVolume ? (r) => r.vol : (r) => r.time;
    for (const r of prof.rows) {
      const y = Y(r.price);
      if (!Number.isFinite(y) || y < 0 || y > H) continue;
      const w = Math.max(1, (weight(r) / prof.max) * width);
      ctx2.fillStyle = r.price === prof.poc ? 'rgba(255,195,107,.75)' : 'rgba(172,234,255,.34)';
      ctx2.fillRect(xRight - w, y - 1.8, w, 3.6);
    }
    for (const [price, label, color] of [[prof.poc, 'POC', FLOW_C.WARN], [prof.vah, 'VAH', FLOW_C.ICE], [prof.val, 'VAL', FLOW_C.ICE]]) {
      const y = Y(price);
      if (!Number.isFinite(y)) continue;
      line(xRight - width - 6, y, xRight, y, color, [4, 3], 1);
      chip(xRight - 2, y - 1, `${label} ${price.toFixed(2)}`, color, 'right');
    }
    chip(xRight, 14, hasVolume ? 'VP·VOL' : 'VP·TIME', 'rgba(190,205,220,.85)', 'right');
  } else if (TYPE === 'TT_FLOW_WALL') {
    const { walls, hasVolume } = payload;
    const x0 = W * 0.46, x1 = W - axisW - (hasFlow('TT_FLOW_VP', chart) ? 112 : 0);
    for (const w of walls || []) {
      const y = Y(w.price);
      if (!Number.isFinite(y) || y < 0 || y > H) continue;
      const color = w.side > 0 ? FLOW_C.BULL : w.side < 0 ? FLOW_C.BEAR : FLOW_C.WARN;
      line(x0, y, x1, y, color, [2, 2], 1.4);
      chip(x0 + 4, y - 8, `WALL ×${w.mult.toFixed(1)}${hasVolume ? '' : tr('velaInd.wall.touch')}`, color, 'left');
    }
  } else if (TYPE === 'TT_FLOW_DEPTH') {
    const { prof, hasVolume, last } = payload;
    if (!prof?.rows?.length) return;
    const shift = hasFlow('TT_FLOW_VP', chart) ? 118 : 0;
    const width = Math.min(90, Math.max(56, W * 0.09));
    const xMid = W - 6 - axisW - shift;
    for (const r of prof.rows) {
      const y = Y(r.price);
      if (!Number.isFinite(y) || y < 0 || y > H) continue;
      const diff = r.up - r.down;
      const w = Math.max(1, (Math.abs(diff) / prof.maxDiff) * width);
      ctx2.fillStyle = diff >= 0 ? 'rgba(95,227,192,.5)' : 'rgba(255,111,133,.5)';
      ctx2.fillRect(xMid - w, y - 1.2, w, 2.4);
    }
    line(xMid - width, 4, xMid - width, H - 4, 'rgba(255,255,255,.12)', [], 1);
    if (last != null) {
      const yLast = Y(last);
      if (Number.isFinite(yLast)) {
        line(xMid - width - 4, yLast, xMid, yLast, FLOW_C.WARN, [3, 2], 1);
        chip(xMid - width - 6, yLast, last.toFixed(2), FLOW_C.WARN, 'right');
      }
    }
    chip(xMid, 14, hasVolume ? tr('flow.depth.vol') : tr('flow.depth.time'), 'rgba(190,205,220,.85)', 'right');
  }
}
function min(sc) { return sc?.min; }
function max(sc) { return sc?.max; }

/* ---------------- host 侧 FLOW 计算（喂给像素自绘层） ---------------- */
const WIRED_CHARTS = new WeakSet();
const FLOW_REFRESH = new WeakMap();

/** 主作用域跑 FLOW calc → layerBus（layerBus 是主页面里的载荷通道，每帧读它）。
 *  SMC 结构不再走这条路（native 原语自己 emit），只有 flow 的三块像素画派还留在 host。
 *  由图表事件（load:end / bar / market:changed）触发，200ms 节流。 */
export function updateSmcLayers(app) {
  if (!app?.chart || typeof window === 'undefined') return;
  if (!app.chart.indicators) return;
  let present;
  try { present = new Map((app.chart.indicators() || []).filter(h => h.visible !== false).map(h => [h.nativeType, h])); } catch { return; }
  let wrote = false;
  const cap = app._cursorCap?.();
  const feed = app.feed;
  const forming = app.replayRef?._rendered;
  let refresh = FLOW_REFRESH.get(app.chart);
  if (!refresh) { refresh = new Map(); FLOW_REFRESH.set(app.chart, refresh); }
  const version = [app.periodKey, feed?.mirrorRevision, cap, app._controlledRebuild, app.spanIsForming?.(),
    forming?.timestamp, forming?.open, forming?.high, forming?.low, forming?.close, forming?.volume];
  let bars;
  // FLOW_VP/WALL/DEPTH：像素层载荷（原始 __smc 直接给画派）
  for (const tpl of FLOW_INDS) {
    if (tpl.name === 'FLOW_VOL') continue;
    const type = 'TT_' + tpl.name;
    const key = app.chart;
    const handle = present.get(type);
    if (!handle) {
      refresh.delete(type);
      if (hasFlow(type, key)) { dropLayer(type, key); wrote = true; }
      continue;
    }
    try {
      const inputs = handle.inputValues?.() || {};
      const params = (tpl.calcParams || []).map((value, i) => inputs[`p${i}`] ?? value);
      const stamp = [...version, ...params];
      const previous = refresh.get(type);
      if (feed?.mirrorRevision != null && previous?.feed === feed &&
          hasFlow(type, key) && stamp.every((v, i) => Object.is(v, previous.stamp[i]))) continue;
      if (!bars) {
        bars = app.bars?.allBars() || [];
        if (cap != null && bars.at(-1)?.timestamp > cap) bars = bars.filter(bar => bar.timestamp <= cap);
      }
      if (!bars.length) {
        refresh.delete(type);
        if (hasFlow(type, key)) { setFlow(type, null, key); wrote = true; }
        continue;
      }
      const rows = tpl.calc(bars, { params, calcParams: params, payloadOnly: true }) || [];
      const payload = rows.__smc || null;
      setFlow(type, payload, key);
      refresh.set(type, { feed, stamp });
      wrote = true;
    } catch (e) { console.warn('[vela-flow:host]', tpl.name, e?.message); }
  }
  // 载荷更新后主动触发一帧（静态图无数据帧，层不会自发重绘）
  if (wrote) { try { app.chart.resize?.(); } catch {} }
}

/** 图表事件接线（app.mount 后调一次） */
export function wireSmcLayerTriggers(app) {
  const c = app?.chart;
  if (!c?.on) return;
  registerChartRoot(app);
  if (WIRED_CHARTS.has(c)) return;
  WIRED_CHARTS.add(c);
  let timer = null;
  const kick = () => {
    if (timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      if (app.chart === c) updateSmcLayers(app);
    }, 200);
  };
  const unsubscribes = [];
  for (const ev of ['load:end', 'bar', 'market:changed', 'replay:step', 'replay:tick']) {
    try { unsubscribes.push(c.on(ev, kick)); } catch {}
  }
  app._smcKick = kick;
  setKick(kick, c);   // 面板添加/移除后手动触发
  app._smcDispose = () => {
    clearTimeout(timer);
    timer = null;
    for (const off of unsubscribes) { try { off?.(); } catch {} }
    setKick(null, c);
    FLOW_REFRESH.delete(c);
    WIRED_CHARTS.delete(c);
    app._smcKick = null;
  };
}

/** SMC_FVG/ICT/HTF/MST + MACD/RSI/KDJ/ATR；FLOW_VP/WALL/DEPTH 走像素层，后续批次 */
export function registerSmcVelaIndicators() {
  const { registerNativeIndicator } = V() || {};
  if (typeof registerNativeIndicator !== 'function') return 0;
  let n = 0;
  for (const tpl of [...SMC_INDS, ...FLOW_INDS, ...OSC_INDS]) {
    const isSmc = tpl.name.startsWith('SMC_');
    const stateful = tpl.name === 'SMC_MST' || tpl.name === 'SMC_HTF';
    const hostFlow = tpl.name.startsWith('FLOW_') && tpl.name !== 'FLOW_VOL';
    try {
      registerNativeIndicator({
        type: 'TT_' + tpl.name,
        title: tpl.shortName || tpl.name,
        shortTitle: tpl.shortName || tpl.name,
        paneHint: tpl.series === 'price' ? 'price' : 'new',
        overlay: tpl.series === 'price',
        multiInstance: false,
        inputsSchema() {
          return (tpl.calcParams || []).map((def, i) => ({ key: 'p' + i, title: tr('velaInd.paramTitle', { n: i + 1 }), type: 'number', default: def }));
        },
        defaultInputs() {
          const o = {};
          (tpl.calcParams || []).forEach((d, i) => { o['p' + i] = d; });
          return o;
        },
        create() {
          return {
            start(ctx, inputs) {
              this.stop();
              this._ctx = ctx;
              this._inputs = inputs;
              if (hostFlow) { ctx.emit({ series: [] }); return; }
              this._run();
            },
            stop() {
              this._ctx = null; this._inputs = null; this._input = null;
              this._params = null; this._calculationState = null;
            },
            onBars() { if (this._ctx && !hostFlow) this._run(); },
            setInputs(inputs) { this._inputs = inputs; if (!hostFlow) this._run(true); },
            resume() { if (!hostFlow) this._run(true); },
            _run(force = false) {
              const ctx = this._ctx;
              if (!ctx) return;
              const bars = ctx.bars() || [];
              const params = (tpl.calcParams || []).map((d, i) => this._inputs?.['p' + i] ?? d);
              const old = this._input;
              const input = stateful ? nativeInput(ctx, old, bars) : null;
              const sameParams = this._params && params.every((value, i) => Object.is(value, this._params[i]));
              if (stateful && !force && sameParams && old === input && this._calculationState) return;
              const reusable = stateful && sameParams && this._calculationState && old &&
                (old === input || (input.revision === old.revision + 1 && input.bars.length >= old.bars.length &&
                  input.from >= old.bars.length - 1 && input.times[old.bars.length - 1] === old.times.at(-1)));
              const calculationState = stateful ? (reusable ? this._calculationState : {}) : null;
              const changedFrom = reusable ? (old === input ? input.bars.length : input.from) : 0;
              let rows = [];
              try {
                rows = tpl.calc(input?.bars ?? bars, { params, calcParams: params, payloadOnly: isSmc, calculationState, changedFrom }) || [];
                this._calculationState = calculationState;
              } catch (e) {
                this._calculationState = null;
                console.warn('[vela-smc]', tpl.name, e?.message);
              }
              this._input = input; this._params = params;
              if (isSmc) {
                // SMC 结构由指标自己 emit（boxes/lines/labels）；透明锚 series 只用来
                // 撑起 overlay 标尺与图例行。R14 结案：native 原语在 0.9.3 上能稳定渲染。
                const c = bars[bars.length - 1]?.close ?? 0;
                const anchor = {
                  id: `tt-${tpl.name.toLowerCase()}-anchor`,
                  title: tpl.shortName || tpl.name,
                  kind: 'line',
                  points: [{ time: bars[0]?.time ?? 0, value: c }, { time: bars[bars.length - 1]?.time ?? 0, value: c }],
                  style: { color: 'rgba(0,0,0,0)', width: 1, lineStyle: 'solid' }
                };
                const payload = rows.__smc || null;
                const items = payload ? smcPayloadToItems(tpl.name, payload, bars) : [];
                const prim = itemsToPrimitives(items);
                ctx.emit({ series: [anchor], ...prim });
                return;
              }
              {
                // FLOW_VOL：vu/vd 直方图
                setRows(ctx.data, tpl.name, bars, rows);
                const series = [];
                for (const fig of sliceFigs(ctx.data, tpl)) {
                  if (!fig?.key) continue;
                  publishLast(ctx.data, tpl, fig, rows);
                  series.push({
                    id: `tt-${tpl.name.toLowerCase()}-${fig.key}`,
                    title: (fig.title || fig.key).replace(/:\s*/, ''),
                    kind: fig.type === 'bar' || fig.type === 'histogram' ? 'histogram' : 'line',
                    points: rows.map((r, i) => ({ time: bars[i].time, value: r && r[fig.key] != null ? r[fig.key] : null })),
                    style: { color: styleOverride(ctx.data, tpl.name, fig.key)?.color || (typeof fig.styles === 'function' ? fig.styles() : fig.styles)?.color || '#8adeff', width: styleOverride(ctx.data, tpl.name, fig.key)?.size ?? 1, lineStyle: 'solid', ...(fig.type === 'bar' || fig.type === 'histogram' ? { base: 0 } : {}) }
                  });
                }
                // 之前这里写的是 out.series = series / ctx.emit(out)，而 out 在该作用域根本没定义
                // → 任何带 figures 的自编指标（FLOW_VOL 等）一算就 ReferenceError，图上什么都不出
                ctx.emit({ series });
              }
            }
          };
        }
      });
      addNativeType('TT_' + tpl.name);
      publishFigures(tpl);
      n++;
    } catch (e) { console.warn('[vela-smc:reg]', tpl.name, e?.message); }
  }
  return n;
}

/* ---------------- D7：barstate.isconfirmed → not barstate.islast ---------------- */
/** 主线口径：末根（正在走的那根）不算确认。一行源码替换（P4-a 探针验证，见 COVERAGE §5 #13）。 */
export function preprocessPineV(src) {
  return String(src || '').replace(/barstate\.isconfirmed/g, 'not barstate.islast');
}

/* ---------------- D8：importResolver 接本项目「Pine 库」 ---------------- */
/** import 的 user/name/version → Pine 库条目源码；未命中返回 null（引擎报错原文透传 UI）。 */
export async function resolvePineImport(path) {
  try {
    const libs = await libList();
    const hit = (libs || []).find(x => x.path === path || x.name === path || `local/${x.name}/1` === path);
    if (hit) { const src = hit.src || (await kvGet('pine:lib:' + hit.id))?.src; if (src) return src; }
    const raw = await kvGet('pine:lib');
    const list = Array.isArray(raw) ? raw : [];
    const hit2 = list.find(x => x.path === path || x.name === path);
    return hit2 ? (hit2.src || null) : null;
  } catch { return null; }
}

/* ---------------- Pine 管理器（Vela 版） ---------------- */
/** 内核报错里的行号（与 pine.js 旧口径同一套正则） */
function pineErrLine(msg) {
  const s = String(msg || '');
  const m = s.match(/line[^\d]*(\d+)/i) || s.match(/\sat\s+(\d+):(\d+)/);
  return m ? Number(m[1]) : null;
}

/** 公开面 = 旧 pine.js 的 PineManager（apply/list/remove/compute/clear/symbol/findByIndName） */
/** Pine 指标快照：indState 里按 indName 存 { names, data:[{key:val}], lines } */
function publishPine(chart, item, plots, entry) {
  const rec = pineOf(chart, item.indName) || setPine(chart, item.indName, {
    kernelId: item.kernelId, names: item.names, data: [], lines: []
  });
  rec.kernelId = item.kernelId;
  rec.names = item.names;
  rec.name = item.name;              // 脚本名（图例/面板标题用）
  const snap = {};
  for (const k of Object.keys(plots || {})) snap[k] = plots[k];
  if (Object.keys(snap).length) {
    const last = rec.data[rec.data.length - 1];
    // 同一根重复推（流式）就覆盖，别把数组撑爆
    if (last && JSON.stringify(last) === JSON.stringify(snap)) { /* noop */ }
    else rec.data.push(snap);
    if (rec.data.length > 4000) rec.data.splice(0, rec.data.length - 4000);
  }
  const st = (entry && entry.lineStyles) || [];
  rec.lines = item.names.map((n, i) => ({
    key: n, color: st[i]?.color || null, size: st[i]?.size ?? 1, style: st[i]?.style || 'solid', hidden: !!st[i]?.hidden
  }));
}

export class PineManagerV {
  constructor(chart, storageKey) {
    this.chart = chart;
    this.storageKey = storageKey;
    this.symbol = null;
    this.items = [];
    this._engine = null;
  }

  /** 注册 Pine 引擎（app.mount 后调一次；D8 resolver 接 Pine 库） */
  async ensureEngine() {
    if (this._engine || !this.chart) return this._engine;
    const { PineEngine } = V() || {};
    if (!PineEngine) return null;
    try {
      this._engine = new PineEngine({
        importResolver: async (path) => await resolvePineImport(path)
      });
      this.chart.registerEngine('pine', this._engine);
    } catch (e) { console.warn('[vela-ind:engine]', e?.message); }
    return this._engine;
  }

  list() { return this.items; }

  findByIndName(indName) { return this.items.find((x) => x.indName === indName) || null; }

  appliedRecords() {
    return this.items.filter(item => item.id && item.src).map(({ id, name, src, overlay, inputs, lineStyles }) =>
      ({ id, name, src, overlay, inputs, lineStyles }));
  }

  async withExecutionPaused(change) {
    if (!this.items.length) return change();
    const visible = new Map((this.chart.indicators() || [])
      .filter(handle => handle.visible !== false && typeof handle.setVisible === 'function')
      .map(handle => [handle.id, handle]));
    const paused = this.items.filter(item => visible.has(item.kernelId));
    try {
      for (const item of paused) visible.get(item.kernelId).setVisible(false);
      return await change();
    } finally {
      for (const item of paused) {
        if (this.items.includes(item)) visible.get(item.kernelId).setVisible(true);
      }
    }
  }

  /** 编译/上图。entry = {id, name, src, inputs, lineStyles, overlay}，bars 参数兼容旧签名（忽略，Vela 自管数据） */
  async apply(entry) {
    if (!this.chart) return { ok: false, error: tr('velaInd.err.chartNotReady') };
    await this.ensureEngine();
    // 同一个脚本 id 重复 runScript 会被内核拒绝（返回 null）→ 新版成功后再摘掉上一版
    this._resById = this._resById || {};
    const prev = entry.id ? this._resById[entry.id] : null;
    const prevItem = entry.id ? this.items.find(x => x.id === entry.id) : null;
    const src = preprocessPineV(entry.src);
    try {
      const scriptId = prev && entry.id
        ? `${entry.id}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
        : (entry.id || `pine${Date.now().toString(36)}`);
      const res = await this.chart.runScript(src, {
        id: scriptId,
        ...(entry.inputs ? { inputs: entry.inputs } : {})
      });
      if (!res || res.ok === false) {
        const msg = String((res && (res.error?.message || res.error)) || tr('velaInd.err.runScriptFailed'));
        return { ok: false, error: msg.slice(0, 400), line: pineErrLine(msg) };
      }
      if (prev) {
        try { await (prev.remove || prev.run?.remove)?.(); } catch {}
        delete this._resById[entry.id];
      }
      if (prevItem) {
        try { prevItem._off?.(); } catch {}
        if (!prev) this.items = this.items.filter(x => x.id !== prevItem.id);
      }
      // Vela 的 runScript 只回最新一根：{ ok, run:{ id, title, plots:{...} }, onUpdate, remove }
      const run = res.run || {};
      const names = Object.keys(run.plots || {});
      const kid = run.id || res.id || scriptId;
      const item = {
        id: entry.id || kid,
        name: entry.name || tr('velaInd.pineDefaultName'),
        indName: 'PINE_' + kid,
        kernelId: kid,
        names,
        overlay: run.kind !== 'indicator' ? true : (entry.overlay ?? true),
        series: [],
        title: run.title || entry.name || tr('velaInd.pineDefaultName'),
        // 自留一份源码与入参：刷新恢复不依赖指标库（库里被删/被同名覆盖都不影响图上这份）
        src: entry.src || '',
        inputs: entry.inputs || {},
        lineStyles: entry.lineStyles || []
      };
      // 逐根快照 + 流式更新：内核不给全量 result，这里按 bar 去重累积（图例/自检读它）
      publishPine(this.chart, item, run.plots || {}, entry);
      // 刷新后要能认出「这个内核指标是哪个脚本」：写 pine:map（旧口径同样一份）
      if (!this.storageKey) {
        try { await rememberPine(item.indName, { id: entry.id, name: item.name }); } catch {}
      }
      try {
        item._res = res;
        this._resById[entry.id] = res;
        if (typeof res.onUpdate === 'function') {
          item._off = res.onUpdate((u) => { publishPine(this.chart, item, (u && u.plots) || {}, entry); });
        }
      } catch {}
      this.items = this.items.filter(x => x.id !== item.id);
      this.items.push(item);
      return { ok: true, names, overlay: item.overlay, title: item.title, plots: run.plots || null, warnings: run.warnings || [] };
    } catch (e) {
      const msg = String(e?.message || e);
      return { ok: false, error: msg.slice(0, 400), line: pineErrLine(msg) };
    }
  }

  /** 检查（不落图）：与 apply 走同一条路 —— 同一个 ensureEngine、同一份 preprocessPineV、
   *  同一个 chart.runScript，成功后立刻 remove。所以「检查通过」等价于「应用能起」，
   *  不再有 PineTS 说能跑、内核说不能的第二份口径。返回 { ok, names, title, overlay, line, error }。 */
  async check(entry) {
    if (!this.chart) return { ok: false, error: tr('velaInd.err.chartNotReady') };
    await this.ensureEngine();
    const src = preprocessPineV(entry.src);
    // 一次性 id：不占用指标列表、不写 pine:map、不影响已挂的同名脚本
    const id = 'chk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    try {
      const res = await this.chart.runScript(src, {
        id,
        ...(entry.inputs ? { inputs: entry.inputs } : {})
      });
      if (!res || res.ok === false) {
        const msg = String((res && (res.error?.message || res.error)) || tr('velaInd.err.runScriptFailed'));
        return { ok: false, error: msg.slice(0, 400), line: pineErrLine(msg) };
      }
      const run = res.run || {};
      const out = {
        ok: true,
        names: Object.keys(run.plots || {}),
        title: run.title || entry.name || tr('velaInd.pineDefaultName'),
        kind: run.kind || 'indicator',
        overlay: run.kind !== 'indicator' ? true : (entry.overlay ?? true),
        warnings: Array.isArray(run.warnings) ? run.warnings.slice(0, 5) : []
      };
      // 检查不留痕：内核在编译失败时本来就不留图例行，这里把成功的那次也摘掉
      try { await (res.remove || res.run?.remove)?.(); } catch {}
      return out;
    } catch (e) {
      const msg = String(e?.message || e);
      return { ok: false, error: msg.slice(0, 400), line: pineErrLine(msg) };
    }
  }

  /** 旧接口兼容：先编译返回元数据（不上图也可复用 apply） */
  async compute(entry) { return this.apply(entry); }

  async remove(id) {
    const it = this.items.find((x) => x.id === id);
    try {
      if (it) {
        const remove = it._res?.remove || it._res?.run?.remove;
        await remove?.();
      }
      const h = (this.chart.indicators?.() || []).find(x => x.id === id);
      if (h) await h.remove?.();
    } catch (error) { console.warn('[vela-ind:remove]', error?.message); return false; }
    if (it) {
      try { it._off?.(); } catch {}
      delete this._resById?.[id];
      this.items = this.items.filter(x => x !== it);
      dropPine(this.chart, it.indName);
      if (!this.storageKey) {
        try { await forgetPine(it.indName, it.id); } catch {}
      }
    }
    return true;
  }

  async clear() { for (const it of [...this.items]) await this.remove(it.id); }
}
