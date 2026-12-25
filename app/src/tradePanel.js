/**
 * 交易面板 —— 第 7 批 7g
 *
 * 交易标记层、浮动下单条、成交快照、量能检测、现价、成交变更回调、截图。
 * 整段 209 行从 main.js 搬出来，正文一行没改；宿主依赖走模块级注入。
 */

import { setTradeMarks } from './layerBus.js';
import { fmtPrice } from './instruments.js';
import { fmtTs } from './fmt.js';
import { captureChart } from './session.js';
import { setReplayAccountNavigator } from './replayV.js';
import { branchSession } from './sessionUi.js';
import { executionBar, orderPanelProtectionOptions, requestOrderConfirmation } from './trade-ui.js';
import { mountTradeTicket } from './tradeTicket.js';
import { uiEnabled, createBadge, createButton } from './uiKit.js';
import { pfContractLabel } from './propFirm.js';
import { t } from './i18n.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let updateStatus = () => {};
let logErr = (t, x) => console.warn(t, x);
let store = null;
let renderSession = async () => {};
let renderShotList = async () => {};
let nativeTicket = null;

export function initTradePanel(deps) {
  state = deps.state;
  setReplayAccountNavigator((from, to, replay) => {
    if (isBacktestAccount() && (!state.replay?.primary || state.replay.primary === replay)) return branchSession(from, to);
  });
  if (deps.$) $ = deps.$;
  if (deps.updateStatus) updateStatus = deps.updateStatus;
  if (deps.logErr) logErr = deps.logErr;
  if (deps.store) store = deps.store;
  if (deps.renderSession) renderSession = deps.renderSession;
  if (deps.renderShotList) renderShotList = deps.renderShotList;
}

/* ---- 对外接口：main.js 留同名薄壳 ---- */
export {
  renderTradeMarks, refreshTradeFloating, renderTrade, detectVolume, updateAsOf,
  lastPrice, isBacktestAccount, onTradeChange, captureShot, wireTrade, refreshTradeControls,
};

let _markSig = '';
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[ch]);
function renderTradeMarks(s) {
  if (!state.app) return;
  const chart = state.app.chart;
  const pos = s.pos;
  // [vela P5] 标记走自绘层：写载荷即画（无需清 overlay）
  if (chart.isVela || !chart.createOverlay) {
    setTradeMarks(pos ? {
      entry: pos.entry, sl: pos.sl, tp: pos.tp, side: pos.side, qty: pos.qty
    } : null, chart);
    _markSig = pos ? `${pos.side}@${pos.entry}/${pos.sl}/${pos.tp}` : '-';
    try { chart.resize(); } catch {}   // 静态图无自发帧——标记变更后主动触发重绘
    return;
  }
  const pos2 = pos;
  const sig = pos ? `${pos.side}@${pos.entry}/${pos.sl}/${pos.tp}/${state.app.bars ? state.app.bars.length : 0}` : '-';
  if (sig === _markSig) return;
  _markSig = sig;
  for (const id of state.marks) { try { chart.removeOverlay({ id }); } catch {} }
  state.marks = [];
  if (!pos) return;
  const idx = Math.max(0, state.app.bars ? state.app.bars.length - 1 : 0);
  const add = (name, value, color) => {
    try {
      const id = chart.createOverlay({
        name,
        points: [{ dataIndex: idx, value }],
        styles: { line: { color, size: 1, style: 'dashed' } }
      });
      if (id) state.marks.push(id);
    } catch {}
  };
  // 入场线 + 箭头标签（多/空 + 手数），SL/TP 用价格线保留右侧标签
  const bull = pos.side === 'long';
  add('horizontalStraightLine', pos.entry, bull ? '#5fe3c0' : '#ff6f85');
  if (pos.sl != null) add('priceLine', pos.sl, '#ff6f85');
  if (pos.tp != null) add('priceLine', pos.tp, '#5fe3c0');
  // 入场点的方向标记（v10 不支持 draw，这里用 overlay 注解代替箭头）
  try {
    const id = chart.createOverlay({
      name: 'simpleAnnotation',
      points: [{ dataIndex: idx, value: pos.entry }],
      extendData: `${bull ? `▲ ${t('trade.side.long')}` : `▼ ${t('trade.side.short')}`} ${pos.qty}`,
      styles: { text: { color: bull ? '#5fe3c0' : '#ff6f85', size: 11, family: 'ui-monospace, Menlo, Consolas, monospace', backgroundColor: 'rgba(6,12,20,.72)' } }
    });
    if (id) state.marks.push(id);
  } catch (e) { logErr('trade:标记', e); }
}

function fmtUsd(value, signed = false) {
  const v = Number(value) || 0;
  const body = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = v < 0 ? '-' : (signed && v > 0 ? '+' : '');
  return `${sign}US$${body}`;
}

function updateAccountStats(s) {
  if (!s) return;
  const fl = Number.isFinite(s.floating) ? s.floating : 0;
  const cash = (Number(s.balance) || 0) - fl;
  const equity = Number(s.balance) || 0;
  const set = (id, text, cls = '') => {
    const el = $(id); if (!el) return;
    el.textContent = text; el.className = cls;
  };
  set('tpBalance', fmtUsd(cash));
  set('tpEquity', fmtUsd(equity));
  set('tpFloat', fmtUsd(fl, fl !== 0), fl > 0 ? 'pos' : fl < 0 ? 'neg' : '');
}

/** 只刷浮动盈亏那几个字符：每根 bar 都调 renderTrade 会重建成交表 innerHTML（白费且会闪） */
let _lastFloatAt = 0;
function refreshTradeControls() { nativeTicket?.refreshState(); }
function refreshTradeFloating() {
  const t = state.trade;
  if (!t?.pos) return;
  const now = Date.now();
  if (now - _lastFloatAt < 300) return;      // 回放 16× 时 onTick 很密，节流到 300 ms
  _lastFloatAt = now;
  let snap = null;
  try { snap = t.snapshot(); } catch { return; }
  if (!snap) return;
  try { state.tradeUI?.sync?.(snap); } catch {}
  renderTradeFloatingSnapshot(snap);
}

function renderTradeFloatingSnapshot(snap) {
  updateAccountStats(snap);
  nativeTicket?.updateFloating(snap);
  const b = $('posBox')?.querySelector('b');
  if (b && snap.floating != null) {
    b.textContent = snap.floating.toFixed(2);
    b.className = snap.floating >= 0 ? 'pos' : 'neg';
  }
  // 面板上的余额/浮动由 trade-ui 的 sync(snap) 负责，这里只补侧栏「03 交易」里的浮动数字
}

function renderTrade(snap, { quiet = false } = {}) {
  const s = snap || (state.trade ? state.trade.snapshot() : null);
  if (!s) return;
  if (quiet) { renderTradeFloatingSnapshot(s); return; }
  updateAccountStats(s);
  const label = $('tradeQtyLabel'), qty = $('qty');
  if (label) label.textContent = s.exam || s.futures ? t('trade.qtyLabel.contracts') : t('trade.qtyLabel.oz');
  if (qty) {
    qty.min = s.exam || s.futures ? '1' : '0.01';
    qty.step = s.exam || s.futures ? '1' : 'any';
    if (s.exam) qty.max = s.micro ? '40' : '4';
    else if (s.futures) qty.max = s.micro ? '40' : '4';
    else qty.removeAttribute?.('max');
    if (document.activeElement !== qty) qty.value = String(s.qty);
  }
  const pos = s.pos;
  const box = $('posBox');
  if (pos) {
    const fl = s.floating;
    box.className = 'box ' + (pos.side === 'long' ? 'long' : 'short');
    const unit = s.exam || s.futures ? t('trade.unit.contracts') : 'oz';
    box.innerHTML = `${pos.side === 'long' ? t('trade.side.long') : t('trade.side.short')} ${escapeHtml(pos.qty)} ${unit} @ ${fmtPrice(pos.entry, state.profile?.symbol)}
      <br>SL ${escapeHtml(pos.sl ?? '-')} · TP ${escapeHtml(pos.tp ?? '-')}
      <br>${escapeHtml(t('trade.floating'))} <b class="${(fl ?? 0) >= 0 ? 'pos' : 'neg'}">${fl == null ? '-' : fl.toFixed(2)}</b>`;
  } else {
    box.className = 'box';
    const pend = (s.pendingOrders ?? s.orders.filter(o => !o.done)).length;
    box.textContent = pend ? t('trade.noPositionPending', { n: pend }) : t('trade.noPosition');
  }
  let wins = 0;
  for (const item of s.trades) if (item.pnl > 0) wins++;
  $('tradeStats').textContent = s.trades.length
    ? t('trade.stats', { n: s.trades.length, wins, realized: s.realized.toFixed(2) })
    : t('trade.noTrades');
  if (!s.trades.length) {
    $('tradeList').innerHTML = `<div class="empty-card">
      <b>${escapeHtml(t('trade.emptyTitle'))}</b><p>${escapeHtml(t('trade.emptyHint'))}</p></div>`;
  } else
  $('tradeList').innerHTML = s.trades.slice(-30).reverse().map(item => `
    <div class="t"><span>${item.side === 'long' ? t('trade.side.long') : t('trade.side.short')} ${escapeHtml(item.qty)} @ ${fmtPrice(item.entry, state.profile?.symbol)} → ${fmtPrice(item.exit, state.profile?.symbol)}
      <span class="muted">${escapeHtml(item.why)}</span></span>
      <span class="${item.pnl >= 0 ? 'pos' : 'neg'}">${item.pnl >= 0 ? '+' : ''}${item.pnl.toFixed(2)}</span></div>`).join('');
  $('stTrade').textContent = t('trade.statusLine', {
    position: pos ? `${pos.side} ${pos.qty}${s.exam || s.futures ? t('trade.unit.contracts') : 'oz'} @ ${fmtPrice(pos.entry, state.profile?.symbol)}` : t('trade.none'),
    realized: s.realized.toFixed(2),
  });
  renderTradeMarks(s);
  nativeTicket?.update(s, {
    symbol: s.exam || s.futures ? pfContractLabel(state.trade?.symbol || state.profile?.symbol, s.micro) : state.profile?.symbol,
    accountLabel: s.exam ? t('trade.account.pf') : state.challenge?.account === state.trade ? t('trade.account.challenge') : t('trade.account.backtest'),
  });
}

/**
 * 源数据成交量：全 0 时在顶栏和状态栏标明，免得用户以为是脚本或图表坏了。
 * 只看前 300 根（够判断，不用扫 400 万根）。
 */
function detectVolume() {
  const bars = state.app?.bars?.allBars?.() || [];
  // 不能只看开头 300 根：4M 根的库里前段常是早期导入（无 volume），
  // 只采样首段会把「有成交量」的库误判成无成交量
  const step = Math.max(1, Math.floor(bars.length / 500));
  const sample = [];
  for (let i = 0; i < bars.length; i += step) sample.push(bars[i]);
  const hasVol = sample.some(b => Number(b.volume) > 0);
  state.hasVolume = hasVol;
  const tag = $('volTag');
  if (tag) {
    tag.hidden = hasVol;
    tag.textContent = hasVol ? '' : t('trade.noVolume');
    tag.title = hasVol ? '' : t('trade.noVolumeTitle');
  }
  return hasVol;
}

function updateAsOf() {
  const el = $('stAsOf');
  if (!el) return;
  const p = state.profile;
  // 有实时段时“数据截至”要跟着实时走（profile.last 只是导入时的历史截止）
  const liveLast = state.live?.lastTs || p?.live?.last || null;
  const last = liveLast && (!p?.last || liveLast > p.last) ? liveLast : p?.last;
  el.textContent = last ? t('trade.asOf', { time: fmtTs(last) }) + (liveLast ? t('trade.asOfLive') : '') : t('trade.asOfUnknown');
}

function tradeBar() {
  return executionBar(state.replay?.primary?.app ?? state.app, state.trade);
}

function lastPrice() {
  const b = tradeBar();
  return b ? b.close : null;
}

function isBacktestAccount() {
  return !state._standalone && !state.pfController && !state._pfTransition && !state.trade?.exam &&
    !state._challengeStarting && !state._challengeRestoring && !state.challenge?.active &&
    (!state.challenge || state.trade !== state.challenge.account);
}

/** 交易状态变化 → 同步到场次（新平仓笔数 → 追加 + 截图） */
function onTradeChange(snap) {
  renderTrade(snap);
  try { state.tradeUI?.sync?.(snap); } catch {}
  const ses = state.session;
  if (ses && ses.endedAt == null && !state._restoringTrade && isBacktestAccount()) {
    const seen = state._tradeSeen ?? ses.trades.length;
    const fresh = snap.trades.slice(seen);
    state._tradeSeen = snap.trades.length;
    state._tradeSessionId = ses.id;
    if (fresh.length) ses.trades.push(...fresh.map(t => ({ ...t })));
    if (state.trade?.accountSnapshot) {
      ses.account = state.trade.accountSnapshot();
      if (state.replayMode && state.replay?.cursor != null) {
        const timeline = (ses.accountTimeline ||= {});
        timeline[state.replay.cursor] = ses.account;
        // Persist only event-time checkpoints; quiet bars need no clone. Older rewinds
        // beyond this bounded history fork rather than incorrectly restoring future state.
        const keys = Object.keys(timeline).map(Number).sort((a, b) => a - b);
        while (keys.length > 512) {
          const oldest = keys.shift();
          delete timeline[oldest];
          ses.accountTimelineFloor = Math.max(ses.accountTimelineFloor ?? -Infinity, oldest);
        }
      }
      // Serialize writes so an older session cannot overwrite the active session after a switch.
      state._tradeSave = (state._tradeSave || Promise.resolve()).then(() => store.save(ses, { preserveMetadata: true }))
        .then(() => { if (state.session === ses) return renderSession(); })
        .catch(e => logErr('trade:save', e));
    }
    if (fresh.length) captureShot(ses, 'close', fresh[fresh.length - 1]);
    if (!state.prevPos && snap.pos) captureShot(ses, 'open', snap.pos);
    state.prevPos = snap.pos;
  }
}

async function captureShot(session, phase, info) {
  try {
    // 等两帧再截：面板开合会改 #chart 宽度 → canvas 重置后要等重绘（用 setTimeout，后台标签页 rAF 会被节流）
    await new Promise(r => setTimeout(r, 200));
    if (state.session !== session || session.endedAt != null || !isBacktestAccount()) return;
    const blob = await captureChart($('chart'));
    if (!blob || blob.size < 3000 || state.session !== session || session.endedAt != null || !isBacktestAccount()) return;
    await store.addShot(session, blob, { phase, ts: state.replay?.cursor ?? null, side: info?.side ?? null });
    await store.save(session, { preserveMetadata: true });
    await renderShotList();
  } catch (e) { console.warn('shot failed', e); }
}

function wireTrade() {
  const changeQty = value => {
    const result = state.trade?.setQty(value);
    if (result?.ok === false) updateStatus(result.reason);
    return result;
  };
  $('btnTrade').onclick = () => {
    $('tradePanel').hidden = !$('tradePanel').hidden;
    $('btnTrade').classList.toggle('active', !$('tradePanel').hidden);
    if (!$('tradePanel').hidden) renderTrade();
  };
  $('closeTrade').onclick = () => { $('tradePanel').hidden = true; $('btnTrade').classList.remove('active'); };
  $('qty').onchange = (e) => {
    const result = changeQty(e.target.value);
    if (result?.ok === false) e.target.value = String(state.trade.qty);
  };
  const num = (id) => { const el = $(id); const v = Number(el.value); return el.value !== '' && Number.isFinite(v) ? v : null; };

  const market = side => requestOrderConfirmation({ side, options: orderPanelProtectionOptions(), readBar: tradeBar });
  $('buy').onclick = () => market('long');
  $('sell').onclick = () => market('short');
  $('flat').onclick = () => {
    if (!state.trade || !state.app) return;
    const p = lastPrice(); if (p == null) return;
    const rec = state.trade.closePos(p, tradeBar(), 'manual');
    if (rec) updateStatus(t('trade.closedStatus', { side: rec.side, pnl: rec.pnl }));
  };
  const ordPlace = (side) => {
    const type = $('ordKind')?.value || 'limit';
    const price = num('limitPrice') ?? lastPrice();
    if (price == null) { updateStatus(t('trade.noPrice')); return; }
    requestOrderConfirmation({ side, type, price, limit: type === 'stopLimit' ? (num('ordLimit') ?? price) : null,
      options: orderPanelProtectionOptions(), readBar: tradeBar
    });
  };
  $('limitBuy').onclick = () => ordPlace('long');
  $('limitSell').onclick = () => ordPlace('short');
  $('ordKind')?.addEventListener('change', () => {
    const k = $('ordKind').value;
    const row = $('ordLimitRow'); if (row) row.hidden = k !== 'stopLimit';
    const lbl = $('ordPriceLabel'); if (lbl) lbl.textContent = k === 'stop' || k === 'stopLimit' ? t('trade.triggerPrice') : t('trade.price');
  });
  $('cancelOrders').onclick = () => { state.trade?.cancelOrders(); updateStatus(t('trade.cancelOrdersDone')); };
  if (uiEnabled && $('nativeTradeTicket')) {
    const close = createButton({ text: '✕', label: t('trade.closePanel'), variant: 'ghost', size: 'xs',
      onClick: () => { $('tradePanel').hidden = true; $('btnTrade').classList.remove('active'); } });
    close.el.id = 'closeTrade';
    close.el.setAttribute('aria-label', t('trade.closePanel'));
    $('closeTrade').replaceWith(close.el);
    const badge = createBadge({ text: t('trade.simBadge'), variant: 'up' });
    $('tradePanel').querySelector('.ta-tag')?.replaceWith(badge.el);
    nativeTicket = mountTradeTicket($('nativeTradeTicket'), {
      readBar: tradeBar, getAccount: () => state.trade, changeQty,
      isBlocked: () => state._pfTransition || state._pfSwitching || state._challengeStarting || state._challengeRestoring || state._endingSession || state._settlingDay,
      closePosition: () => $('flat').click(), cancelAll: () => $('cancelOrders').click(),
      cancelOrder: id => {
        state.trade?.cancelOrder(id);
        const stillPending = typeof state.trade?.pendingOrders === 'function'
          ? state.trade.pendingOrders().some(order => order.id === id)
          : state.trade?.orders?.some(order => order.id === id && !order.done);
        if (!stillPending) updateStatus(t('trade.cancelOrderDone'));
      },
    });
    $('legacyTradeActions').hidden = true;
    renderTrade();
  }
}
