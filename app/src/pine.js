import { t as tr } from './i18n.js';
// Pine 指标：粘贴源码 → 编译 → 注册成 KLineChart 指标（PineTS 运行时，AGPL，仅自用）
// 计算范围 = 当前窗口的 K 线；窗口变化/回放暂停时重算
import { kvGet, kvSet, kvTransaction } from './db.js';
import { decimalsFor } from './instruments.js';
import {
  hashStr, parseInputs, preprocessPine, preprocessBacktestPine, scanCompat, toPineBars, packPineBars, toPineSeries, pickDrawings, runInThread
} from './pineCore.js';

// 兼容：这些名字以前从 pine.js 导出，自检脚本仍在用
export { hashStr, parseInputs, preprocessPine, scanCompat, toPineBars };

const LIB_KEY = 'pine:lib';
const MAP_KEY = 'pine:map';      // indName → {id, name}：刷新后还能认出是哪个脚本
const ACTIVE_KEY = 'pine:active'; // 已上图的脚本 id（旧口径，只为兼容旧数据与自检）
const APPLIED_KEY = 'pine:applied'; // 已上图的完整记录 {id,name,src,overlay,inputs}：刷新后照它恢复
const APPLIED_MIGRATED_KEY = 'pine:appliedMigration';

export async function loadPineMap() { try { return (await kvGet(MAP_KEY)) || {}; } catch { return {}; } }
export async function loadPineActive() { try { return (await kvGet(ACTIVE_KEY)) || []; } catch { return []; } }

/** 已上图记录的完整副本（带源码）。恢复不依赖指标库 —— 库里删掉、或同名覆盖过，图上的还是它自己那份。 */
export async function loadPineApplied(fallback = [], storageKey = APPLIED_KEY) {
  try {
    const list = await kvGet(storageKey);
    return Array.isArray(list) ? list : fallback;
  } catch { return fallback; }
}
export async function savePineApplied(records, storageKey = APPLIED_KEY) {
  await kvSet(storageKey, records || []);
}

export async function migratePineApplied(storageKey) {
  if (await kvGet(APPLIED_MIGRATED_KEY)) return;
  const library = await libList();
  await kvTransaction(async db => {
    if (await db.get(APPLIED_MIGRATED_KEY)) return;
    if (!Array.isArray(await db.get(storageKey))) {
      const applied = await db.get(APPLIED_KEY);
      const ids = Array.isArray(applied) ? [] : await db.get(ACTIVE_KEY);
      const records = Array.isArray(applied) ? applied : (ids || []).map(id => library.find(entry => entry.id === id)).filter(Boolean);
      await db.set(storageKey, records);
    }
    await db.set(APPLIED_MIGRATED_KEY, true);
  });
}

export async function rememberPine(indName, entry) {
  const map = await loadPineMap();
  map[indName] = { id: entry.id, name: entry.name };
  await kvSet(MAP_KEY, map);
  const active = await loadPineActive();
  if (!active.includes(entry.id)) await kvSet(ACTIVE_KEY, [...active, entry.id]);
}

export async function forgetPine(indName, id) {
  const map = await loadPineMap();
  delete map[indName];
  await kvSet(MAP_KEY, map);
  const active = (await loadPineActive()).filter(x => x !== id);
  await kvSet(ACTIVE_KEY, active);
}
const PALETTE = ['#f0b90b', '#4da3ff', '#ef5350', '#26a69a', '#ab47bc', '#ff9800', '#26c6da', '#d4e157'];

export const SAMPLE_PINE = `//@version=5
indicator("EMA 20/50", overlay=true)
e20 = ta.ema(close, 20)
e50 = ta.ema(close, 50)
plot(e20, "e20", color=color.yellow)
plot(e50, "e50", color=color.blue)
`;

let _PineTS = null;
async function getPineTS() {
  if (!_PineTS) {
    const m = await import('../vendor/pinets.min.browser.es.js');
    _PineTS = m.PineTS;
  }
  return _PineTS;
}

/** Worker：把 PineTS 执行挪出主线程（重脚本不再卡界面） */
let _pw = null;
let _pwSeq = 0;
const _pwPending = new Map();
let _pwBroken = false;
// 串行派发：worker 一次只算一个，超时计时从真正派发起算，
// 免得排在别人后面的请求被误判超时。
const _pwQueue = [];
let _pwBusy = null;
export const PINE_WORKER_TIMEOUT_MS = 60000;

function pineWorker() {
  if (_pw || _pwBroken) return _pw;
  try {
    _pw = new Worker(new URL('./pineWorker.js', import.meta.url), { type: 'module' });
    _pw.onmessage = (e) => {
      const { id } = e.data || {};
      const slot = _pwPending.get(id);
      if (!slot) return;
      _pwPending.delete(id);
      clearTimeout(slot.timer);
      _pwBusy = null;
      slot.resolve(e.data);
      pwDispatch();
    };
    _pw.onerror = (err) => {
      // Worker 起不来（CSP / 老浏览器）：退回主线程，不再重试
      const broken = _pw;
      _pw = null;
      _pwBroken = true;
      console.warn('[pine worker]', err?.message || err);
      try { broken?.terminate(); } catch {}
      for (const [, slot] of _pwPending) { clearTimeout(slot.timer); slot.resolve(null); }
      _pwPending.clear();
      _pwBusy = null;
      drainQueue(null);
    };
  } catch {
    _pwBroken = true;
    _pw = null;
  }
  return _pw;
}

/** 把排队中的请求一次性结掉（value=null 允许主线程兜底；{__timeout:true} 禁止兜底） */
function drainQueue(value) {
  const rest = _pwQueue.splice(0);
  for (const item of rest) item.resolve(value);
}

function pwDispatch() {
  if (_pwBusy || !_pwQueue.length) return;
  const w = pineWorker();
  if (!w) { drainQueue(null); return; }
  const item = _pwQueue.shift();
  _pwBusy = item;
  item.timer = setTimeout(() => {
    // 超时：算不完的脚本会一直占着 worker，直接重建，避免堵住后面的编译。
    const w2 = _pw;
    _pwPending.delete(item.id);
    _pwBusy = null;
    _pw = null;
    try { w2?.terminate(); } catch {}
    item.resolve({ __timeout: true });
    // 只有正在运行的脚本超时；尚未开始的排队请求应由新的 worker 继续处理。
    pwDispatch();
  }, item.timeout);
  _pwPending.set(item.id, { resolve: item.resolve, timer: item.timer });
  try { w.postMessage({ id: item.id, ...item.payload }); }
  catch {
    clearTimeout(item.timer);
    _pwPending.delete(item.id);
    _pwBusy = null;
    item.resolve(null);
    pwDispatch();
  }
}

/**
 * 交给 worker 算。返回值：
 *   {…}              worker 的结果
 *   {__timeout:true} 超时，调用方**不能**再在主线程重算一遍（会双倍耗时并卡界面）
 *   null             worker 不可用，调用方可以主线程兜底
 */
function askWorker(payload, timeout = PINE_WORKER_TIMEOUT_MS) {
  const id = ++_pwSeq;
  return new Promise((resolve) => {
    _pwQueue.push({ id, payload, resolve, timeout, timer: null });
    pwDispatch();
  });
}

/** Worker 是否接管（自检可关掉，便于拿到 ctx） */
let _useWorker = true;
export function setPineWorker(on) { _useWorker = !!on; }
export function pineWorkerReady() { return !!_pw && !_pwBroken; }

export async function compilePine(src, bars, inputs = null, symbol = null) {
  const n = Math.max(1, bars?.length || 1);
  const pre = preprocessPine(src, bars);
  const pineBars = toPineBars(bars);
  const sym = symbol || bars?.symbol || 'PINE';

  if (_useWorker) {
    const r = await askWorker({ src: pre, bars: pineBars, inputs: inputs && Object.keys(inputs).length ? inputs : null, symbol: sym });
    if (r && r.__timeout) {
      // 超时绝不能退回主线程重算：那样等于把同一段重活再跑一遍，界面会冻住整个时长
      return {
        ok: false, timeout: true, line: null,
        error: tr('pine.err.calcTimeout', { seconds: Math.round(PINE_WORKER_TIMEOUT_MS / 1000) })
      };
    }
    if (r) {
      if (!r.ok) return { ok: false, error: String(r.error || '').slice(0, 400), line: r.line ?? null };
      return {
        ok: true, names: r.names || [], overlay: r.overlay !== false, series: r.series || {},
        title: r.title || 'PINE', plots: r.plots || null, strategy: r.strategy || null, alerts: r.alerts || [], viaWorker: true,
        ctx: { plots: r.plots || {}, strategy: r.strategy || null, pineVersion: r.pineVersion ?? null, alerts: r.alerts || [] }
      };
    }
    // Worker 不可用 / 超时 → 主线程兜底
  }

  const PineTS = await getPineTS();
  try {
    const out = await runInThread(PineTS, pre, pineBars, inputs, sym);
    return { ok: true, ...out, transpiledFn: out.ctx?.transpiledFn, viaWorker: false };
  } catch (e) {
    const msg = String(e && e.message || e);
    const m = msg.match(/line[^\d]*(\d+)/i) || msg.match(/at\s+(\d+):(\d+)/);
    return { ok: false, error: msg.slice(0, 400), line: m ? Number(m[1]) : null };
  }
}

/* ---------------- 回测专用执行通道 ----------------
   独立 worker：可取消、不会静默回退主线程（长回测降级主线程 = 页面假死）。
   载荷只回 strategy（series/plots 对回测没用，几十万根时那部分克隆足以把渲染进程顶死）。 */
export const BT_TIMEOUT_MS = 15 * 60_000;
let _btWorker = null;
let _btSeq = 0;
const _btPending = new Map();

function btWorker() {
  if (_btWorker) return _btWorker;
  _btWorker = new Worker(new URL('./pineWorker.js', import.meta.url), { type: 'module' });
  _btWorker.onmessage = (e) => {
    const { id, phase } = e.data || {};
    const slot = _btPending.get(id);
    if (!slot) return;
    if (phase === 'start' || phase === 'fetch') {
      try { slot.onPhase?.(phase === 'start' ? 'compute' : phase, e.data); } catch {}
      return;
    }
    _btPending.delete(id);
    clearTimeout(slot.timer);
    slot.resolve(e.data);
    if (e.data?.longRange && !_btPending.size) { _btWorker?.terminate(); _btWorker = null; }
  };
  _btWorker.onerror = (err) => {
    for (const [, s] of _btPending) { clearTimeout(s.timer); s.resolve({ ok: false, error: tr('pine.err.workerError', { error: err?.message || err }) }); }
    _btPending.clear();
    try { _btWorker.terminate(); } catch {}
    _btWorker = null;
  };
  return _btWorker;
}

/** 取消当前回测（terminate worker：正在跑的脚本立即停下，不会有残包） */
export function cancelBacktest() {
  let n = 0;
  for (const [, s] of _btPending) { clearTimeout(s.timer); s.resolve({ ok: false, cancelled: true, error: tr('pine.err.cancelled') }); n++; }
  _btPending.clear();
  if (_btWorker) { try { _btWorker.terminate(); } catch {} _btWorker = null; }
  return n;
}

export function backtestBusy() { return _btPending.size > 0; }

/** 只跑策略（回测）：返回 {ok, strategy, ms, bars} */
export async function compileBacktest({ src, bars, longRange, inputs = null, symbol = null, spanMs, timeframe, profileId,
  profileSnapshot = null, profilesSnapshot = null, tickSnapshot = null, capital = null,
  pf = false, magnifier = false, tick = false, timeoutMs = longRange ? 60 * 60_000 : BT_TIMEOUT_MS, onPhase } = {}) {
  if (!longRange && (!bars || !bars.length)) return { ok: false, error: tr('pine.err.noData') };
  const pre = preprocessBacktestPine(src);
  const packed = longRange ? null : packPineBars(bars, spanMs);
  const sym = symbol || 'PINE';
  try { onPhase?.('transfer'); } catch {}
  let w;
  try { w = btWorker(); } catch (e) { return { ok: false, error: tr('pine.err.workerStart', { error: e?.message || e }) }; }
  const id = ++_btSeq;
  const payload = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      _btPending.delete(id);
      // 超时的 worker 仍在跑旧脚本：终止并重建，避免后续回测被堵死。
      const dead = _btWorker;
      _btWorker = null;
      try { dead?.terminate(); } catch {}
      for (const [, other] of _btPending) {
        clearTimeout(other.timer);
        other.resolve({ ok: false, error: tr('pine.err.backtestTimeout', { seconds: Math.round(timeoutMs / 1000) }) });
      }
      _btPending.clear();
      resolve({ ok: false, error: tr('pine.err.backtestTimeout', { seconds: Math.round(timeoutMs / 1000) }) });
    }, timeoutMs);
    _btPending.set(id, { resolve, timer, onPhase });
    try {
      w.postMessage({ id, mode: 'backtest', src: pre, packed, longRange, inputs: inputs && Object.keys(inputs).length ? inputs : null, symbol: sym, spanMs, timeframe, profileId,
        profileSnapshot, profilesSnapshot, tickSnapshot, capital, pf, magnifier, tick }, packed ? [packed.buffer] : []);
    } catch (e) {
      clearTimeout(timer);
      _btPending.delete(id);
      resolve({ ok: false, error: tr('pine.err.sendFailed', { error: e?.message || e }) });
    }
  });
  if (payload?.cancelled) return { ok: false, cancelled: true, error: tr('pine.err.cancelled') };
  if (!payload?.ok) {
    const msg = String(payload?.error || tr('pine.err.failed'));
    return { ok: false, error: msg.slice(0, 400), line: payload?.line ?? null };
  }
  return { ok: true, strategy: payload.strategy || null, exam: payload.exam || null, journal: payload.journal || null, marketData: payload.marketData || [], tickData: payload.tickData || null, sum: payload.sum || null, range: payload.range || null, dataFingerprint: payload.dataFingerprint ?? payload.range?.fingerprint ?? null, minuteVerification: payload.minuteVerification || null, alerts: payload.alerts || [], pineVersion: payload.pineVersion ?? null, engineRevision: payload.engineRevision ?? null, ms: payload.ms ?? null, bars: bars?.length ?? payload.range?.total };
}

/* ---------------- 指标库（本地保存的脚本） ---------------- */

export async function libList() { return (await kvGet(LIB_KEY)) || []; }
export async function libSave(entry) {
  const list = await libList();
  const i = list.findIndex(x => x.id === entry.id);
  if (i >= 0) list[i] = entry; else list.push(entry);
  await kvSet(LIB_KEY, list);
  return list;
}
export async function libRemove(id) {
  const list = (await libList()).filter(x => x.id !== id);
  await kvSet(LIB_KEY, list);
  return list;
}
