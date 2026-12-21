/**
 * 指标身份与派生量 —— 第 5 批 #12
 *
 * 一个指标在图上除了「注册类型」，还有六件事要记：线条 key 与默认色、末根有效值、
 * 逐根结果、参数长度（决定留几条线）、overrideIndicator 写的线色覆盖、以及已注册类型清单。
 * 这六件事此前各占一张 window 表（__TT_FIG_KEYS / __TT_FIG_DEF / __TT_FIG_TITLE /
 * __TT_LASTVAL / __TT_IND_RESULT / __TT_CALC_LEN / __TT_IND_STYLES / __TT_NATIVE_TYPES__ /
 * __TT_SUPPORTED__），写方在 vela-ind.js，读方在 vela.js 与 indicators.js —— 跨模块只能
 * 走 window，于是「谁是最新真相」永远要靠时序保证。
 *
 * 收成一份模块状态之后，写方与读方 import 的是同一个实例（vela-ind.js 只被 workspace.js
 * 静态引入一次，main.js 的动态 import 解析到同一 specifier），window 表全部下线。
 * 键统一是不带 TT_ 前缀的旧名（'EMA' 而不是 'TT_EMA'），与旧口径断言保持一致。
 */

const DEFINITIONS = new Map();
const CHART_VALUES = new WeakMap();

// Native context.data and chart.data are the same chart-local object.
function slot(scope, name, create = false) {
  if (!scope) return;
  let store = CHART_VALUES.get(scope);
  if (!store && create) { store = new Map(); CHART_VALUES.set(scope, store); }
  let s = store?.get(name);
  if (!s && create) { s = {}; store.set(name, s); }
  return s;
}

/* ---------------- 线条身份 ---------------- */

/** defs: [{key,title,type,color,size}]，注册或重算时发布一次 */
export function setFigures(name, defs) {
  DEFINITIONS.set(name, Array.isArray(defs) ? defs : []);
}

/** 线条定义（含 title/type/color/size），未发布过返回空数组 */
export function figures(name) {
  return DEFINITIONS.get(name) || [];
}

/** 只有 key 的清单（旧 __TT_FIG_KEYS 口径） */
export function figureKeys(name) {
  return figures(name).map((f) => f.key);
}

/* ---------------- 末根有效值与逐根结果 ---------------- */

/** 图例数值：内核句柄不暴露 result，指标端算末根有效值后写这里 */
export function setLastValue(scope, name, key, value) {
  const s = slot(scope, name, true);
  if (!s) return;
  s.last = s.last || {};
  s.last[key] = value;
}

/** 旧口径 `(window.__TT_LASTVAL || {})[name] || null` —— 没写过就是 null */
export function lastValues(scope, name) {
  return slot(scope, name)?.last || null;
}

/** 逐根结果快照（旧口径按 ind.result[i] 读值） */
export function setRows(scope, name, bars, rows, times = null) {
  const s = slot(scope, name, true);
  if (!s) return;
  s.times = times ?? bars.map(bar => bar.time);
  s.rows = rows;
  s.last = null;
}

export function rows(scope, name) {
  return slot(scope, name)?.rows ?? null;
}

export function rowAt(scope, name, time) {
  const s = slot(scope, name);
  if (!s?.times) return null;
  let lo = 0, hi = s.times.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const ts = s.times[mid];
    if (ts === time) return s.rows[mid] ?? null;
    if (ts < time) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/* ---------------- 参数长度决定线数 ---------------- */

export function setCalcLen(scope, name, n) {
  const s = slot(scope, name, true);
  if (s) s.calcLen = n;
}

export function calcLen(scope, name) {
  return slot(scope, name)?.calcLen;
}

export function clearCalcLen(scope, name) {
  const s = slot(scope, name);
  if (s) s.calcLen = undefined;
}

/* ---------------- 线色/线宽覆盖 ---------------- */

/** 整袋替换：overrideIndicator 一次写入某指标的全部线样式 */
export function setStyles(scope, name, bag) {
  const s = slot(scope, name, true);
  if (s) s.styles = bag || {};
}

export function styles(scope, name) {
  return slot(scope, name)?.styles || null;
}

/** 单个 key 的覆盖样式（重算时按 key 覆盖默认色） */
export function styleOverride(scope, name, key) {
  const o = slot(scope, name)?.styles;
  return (o && o[key]) || null;
}

/* ---------------- 已注册类型清单 ---------------- */

const NATIVE_TYPES = new Set();

export function addNativeType(type) {
  NATIVE_TYPES.add(type);
}

export function hasNativeType(type) {
  return NATIVE_TYPES.has(type);
}

/** 带 TT_ 前缀的注册名（'TT_EMA'） */
export function nativeTypes() {
  return [...NATIVE_TYPES];
}

/** 去掉 TT_ 前缀的旧名（'EMA'） */
export function supportedNames() {
  return [...NATIVE_TYPES].map((t) => t.replace(/^TT_/, ''));
}

/* ---------------- Pine 脚本指标的运行快照 ---------------- */

/** 每格图表按 indName（'PINE_<kernelId>'）保存 { kernelId, names, name, data:[{key:val}], lines }
 *  形态保留旧口径（面板/图例/自检按它读），只是不再放 window 上。 */
const PINE = new WeakMap();

export function setPine(chart, indName, rec) {
  let scripts = PINE.get(chart);
  if (!scripts) {
    scripts = new Map();
    PINE.set(chart, scripts);
  }
  scripts.set(indName, rec);
  return rec;
}

export function pineOf(chart, indName) {
  return PINE.get(chart)?.get(indName) || null;
}

export function dropPine(chart, indName) {
  PINE.get(chart)?.delete(indName);
}

/* ---------------- 整指标下线 ---------------- */

/** 清掉这张图里上一个同类型实例留下的偏好与数据。 */
export function forget(scope, name) {
  CHART_VALUES.get(scope)?.delete(name);
}
