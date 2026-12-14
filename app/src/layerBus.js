/**
 * 自绘层与宿主之间的载荷通道 —— 第 5 批 #3
 *
 * Vela 的 registerRendererLayer 只给层一个 canvas 和每帧的 args（scale/bounds/coords），
 * 业务载荷（SMC 的 box/line/tag、FLOW 的像素画派数据、交易标记、回测成交）不在 args 里：
 * 0.9.3 的 pushData→scene.nativeData 通了，但层里装配 args.data 拿不到（R14）。
 * 于是宿主算完载荷、层每帧来读 —— 此前这张「频道表」是七张 window 表：
 *   __TT_LAYER_DATA / __TT_LAYER_DATA_REF / __TT_FLOW_DATA / __TT_TRADE_DATA /
 *   __TT_BT_TRADES（另有一个 __TT_BT_TRADES__ 写在注释里）/ __LAYER_CV / __LAYER_ARGS /
 *   __LAYER_FRAMES / __TT_SMC_KICK / __PAINT_TRACE / __M / __VI_TAG
 *
 * 这里收成一份模块状态：宿主写、层读，双方 import 同一个实例。
 * 键是层的 native type（'TT_SMC_ICT' / 'TT_FLOW_VP' / 'TT_TRADE_MARKS' / 'TT_BT_TRADES'）。
 */

// Weak chart keys let a removed chart and all its channel data be collected.
// Omitted chart is a separate legacy channel, never another chart's state.
const channels = new WeakMap();
const makeChannel = () => ({ layers: new Map(), flows: new Map(), canvases: new Map(),
  frames: new Map(), args: new Map(), tradeMarks: null, btTrades: null, traces: [], kickFn: null });
const legacy = makeChannel();
function channel(chart) {
  if (!chart || (typeof chart !== 'object' && typeof chart !== 'function')) return legacy;
  let state = channels.get(chart);
  if (!state) { state = makeChannel(); channels.set(chart, state); }
  return state;
}

/* ---------------- SMC/FLOW 载荷 ---------------- */

export function setLayer(type, payload, chart) {
  channel(chart).layers.set(type, payload);
}

/** 层每帧读它；没有载荷返回 null（层据此跳过绘制） */
export function layer(type, chart) {
  return channel(chart).layers.get(type) || null;
}

/** 移除或隐藏指标时同时清除自绘载荷和像素。 */
export function dropLayer(type, chart) {
  const c = channel(chart);
  c.layers.delete(type);
  c.flows.delete(type);
  const canvas = c.canvases.get(type);
  if (canvas?.width) canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
}

export function setFlow(type, payload, chart) {
  const flows = channel(chart).flows;
  if (payload == null) flows.delete(type);
  else flows.set(type, payload);
}

export function flow(type, chart) {
  return channel(chart).flows.get(type) || null;
}

/** 'TT_FLOW_VP' 是否在位 —— flow 层用它决定右侧价格轴留多少像素给挂单墙 */
export function hasFlow(type, chart) {
  return channel(chart).flows.has(type);
}

/* ---------------- canvas 与渲染帧 ---------------- */

export function setCanvas(type, canvas, chart) {
  channel(chart).canvases.set(type, canvas);
}

export function canvasOf(type, chart) {
  return channel(chart).canvases.get(type) || null;
}

export function setArgs(type, args, chart) {
  channel(chart).args.set(type, args);
}

export function argsOf(type, chart) {
  return channel(chart).args.get(type) || null;
}

/** 换层实例时清掉计数，免得把上一个 chart 的帧算进来 */
export function resetFrames(type, chart) {
  channel(chart).frames.set(type, 0);
}

export function countFrame(type, chart) {
  const c = channel(chart);
  const n = (c.frames.get(type) || 0) + 1;
  c.frames.set(type, n);
  return n;
}

export function frameCount(type, chart) {
  return channel(chart).frames.get(type) || 0;
}

/* ---------------- 交易标记与回测成交 ---------------- */

export function setTradeMarks(t, chart) {
  channel(chart).tradeMarks = t || null;
}

export function tradeMarksOf(chart) {
  return channel(chart).tradeMarks;
}

export function setBtTrades(pack, chart) {
  channel(chart).btTrades = pack || null;
}

export function btTradesOf(chart) {
  return channel(chart).btTrades;
}

/* ---------------- 诊断 ---------------- */

/** 只留前 3 条：坐标首帧对齐问题的现场，攒多了没意义 */
export function pushTrace(entry, chart) {
  const c = channel(chart);
  if (c.traces.length < 3) c.traces.push(entry);
}

export function traces(chart) {
  return channel(chart).traces.slice();
}

/* ---------------- 宿主重算入口 ---------------- */

export function setKick(fn, chart) {
  channel(chart).kickFn = typeof fn === 'function' ? fn : null;
}

/** 面板添加/移除指标、建完绘图之后踢一下：静态图没有数据帧，层不会自发重绘 */
export function kick(chart) {
  try { channel(chart).kickFn?.(); } catch {}
}
