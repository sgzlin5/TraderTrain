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
      extendData: `${bull ? '▲ 多' : '▼ 空'} ${pos.qty}`,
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
  if (label) label.textContent = s.exam || s.futures ? '数量 (手)' : '数量 (oz)';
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
    box.innerHTML = `${pos.side === 'long' ? '多' : '空'} ${escapeHtml(pos.qty)} ${s.exam || s.futures ? '手' : 'oz'} @ ${fmtPrice(pos.entry, state.profile?.symbol)}
      <br>SL ${escapeHtml(pos.sl ?? '-')} · TP ${escapeHtml(pos.tp ?? '-')}
      <br>浮动 <b class="${(fl ?? 0) >= 0 ? 'pos' : 'neg'}">${fl == null ? '-' : fl.toFixed(2)}</b>`;
  } else {
    box.className = 'box';
    const pend = (s.pendingOrders ?? s.orders.filter(o => !o.done)).length;
    box.textContent = pend ? `无持仓 · 挂单 ${pend} 笔` : '无持仓';
  }
  let wins = 0;
  for (const t of s.trades) if (t.pnl > 0) wins++;
  $('tradeStats').textContent = s.trades.length
    ? `${s.trades.length} 笔 · 胜 ${wins} · 已实现 ${s.realized.toFixed(2)}`
    : '暂无成交';
  if (!s.trades.length) {
    $('tradeList').innerHTML = `<div class="empty-card">
      <b>还没有成交</b><p>点上面的「市价买/卖」或「限价挂单」下单，成交后会出现在这里。</p></div>`;
  } else
  $('tradeList').innerHTML = s.trades.slice(-30).reverse().map(t => `
    <div class="t"><span>${t.side === 'long' ? '多' : '空'} ${escapeHtml(t.qty)} @ ${fmtPrice(t.entry, state.profile?.symbol)} → ${fmtPrice(t.exit, state.profile?.symbol)}
      <span class="muted">${escapeHtml(t.why)}</span></span>
      <span class="${t.pnl >= 0 ? 'pos' : 'neg'}">${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}</span></div>`).join('');
  $('stTrade').textContent = `持仓 ${pos ? `${pos.side} ${pos.qty}${s.exam || s.futures ? '手' : 'oz'} @ ${fmtPrice(pos.entry, state.profile?.symbol)}` : '无'} · 已实现 ${s.realized.toFixed(2)}`;
  renderTradeMarks(s);
  nativeTicket?.update(s, {
    symbol: s.exam || s.futures ? pfContractLabel(state.trade?.symbol || state.profile?.symbol, s.micro) : state.profile?.symbol,
    accountLabel: s.exam ? 'PF 考试' : state.challenge?.account === state.trade ? '挑战' : '回测',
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
    tag.textContent = hasVol ? '' : '无成交量';
    tag.title = hasVol ? '' : '当前数据源没有成交量（Dukascopy 的 CSV 一般不带），依赖 volume 的脚本只能部分显示';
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
  el.textContent = last ? `数据截至 ${fmtTs(last)}${liveLast ? ' · 含实时' : ''}` : '数据截至 -';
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
    if (rec) updateStatus(`平仓 ${rec.side} pnl ${rec.pnl}`);
  };
  const ordPlace = (side) => {
    const type = $('ordKind')?.value || 'limit';
    const price = num('limitPrice') ?? lastPrice();
    if (price == null) { updateStatus('暂无可下单价位'); return; }
    requestOrderConfirmation({ side, type, price, limit: type === 'stopLimit' ? (num('ordLimit') ?? price) : null,
      options: orderPanelProtectionOptions(), readBar: tradeBar
    });
  };
  $('limitBuy').onclick = () => ordPlace('long');
  $('limitSell').onclick = () => ordPlace('short');
  $('ordKind')?.addEventListener('change', () => {
    const k = $('ordKind').value;
    const row = $('ordLimitRow'); if (row) row.hidden = k !== 'stopLimit';
    const lbl = $('ordPriceLabel'); if (lbl) lbl.textContent = k === 'stop' || k === 'stopLimit' ? '触发价' : '价格';
  });
  $('cancelOrders').onclick = () => { state.trade?.cancelOrders(); updateStatus('已撤未成交挂单'); };
  if (uiEnabled && $('nativeTradeTicket')) {
    const close = createButton({ text: '✕', label: '关闭下单面板', variant: 'ghost', size: 'xs',
      onClick: () => { $('tradePanel').hidden = true; $('btnTrade').classList.remove('active'); } });
    close.el.id = 'closeTrade';
    close.el.setAttribute('aria-label', '关闭下单面板');
    $('closeTrade').replaceWith(close.el);
    const badge = createBadge({ text: '模拟', variant: 'up' });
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
        if (!stillPending) updateStatus('已撤销挂单');
      },
    });
    $('legacyTradeActions').hidden = true;
    renderTrade();
  }
}
