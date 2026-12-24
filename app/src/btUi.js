/**
 * 策略回测面板 —— 第 7 批 7c
 *
 * 区间 / 进度 / 取消 / 存档对比 / CSV 导出 / 复制绘制，Pine 策略跑批，
 * 外加右键菜单（wireContextMenu，回测入口就挂在它上面）。
 * 整段从一个 796 行的 section 搬出来，正文一行没改；宿主依赖走模块级注入。
 */

import { PERIODS } from './aggregate.js';
import {
  fetchStrategyRange, analyze as analyzeBacktest, barsInExecutionRange, btParity, parityLabel,
  BT_MAX_BARS, BT_SLOW_BARS, parseStrategyParams, periodTimeframe,
} from './backtest.js';
import { compileBacktest, cancelBacktest, parseInputs } from './pine.js';
import { drawCurve } from './pineStrategy.js';
import { fmtPrice } from './instruments.js';
import { fmtTs, fmtTsShort, fmtLocalInput } from './fmt.js';
import { BT_ARCHIVE_SCHEMA_VERSION, readBtArchives, saveBtArchive, readBtArchive, renameBtArchive, deleteBtArchive, clearBtArchives,
  marketDataSnapshot, tickDataSnapshot } from './btArchive.js';
import { pineDataSymbol } from './pineCore.js';
import { hasStrategyDeclaration, parseUtcLocal } from './strategyLaunch.js';
import { createStrategyEditor } from './strategyEditor.js';
import { normalize, saveLayout } from './theme.js';
import { kvGet, getProfiles } from './db.js';
import { setBtTrades, btTradesOf } from './layerBus.js';
import { download } from './session.js';
import { placeLimitAtPrice, applyStopAtPrice, flatAtMarket, cancelAllOrders } from './trade-ui.js';
import { escapeHtml } from './html.js';
import { csvLine, csvRaw } from './csv.js';
import { pfContractLabel, pfContractFor } from './propFirm.js';
import { BT_LONG_MAX_BARS } from './longBacktest.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let updateStatus = () => {};
let renderAlerts = () => {};
let logErr = (tag, e) => console.warn(tag, e);
let confirmDialog = async () => false;
let renderTools = () => {};
let applyThemePaneLayout = () => {};
let syncLayoutUI = () => {};
let commitLayout = () => {};
let resetChartView = () => {};
let copyChartImage = () => Promise.resolve(null);
let closeSubs = () => {};
let closeCtx = () => {};
let openCtx = () => {};
let openSub = () => {};

export function initBtUi(deps) {
  state = deps.state;
  if (deps.$) $ = deps.$;
  if (deps.updateStatus) updateStatus = deps.updateStatus;
  if (deps.renderAlerts) renderAlerts = deps.renderAlerts;
  if (deps.logErr) logErr = deps.logErr;
  if (deps.confirmDialog) confirmDialog = deps.confirmDialog;
  if (deps.renderTools) renderTools = deps.renderTools;
  if (deps.applyThemePaneLayout) applyThemePaneLayout = deps.applyThemePaneLayout;
  if (deps.syncLayoutUI) syncLayoutUI = deps.syncLayoutUI;
  if (deps.commitLayout) commitLayout = deps.commitLayout;
  if (deps.resetChartView) resetChartView = deps.resetChartView;
  if (deps.copyChartImage) copyChartImage = deps.copyChartImage;
  if (deps.closeSubs) closeSubs = deps.closeSubs;
  if (deps.closeCtx) closeCtx = deps.closeCtx;
  if (deps.openCtx) openCtx = deps.openCtx;
  if (deps.openSub) openSub = deps.openSub;
}

/* ---------------- 策略回测（区间 + 进度/取消 + 存档对比） ---------------- */

const _bt = { busy: false, cancelled: false, controller: null, result: null, compare: [], plotOn: false };
let strategyEditor = null;
let tickAvailable = false;
let tickCheckSeq = 0;
const TICK_TITLE_ON = '需在数据页导入同源的逐笔 Tick 行情，支持 1h 及以下周期';
const TICK_TITLE_OFF = '本地暂无该品种 Tick 数据，请先在数据页导入';

async function syncTickAvailability() {
  const tickEl = $('btTick');
  if (!tickEl) return;
  const label = tickEl.closest?.('.strat-check');
  const seq = ++tickCheckSeq;
  tickAvailable = false;
  tickEl.disabled = true;
  label?.classList.add('unavailable');
  label?.setAttribute('aria-disabled', 'true');
  const profile = state?.profile;
  if (!profile) {
    tickEl.checked = false;
    if (label) label.title = '请先选择可用的本地行情';
    return;
  }
  const micro = $('btContract')?.value === 'micro';
  const dataSymbol = pineDataSymbol(pfContractLabel(profile.symbol, micro));
  let hasTick = false;
  try {
    const ticks = await kvGet(`ticks:${dataSymbol}`);
    hasTick = Array.isArray(ticks) && ticks.length > 0;
  } catch {
    hasTick = false;
  }
  if (seq !== tickCheckSeq) return;
  tickAvailable = hasTick;
  if (!hasTick) {
    tickEl.checked = false;
    tickEl.disabled = true;
    label?.classList.add('unavailable');
    label?.setAttribute('aria-disabled', 'true');
    if (label) label.title = TICK_TITLE_OFF;
    return;
  }
  tickEl.disabled = false;
  label?.classList.remove('unavailable');
  label?.removeAttribute('aria-disabled');
  if (label) label.title = TICK_TITLE_ON;
}
function strategySource() {
  const own = $('stratSrc')?.value ?? '';
  if (own.trim()) return own;
  const legacy = $('pineSrc')?.value ?? '';
  return /\bstrategy\s*\(/.test(legacy) ? legacy : '';
}
function strategyName() {
  const own = $('stratName')?.value?.trim();
  if (own) return own;
  const legacy = $('pineSrc')?.value ?? '';
  return /\bstrategy\s*\(/.test(legacy) ? ($('pineName')?.value?.trim() || '策略') : '';
}
function renderStrategyCard() {
  const src = strategySource();
  const name = strategyName() || '';
  const cardName = $('stratCardName');
  const cardMeta = $('stratCardMeta');
  const badge = $('stratSourceBadge');
  if (!cardName && !cardMeta && !badge) return;
  const hasSrc = !!src.trim();
  const ok = hasStrategyDeclaration(src);
  const ver = /@version\s*=?\s*(\d+)/i.exec(src);
  if (cardName) cardName.textContent = hasSrc ? (name || '策略') : '尚未选择策略';
  if (cardMeta) {
    cardMeta.textContent = hasSrc
      ? [ver ? `Pine v${ver[1]}` : 'Pine', ok ? '含 strategy()' : '缺少 strategy()', `${src.length} 字符`].join(' · ')
      : '粘贴 Pine 源码后即可运行回测';
  }
  if (badge) {
    badge.dataset.state = !hasSrc ? 'empty' : ok ? 'ready' : 'warn';
    badge.textContent = !hasSrc ? '未设置' : ok ? '就绪' : '缺少 strategy()';
  }
}
const formatPeriod = value => {
  const period = Number(value) || 1;
  if (period >= 1440) return periodTimeframe(period);
  return period >= 60 ? `${period / 60}h` : `${period}m`;
};

/** UI 上的区间/周期 → {startTs, endTs, periodMin}（datetime-local 一律按 UTC 解析，与「起点」一致） */
function btRangeSpec() {
  const v = $('btRange')?.value || '90';
  const periodMin = Math.max(1, Number($('btPeriod')?.value || 1));
  const p = state.profile || {};
  const end = p.live?.last || p.last || Date.now();
  if (v === 'custom') {
    const from = parseUtcLocal($('btFrom')?.value);
    const to = parseUtcLocal($('btTo')?.value);
    return { startTs: Number.isFinite(from) ? from : end - 90 * 86400000, endTs: Number.isFinite(to) ? to : end, periodMin };
  }
  if (v === 'all') return { startTs: p.first || 0, endTs: end, periodMin };
  const days = Number(v) || 90;
  return { startTs: end - days * 86400000, endTs: end, periodMin };
}

function btProgress(show, frac, text) {
  const box = $('btProg');
  if (!box) return;
  box.hidden = !show;
  const bar = $('btBar');
  if (!show) { if (bar) { bar.style.width = '0%'; bar.classList.remove('indet'); } return; }
  if (frac == null) { if (bar) bar.classList.add('indet'); }
  else if (bar) { bar.classList.remove('indet'); bar.style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%'; }
  if (text != null) $('btProgText').textContent = text;
}

function setStratStatus(stateName, label) {
  const badge = $('stratStatusBadge');
  if (!badge) return;
  badge.dataset.state = stateName;
  badge.textContent = label;
}

function setStratTab(name = 'trades') {
  const root = $('stratPanel');
  if (!root?.querySelectorAll) return;
  root.querySelectorAll('.strat-tab').forEach((tab) => {
    const on = tab.dataset.stratTab === name;
    tab.classList.toggle('on', on);
    tab.setAttribute('aria-selected', String(on));
  });
  root.querySelectorAll('.strat-tab-panel').forEach((panel) => {
    panel.hidden = panel.dataset.stratPanel !== name;
  });
}

/** 计算阶段引擎没有逐根进度 → 用时间把进度条从 from 推到 92%，并显示已用秒数 */
function startBtPulse(from, label = '计算中') {
  const t0 = Date.now();
  const timer = setInterval(() => {
    const sec = (Date.now() - t0) / 1000;
    const v = Math.min(0.92, from + (0.92 - from) * Math.min(1, sec / 45));
    btProgress(true, v, `${label}… ${sec.toFixed(0)} s（可取消）`);
  }, 400);
  return timer;
}

/** 策略回测：区间取数 → worker 只跑 strategy → 逐 bar 权益/统计 → 可选存档 */
async function runPineBacktest(srcOverride = null, nameOverride = null, opts = {}) {
  const src = srcOverride ?? strategySource();
  const name = nameOverride ?? (strategyName() || '策略');
  renderStrategyCard();
  if (!src.trim()) { setStratStatus('error', '缺少源码'); updateStatus('先粘贴脚本', true); return null; }
  if (!/\bstrategy\s*\(/.test(src)) {
    setStratStatus('error', '缺少 strategy()');
    updateStatus('这个脚本没有 strategy()，没有回测数据', true);
    return null;
  }
  const prof = state.profile;
  if (!prof) { setStratStatus('error', '无行情'); updateStatus('还没有行情数据', true); return null; }
  if (_bt.busy) { updateStatus('已有一次回测在跑（先取消，或等它跑完）', true); return null; }

  const spec = opts.range || btRangeSpec();
  const spanMs = Math.max(60_000, spec.periodMin * 60_000);
  const timeframe = periodTimeframe(spec.periodMin);
  const micro = opts.micro ?? $('btContract')?.value === 'micro';
  const pf = opts.pf ?? $('btAccount')?.value === 'pf';
  const magnifier = opts.magnifier ?? !!$('btMagnifier')?.checked;
  const tick = opts.tick ?? !!$('btTick')?.checked;
  if (tick && $('btTick')?.disabled) {
    updateStatus('当前品种没有本地 Tick 数据，无法启用 Tick 撮合', true);
    return null;
  }
  const capitalInput = opts.capital ?? Number($('btCapital')?.value);
  const capital = Number.isFinite(capitalInput) && capitalInput > 0 ? capitalInput : null;
  const symbol = pfContractLabel(prof.symbol, micro);
  if (!Number.isFinite(spec.startTs) || !Number.isFinite(spec.endTs) || spec.startTs > spec.endTs) {
    setStratStatus('error', '区间无效');
    updateStatus('回测时间区间无效', true);
    return null;
  }
  const estimated = Math.max(1, Math.round((spec.endTs - spec.startTs) / spanMs) + 2);
  const useLong = spanMs === 60_000 && estimated > BT_MAX_BARS;
  const estBars = Math.min(useLong ? BT_LONG_MAX_BARS : BT_MAX_BARS, estimated);

  _bt.busy = true; _bt.cancelled = false;
  setStratStatus('running', '运行中');
  const controller = _bt.controller = new AbortController();
  if ($('btRun')) $('btRun').disabled = true;
  if ($('btCancel')) $('btCancel').hidden = false;
  btProgress(true, 0, `取数：预计 ${estBars.toLocaleString()} 根（${formatPeriod(spec.periodMin)}）`);
  const t0 = performance.now();

  let pulse = 0;
  try {
    // Freeze the exact market/Tick descriptors used by this run before any
    // async fetch. The worker must never read a newer profile/tick index.
    const profileSnapshot = marketDataSnapshot(prof);
    const allProfiles = (await getProfiles()).map(marketDataSnapshot);
    const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(p => p.id !== profileSnapshot.id)];
    let tickSnapshot = null;
    if (tick) {
      const currentTicks = await kvGet(`ticks:${pineDataSymbol(symbol)}`) || [];
      tickSnapshot = tickDataSnapshot(currentTicks);
      if (!tickSnapshot.length) throw new Error('该品种没有导入真实 Tick 行情');
    }
    // 策略面板没有独立的参数编辑器 → 从源码里取 input 的默认值
    const inputs = {};
    for (const d of parseInputs(src)) {
      if (d?.name && d.literal !== false && d.def !== undefined && d.def !== '') inputs[d.name] = d.def;
    }
    const reportFetch = p => btProgress(true, 0.3 * Math.min(1, p.got / estBars), `取数：已读 ${p.got.toLocaleString()} 根`);
    const compute = count => {
      const slow = count > BT_SLOW_BARS;
      btProgress(true, 0.3, `计算中：${count.toLocaleString()} 根${slow ? ' · 长区间可取消' : ''}`);
      pulse = startBtPulse(0.3, `计算中 ${count.toLocaleString()} 根`);
    };
    let fetched, r;
    if (useLong) {
      r = await compileBacktest({ src, longRange: { startTs: spec.startTs, endTs: spec.endTs },
        inputs, symbol, spanMs, timeframe, profileId: profileSnapshot.id,
        profileSnapshot, profilesSnapshot, tickSnapshot, capital, pf, magnifier, tick,
        onPhase: (phase, p) => {
          if (phase === 'fetch') reportFetch(p);
          if (phase === 'compute') compute(p.bars);
        } });
      fetched = r.range;
    } else {
      fetched = await fetchStrategyRange(profileSnapshot, {
        startTs: spec.startTs, endTs: spec.endTs, spanMs, timeframe, maxBars: BT_MAX_BARS,
        signal: controller.signal, onProgress: reportFetch
      });
      if (_bt.cancelled) return null;
      if (fetched.truncated) {
        setStratStatus('error', '区间过长');
        updateStatus(`回测区间超过 ${BT_MAX_BARS.toLocaleString()} 根的安全容量，请选择较大周期或缩短区间`, true);
        btProgress(false);
        return null;
      }
      if (!fetched.bars.length) { setStratStatus('error', '无数据'); btProgress(false); updateStatus('这个区间没有数据', true); return null; }
      compute(fetched.total);
      r = await compileBacktest({ src, bars: fetched.bars, inputs, symbol, spanMs, timeframe,
        profileId: profileSnapshot.id, profileSnapshot, profilesSnapshot, tickSnapshot, capital, pf, magnifier, tick });
    }
    clearInterval(pulse); pulse = 0;
    if (!r.ok) {
      btProgress(false);
      setStratStatus(r.cancelled ? 'idle' : 'error', r.cancelled ? '已取消' : '失败');
      updateStatus(r.cancelled ? '回测已取消' : `回测失败：${r.error}`, !r.cancelled);
      return null;
    }

    btProgress(true, 0.95, '汇总统计…');
    const executionRange = r.exam?.execution && Number.isFinite(r.exam.execution.from)
      ? { ...r.exam.execution } : null;
    const sum = r.sum || analyzeBacktest({ bars: executionRange ? barsInExecutionRange(fetched.bars, executionRange) : fetched.bars,
      strategy: r.strategy, spanMs, src, symbol: prof.symbol });
    const repaint = /\bbarmerge\.lookahead_on\b/.test(src);
    const range = {
      from: fetched.from, to: fetched.to, bars: fetched.total, spanMs,
      truncated: fetched.truncated, periodMin: spec.periodMin, longRange: useLong,
      fetchMs: fetched.ms, computeMs: r.ms ?? null, totalMs: Math.round(performance.now() - t0)
    };
    const openRows = (r.strategy?.open || []).map((t) => ({
      entryTime: t.entry_time, entryPrice: t.entry_price,
      side: (Number(t.size) || 0) >= 0 ? '多' : '空', pnl: null
    }));
    const parity = btParity(src, { magnifier, pf, tick, fee: pf ? pfContractFor(prof.symbol, micro).fee : 0, contractSymbol: symbol });
    const params = parseStrategyParams(src);
    if (pf) Object.assign(params, { initial_capital: '50000', commission_type: 'strategy.commission.cash_per_contract',
      commission_value: String(parity.commissionValue), default_qty_type: 'strategy.fixed', currency: 'USD' });
    _bt.result = { sum, name, src, range, executionRange, symbol: prof.symbol, contractSymbol: symbol, exam: r.exam, journal: r.journal,
      strategy: r.strategy, request: { ...spec, profileId: profileSnapshot.id, micro, pf, magnifier, tick, capital },
      tickData: r.tickData ?? (tick ? tickSnapshot : null),
      marketData: r.marketData?.length ? r.marketData : [profileSnapshot],
      pineVersion: r.pineVersion, engineRevision: r.engineRevision,
      params, inputs: inputs || {}, repaint, parity, openRows, at: Date.now() };
    renderAlerts(r.alerts || [], name);
    renderStratPanel(_bt.result);
    setStratStatus('done', '已完成');
    $('indicatorPanel').hidden = true;
    $('btnIndicator')?.classList.remove('on');
    $('pinePanel').hidden = true;
    $('stratPanel').hidden = false;
    if ($('btSave')) $('btSave').disabled = false;
    if ($('btRestore')) $('btRestore').hidden = true;
    if ($('btSavedHint')) $('btSavedHint').textContent = '';
    btProgress(false);
    if (_bt.plotOn) btTogglePlot(true);   // 开关开着就跟着新结果刷新
    if (repaint) updateStatus('回测完成（⚠ 脚本启用 lookahead_on，请核对表达式是否引用未来数据）', true);
    else updateStatus(`回测完成：${sum.trades} 笔 · 净盈亏 ${sum.net.toFixed(2)} · ${sum.bars.toLocaleString()} 根 · ${(range.totalMs / 1000).toFixed(1)} s`);
    return _bt.result;
  } catch (e) {
    if (pulse) clearInterval(pulse);
    btProgress(false);
    if (!_bt.cancelled) { setStratStatus('error', '失败'); updateStatus(`回测失败：${e?.message || e}`, true); }
    return null;
  } finally {
    if (pulse) clearInterval(pulse);
    _bt.busy = false;
    _bt.controller = null;
    if ($('btRun')) $('btRun').disabled = false;
    if ($('btCancel')) $('btCancel').hidden = true;
  }
}

/** 首页策略回测设置页提交后：把配置填回策略面板并立即开始回测 */
async function applyStrategyLaunch(config) {
  if (!config || typeof config !== 'object') return null;
  const src = typeof config.src === 'string' ? config.src : '';
  const name = typeof config.name === 'string' && config.name.trim() ? config.name.trim() : '策略';
  if ($('stratSrc')) $('stratSrc').value = src;
  if ($('stratName')) $('stratName').value = name;
  if ($('btPeriod')) $('btPeriod').value = String(Math.max(1, Number(config.periodMin) || 1));
  if ($('btRange')) $('btRange').value = 'custom';
  if ($('btFrom')) $('btFrom').value = fmtLocalInput(config.startTs);
  if ($('btTo')) $('btTo').value = fmtLocalInput(config.endTs);
  $('btRange')?.dispatchEvent(new Event('change'));
  if ($('btAccount')) {
    $('btAccount').value = config.pf ? 'pf' : 'normal';
    $('btAccount').dispatchEvent(new Event('change'));
  }
  if ($('btContract')) $('btContract').value = config.micro ? 'micro' : 'standard';
  const capital = config.pf ? 50000 : Number(config.capital);
  if ($('btCapital')) $('btCapital').value = String(Number.isFinite(capital) && capital > 0 ? capital : 100000);
  if ($('btMagnifier')) $('btMagnifier').checked = !!config.magnifier;
  if ($('btTick')) $('btTick').checked = !!config.tick;
  await syncTickAvailability();
  const useTick = !!config.tick && !$('btTick')?.disabled && !!$('btTick')?.checked;
  if ($('btTick') && !useTick) $('btTick').checked = false;
  renderStrategyCard();
  $('indicatorPanel').hidden = true;
  $('btnIndicator')?.classList.remove('on');
  $('pinePanel').hidden = true;
  $('stratPanel').hidden = false;
  return runPineBacktest(src, name, {
    range: { startTs: config.startTs, endTs: config.endTs, periodMin: Math.max(1, Number(config.periodMin) || 1) },
    pf: !!config.pf,
    micro: !!config.micro,
    capital: Number.isFinite(capital) && capital > 0 ? capital : 100000,
    magnifier: !!config.magnifier,
    tick: useTick,
  });
}

function btCancel() {
  if (!_bt.busy) return;
  _bt.cancelled = true;
  _bt.controller?.abort();
  cancelBacktest();
  btProgress(false);
  setStratStatus('idle', '已取消');
  updateStatus('已取消回测');
}

/* ---- 存档 / 对比 ---- */
const BT_METRIC_ROWS = [
  ['trades', '成交笔数', (v) => String(v)],
  ['net', '净盈亏', (v) => (v >= 0 ? '+' : '') + Number(v).toFixed(2)],
  ['winRate', '胜率', (v) => (v * 100).toFixed(1) + '%'],
  ['pf', '盈亏比 PF', (v) => (v === Infinity || v >= 999 ? '∞' : Number(v).toFixed(2))],
  ['maxDDpct', '最大回撤', (v) => (v * 100).toFixed(2) + '%'],
  ['sharpe', '夏普(日频/252)', (v) => (v == null ? '—' : Number(v).toFixed(2))],
  ['buyHold', '买持基准', (v) => (v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%')],
  ['fees', '手续费', (v) => Number(v || 0).toFixed(2)],
  ['expectancy', '期望/笔', (v) => (v >= 0 ? '+' : '') + Number(v).toFixed(2)],
  ['bars', '回测根数', (v) => Number(v || 0).toLocaleString()],
  ['periodMin', '周期', formatPeriod],
  ['computeMs', '计算耗时', (v) => (v == null ? '—' : (v / 1000).toFixed(1) + ' s')]
];

function btMetricsOf(rec) {
  const m = rec?.metrics || {};
  const r = rec?.range || {};
  return { ...m, bars: rec?.bars ?? r.bars ?? m.bars, periodMin: rec?.periodMin ?? r.periodMin, computeMs: r.computeMs ?? m.computeMs };
}

async function btLoadRuns() { return readBtArchives(); }

function archiveError(action, error) {
  const message = `${action}失败：${error?.message || error}`;
  if ($('btSavedHint')) $('btSavedHint').textContent = message;
  updateStatus(message, true);
}

async function btSaveCurrent() {
  const res = _bt.result;
  if (!res) { updateStatus('先跑一次回测', true); return; }
  if (res.range?.archived) { updateStatus('当前已是回测存档'); return false; }
  const sum = res.sum;
  const executionRange = res.executionRange ?? null;
  const rec = {
    id: 'bt-' + globalThis.crypto.randomUUID(),
    schemaVersion: BT_ARCHIVE_SCHEMA_VERSION,
    at: Date.now(),
    name: res.name,
    symbol: res.symbol,
    contractSymbol: res.contractSymbol,
    exam: res.exam,
    journal: res.journal,
    initialCapital: sum.initialCapital,
    hasDetail: true,
    periodMin: res.range.periodMin,
    from: res.range.from, to: res.range.to, bars: res.range.bars,
    executionRange,
    truncated: !!res.range.truncated,
    repaint: !!res.repaint,
    params: res.params || {},
    parity: res.parity || null,
    inputs: res.inputs || {},
    metrics: {
      trades: sum.trades, net: +sum.net.toFixed(2), winRate: +sum.winRate.toFixed(4),
      pf: sum.pf === Infinity ? 999 : +sum.pf.toFixed(2), maxDDpct: +sum.maxDDPct.toFixed(4),
      sharpe: sum.sharpe == null ? null : +sum.sharpe.toFixed(2),
      buyHold: sum.buyHold == null ? null : +sum.buyHold.toFixed(4),
      fees: +(sum.fees || 0).toFixed(2), expectancy: +sum.expectancy.toFixed(2),
      bars: sum.bars, periodMin: res.range.periodMin, computeMs: res.range.computeMs
    },
    curve: sum.curve || []
  };
  const { equityByBar: _equityByBar, curve: _curve, ...summary } = sum;
  if (summary.pf === Infinity) summary.pf = 999;
  try {
    const count = await saveBtArchive(rec, {
      schemaVersion: BT_ARCHIVE_SCHEMA_VERSION, src: res.src, request: res.request, range: res.range, executionRange,
      pineVersion: res.pineVersion, engineRevision: res.engineRevision, marketData: res.marketData, tickData: res.tickData, strategy: res.strategy,
      summary, openRows: res.openRows });
    res.savedId = rec.id;
    if ($('btSavedHint')) $('btSavedHint').textContent = `已保存（共 ${count} 条）`;
    await renderBtRuns();
    return true;
  } catch (e) { archiveError('保存存档', e); return false; }
}

async function btClearRuns() {
  try { await clearBtArchives(); } catch (e) { archiveError('清空存档', e); return false; }
  _bt.compare = [];
  if ($('btCompare')) { $('btCompare').hidden = true; $('btCompare').innerHTML = ''; }
  await renderBtRuns();
  if ($('btSavedHint')) $('btSavedHint').textContent = '已清空';
  return true;
}

/** 回测成交 → 图层数据，支持带明细的新存档 */
function btTradePack(res) {
  const sum = res?.sum;
  if (!sum) return null;
  const conv = (t, open) => ({
    t0: t.entryTime, p0: Number(t.entryPrice),
    t1: open ? null : t.exitTime, p1: open ? null : Number(t.exitPrice),
    side: t.side === '空' ? 'short' : 'long',
    pnl: open ? null : Number(t.pnl) || 0,
    open: !!open
  });
  const rows = (sum.rows || []).map((t) => conv(t, false));
  const opens = (res.openRows || []).map((t) => conv(t, true));
  const trades = [...rows, ...opens].filter((t) => Number.isFinite(t.t0) && Number.isFinite(t.p0));
  return { name: res.name || '回测', symbol: res.symbol || '', trades };
}

/** 「画到图上」开关：默认关（保持图面干净） */
function btTogglePlot(force) {
  const on = typeof force === 'boolean' ? force : !_bt.plotOn;
  if (on && !_bt.result) { updateStatus('先跑一次回测', true); return false; }
  _bt.plotOn = on;
  if (!on) { setBtTrades(null, state.app?.chart); btRepaint(); }
  else {
    const pack = btTradePack(_bt.result);
    setBtTrades(pack, state.app?.chart);
    btRepaint();
    const n = pack ? pack.trades.length : 0;
    updateStatus(n ? `已把 ${n} 笔成交画到图上（切周期/换品种后需重画）` : '这次回测没有成交可画', !n);
  }
  const btn = $('btPlot');
  if (btn) { btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }
  return on;
}

/** 触发图表重画：手动重画图层 + 让内核再排一帧（缩放/平移后会自然重画） */
function btRepaint() {
  try { window.__TT_BT_REPAINT__?.(state.app?.chart); } catch (e) { logErr('bt:repaint-layer', e); }
  const ch = state.app?.chart;
  try {
    const r = ch?.getVisibleRange?.();
    if (r) ch.setVisibleRange(r);
  } catch {}
  setTimeout(() => { try { window.__TT_BT_REPAINT__?.(); } catch {} }, 80);
}

/** inputs 摘要（对比/标题用）：k=v · k=v … */
function btInputSummary(inputs) {
  const keys = Object.keys(inputs || {});
  if (!keys.length) return '';
  const head = keys.slice(0, 6).map((k) => `${k}=${inputs[k]}`).join(' · ');
  return keys.length > 6 ? `${head} · +${keys.length - 6}` : head;
}

async function renderBtRuns() {
  const box = $('btRuns');
  if (!box) return;
  let all;
  try { all = await btLoadRuns(); } catch (e) {
    archiveError('读取存档', e);
    box.textContent = '读取存档失败';
    return;
  }
  const cur = state.profile?.symbol;
  const mode = $('btRunSym')?.value || 'cur';
  const runs = mode === 'all' ? all : all.filter((r) => !cur || !r.symbol || r.symbol === cur);
  const historyCount = $('stratHistoryCount');
  if (historyCount) historyCount.textContent = runs.length ? String(runs.length) : '';
  if (!runs.length) {
    box.innerHTML = `<div class="empty">${all.length
      ? `当前品种（${escapeHtml(cur || '—')}）没有历史回测；切到「全部品种」看其他 ${all.length} 条`
      : '还没有保存过回测（跑完点「保存本次」）'}</div>`;
    return;
  }
  box.innerHTML = runs.map((r) => {
    const m = btMetricsOf(r);
    const sel = _bt.compare.includes(r.id);
    const nm = escapeHtml(r.name || '策略');
    const rid = escapeHtml(r.id);
    const warn = r.repaint ? '<span class="warn" title="脚本含 request.security：HTF 数据可能重绘">⚠ </span>' : '';
    return `<div class="r${sel ? ' sel' : ''}" data-id="${rid}" title="${fmtTs(r.from)} → ${fmtTs(r.to)} · ${m.bars} 根 · ${formatPeriod(m.periodMin)}${r.repaint ? ' · 含 request.security' : ''}">
      <input type="checkbox" data-cmp="${rid}"${sel ? ' checked' : ''}>
      <span class="nm">${warn}${nm}<span class="muted">${escapeHtml(r.symbol || '—')} · ${formatPeriod(m.periodMin)} · ${fmtTsShort(r.from)} → ${fmtTsShort(r.to)} · ${Number(m.bars || 0).toLocaleString()} 根</span></span>
      <span class="num ${m.net >= 0 ? 'pos' : 'neg'}">${m.net >= 0 ? '+' : ''}${Number(m.net).toFixed(2)}</span>
      <span class="num">${(m.winRate * 100).toFixed(0)}%</span>
      <span class="num">${(m.maxDDpct * 100).toFixed(1)}%</span>
      <span class="num">${m.sharpe == null ? '—' : Number(m.sharpe).toFixed(2)}</span>
      <span class="acts">
        <button type="button" data-act="rename" title="改名（行内输入，Enter 确认 / Esc 取消）">✎</button>
        <button type="button" data-act="export" title="导出这条存档（统计 + 曲线）CSV">⤓</button>
        <button type="button" data-act="del" title="删除这条存档">✕</button>
      </span>
    </div>`;
  }).join('');
  box.querySelectorAll('.r').forEach((row) => {
    const id = row.dataset.id;
    row.onclick = async (e) => {
      const btn = e.target && e.target.closest && e.target.closest('button[data-act]');
      if (btn) {
        e.stopPropagation();
        e.preventDefault();
        const act = btn.dataset.act;
        if (act === 'rename') return btRenameRun(id);
        if (act === 'export') return btExportRun(id);
        if (act === 'del') return btDeleteRun(id);
        return;
      }
      if (e.target && e.target.matches('input[type=checkbox]')) return;
      btLoadRun(id);
    };
    const cb = row.querySelector('input[type=checkbox]');
    if (cb) cb.onchange = () => btToggleCompare(id, cb.checked);
  });
  drawBtCompare();
}

/** 行内改名（不用 prompt：Enter 确认 / Esc 取消 / 失焦按确认处理） */
async function btRenameRun(id) {
  const row = [...document.querySelectorAll('#btRuns .r')].find((el) => el.dataset.id === id);
  const cell = row?.querySelector('.nm');
  if (!cell || cell.querySelector('input')) return;
  let runs;
  try { runs = await btLoadRuns(); } catch (e) { archiveError('读取存档', e); return; }
  const rec = runs.find((r) => r.id === id);
  if (!rec) return;
  const old = String(rec.name || '策略');
  const mark = cell.querySelector('.warn');
  const input = document.createElement('input');
  input.value = old;
  input.maxLength = 40;
  let settled = false;
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const v = input.value.trim();
    if (commit && v && v !== old) return btRenameRunInline(id, v);
    await renderBtRuns();
  };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);
  cell.textContent = '';
  if (mark) cell.appendChild(mark);
  cell.appendChild(input);
  input.focus();
  input.select();
}

async function btDeleteRun(id, { force = false } = {}) {
  let runs;
  try { runs = await btLoadRuns(); } catch (e) { archiveError('读取存档', e); return false; }
  const rec = runs.find((r) => r.id === id);
  if (!rec) return;
  let ok = true;
  if (!force) {
    ok = await confirmDialog({
      title: '删除这条回测存档？',
      desc: `${rec.name || '策略'} · ${fmtTs(rec.from)} → ${fmtTs(rec.to)} · ${Number(rec.bars || 0).toLocaleString()} 根（不可撤销）`,
      ok: '删除'
    });
  }
  if (!ok) return;
  let count;
  try { count = await deleteBtArchive(id); } catch (e) { archiveError('删除存档', e); return false; }
  if (count === null) return false;
  _bt.compare = _bt.compare.filter((x) => x !== id);
  await renderBtRuns();
  if ($('btSavedHint')) $('btSavedHint').textContent = `已删除（剩 ${count} 条）`;
  return true;
}

/* ---- CSV 导出 ---- */
const CRLF = String.fromCharCode(13, 10);
const BOM = String.fromCharCode(0xFEFF);
const safeName = (s) => {
  let out = '';
  for (const ch of String(s || 'bt')) {
    const c = ch.codePointAt(0);
    out += (/[0-9A-Za-z._-]/.test(ch) || c > 0x2e7f) ? ch : '_';
  }
  return out.replace(/_+/g, '_').slice(0, 40) || 'bt';
};

async function btCsvText(id) {
  let archive;
  try { archive = await readBtArchive(id); } catch (e) { archiveError('读取存档', e); return null; }
  if (!archive) return null;
  const { record: rec, detail } = archive;
  const m = btMetricsOf(rec);
  const L = [];
  L.push(csvLine(['# TraderTrain 回测存档']));
  L.push(csvLine(['名称', rec.name || '策略']));
  L.push(csvLine(['品种', rec.contractSymbol || rec.symbol || '']));
  if (rec.journal?.ok != null) L.push(csvLine(['Journal 平仓对账差额', rec.journal.delta]));
  if (rec.exam) L.push(csvLine(['PF 模拟结果', rec.exam.status, rec.exam.reason, '拒绝订单', rec.exam.rejected]));
  L.push(csvLine(['周期', formatPeriod(m.periodMin)]));
  L.push(csvLine(['区间', `${new Date(rec.from).toISOString()} → ${new Date(rec.to).toISOString()}`]));
  L.push(csvLine(['根数', m.bars]));
  L.push(csvLine(['含 request.security', rec.repaint ? '是（可能重绘）' : '否']));
  L.push(csvLine(['成交口径', rec.parity ? parityLabel(rec.parity) : '未记录']));
  L.push(csvLine(['strategy() 参数', Object.entries(rec.params || {}).map(([k, v]) => `${k}=${v}`).join(' ') || '']));
  L.push(csvLine(['input 参数', btInputSummary(rec.inputs) || '']));
  L.push('');
  L.push(csvLine(['指标', '值']));
  for (const [k, label, fmt] of BT_METRIC_ROWS) L.push(csvLine([label, csvRaw(fmt(m[k]).replace(/^\+/, ''))]));
  L.push('');
  L.push(csvLine(['# 权益曲线（抽稀）']));
  L.push(csvLine(['i', 'equity']));
  (rec.curve || []).forEach((v, i) => L.push(csvLine([i, v])));
  if (detail) {
    L.push('', csvLine(['策略引擎版本', detail.engineRevision || '未记录']), csvLine(['# 策略源码']), csvLine([detail.src || '']),
      csvLine(['# 回测配置']), csvLine([JSON.stringify(detail.request || {})]),
      csvLine(['# 行情档案']), csvLine([JSON.stringify(detail.marketData || [])]),
      csvLine(['# Tick 档案']), csvLine([JSON.stringify(detail.tickData || [])]), '');
    appendTradesCsv(L, detail.summary?.rows || []);
  }
  const fname = `bt-${safeName(rec.name)}-${new Date(rec.from).toISOString().slice(0, 10)}.csv`;
  return { text: BOM + L.join(CRLF), fname, rows: L.length, rec };
}

async function btExportRun(id) {
  const out = await btCsvText(id);
  if (!out) return;
  download(out.fname, out.text, 'text/csv');
  updateStatus(`已导出 ${out.fname}（${out.rows} 行）`);
}

/** 直接改名（行内输入的编程版，selftest 用） */
async function btRenameRunInline(id, name) {
  const v = String(name || '').trim();
  if (!v) return false;
  const next = v.slice(0, 40);
  try {
    if (!await renameBtArchive(id, next)) return false;
  } catch (e) { archiveError('改名', e); await renderBtRuns(); return false; }
  if (_bt.result?.archiveId === id || _bt.result?.savedId === id) _bt.result.name = next;
  if ($('btSavedHint')) $('btSavedHint').textContent = '已改名';
  await renderBtRuns();
  return true;
}

function appendTradesCsv(lines, rows) {
  const date = ts => Number.isFinite(ts) ? new Date(ts).toISOString() : '';
  lines.push(csvLine(['# 逐笔成交明细']), csvLine(['#', '方向', '数量', '开仓时间', '开仓价', '平仓时间', '平仓价', '盈亏', '持仓K线数', '手续费', '开仓手续费', '开仓ID', '平仓ID']));
  for (const t of rows) {
    lines.push(csvLine([t.i, t.side, t.qty, date(t.entryTime), t.entryPrice ?? '', date(t.exitTime),
      t.exitPrice ?? '', t.pnl, t.bars ?? '', t.commission ?? '', t.entryCommission ?? '', t.id || '', t.exitId || '']));
  }
}

/** 导出当前回测或已载入的完整历史存档 */
function btExportTrades() {
  const res = _bt.result;
  const rows = res?.sum?.rows || [];
  if (!rows.length) {
    updateStatus(res?.range?.archived && !res.hasDetail ? '旧版存档不含逐笔明细，请重新运行后再导出' : '没有可导出的成交', true);
    return;
  }
  const L = [];
  L.push(csvLine(['# TraderTrain 回测成交明细']));
  L.push(csvLine(['名称', res.name || '策略', '品种', res.contractSymbol || res.symbol || '', '周期', formatPeriod(res.range?.periodMin)]));
  L.push(csvLine(['区间', `${new Date(res.range?.from || 0).toISOString()} → ${new Date(res.range?.to || 0).toISOString()}`, '根数', res.range?.bars ?? '']));
  L.push(csvLine(['input 参数', btInputSummary(res.inputs) || '']));
  L.push('');
  appendTradesCsv(L, rows);
  const fname = `bt-trades-${safeName(res.name)}-${new Date(res.range?.from || Date.now()).toISOString().slice(0, 10)}.csv`;
  download(fname, BOM + L.join(CRLF), 'text/csv');
  updateStatus(`已导出 ${rows.length} 笔成交 → ${fname}`);
}

async function btLoadRun(id) {
  let archive;
  try { archive = await readBtArchive(id); } catch (e) { archiveError('载入存档', e); return false; }
  if (!archive) return false;
  const { record: rec, detail } = archive;
  const m = btMetricsOf(rec);
  _bt.result = {
    sum: {
      ...m,
      initialCapital: rec.initialCapital ?? 10000,
      rows: [],
      monthly: [],
      fees: m.fees || 0,
      openTrades: 0,
      winStreak: 0, lossStreak: 0, avgWin: 0, avgLoss: 0,
      ...detail?.summary,
      curve: rec.curve || []
    },
    name: rec.name,
    range: { ...detail?.range, from: rec.from, to: rec.to, bars: rec.bars, periodMin: rec.periodMin, spanMs: (rec.periodMin || 1) * 60000, computeMs: m.computeMs, archived: true },
    archiveId: id, hasDetail: !!detail, src: detail?.src, request: detail?.request,
    executionRange: detail?.executionRange ?? rec.executionRange ?? null,
    hasExecutionRange: !!(detail && Object.hasOwn(detail, 'executionRange')) || Object.hasOwn(rec, 'executionRange'),
    hasMarketSnapshot: Array.isArray(detail?.marketData),
    hasTickSnapshot: !!(detail && Object.hasOwn(detail, 'tickData')),
    marketData: detail?.marketData, tickData: detail?.tickData, engineRevision: detail?.engineRevision, strategy: detail?.strategy, openRows: detail?.openRows || [],
    params: rec.params || {},
    inputs: rec.inputs || {},
    repaint: !!rec.repaint,
    symbol: rec.symbol, contractSymbol: rec.contractSymbol, exam: rec.exam, journal: rec.journal, parity: rec.parity
  };
  renderStratPanel(_bt.result);
  setStratStatus('done', '已载入');
  if ($('btSave')) $('btSave').disabled = true;
  if ($('btRestore')) $('btRestore').hidden = !detail?.src;
  if (_bt.plotOn) btTogglePlot(true);
  updateStatus(`已载入存档：${rec.name} · ${fmtTs(rec.from)} → ${fmtTs(rec.to)}`);
  return true;
}

async function btRestoreConfig() {
  const result = _bt.result;
  const request = result?.request;
  if (!result?.src || !request) return;
  if (request.profileId && request.profileId !== state.profile?.id) {
    if (!await window.__TT_PICK_PROFILE__?.(request.profileId)) {
      updateStatus('无法切换到存档的原始行情档案，请先选择该档案', true);
      return;
    }
  }
  if ($('stratSrc')) $('stratSrc').value = result.src;
  if ($('stratName')) $('stratName').value = result.name;
  $('btRange').value = 'custom';
  $('btPeriod').value = String(request.periodMin);
  $('btFrom').value = fmtLocalInput(request.startTs);
  $('btTo').value = fmtLocalInput(request.endTs);
  $('btRange').dispatchEvent(new Event('change'));
  $('btAccount').value = request.pf ? 'pf' : 'normal';
  $('btAccount').dispatchEvent(new Event('change'));
  $('btContract').value = request.micro ? 'micro' : 'standard';
  if ($('btCapital') && request.capital != null) $('btCapital').value = String(request.capital);
  $('btMagnifier').checked = !!request.magnifier;
  if ($('btTick')) $('btTick').checked = !!request.tick;
  await syncTickAvailability();
  if ($('btTick')?.disabled) $('btTick').checked = false;
  let changed = false, missing = false;
  try {
    const profiles = (await getProfiles()).map(marketDataSnapshot);
    missing = result.hasMarketSnapshot === false || result.hasTickSnapshot === false;
    if (Array.isArray(result.marketData)) {
      changed = result.marketData.some(saved => {
        const current = profiles.find(p => p.id === saved.id);
        return !current || JSON.stringify(saved) !== JSON.stringify(current);
      });
    }
    if (result.tickData != null) {
      const current = tickDataSnapshot(await kvGet(`ticks:${pineDataSymbol(result.contractSymbol || result.symbol)}`) || []);
      changed ||= JSON.stringify(current) !== JSON.stringify(result.tickData);
    }
  } catch { changed = true; }
  renderStrategyCard();
  $('indicatorPanel').hidden = true;
  $('btnIndicator')?.classList.remove('on');
  $('pinePanel').hidden = true;
  $('stratPanel').hidden = false;
  setStratStatus('idle', '待运行');
  updateStatus(missing
    ? '已恢复配置，但旧版存档缺少行情/Tick 快照，无法确认原始行情版本'
    : changed ? '已恢复配置，原始行情分片已更新，重新运行的结果可能不同' : '已恢复策略源码、参数和回测区间', !!changed || missing);
}

function btToggleCompare(id, on) {
  const set = new Set(_bt.compare);
  if (on) set.add(id); else set.delete(id);
  _bt.compare = [...set].slice(-2);          // 最多两个
  document.querySelectorAll('#btRuns input[type=checkbox]').forEach((cb) => { cb.checked = _bt.compare.includes(cb.dataset.cmp); });
  document.querySelectorAll('#btRuns .r').forEach((r) => r.classList.toggle('sel', _bt.compare.includes(r.dataset.id)));
  if (_bt.compare.length === 2) setStratTab('history');
  drawBtCompare();
}

async function drawBtCompare() {
  const box = $('btCompare');
  const hint = $('stratCmpHint');
  if (!box) return;
  if (_bt.compare.length !== 2) {
    box.hidden = true; box.innerHTML = '';
    if (hint) hint.textContent = _bt.compare.length === 1 ? '再勾一个就能对比' : '';
    const res = _bt.result;                    // 退出对比：把当前这次回测的曲线画回来
    if (res) requestAnimationFrame(() => { try { drawCurve($('stratCurve'), res.sum.curve); } catch {} });
    return;
  }
  let runs;
  try { runs = await btLoadRuns(); } catch (e) { archiveError('读取存档', e); return; }
  const [a, b] = _bt.compare.map((id) => runs.find((r) => r.id === id)).filter(Boolean);
  if (!a || !b) { box.hidden = true; return; }
  const ma = btMetricsOf(a), mb = btMetricsOf(b);
  const head = `<div class="row head"><span>指标</span><span class="num">A</span><span class="num">B</span><span class="num">Δ(B−A)</span></div>`;
  const rows = BT_METRIC_ROWS.map(([k, label, fmt]) => {
    const va = ma[k], vb = mb[k];
    let d = '—';
    if (typeof va === 'number' && typeof vb === 'number' && Number.isFinite(va) && Number.isFinite(vb)) {
      const delta = vb - va;
      const pctKeys = k === 'winRate' || k === 'maxDDpct' || k === 'buyHold';
      const intKeys = k === 'trades' || k === 'bars' || k === 'periodMin';
      if (pctKeys) d = (delta >= 0 ? '+' : '') + (delta * 100).toFixed(2) + 'pp';
      else if (intKeys) d = (delta >= 0 ? '+' : '') + Math.round(delta);
      else d = (delta >= 0 ? '+' : '') + delta.toFixed(2);
    }
    return `<div class="row"><span>${label}</span><span class="num">${fmt(va)}</span><span class="num">${fmt(vb)}</span><span class="num">${d}</span></div>`;
  }).join('');
  const meta = `<div class="row head"><span class="nm" style="grid-column:1 / -1">A：${escapeHtml(String(a.name).slice(0, 20))} · ${fmtTsShort(a.from)}→${fmtTsShort(a.to)} ｜ B：${escapeHtml(String(b.name).slice(0, 20))} · ${fmtTsShort(b.from)}→${fmtTsShort(b.to)}</span></div>`;
  const inA = btInputSummary(a.inputs) || '—';
  const inB = btInputSummary(b.inputs) || '—';
  const inputRow = `<div class="row"><span>参数 A</span><span class="num" style="text-align:left;grid-column:2 / -1" title="${escapeHtml(inA)}">${escapeHtml(inA.slice(0, 58))}</span></div>`
    + `<div class="row"><span>参数 B</span><span class="num" style="text-align:left;grid-column:2 / -1" title="${escapeHtml(inB)}">${escapeHtml(inB.slice(0, 58))}</span></div>`
    + (inA !== inB ? '<div class="row"><span class="warn">参数不同（数字不可直接比）</span><span class="num" style="grid-column:2 / -1"></span></div>' : '');
  const pa = escapeHtml(a.parity ? parityLabel(a.parity) : '未记录');
  const pb = escapeHtml(b.parity ? parityLabel(b.parity) : '未记录');
  const parityRow = `<div class="row"><span>口径 A</span><span class="num" style="text-align:left;grid-column:2 / -1">${pa}</span></div>`
    + `<div class="row"><span>口径 B</span><span class="num" style="text-align:left;grid-column:2 / -1">${pb}</span></div>`
    + (pa !== pb ? '<div class="row"><span class="warn">口径不同（数字不可直接比）</span><span class="num" style="grid-column:2 / -1"></span></div>' : '');
  box.innerHTML = meta + head + rows + inputRow + parityRow;
  box.hidden = false;
  if (hint) hint.textContent = 'A 实线 / B 虚线（点「载入」看单条）';
  requestAnimationFrame(() => drawCurve($('stratCurve'), [
    { curve: a.curve || [], color: '#8adeff' },
    { curve: b.curve || [], color: '#f0b90b' }
  ]));
}

function renderStratPanel(result, name) {
  // 新调用：{sum, name, range, ...}；旧调用（selftest / 存档）：直接给 sum
  const wrap = result && result.sum ? result : { sum: result || null, name: name || '策略', range: null };
  const sum = wrap.sum;
  const stats = $('stratStats');
  const rows = $('stratTrades');
  const meta = $('stratMeta');
  const monthlyBox = $('stratMonthly');
  const tradeHint = $('stratTradeHint');
  if (!stats) return;
  if (!sum) {
    stats.innerHTML = '';
    rows.innerHTML = '<div class="strat-empty">这个脚本没有产生成交</div>';
    if (monthlyBox) monthlyBox.innerHTML = '';
    meta.innerHTML = `<span class="strat-meta-chip">${escapeHtml(`${wrap.name} · 无回测数据`)}</span>`;
    return;
  }
  const money = (v) => (Number(v) >= 0 ? '+' : '') + Number(v || 0).toFixed(2);
  const pct = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : (Number(v) * 100).toFixed(d) + '%');
  const num = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
  const items = [
    ['成交笔数', String(sum.trades ?? 0), 'trades'],
    ['净盈亏', money(sum.net), 'net', Number(sum.net) >= 0 ? 'pos' : 'neg'],
    ['胜率', pct(sum.winRate), 'winrate'],
    ['盈亏比 PF', sum.pf === Infinity || sum.pf >= 999 ? '∞' : num(sum.pf), 'pf'],
    ['最大回撤', `${num(sum.maxDD)}${sum.maxDDPct ? ` (${pct(sum.maxDDPct, 2)})` : ''}`, 'maxdd', 'neg'],
    ['夏普（日/252）', num(sum.sharpe), 'sharpe'],
    ['买持基准', pct(sum.buyHold), 'buyhold'],
    ['手续费', num(sum.fees), 'fees'],
    ['期望/笔', money(sum.expectancy), 'expectancy', Number(sum.expectancy) >= 0 ? 'pos' : 'neg'],
    ['连胜/连亏', `${sum.winStreak ?? 0} / ${sum.lossStreak ?? 0}`, 'streaks'],
    ['持仓时间', pct(sum.exposure, 0), 'exposure'],
    ['年化 CAGR', pct(sum.cagr), 'cagr']
  ];
  if (wrap.exam) {
    const exam = wrap.exam;
    items.push(['PF 模拟结果', exam.status === 'passed' ? '通过' : exam.status === 'failed' ? '失败' : '进行中', 'pf-status'],
      ['PF 回撤底线', num(exam.floor), 'pf-floor'], ['PF 拒绝订单', String(exam.rejected || 0), 'pf-reject']);
  }
  stats.innerHTML = items.map(([k, v, key, tone]) =>
    `<div class="it${key ? ` it-${key}` : ''}${tone ? ` ${tone}` : ''}" title="${escapeHtml(k)}: ${escapeHtml(v)}"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`).join('');

  const r = wrap.range || null;
  const er = wrap.executionRange || null;
  const symbolLabel = wrap.contractSymbol || wrap.symbol || state.profile?.symbol || '';
  const bits = [wrap.name || '策略'];
  if (r) {
    const rangeFrom = er?.from ?? r.from, rangeTo = er?.to ?? r.to;
    const rangeBars = er?.bars ?? r.bars ?? sum.bars;
    bits.push([symbolLabel, formatPeriod(r.periodMin), `${Number(rangeBars || 0).toLocaleString()} 根`].filter(Boolean).join(' · '));
    bits.push(`${er ? '实际 ' : ''}${fmtTs(rangeFrom)} → ${fmtTs(rangeTo)}`);
    if (er?.endReason) bits.push(`结束 ${er.endReason}`);
    if (r.truncated) bits.push(`已按上限 ${BT_MAX_BARS.toLocaleString()} 根截断`);
    if (r.archived) bits.push('存档');
    if (r.archived && wrap.hasExecutionRange === false) bits.push('旧存档缺少实际执行区间');
    if (r.archived && wrap.hasMarketSnapshot === false) bits.push('旧存档缺少行情快照');
    if (r.archived && wrap.hasTickSnapshot === false) bits.push('旧存档缺少 Tick 快照');
    if (!r.archived && r.totalMs != null) bits.push(`取数 ${r.fetchMs ?? '—'} ms · 计算 ${((r.computeMs ?? 0) / 1000).toFixed(1)} s`);
  } else {
    bits.push([symbolLabel, `${sum.bars ?? '—'} 根（图表窗口）`].filter(Boolean).join(' · '));
  }
  bits.push(`本金 ${sum.initialCapital ?? 10000}`);
  if (wrap.journal?.ok != null) bits.push(wrap.journal.ok ? 'Journal 平仓损益已对账' : `⚠ Journal 平仓差额 ${num(wrap.journal.delta)}`);
  const par = wrap.parity || sum.parity || null;
  if (par) bits.push(`口径 ${parityLabel(par)}`);
  if (par && par.unsupported && par.unsupported.length) {
    bits.push(`⚠ ${par.unsupported.join('/')} 引擎未实现（按普通 OHLC 回测，结论偏乐观）`);
  }
  if (wrap.repaint) bits.push('⚠ 可能引用未来数据（lookahead_on 或旧版存档）');
  const ins = btInputSummary(wrap.inputs || {});
  if (ins) bits.push(`参数 ${ins}`);
  meta.innerHTML = bits.filter(Boolean).map((bit) => {
    const warn = /⚠|截断|旧存档|失败|不支持|未实现/.test(bit);
    return `<span class="strat-meta-chip${warn ? ' warn' : ''}">${escapeHtml(bit)}</span>`;
  }).join('');

  if (monthlyBox) {
    const ms = (sum.monthly || []).slice(-24);
    monthlyBox.innerHTML = ms.length
      ? ms.map((m) => `<span class="m ${m.pnl >= 0 ? 'pos' : 'neg'}">${escapeHtml(m.ym)} ${m.pnl >= 0 ? '+' : ''}${m.pnl.toFixed(0)}</span>`).join('')
      : '<span class="m">无月度数据（存档或未平仓）</span>';
  }

  const fmtT = (ts) => (ts ? fmtTs(ts) : '—');
  const fmtQ = (q) => {
    const n = Number(q);
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a === 0) return '0';
    return a >= 1 ? n.toFixed(2) : n.toPrecision(2);     // 极小仓位（引擎 percent_of_equity 首笔）别显示成 0.00
  };
  const head = '<div class="r head"><span>#</span><span>方向</span><span>数量</span><span>开仓</span><span>平仓</span><span>盈亏</span></div>';
  const all = sum.rows || [];
  const body = all.slice(0, 300).map((t) => {
    const sideClass = t.side === '多' || t.side === 'long' ? 'pos' : 'neg';
    return `<div class="r">
      <span>${escapeHtml(t.i)}</span><span class="${sideClass}">${escapeHtml(t.side)}</span><span>${fmtQ(t.qty)}</span>
      <span>${fmtT(t.entryTime)}<br>${t.entryPrice != null ? fmtPrice(t.entryPrice, wrap.symbol || state.profile?.symbol) : '—'}</span>
      <span>${fmtT(t.exitTime)}<br>${t.exitPrice != null ? fmtPrice(t.exitPrice, wrap.symbol || state.profile?.symbol) : '—'}</span>
      <b class="${t.pnl >= 0 ? 'pos' : 'neg'}">${money(t.pnl)}</b>
    </div>`;
  }).join('');
  rows.innerHTML = head + (body || `<div class="strat-empty">${r?.archived && !wrap.hasDetail ? '旧版存档没有逐笔明细；请重新运行' : '没有已平仓交易'}</div>`);
  if (tradeHint) tradeHint.textContent = all.length ? `前 ${Math.min(300, all.length)} / 共 ${all.length} 笔` : '';
  // 抽屉有开合动画：rAF 一帧时 canvas 还可能是 300px 的初始宽度，补两拍再画
  // 对比视图开着时不要覆盖（那是两条曲线的叠画，见 drawBtCompare）
  const paint = () => {
    if ($('btCompare') && !$('btCompare').hidden) return;
    try { drawCurve($('stratCurve'), sum.curve); } catch {}
  };
  requestAnimationFrame(() => requestAnimationFrame(paint));
  setTimeout(paint, 140);
}

/* ---- 从其他图复制绘制 ---- */

async function renderCopyDrawList() {
  const box = $('copyDrawList');
  box.innerHTML = '';
  const symbol = state.profile?.symbol;
  const cur = state.app?.periodKey;
  const found = [];
  for (const p of PERIODS) {
    if (p.key === cur) continue;
    let items = null;
    try { items = await kvGet(`draw:${symbol}:${p.key}`); } catch {}
    if (Array.isArray(items) && items.length) found.push({ key: p.key, label: p.label, items });
  }
  if (!found.length) {
    box.innerHTML = '<div class="sub-empty">没有其他周期的绘图</div>';
    return;
  }
  for (const f of found) {
    const b = document.createElement('button');
    b.className = 'sub-item';
    b.innerHTML = `<span>${escapeHtml(f.label)} 周期</span><small>${f.items.length} 条</small>`;
    b.onclick = () => copyDrawings(f);
    box.appendChild(b);
  }
}

async function copyDrawings(from) {
  const draw = state.draw;
  const list = state.app?.bars?.allBars() || [];
  if (!draw || !list.length) return;
  // 按「整段数据范围」判断能否复制（不在当前可视窗口也可以，滚过去就能看到）
  const first = state.profile?.first ?? list[0].timestamp;
  const last = state.profile?.last ?? list[list.length - 1].timestamp;
  let added = 0;
  for (const it of from.items) {
    const pts = (it.points || []).filter(pt => pt.timestamp >= first && pt.timestamp <= last);
    if (pts.length) { draw.items.push({ name: it.name, points: pts }); added++; }
  }
  if (!added) { updateStatus(`${from.label} 周期的绘图不在当前数据范围内`); return; }
  const shown = draw.restore();
  await draw.persist();
  updateStatus(`已从 ${from.label} 周期复制 ${added} 条绘图${shown < added ? '（部分在当前视图外）' : ''}`);
  closeCtx();
}

/** 正在画图（折线取点中 / 普通工具已落部分点）时，右键应该“结束/取消绘制”，不弹菜单 */
function abortDrawingIfAny() {
  const d = state.draw;
  if (!d) return false;
  const done = () => { state._suppressCtxUntil = Date.now() + 500; renderTools(); };
  if (d._poly) { d.endPolyline(true); done(); return true; }
  if (d.pending) { d.cancelPending(); done(); return true; }
  return false;
}

/** 右键收尾绘制后，紧跟的 contextmenu 要吞掉，否则会连带弹出图表菜单 */
function ctxSuppressed() { return Date.now() < (state._suppressCtxUntil || 0); }

function wireContextMenu() {
  // 右键：整页都拦掉浏览器原生菜单（只放过输入框/文本域），
  // 只有落在图表区域里才弹我们自己的菜单。
  const editable = (el) => !!(el && el.closest && el.closest('input, textarea, [contenteditable="true"]'));
  const inChart = (el) => !!(el && el.closest && el.closest('#chart'));
  // TAB 条有自己的右键菜单（重命名/关闭/新建），别被图表的全局拦截吃掉
  const inTabs = (el) => !!(el && el.closest && el.closest('#tabList, #tabMenu'));

  // 注：菜单只在 contextmenu 里打开（mousedown 只负责拦默认行为 + 收尾绘制），
  // 否则同一次右键里“点外部关闭菜单”的监听会把刚打开的菜单立刻关掉。
  const onRightDown = (e) => {
    if (e.button !== 2) return;
    if (inTabs(e.target)) return;
    if (editable(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    abortDrawingIfAny();                  // 绘制中：右键 = 收尾
    if (!inChart(e.target)) closeCtx();
  };
  const onCtx = (e) => {
    if (inTabs(e.target)) return;
    if (editable(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (abortDrawingIfAny()) return;
    if (ctxSuppressed()) return;
    if (inChart(e.target)) openCtx(e.clientX, e.clientY);
    else closeCtx();
  };

  // 挂 document（capture），图表/工具栏/状态栏任何位置右键都不会再弹浏览器菜单
  document.addEventListener('mousedown', (e) => { if (e.button === 2) onRightDown(e); }, true);
  document.addEventListener('contextmenu', onCtx, true);

  $('ctxMenu').querySelectorAll('.mi').forEach(item => {
    item.addEventListener('mouseenter', () => {
      const sub = item.dataset.sub;
      if (sub === 'layout') { syncLayoutUI(); openSub('layoutPanel', item); }
      else if (sub === 'draw') { renderCopyDrawList(); openSub('copyDrawPanel', item); }
      else closeSubs();
    });
    item.addEventListener('click', () => {
      const act = item.dataset.act;
      if (act === 'reset') { resetChartView(); closeCtx(); }
      else if (act === 'copy') { copyChartImage(); closeCtx(); }
      else if (act === 'limit-buy') { placeLimitAtPrice('long', Number($('ctxMenu').dataset.price)); closeCtx(); }
      else if (act === 'limit-sell') { placeLimitAtPrice('short', Number($('ctxMenu').dataset.price)); closeCtx(); }
      else if (act === 'set-sl') { applyStopAtPrice('sl', Number($('ctxMenu').dataset.price)); closeCtx(); }
      else if (act === 'set-tp') { applyStopAtPrice('tp', Number($('ctxMenu').dataset.price)); closeCtx(); }
      else if (act === 'flat') { flatAtMarket(); closeCtx(); }
      else if (act === 'cancel-orders') { cancelAllOrders(); closeCtx(); }
      else if (item.dataset.sub === 'layout') { syncLayoutUI(); openSub('layoutPanel', item); }
      else if (item.dataset.sub === 'draw') { renderCopyDrawList(); openSub('copyDrawPanel', item); }
    });
  });

  $('closeLayoutPanel').onclick = () => { $('layoutPanel').hidden = true; };
  $('lyDone').onclick = () => { $('layoutPanel').hidden = true; };
  $('closeCopyDraw').onclick = () => { $('copyDrawPanel').hidden = true; };

  // 版面设置控件
  [...$('bgMode').children].forEach(b => {
    b.onclick = () => commitLayout({ bgMode: b.dataset.mode });
  });
  $('lyBg').oninput = (e) => commitLayout({ bg: e.target.value, bgMode: 'custom' });
  $('lyGrid').onchange = (e) => commitLayout({ grid: e.target.checked });
  $('lyGridColor').oninput = (e) => commitLayout({ gridColor: e.target.value });
  $('lyUp').oninput = (e) => commitLayout({ up: e.target.value });
  $('lyDown').oninput = (e) => commitLayout({ down: e.target.value });
  $('lyUpBorder').oninput = (e) => commitLayout({ upBorder: e.target.value });
  $('lyDownBorder').oninput = (e) => commitLayout({ downBorder: e.target.value });
  $('lyBorderAuto').onchange = (e) => {
    const on = e.target.checked;
    commitLayout(on ? { borderAuto: true } : { borderAuto: false, upBorder: state.layout.up, downBorder: state.layout.down });
  };
  $('lyReset').onclick = () => {
    state.layout = normalize(null);
    applyThemePaneLayout();
    syncLayoutUI();
    saveLayout(state.layout);
  };

  // 点外面 / Esc 关闭
  document.addEventListener('mousedown', (e) => {
    if ($('ctxMenu').hidden) return;
    if ($('ctxMenu').contains(e.target) || $('layoutPanel').contains(e.target) || $('copyDrawPanel').contains(e.target)) return;
    closeCtx();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('ctxMenu').hidden) closeCtx();
  });
}


/* ---------------- 回测面板：区间 / 进度 / 取消 / 存档 ---------------- */

function wireBacktest() {
  const range = $('btRange');
  const syncCustom = () => {
    const custom = range?.value === 'custom';
    if ($('stratCustomDates')) $('stratCustomDates').hidden = !custom;
    if ($('btFrom')) $('btFrom').hidden = !custom;
    if ($('btTo')) $('btTo').hidden = !custom;
    if (custom) {
      const spec = { endTs: state.profile?.live?.last || state.profile?.last || Date.now() };
      if ($('btFrom') && !$('btFrom').value) $('btFrom').value = fmtLocalInput(spec.endTs - 90 * 86400000);
      if ($('btTo') && !$('btTo').value) $('btTo').value = fmtLocalInput(spec.endTs);
    }
  };
  range?.addEventListener('change', syncCustom);
  syncCustom();
  const account = $('btAccount');
  const capitalEl = $('btCapital');
  let normalCapital = capitalEl?.value || '100000';
  const syncCapital = () => {
    if (!capitalEl) return;
    const pf = account?.value === 'pf';
    if (pf) {
      if (capitalEl.value && capitalEl.value !== '50000') normalCapital = capitalEl.value;
      capitalEl.value = '50000';
      capitalEl.disabled = true;
    } else {
      capitalEl.disabled = false;
      if (capitalEl.value === '50000' && normalCapital) capitalEl.value = normalCapital;
    }
  };
  account?.addEventListener('change', syncCapital);
  syncCapital();
  $('btContract')?.addEventListener('change', () => { void syncTickAvailability(); });
  void syncTickAvailability();
  strategyEditor = createStrategyEditor({
    $,
    confirmDialog,
    isBusy: () => _bt.busy,
    onSave: ({ name, src }) => {
      if ($('stratSrc')) $('stratSrc').value = src;
      if ($('stratName')) $('stratName').value = name;
      renderStrategyCard();
      updateStatus(`已保存策略：${name}`);
    },
    onRun: () => { void runPineBacktest(); },
  });
  $('stratEdit')?.addEventListener('click', () => {
    strategyEditor?.open({ name: strategyName(), src: strategySource() });
  });
  $('stratSample')?.addEventListener('click', () => {
    strategyEditor?.open({ name: strategyName(), src: strategySource() });
    strategyEditor?.sample();
  });
  $('btRun').onclick = () => runPineBacktest();
  $('btCancel').onclick = () => btCancel();
  $('btSave').onclick = () => btSaveCurrent();
  if ($('btRestore')) $('btRestore').onclick = () => btRestoreConfig();
  $('btExportTrades').onclick = () => btExportTrades();
  $('btPlot').onclick = () => btTogglePlot();
  $('btClearRuns').onclick = () => btClearRuns();
  $('btRunSym')?.addEventListener('change', () => renderBtRuns());
  $('stratTabs')?.querySelectorAll?.('.strat-tab').forEach((tab) => {
    tab.addEventListener('click', () => setStratTab(tab.dataset.stratTab));
  });
  setStratTab('trades');
  setStratStatus('idle', '待运行');
  renderStrategyCard();
  // 面板第一次打开时把历史列表读出来
  renderBtRuns();
  window.addEventListener('resize', () => {
    const res = _bt.result;
    if (!res || $('btCompare')?.hidden === false) return;
    try { drawCurve($('stratCurve'), res.sum.curve); } catch {}
  });
  window.__TT_BT__ = {
    run: (opts) => runPineBacktest(null, null, opts || {}),
    applyLaunch: (config) => applyStrategyLaunch(config),
    openEditor: () => strategyEditor?.open({ name: strategyName(), src: strategySource() }),
    cancel: () => btCancel(),
    save: () => btSaveCurrent(),
    runs: () => btLoadRuns(),
    clear: () => btClearRuns(),
    result: () => _bt.result,
    load: (id) => btLoadRun(id),
    busy: () => _bt.busy,
    range: () => btRangeSpec(),
    rename: (id, name) => btRenameRunInline(id, name),
    remove: (id) => btDeleteRun(id, { force: true }),
    exportRun: (id) => btExportRun(id),
    exportTrades: () => btExportTrades(),
    csvOf: (id) => btCsvText(id),
    compare: () => _bt.compare.slice(),
    setCompare: (ids) => { _bt.compare = (ids || []).slice(0, 2); if (_bt.compare.length === 2) setStratTab('history'); return renderBtRuns(); },
    plot: (on) => btTogglePlot(on),
    plotOn: () => !!_bt.plotOn,
    tradePack: () => btTradesOf(state.app?.chart)
  };
}

/* ---- 对外接口：main.js 只留同名薄壳；_bt 导出成活对象，属性读取照旧 ---- */
export {
  runPineBacktest, applyStrategyLaunch, btCancel, btSaveCurrent, btExportTrades, btTogglePlot,
  btClearRuns, renderBtRuns, btLoadRuns, btRangeSpec, btRenameRunInline, wireBacktest,
  btDeleteRun, btExportRun, btCsvText, wireContextMenu, renderStratPanel, syncTickAvailability,
};
export { _bt as btState };
