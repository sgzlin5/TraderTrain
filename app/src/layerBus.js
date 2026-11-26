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

/** 层的绘制载荷：'TT_SMC_*' → { items, __smc } */
const layerData = new Map();
/** FLOW 层的像素画派载荷：'TT_FLOW_*' → payload */
const flowData = new Map();
/** 层挂上的 canvas（create 会被调多次，按 type 留最后一份给手动重绘用） */
const canvases = new Map();
/** 每层收到的渲染帧数（诊断「层到底被调了没有」） */
const frames = new Map();
/** 最近一帧 args（手动重绘要复用它才能算出坐标） */
const lastArgs = new Map();

let tradeMarks = null;    // { entry, sl, tp, side, qty }
let btTrades = null;      // { trades: [{ t0, p0, t1, p1, side, pnl, open }] }
let paintTrace = [];      // 头几帧的坐标诊断（不参与绘制）
let kickFn = null;        // 宿主的「重算 SMC 载荷」入口

/* ---------------- SMC/FLOW 载荷 ---------------- */

export function setLayer(type, payload) {
  layerData.set(type, payload);
}

/** 层每帧读它；没有载荷返回 null（层据此跳过绘制） */
export function layer(type) {
  return layerData.get(type) || null;
}

/** 指标被移除时把载荷一起丢掉，避免下次添加时先画上一份 */
export function dropLayer(type) {
  layerData.delete(type);
  flowData.delete(type);
}

export function setFlow(type, payload) {
  flowData.set(type, payload);
}

export function flow(type) {
  return flowData.get(type) || null;
}

/** 'TT_FLOW_VP' 是否在位 —— flow 层用它决定右侧价格轴留多少像素给挂单墙 */
export function hasFlow(type) {
  return flowData.has(type);
}

/* ---------------- canvas 与渲染帧 ---------------- */

export function setCanvas(type, canvas) {
  canvases.set(type, canvas);
}

export function canvasOf(type) {
  return canvases.get(type) || null;
}

export function setArgs(type, args) {
  lastArgs.set(type, args);
}

export function argsOf(type) {
  return lastArgs.get(type) || null;
}

/** 换层实例时清掉计数，免得把上一个 chart 的帧算进来 */
export function resetFrames(type) {
  frames.set(type, 0);
}

export function countFrame(type) {
  const n = (frames.get(type) || 0) + 1;
  frames.set(type, n);
  return n;
}

export function frameCount(type) {
  return frames.get(type) || 0;
}

/* ---------------- 交易标记与回测成交 ---------------- */

export function setTradeMarks(t) {
  tradeMarks = t || null;
}

export function tradeMarksOf() {
  return tradeMarks;
}

export function setBtTrades(pack) {
  btTrades = pack || null;
}

export function btTradesOf() {
  return btTrades;
}

/* ---------------- 诊断 ---------------- */

/** 只留前 3 条：坐标首帧对齐问题的现场，攒多了没意义 */
export function pushTrace(entry) {
  if (paintTrace.length < 3) paintTrace.push(entry);
}

export function traces() {
  return paintTrace.slice();
}

/* ---------------- 宿主重算入口 ---------------- */

export function setKick(fn) {
  kickFn = typeof fn === 'function' ? fn : null;
}

/** 面板添加/移除指标、建完绘图之后踢一下：静态图没有数据帧，层不会自发重绘 */
export function kick() {
  try { kickFn?.(); } catch {}
}
