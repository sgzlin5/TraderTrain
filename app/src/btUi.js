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
import { t as tr } from './i18n.js';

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
const tickTitleOn = () => tr('bt.tick.titleOn');
const tickTitleOff = () => tr('bt.tick.titleOff');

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
    if (label) label.title = tr('bt.tick.chooseProfile');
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
    if (label) label.title = tickTitleOff();
    return;
  }
  tickEl.disabled = false;
  label?.classList.remove('unavailable');
  label?.removeAttribute('aria-disabled');
  if (label) label.title = tickTitleOn();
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
  return /\bstrategy\s*\(/.test(legacy) ? ($('pineName')?.value?.trim() || tr('bt.defaultName')) : '';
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
  if (cardName) cardName.textContent = hasSrc ? (name || tr('bt.defaultName')) : tr('bt.card.noStrategy');
  if (cardMeta) {
    cardMeta.textContent = hasSrc
      ? [ver ? `Pine v${ver[1]}` : 'Pine', ok ? tr('bt.card.hasStrategy') : tr('bt.card.missingStrategy'), tr('bt.card.chars', { n: src.length })].join(' · ')
      : tr('bt.card.pasteHint');
  }
  if (badge) {
    badge.dataset.state = !hasSrc ? 'empty' : ok ? 'ready' : 'warn';
    badge.textContent = !hasSrc ? tr('bt.card.unset') : ok ? tr('bt.card.ready') : tr('bt.card.missingStrategy');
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
function startBtPulse(from, label = tr('bt.progress.calculating')) {
  const t0 = Date.now();
  const timer = setInterval(() => {
    const sec = (Date.now() - t0) / 1000;
    const v = Math.min(0.92, from + (0.92 - from) * Math.min(1, sec / 45));
    btProgress(true, v, tr('bt.progress.pulse', { label, sec: sec.toFixed(0) }));
  }, 400);
  return timer;
}

/** 策略回测：区间取数 → worker 只跑 strategy → 逐 bar 权益/统计 → 可选存档 */
async function runPineBacktest(srcOverride = null, nameOverride = null, opts = {}) {
  const src = srcOverride ?? strategySource();
  const name = nameOverride ?? (strategyName() || tr('bt.defaultName'));
  renderStrategyCard();
  if (!src.trim()) { setStratStatus('error', tr('bt.error.noSource')); updateStatus(tr('bt.error.pasteFirst'), true); return null; }
  if (!/\bstrategy\s*\(/.test(src)) {
    setStratStatus('error', tr('bt.card.missingStrategy'));
    updateStatus(tr('bt.error.noStrategy'), true);
    return null;
  }
  const prof = state.profile;
  if (!prof) { setStratStatus('error', tr('bt.error.noMarket')); updateStatus(tr('bt.error.noMarketData'), true); return null; }
  if (_bt.busy) { updateStatus(tr('bt.error.busy'), true); return null; }

  const spec = opts.range || btRangeSpec();
  const spanMs = Math.max(60_000, spec.periodMin * 60_000);
  const timeframe = periodTimeframe(spec.periodMin);
  const micro = opts.micro ?? $('btContract')?.value === 'micro';
  const pf = opts.pf ?? $('btAccount')?.value === 'pf';
  const magnifier = opts.magnifier ?? !!$('btMagnifier')?.checked;
  const tick = opts.tick ?? !!$('btTick')?.checked;
  if (tick && $('btTick')?.disabled) {
    updateStatus(tr('bt.error.noTick'), true);
    return null;
  }
  const capitalInput = opts.capital ?? Number($('btCapital')?.value);
  const capital = Number.isFinite(capitalInput) && capitalInput > 0 ? capitalInput : null;
  const symbol = pfContractLabel(prof.symbol, micro);
  if (!Number.isFinite(spec.startTs) || !Number.isFinite(spec.endTs) || spec.startTs > spec.endTs) {
    setStratStatus('error', tr('bt.error.invalidRange'));
    updateStatus(tr('bt.error.invalidRangeStatus'), true);
    return null;
  }
  const estimated = Math.max(1, Math.round((spec.endTs - spec.startTs) / spanMs) + 2);
  const useLong = spanMs === 60_000 && estimated > BT_MAX_BARS;
  const estBars = Math.min(useLong ? BT_LONG_MAX_BARS : BT_MAX_BARS, estimated);

  _bt.busy = true; _bt.cancelled = false;
  setStratStatus('running', tr('bt.status.running'));
  const controller = _bt.controller = new AbortController();
  if ($('btRun')) $('btRun').disabled = true;
  if ($('btCancel')) $('btCancel').hidden = false;
  btProgress(true, 0, tr('bt.progress.fetchEstimate', { bars: estBars.toLocaleString(), period: formatPeriod(spec.periodMin) }));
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
      if (!tickSnapshot.length) throw new Error(tr('bt.error.tickNotImported'));
    }
    // 策略面板没有独立的参数编辑器 → 从源码里取 input 的默认值
    const inputs = {};
    for (const d of parseInputs(src)) {
      if (d?.name && d.literal !== false && d.def !== undefined && d.def !== '') inputs[d.name] = d.def;
    }
    const reportFetch = p => btProgress(true, 0.3 * Math.min(1, p.got / estBars), tr('bt.progress.fetchRead', { bars: p.got.toLocaleString() }));
    const compute = count => {
      const slow = count > BT_SLOW_BARS;
      btProgress(true, 0.3, tr('bt.progress.computing', { bars: count.toLocaleString(), slow: slow ? tr('bt.progress.longHint') : '' }));
      pulse = startBtPulse(0.3, tr('bt.progress.computingShort', { bars: count.toLocaleString() }));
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
        setStratStatus('error', tr('bt.error.rangeTooLong'));
        updateStatus(tr('bt.error.rangeTooLongStatus', { max: BT_MAX_BARS.toLocaleString() }), true);
        btProgress(false);
        return null;
      }
      if (!fetched.bars.length) { setStratStatus('error', tr('bt.error.noData')); btProgress(false); updateStatus(tr('bt.error.noDataStatus'), true); return null; }
      compute(fetched.total);
      r = await compileBacktest({ src, bars: fetched.bars, inputs, symbol, spanMs, timeframe,
        profileId: profileSnapshot.id, profileSnapshot, profilesSnapshot, tickSnapshot, capital, pf, magnifier, tick });
    }
    clearInterval(pulse); pulse = 0;
    if (!r.ok) {
      btProgress(false);
      setStratStatus(r.cancelled ? 'idle' : 'error', r.cancelled ? tr('bt.status.cancelled') : tr('bt.status.failed'));
      updateStatus(r.cancelled ? tr('bt.error.cancelled') : tr('bt.error.failed', { error: r.error }), !r.cancelled);
      return null;
    }

    btProgress(true, 0.95, tr('bt.progress.summarizing'));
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
    setStratStatus('done', tr('bt.status.done'));
    $('indicatorPanel').hidden = true;
    $('btnIndicator')?.classList.remove('on');
    $('pinePanel').hidden = true;
    $('stratPanel').hidden = false;
    if ($('btSave')) $('btSave').disabled = false;
    if ($('btRestore')) $('btRestore').hidden = true;
    if ($('btSavedHint')) $('btSavedHint').textContent = '';
    btProgress(false);
    if (_bt.plotOn) btTogglePlot(true);   // 开关开着就跟着新结果刷新
    if (repaint) updateStatus(tr('bt.done.lookaheadWarn'), true);
    else updateStatus(tr('bt.done.summary', {
      trades: sum.trades, net: sum.net.toFixed(2), bars: sum.bars.toLocaleString(), sec: (range.totalMs / 1000).toFixed(1),
    }));
    return _bt.result;
  } catch (e) {
    if (pulse) clearInterval(pulse);
    btProgress(false);
    if (!_bt.cancelled) { setStratStatus('error', tr('bt.status.failed')); updateStatus(tr('bt.error.failed', { error: e?.message || e }), true); }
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
  const name = typeof config.name === 'string' && config.name.trim() ? config.name.trim() : tr('bt.defaultName');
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
  setStratStatus('idle', tr('bt.status.cancelled'));
  updateStatus(tr('bt.error.cancelled'));
}

/* ---- 存档 / 对比 ---- */
const btMetricRows = () => [
  ['trades', tr('bt.metric.trades'), (v) => String(v)],
  ['net', tr('bt.metric.net'), (v) => (v >= 0 ? '+' : '') + Number(v).toFixed(2)],
  ['winRate', tr('bt.metric.winRate'), (v) => (v * 100).toFixed(1) + '%'],
  ['pf', tr('bt.metric.pf'), (v) => (v === Infinity || v >= 999 ? '∞' : Number(v).toFixed(2))],
  ['maxDDpct', tr('bt.metric.maxDD'), (v) => (v * 100).toFixed(2) + '%'],
  ['sharpe', tr('bt.metric.sharpe'), (v) => (v == null ? '—' : Number(v).toFixed(2))],
  ['buyHold', tr('bt.metric.buyHold'), (v) => (v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%')],
  ['fees', tr('bt.metric.fees'), (v) => Number(v || 0).toFixed(2)],
  ['expectancy', tr('bt.metric.expectancy'), (v) => (v >= 0 ? '+' : '') + Number(v).toFixed(2)],
  ['bars', tr('bt.metric.bars'), (v) => Number(v || 0).toLocaleString()],
  ['periodMin', tr('bt.metric.period'), formatPeriod],
  ['computeMs', tr('bt.metric.computeMs'), (v) => (v == null ? '—' : (v / 1000).toFixed(1) + ' s')]
];

function btMetricsOf(rec) {
  const m = rec?.metrics || {};
  const r = rec?.range || {};
  return { ...m, bars: rec?.bars ?? r.bars ?? m.bars, periodMin: rec?.periodMin ?? r.periodMin, computeMs: r.computeMs ?? m.computeMs };
}

async function btLoadRuns() { return readBtArchives(); }

function archiveError(action, error) {
  const message = tr('bt.archive.actionFailed', { action, error: error?.message || error });
  if ($('btSavedHint')) $('btSavedHint').textContent = message;
  updateStatus(message, true);
}

async function btSaveCurrent() {
  const res = _bt.result;
  if (!res) { updateStatus(tr('bt.error.runFirst'), true); return; }
  if (res.range?.archived) { updateStatus(tr('bt.archive.alreadyArchived')); return false; }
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
    if ($('btSavedHint')) $('btSavedHint').textContent = tr('bt.archive.saved', { count });
    await renderBtRuns();
    return true;
  } catch (e) { archiveError(tr('bt.archive.action.save'), e); return false; }
}

async function btClearRuns() {
  try { await clearBtArchives(); } catch (e) { archiveError(tr('bt.archive.action.clear'), e); return false; }
  _bt.compare = [];
  if ($('btCompare')) { $('btCompare').hidden = true; $('btCompare').innerHTML = ''; }
  await renderBtRuns();
  if ($('btSavedHint')) $('btSavedHint').textContent = tr('bt.archive.cleared');
  return true;
}

/** 回测成交 → 图层数据，支持带明细的新存档 */
function btTradePack(res) {
  const sum = res?.sum;
  if (!sum) return null;
  const conv = (t, open) => ({
    t0: t.entryTime, p0: Number(t.entryPrice),
    t1: open ? null : t.exitTime, p1: open ? null : Number(t.exitPrice),
    side: (t.side === '空' || t.side === 'short') ? 'short' : 'long',
    pnl: open ? null : Number(t.pnl) || 0,
    open: !!open
  });
  const rows = (sum.rows || []).map((t) => conv(t, false));
  const opens = (res.openRows || []).map((t) => conv(t, true));
  const trades = [...rows, ...opens].filter((t) => Number.isFinite(t.t0) && Number.isFinite(t.p0));
  return { name: res.name || tr('bt.tradePack.defaultName'), symbol: res.symbol || '', trades };
}

/** 「画到图上」开关：默认关（保持图面干净） */
function btTogglePlot(force) {
  const on = typeof force === 'boolean' ? force : !_bt.plotOn;
  if (on && !_bt.result) { updateStatus(tr('bt.error.runFirst'), true); return false; }
  _bt.plotOn = on;
  if (!on) { setBtTrades(null, state.app?.chart); btRepaint(); }
  else {
    const pack = btTradePack(_bt.result);
    setBtTrades(pack, state.app?.chart);
    btRepaint();
    const n = pack ? pack.trades.length : 0;
    updateStatus(n ? tr('bt.plot.plotted', { n }) : tr('bt.plot.none'), !n);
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
    archiveError(tr('bt.archive.action.read'), e);
    box.textContent = tr('bt.archive.readFailed');
    return;
  }
  const cur = state.profile?.symbol;
  const mode = $('btRunSym')?.value || 'cur';
  const runs = mode === 'all' ? all : all.filter((r) => !cur || !r.symbol || r.symbol === cur);
  const historyCount = $('stratHistoryCount');
  if (historyCount) historyCount.textContent = runs.length ? String(runs.length) : '';
  if (!runs.length) {
    box.innerHTML = `<div class="empty">${all.length
      ? escapeHtml(tr('bt.archive.emptyCurrent', { symbol: cur || '—', total: all.length }))
      : escapeHtml(tr('bt.archive.emptyAll'))}</div>`;
    return;
  }
  box.innerHTML = runs.map((r) => {
    const m = btMetricsOf(r);
    const sel = _bt.compare.includes(r.id);
    const nm = escapeHtml(r.name || tr('bt.defaultName'));
    const rid = escapeHtml(r.id);
    const warn = r.repaint ? `<span class="warn" title="${escapeHtml(tr('bt.archive.repaintWarnTitle'))}">⚠ </span>` : '';
    return `<div class="r${sel ? ' sel' : ''}" data-id="${rid}" title="${escapeHtml(tr('bt.archive.rowTitle', {
      from: fmtTs(r.from), to: fmtTs(r.to), bars: m.bars, period: formatPeriod(m.periodMin),
      security: r.repaint ? tr('bt.archive.containsSecurity') : '',
    }))}">
      <input type="checkbox" data-cmp="${rid}"${sel ? ' checked' : ''}>
      <span class="nm">${warn}${nm}<span class="muted">${escapeHtml(r.symbol || '—')} · ${formatPeriod(m.periodMin)} · ${fmtTsShort(r.from)} → ${fmtTsShort(r.to)} · ${escapeHtml(tr('bt.unit.bars', { n: Number(m.bars || 0).toLocaleString() }))}</span></span>
      <span class="num ${m.net >= 0 ? 'pos' : 'neg'}">${m.net >= 0 ? '+' : ''}${Number(m.net).toFixed(2)}</span>
      <span class="num">${(m.winRate * 100).toFixed(0)}%</span>
      <span class="num">${(m.maxDDpct * 100).toFixed(1)}%</span>
      <span class="num">${m.sharpe == null ? '—' : Number(m.sharpe).toFixed(2)}</span>
      <span class="acts">
        <button type="button" data-act="rename" title="${escapeHtml(tr('bt.archive.renameTitle'))}">✎</button>
        <button type="button" data-act="export" title="${escapeHtml(tr('bt.archive.exportTitle'))}">⤓</button>
        <button type="button" data-act="del" title="${escapeHtml(tr('bt.archive.deleteTitle'))}">✕</button>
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
  try { runs = await btLoadRuns(); } catch (e) { archiveError(tr('bt.archive.action.read'), e); return; }
  const rec = runs.find((r) => r.id === id);
  if (!rec) return;
  const old = String(rec.name || tr('bt.defaultName'));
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
  try { runs = await btLoadRuns(); } catch (e) { archiveError(tr('bt.archive.action.read'), e); return false; }
  const rec = runs.find((r) => r.id === id);
  if (!rec) return;
  let ok = true;
  if (!force) {
    ok = await confirmDialog({
      title: tr('bt.archive.deleteConfirmTitle'),
      desc: tr('bt.archive.deleteConfirmDesc', {
        name: rec.name || tr('bt.defaultName'), from: fmtTs(rec.from), to: fmtTs(rec.to),
        bars: Number(rec.bars || 0).toLocaleString(),
      }),
      ok: tr('common.delete')
    });
  }
  if (!ok) return;
  let count;
  try { count = await deleteBtArchive(id); } catch (e) { archiveError(tr('bt.archive.action.delete'), e); return false; }
  if (count === null) return false;
  _bt.compare = _bt.compare.filter((x) => x !== id);
  await renderBtRuns();
  if ($('btSavedHint')) $('btSavedHint').textContent = tr('bt.archive.deleted', { count });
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
  try { archive = await readBtArchive(id); } catch (e) { archiveError(tr('bt.archive.action.read'), e); return null; }
  if (!archive) return null;
  const { record: rec, detail } = archive;
  const m = btMetricsOf(rec);
  const L = [];
  L.push(csvLine([tr('bt.csv.archiveTitle')]));
  L.push(csvLine([tr('bt.csv.name'), rec.name || tr('bt.defaultName')]));
  L.push(csvLine([tr('bt.csv.symbol'), rec.contractSymbol || rec.symbol || '']));
  if (rec.journal?.ok != null) L.push(csvLine([tr('bt.csv.journalDelta'), rec.journal.delta]));
  if (rec.exam) L.push(csvLine([tr('bt.csv.pfResult'), rec.exam.status, rec.exam.reason, tr('bt.csv.rejectedOrders'), rec.exam.rejected]));
  L.push(csvLine([tr('bt.csv.period'), formatPeriod(m.periodMin)]));
  L.push(csvLine([tr('bt.csv.range'), `${new Date(rec.from).toISOString()} → ${new Date(rec.to).toISOString()}`]));
  L.push(csvLine([tr('bt.csv.bars'), m.bars]));
  L.push(csvLine([tr('bt.csv.hasSecurity'), rec.repaint ? tr('bt.common.yesMaybeRepaint') : tr('bt.common.no')]));
  L.push(csvLine([tr('bt.csv.parity'), rec.parity ? parityLabel(rec.parity) : tr('bt.common.unrecorded')]));
  L.push(csvLine([tr('bt.csv.strategyParams'), Object.entries(rec.params || {}).map(([k, v]) => `${k}=${v}`).join(' ') || '']));
  L.push(csvLine([tr('bt.csv.inputParams'), btInputSummary(rec.inputs) || '']));
  L.push('');
  L.push(csvLine([tr('bt.csv.metric'), tr('bt.csv.value')]));
  for (const [k, label, fmt] of btMetricRows()) L.push(csvLine([label, csvRaw(fmt(m[k]).replace(/^\+/, ''))]));
  L.push('');
  L.push(csvLine([tr('bt.csv.equityCurveTitle')]));
  L.push(csvLine(['i', 'equity']));
  (rec.curve || []).forEach((v, i) => L.push(csvLine([i, v])));
  if (detail) {
    L.push('', csvLine([tr('bt.csv.engineVersion'), detail.engineRevision || tr('bt.common.unrecorded')]), csvLine([tr('bt.csv.sourceTitle')]), csvLine([detail.src || '']),
      csvLine([tr('bt.csv.configTitle')]), csvLine([JSON.stringify(detail.request || {})]),
      csvLine([tr('bt.csv.marketDataTitle')]), csvLine([JSON.stringify(detail.marketData || [])]),
      csvLine([tr('bt.csv.tickDataTitle')]), csvLine([JSON.stringify(detail.tickData || [])]), '');
    appendTradesCsv(L, detail.summary?.rows || []);
  }
  const fname = `bt-${safeName(rec.name)}-${new Date(rec.from).toISOString().slice(0, 10)}.csv`;
  return { text: BOM + L.join(CRLF), fname, rows: L.length, rec };
}

async function btExportRun(id) {
  const out = await btCsvText(id);
  if (!out) return;
  download(out.fname, out.text, 'text/csv');
  updateStatus(tr('bt.csv.exportedArchive', { file: out.fname, rows: out.rows }));
}

/** 直接改名（行内输入的编程版，selftest 用） */
async function btRenameRunInline(id, name) {
  const v = String(name || '').trim();
  if (!v) return false;
  const next = v.slice(0, 40);
  try {
    if (!await renameBtArchive(id, next)) return false;
  } catch (e) { archiveError(tr('bt.archive.action.rename'), e); await renderBtRuns(); return false; }
  if (_bt.result?.archiveId === id || _bt.result?.savedId === id) _bt.result.name = next;
  if ($('btSavedHint')) $('btSavedHint').textContent = tr('bt.archive.renamed');
  await renderBtRuns();
  return true;
}

function appendTradesCsv(lines, rows) {
  const date = ts => Number.isFinite(ts) ? new Date(ts).toISOString() : '';
  lines.push(csvLine([tr('bt.csv.tradesTitle')]), csvLine([
    '#', tr('bt.csv.side'), tr('bt.csv.qty'), tr('bt.csv.entryTime'), tr('bt.csv.entryPrice'),
    tr('bt.csv.exitTime'), tr('bt.csv.exitPrice'), tr('bt.csv.pnl'), tr('bt.csv.holdingBars'),
    tr('bt.csv.commission'), tr('bt.csv.entryCommission'), tr('bt.csv.entryId'), tr('bt.csv.exitId'),
  ]));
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
    updateStatus(res?.range?.archived && !res.hasDetail ? tr('bt.csv.noDetailOldArchive') : tr('bt.csv.noTradesToExport'), true);
    return;
  }
  const L = [];
  L.push(csvLine([tr('bt.csv.tradesArchiveTitle')]));
  L.push(csvLine([tr('bt.csv.name'), res.name || tr('bt.defaultName'), tr('bt.csv.symbol'), res.contractSymbol || res.symbol || '', tr('bt.csv.period'), formatPeriod(res.range?.periodMin)]));
  L.push(csvLine([tr('bt.csv.range'), `${new Date(res.range?.from || 0).toISOString()} → ${new Date(res.range?.to || 0).toISOString()}`, tr('bt.csv.bars'), res.range?.bars ?? '']));
  L.push(csvLine([tr('bt.csv.inputParams'), btInputSummary(res.inputs) || '']));
  L.push('');
  appendTradesCsv(L, rows);
  const fname = `bt-trades-${safeName(res.name)}-${new Date(res.range?.from || Date.now()).toISOString().slice(0, 10)}.csv`;
  download(fname, BOM + L.join(CRLF), 'text/csv');
  updateStatus(tr('bt.csv.exportedTrades', { n: rows.length, file: fname }));
}

async function btLoadRun(id) {
  let archive;
  try { archive = await readBtArchive(id); } catch (e) { archiveError(tr('bt.archive.action.load'), e); return false; }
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
  setStratStatus('done', tr('bt.status.loaded'));
  if ($('btSave')) $('btSave').disabled = true;
  if ($('btRestore')) $('btRestore').hidden = !detail?.src;
  if (_bt.plotOn) btTogglePlot(true);
  updateStatus(tr('bt.archive.loaded', { name: rec.name, from: fmtTs(rec.from), to: fmtTs(rec.to) }));
  return true;
}

async function btRestoreConfig() {
  const result = _bt.result;
  const request = result?.request;
  if (!result?.src || !request) return;
  if (request.profileId && request.profileId !== state.profile?.id) {
    if (!await window.__TT_PICK_PROFILE__?.(request.profileId)) {
      updateStatus(tr('bt.archive.switchProfileFailed'), true);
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
  setStratStatus('idle', tr('bt.status.idle'));
  updateStatus(missing
    ? tr('bt.restore.missingSnapshot')
    : changed ? tr('bt.restore.dataChanged') : tr('bt.restore.done'), !!changed || missing);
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
    if (hint) hint.textContent = _bt.compare.length === 1 ? tr('bt.compare.pickAnother') : '';
    const res = _bt.result;                    // 退出对比：把当前这次回测的曲线画回来
    if (res) requestAnimationFrame(() => { try { drawCurve($('stratCurve'), res.sum.curve); } catch {} });
    return;
  }
  let runs;
  try { runs = await btLoadRuns(); } catch (e) { archiveError(tr('bt.archive.action.read'), e); return; }
  const [a, b] = _bt.compare.map((id) => runs.find((r) => r.id === id)).filter(Boolean);
  if (!a || !b) { box.hidden = true; return; }
  const ma = btMetricsOf(a), mb = btMetricsOf(b);
  const head = `<div class="row head"><span>${escapeHtml(tr('bt.compare.metric'))}</span><span class="num">A</span><span class="num">B</span><span class="num">Δ(B−A)</span></div>`;
  const rows = btMetricRows().map(([k, label, fmt]) => {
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
  const meta = `<div class="row head"><span class="nm" style="grid-column:1 / -1">${escapeHtml(tr('bt.compare.meta', {
    aName: String(a.name).slice(0, 20), aFrom: fmtTsShort(a.from), aTo: fmtTsShort(a.to),
    bName: String(b.name).slice(0, 20), bFrom: fmtTsShort(b.from), bTo: fmtTsShort(b.to),
  }))}</span></div>`;
  const inA = btInputSummary(a.inputs) || '—';
  const inB = btInputSummary(b.inputs) || '—';
  const inputRow = `<div class="row"><span>${escapeHtml(tr('bt.compare.paramsA'))}</span><span class="num" style="text-align:left;grid-column:2 / -1" title="${escapeHtml(inA)}">${escapeHtml(inA.slice(0, 58))}</span></div>`
    + `<div class="row"><span>${escapeHtml(tr('bt.compare.paramsB'))}</span><span class="num" style="text-align:left;grid-column:2 / -1" title="${escapeHtml(inB)}">${escapeHtml(inB.slice(0, 58))}</span></div>`
    + (inA !== inB ? `<div class="row"><span class="warn">${escapeHtml(tr('bt.compare.paramsDiffer'))}</span><span class="num" style="grid-column:2 / -1"></span></div>` : '');
  const pa = escapeHtml(a.parity ? parityLabel(a.parity) : tr('bt.common.unrecorded'));
  const pb = escapeHtml(b.parity ? parityLabel(b.parity) : tr('bt.common.unrecorded'));
  const parityRow = `<div class="row"><span>${escapeHtml(tr('bt.compare.parityA'))}</span><span class="num" style="text-align:left;grid-column:2 / -1">${pa}</span></div>`
    + `<div class="row"><span>${escapeHtml(tr('bt.compare.parityB'))}</span><span class="num" style="text-align:left;grid-column:2 / -1">${pb}</span></div>`
    + (pa !== pb ? `<div class="row"><span class="warn">${escapeHtml(tr('bt.compare.parityDiffer'))}</span><span class="num" style="grid-column:2 / -1"></span></div>` : '');
  box.innerHTML = meta + head + rows + inputRow + parityRow;
  box.hidden = false;
  if (hint) hint.textContent = tr('bt.compare.hint');
  requestAnimationFrame(() => drawCurve($('stratCurve'), [
    { curve: a.curve || [], color: '#8adeff' },
    { curve: b.curve || [], color: '#f0b90b' }
  ]));
}

function renderStratPanel(result, name) {
  // 新调用：{sum, name, range, ...}；旧调用（selftest / 存档）：直接给 sum
  const wrap = result && result.sum ? result : { sum: result || null, name: name || tr('bt.defaultName'), range: null };
  const sum = wrap.sum;
  const stats = $('stratStats');
  const rows = $('stratTrades');
  const meta = $('stratMeta');
  const monthlyBox = $('stratMonthly');
  const tradeHint = $('stratTradeHint');
  if (!stats) return;
  if (!sum) {
    stats.innerHTML = '';
    rows.innerHTML = `<div class="strat-empty">${escapeHtml(tr('bt.result.noTrades'))}</div>`;
    if (monthlyBox) monthlyBox.innerHTML = '';
    meta.innerHTML = `<span class="strat-meta-chip">${escapeHtml(tr('bt.result.noData', { name: wrap.name }))}</span>`;
    return;
  }
  const money = (v) => (Number(v) >= 0 ? '+' : '') + Number(v || 0).toFixed(2);
  const pct = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '—' : (Number(v) * 100).toFixed(d) + '%');
  const num = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
  const items = [
    [tr('bt.metric.trades'), String(sum.trades ?? 0), 'trades'],
    [tr('bt.metric.net'), money(sum.net), 'net', Number(sum.net) >= 0 ? 'pos' : 'neg'],
    [tr('bt.metric.winRate'), pct(sum.winRate), 'winrate'],
    [tr('bt.metric.pf'), sum.pf === Infinity || sum.pf >= 999 ? '∞' : num(sum.pf), 'pf'],
    [tr('bt.metric.maxDD'), `${num(sum.maxDD)}${sum.maxDDPct ? ` (${pct(sum.maxDDPct, 2)})` : ''}`, 'maxdd', 'neg'],
    [tr('bt.result.sharpeLabel'), num(sum.sharpe), 'sharpe'],
    [tr('bt.metric.buyHold'), pct(sum.buyHold), 'buyhold'],
    [tr('bt.metric.fees'), num(sum.fees), 'fees'],
    [tr('bt.metric.expectancy'), money(sum.expectancy), 'expectancy', Number(sum.expectancy) >= 0 ? 'pos' : 'neg'],
    [tr('bt.result.streaks'), `${sum.winStreak ?? 0} / ${sum.lossStreak ?? 0}`, 'streaks'],
    [tr('bt.result.exposure'), pct(sum.exposure, 0), 'exposure'],
    [tr('bt.result.cagr'), pct(sum.cagr), 'cagr']
  ];
  if (wrap.exam) {
    const exam = wrap.exam;
    items.push([tr('bt.metric.pfStatus'), exam.status === 'passed' ? tr('bt.pf.passed') : exam.status === 'failed' ? tr('bt.pf.failed') : tr('bt.pf.active'), 'pf-status'],
      [tr('bt.metric.pfFloor'), num(exam.floor), 'pf-floor'], [tr('bt.metric.pfReject'), String(exam.rejected || 0), 'pf-reject']);
  }
  stats.innerHTML = items.map(([k, v, key, tone]) =>
    `<div class="it${key ? ` it-${key}` : ''}${tone ? ` ${tone}` : ''}" title="${escapeHtml(k)}: ${escapeHtml(v)}"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`).join('');

  const r = wrap.range || null;
  const er = wrap.executionRange || null;
  const symbolLabel = wrap.contractSymbol || wrap.symbol || state.profile?.symbol || '';
  const bits = [wrap.name || tr('bt.defaultName')];
  if (r) {
    const rangeFrom = er?.from ?? r.from, rangeTo = er?.to ?? r.to;
    const rangeBars = er?.bars ?? r.bars ?? sum.bars;
    bits.push([symbolLabel, formatPeriod(r.periodMin), tr('bt.unit.bars', { n: Number(rangeBars || 0).toLocaleString() })].filter(Boolean).join(' · '));
    bits.push(`${er ? tr('bt.result.actualPrefix') : ''}${fmtTs(rangeFrom)} → ${fmtTs(rangeTo)}`);
    if (er?.endReason) bits.push(tr('bt.result.ended', { reason: er.endReason }));
    if (r.truncated) bits.push(tr('bt.result.truncated', { max: BT_MAX_BARS.toLocaleString() }));
    if (r.archived) bits.push(tr('bt.result.archived'));
    if (r.archived && wrap.hasExecutionRange === false) bits.push(tr('bt.result.missingExecutionRange'));
    if (r.archived && wrap.hasMarketSnapshot === false) bits.push(tr('bt.result.missingMarketSnapshot'));
    if (r.archived && wrap.hasTickSnapshot === false) bits.push(tr('bt.result.missingTickSnapshot'));
    if (!r.archived && r.totalMs != null) bits.push(tr('bt.result.fetchComputeTiming', { fetch: r.fetchMs ?? '—', compute: ((r.computeMs ?? 0) / 1000).toFixed(1) }));
  } else {
    bits.push([symbolLabel, tr('bt.unit.barsChartWindow', { n: sum.bars ?? '—' })].filter(Boolean).join(' · '));
  }
  bits.push(tr('bt.result.capital', { value: sum.initialCapital ?? 10000 }));
  if (wrap.journal?.ok != null) bits.push(wrap.journal.ok ? tr('bt.result.journalMatched') : tr('bt.result.journalDiff', { delta: num(wrap.journal.delta) }));
  const par = wrap.parity || sum.parity || null;
  if (par) bits.push(tr('bt.result.parity', { value: parityLabel(par) }));
  if (par && par.unsupported && par.unsupported.length) {
    bits.push(tr('bt.result.unsupported', { list: par.unsupported.join('/') }));
  }
  if (wrap.repaint) bits.push(tr('bt.result.repaintRisk'));
  const ins = btInputSummary(wrap.inputs || {});
  if (ins) bits.push(tr('bt.result.params', { value: ins }));
  meta.innerHTML = bits.filter(Boolean).map((bit) => {
    const warn = /⚠/.test(bit);
    return `<span class="strat-meta-chip${warn ? ' warn' : ''}">${escapeHtml(bit)}</span>`;
  }).join('');

  if (monthlyBox) {
    const ms = (sum.monthly || []).slice(-24);
    monthlyBox.innerHTML = ms.length
      ? ms.map((m) => `<span class="m ${m.pnl >= 0 ? 'pos' : 'neg'}">${escapeHtml(m.ym)} ${m.pnl >= 0 ? '+' : ''}${m.pnl.toFixed(0)}</span>`).join('')
      : `<span class="m">${escapeHtml(tr('bt.result.noMonthly'))}</span>`;
  }

  const fmtT = (ts) => (ts ? fmtTs(ts) : '—');
  const fmtQ = (q) => {
    const n = Number(q);
    if (!Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    if (a === 0) return '0';
    return a >= 1 ? n.toFixed(2) : n.toPrecision(2);     // 极小仓位（引擎 percent_of_equity 首笔）别显示成 0.00
  };
  const head = `<div class="r head"><span>#</span><span>${escapeHtml(tr('bt.table.side'))}</span><span>${escapeHtml(tr('bt.table.qty'))}</span><span>${escapeHtml(tr('bt.table.entry'))}</span><span>${escapeHtml(tr('bt.table.exit'))}</span><span>${escapeHtml(tr('bt.table.pnl'))}</span></div>`;
  const all = sum.rows || [];
  const body = all.slice(0, 300).map((t) => {
    const isLong = t.side === '多' || t.side === 'long';
    const sideClass = isLong ? 'pos' : 'neg';
    return `<div class="r">
      <span>${escapeHtml(t.i)}</span><span class="${sideClass}">${escapeHtml(isLong ? tr('bt.side.long') : tr('bt.side.short'))}</span><span>${fmtQ(t.qty)}</span>
      <span>${fmtT(t.entryTime)}<br>${t.entryPrice != null ? fmtPrice(t.entryPrice, wrap.symbol || state.profile?.symbol) : '—'}</span>
      <span>${fmtT(t.exitTime)}<br>${t.exitPrice != null ? fmtPrice(t.exitPrice, wrap.symbol || state.profile?.symbol) : '—'}</span>
      <b class="${t.pnl >= 0 ? 'pos' : 'neg'}">${money(t.pnl)}</b>
    </div>`;
  }).join('');
  rows.innerHTML = head + (body || `<div class="strat-empty">${escapeHtml(r?.archived && !wrap.hasDetail ? tr('bt.result.oldArchiveNoDetail') : tr('bt.result.noClosedTrades'))}</div>`);
  if (tradeHint) tradeHint.textContent = all.length ? tr('bt.result.tradeHint', { shown: Math.min(300, all.length), total: all.length }) : '';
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
    box.innerHTML = `<div class="sub-empty">${escapeHtml(tr('bt.copy.empty'))}</div>`;
    return;
  }
  for (const f of found) {
    const b = document.createElement('button');
    b.className = 'sub-item';
    b.innerHTML = `<span>${escapeHtml(tr('bt.copy.periodLabel', { label: f.label }))}</span><small>${escapeHtml(tr('bt.copy.itemCount', { n: f.items.length }))}</small>`;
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
  if (!added) { updateStatus(tr('bt.copy.outOfRange', { label: from.label })); return; }
  const shown = draw.restore();
  await draw.persist();
  updateStatus(tr('bt.copy.copied', { label: from.label, n: added, hidden: shown < added ? tr('bt.copy.someHidden') : '' }));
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
      updateStatus(tr('bt.strategySaved', { name }));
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
  setStratStatus('idle', tr('bt.status.idle'));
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
