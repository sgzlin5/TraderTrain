// 模拟交易 UI（对齐 TradingView 模拟账户的关键交互）：
//   1) 图上右键 → 限价买入 / 限价卖出（用点击价）；另可「设为止损 / 设为止盈」
//   2) 回放时左上角常驻「模拟账户」面板：权益可改、按 %权益/盎司/美元下单、市价买卖、浮动/已实现
//   3) 入场后或挂单后，SL/TP 以图上虚线呈现，直接拖动线即改价；删除线 = 清除该保护
// 全部走 Vela 的公开面：registerWidgetAction（原生右键菜单）+ chart.drawings（原生可拖拽横线）。
import { makeFloatingPanelDraggable } from './floatingDrag.js';
import { entryStopError } from './trade.js';
import { uiEnabled, createButton } from './uiKit.js';
import { t as tr } from './i18n.js';

const TAG_SL = 'tt-sl';
const TAG_TP = 'tt-tp';
const COLOR_SL = '#ff6f85';
const COLOR_TP = '#5fe3c0';
const KV_EQ = 'ui:trade.equity';
const KV_QTY = 'ui:trade.qty';
const orderLabel = (type) => tr(`trade.ticket.type.${type === 'stopLimit' ? 'stopLimit' : type === 'stop' ? 'stop' : type === 'market' ? 'market' : 'limit'}`);
const orderPriceText = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 10 });

let ctxRef = null;        // { app, sim, toast }
let _tradeUiCleanup = null;
let panel = null;
let panelDrag = null;
let visible = false;
let orderDraft = null;
let orderConfirmation = null;
const draftListeners = new Set();

const ourIds = new Map();   // tag → drawing id（删除事件只认得自己画的线）
const tradeDrawingTags = new Map();  // 绘制时登记实际 ID，包含撤销后可能恢复的交易线
let updatingTradeDrawing = false;
const boundCharts = new WeakSet();
const $id = (id) => document.getElementById(id);
const money = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

function adoptNativeChrome(el) {
  const tb = document.querySelector('.vela-dtb');
  if (!el || !tb) return;
  const cs = window.getComputedStyle(tb);
  const vars = ['--vela-bg', '--vela-fg', '--vela-fg-muted', '--vela-fg-bright', '--vela-fg-faint',
    '--vela-border', '--vela-border-strong', '--vela-hover', '--vela-hover-strong', '--vela-active',
    '--vela-radius-md', '--vela-radius-lg', '--vela-shadow', '--vela-font-family',
    '--vela-bullish', '--vela-bearish'];
  for (const v of vars) {
    const val = cs.getPropertyValue(v).trim();
    if (val) el.style.setProperty(v, val);
  }
  if (!el.style.getPropertyValue('--vela-bg') && cs.backgroundColor) el.style.setProperty('--vela-bg', cs.backgroundColor);
  if (!el.style.getPropertyValue('--vela-border') && cs.borderTopColor) el.style.setProperty('--vela-border', cs.borderTopColor);
}

function buildPanel() {
  let el = $id('ttTradePanel');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'ttTradePanel';
  el.className = 'tt-trade-panel';
  el.hidden = true;
  el.innerHTML = `
    <div class="tt-tp-head"><span>${tr('trade.ui.simAccount')}</span><span class="tt-tp-badge">${tr('trade.ui.replay')}</span></div>
    <div class="tt-tp-row">
      <label class="tt-tp-fld"><span>${tr('trade.ui.equity')}</span><input id="ttEq" type="number" step="1000" min="1"></label>
    </div>
    <div class="tt-tp-row">
      <label class="tt-tp-fld"><span>${tr('trade.ui.qty')}</span><input id="ttQty" type="number" step="1" min="0.01"></label>
      <label class="tt-tp-fld"><span>${tr('trade.ui.unit')}</span>
        <select id="ttQtyMode">
          <option value="pct">${tr('trade.ui.unitPct')}</option>
          <option value="oz">${tr('trade.ui.unitOz')}</option>
          <option value="usd">${tr('trade.ui.unitUsd')}</option>
          <option value="contracts">${tr('trade.unit.contracts')}</option>
        </select>
      </label>
    </div>
    <div class="tt-tp-row tt-tp-actions">
      <button type="button" id="ttSell" class="tt-tp-btn sell"><b>${tr('trade.ticket.sell')}</b><small>${tr('trade.ticket.type.market')}</small></button>
      <button type="button" id="ttBuy" class="tt-tp-btn buy"><b>${tr('trade.ticket.buy')}</b><small>${tr('trade.ticket.type.market')}</small></button>
    </div>
    <div class="tt-tp-foot">
      <span>${tr('trade.floating')} <b id="ttFloat">—</b></span>
      <span>${tr('trade.ui.realized')} <b id="ttReal">0.00</b></span>
    </div>
    <div class="tt-tp-foot tt-tp-foot2">
      <span>${tr('trade.ui.balance')} <b id="ttBal">—</b></span>
      <span id="ttPosLine">${tr('trade.ui.flat')}</span>
    </div>`;
  document.getElementById('chart').appendChild(el);
  adoptNativeChrome(el);
  return el;
}

function lastPrice() {
  try { return panelCtx?.app?.lastBar?.()?.close ?? null; } catch { return null; }
}
let panelCtx = null;

function toast(msg, kind = 'info') {
  try { ctxRef?.toast?.(msg, kind); return; } catch {}
  // 没有 shell toast 时退化成状态栏
  const el = $id('status');
  if (el) el.textContent = msg;
}

/* ---------------- 图上的 SL / TP 线 ---------------- */

function isOurs(d, tag) {
  const marker = tradeDrawingTags.get(d?.id);
  return d?.type === 'hline' && (tag ? marker === tag : !!marker);
}

function ourLine(tag) {
  const chart = ctxRef?.app?.chart;
  if (!chart?.drawings) return null;
  const list = (() => { try { return chart.drawings.toJSON().drawings || []; } catch { return []; } })();
  const id = ourIds.get(tag);
  const byId = id ? list.find((d) => d.id === id) : null;
  return byId || list.find(d => isOurs(d, tag)) || null;
}

function removeLine(tag) {
  const d = ourLine(tag);
  ourIds.delete(tag);
  if (!d) return;
  try { ctxRef.app.chart.drawings.remove(d.id); } catch {}
}

/** 启动清理：回放/持仓状态不持久，图上的 SL/TP 线若是上次遗留就删掉 */
function dropOrphanLines() {
  const chart = ctxRef?.app?.chart;
  if (!chart?.drawings) return;
  if (ctxRef?.sim?.activeTrade?.()) return;   // 有持仓/挂单时不动，避免删掉正在用的保护线
  const list = (() => { try { return chart.drawings.toJSON().drawings || []; } catch { return []; } })();
  for (const d of list) {
    if (isOurs(d)) { try { chart.drawings.remove(d.id); } catch {} }
  }
  ourIds.clear();
}

function upsertLine(tag, price, color, label, place = 'end') {
  const chart = ctxRef?.app?.chart;
  if (!chart?.drawings) return;
  if (price == null) { removeLine(tag); return; }
  const d = ourLine(tag);
  const bar = (() => { try { return ctxRef.app.lastBar?.(); } catch { return null; } })();
  const time = bar?.timestamp ?? Date.now();
  const text = label ? { value: label, color, size: 'small', place, side: 'below' } : undefined;
  updatingTradeDrawing = true;
  try {
    if (!d) {
      const made = chart.drawings.add('hline', {
        anchors: [{ time, price }],
        style: { lineColor: color, lineWidth: 1, lineStyle: 'dashed' },
        text
      });
      if (made?.id) { ourIds.set(tag, made.id); tradeDrawingTags.set(made.id, tag); }
    } else {
      ourIds.set(tag, d.id);
      if (Math.abs((d.anchors?.[0]?.price ?? 0) - price) > 1e-9 || (d.text?.value ?? '') !== label) {
        chart.drawings.update(d.id, { anchors: [{ time, price }], text });
      }
    }
  } catch (e) { console.warn('[tt-trade:line]', e?.message); }
  finally { updatingTradeDrawing = false; }
}

/* ---------------- 挂单/持仓胶囊（+SL / +TP） ----------------
   坐标换算优先用图表内核自己的投影器 chart.renderer.renderer.drawingProjector()：
   yOf(price, 'price') / pxToPoint(x, y, 'price')，引擎画线用的就是它，精度与吸附一致。
   （老办法是拿十字光标事件自校准线性映射：只有鼠标在图上移动过才有值，
     所以之前"刚下的挂单胶囊/止损热区不出现"——投影器可用时直接不算了。）
   投影器取不到（内核私有面变动）时退回自校准。 */

const TAG_ORDER = 'tt-order';
const COLOR_ORDER = '#787b86';
const cal = { samples: [], k: null, b: null };
let chip = null;
let lastPointerY = null;
let sampleTimer = null;   // 指针停下后 80ms 再采样：crosshair 价格比 pointermove 慢一帧，立刻配对会错位

function projector() {
  try {
    const inner = ctxRef?.app?.chart?.renderer?.renderer;
    const p = inner?.drawingProjector?.();
    return p && typeof p.yOf === 'function' ? p : null;
  } catch { return null; }
}

function rangeKey() {
  try { return JSON.stringify(ctxRef?.app?.chart?.getVisibleRange?.() || null); } catch { return null; }
}

function feedSample(y, price) {
  if (!(y > 0) || !Number.isFinite(price)) { positionChip(); return; }
  const s = cal.samples;
  const last = s[s.length - 1];
  if (last && Math.abs(last.y - y) < 0.5 && Math.abs(last.price - price) < 1e-9) { positionChip(); return; }
  s.push({ y, price, r: rangeKey(), t: Date.now() });
  if (s.length > 48) s.shift();
  refit();
}

function refit() {
  const now = Date.now();
  const rk = rangeKey();
  const fresh = cal.samples.filter((p) => now - p.t < 5000);
  const same = fresh.filter((p) => p.r === rk);
  const pts = same.length >= 2 ? same : fresh;
  if (pts.length < 2) { cal.k = null; cal.b = null; positionChip(); return; }
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  if (Math.abs(p1.price - p0.price) < 1e-9) { positionChip(); return; }
  cal.k = (p1.y - p0.y) / (p1.price - p0.price);     // px per price
  cal.b = p1.y - cal.k * p1.price;
  positionChip();
}

function yForPrice(price) {
  if (!Number.isFinite(price)) return null;
  const p = projector();
  if (p) {
    try { const y = p.yOf(price, 'price'); if (Number.isFinite(y)) return y; } catch {}
  }
  if (cal.k == null) return null;
  return cal.k * price + cal.b;
}

/** 像素 y（相对 #chart 顶部）→ 价格：拖动 SL/TP 线时用 */
function priceAtY(y) {
  const p = projector();
  if (p) {
    try {
      const r = p.pxToPoint(0, y, 'price');
      if (r && Number.isFinite(r.price)) return r.price;
    } catch {}
  }
  if (!cal.k) return null;
  return (y - cal.b) / cal.k;
}

const round2 = (v) => Math.round(v * 100) / 100;

/** 当前可视价格区间（像素 → 价格反推；两套映射都不可用就返回 null） */
function visibleBand() {
  const host = document.getElementById('chart');
  const h = host?.clientHeight || 0;
  if (!h) return null;
  const a = priceAtY(16);
  const b = priceAtY(h - 40);
  if (a == null || b == null) return null;
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}

/** 默认保护位：按可视区间取距离，避免 1%/2% 落在视窗外（视窗一缩就看不到线、也就拖不到） */
function defaultLevel(entry, side, kind) {
  if (!Number.isFinite(entry) || entry <= 0) return null;
  const band = visibleBand();
  const span = band && band.hi > band.lo ? band.hi - band.lo : entry * 0.004;
  const d = Math.max(entry * 0.0005, span * (kind === 'sl' ? 0.32 : 0.42));
  let out = kind === 'sl'
    ? (side === 'long' ? entry - d : entry + d)
    : (side === 'long' ? entry + d : entry - d);
  // 入场价贴在视窗边缘时默认值会跑到画布外（线看不到也拖不到）：夹回可视区间
  if (band) {
    const pad = span * 0.06;
    const lo = band.lo + pad;
    const hi = band.hi - pad;
    out = Math.min(Math.max(out, lo), hi);
    const minDist = span * 0.02;                   // 且不能落回入场价的错误一侧
    out = kind === 'sl'
      ? (side === 'long' ? Math.min(out, entry - minDist) : Math.max(out, entry + minDist))
      : (side === 'long' ? Math.max(out, entry + minDist) : Math.min(out, entry - minDist));
  }
  const lower = kind === 'sl' ? side === 'long' : side === 'short';
  const rounded = round2(out);
  if (rounded > 0 && (lower ? rounded < entry : rounded > entry)) return rounded;
  // A wide viewport can put a default below zero or rounding can put it on the entry.
  const fallback = entry * (lower ? 0.9995 : 1.0005);
  const near = round2(fallback);
  return near > 0 && (lower ? near < entry : near > entry) ? near : fallback;
}

function buildChip() {
  let el = $id('ttChip');
  if (el) { chip = el; return el; }
  el = document.createElement('div');
  el.id = 'ttChip';
  el.className = 'tt-chip';
  el.hidden = true;
  el.innerHTML = `
    <span class="tt-chip-side"></span>
    <span class="tt-chip-qty"></span>
    <span class="tt-chip-px"></span>
    <button type="button" class="tt-chip-btn" data-k="sl"></button>
    <button type="button" class="tt-chip-btn" data-k="tp"></button>
    <button type="button" class="tt-chip-x" data-k="close" title="${tr('trade.ui.cancelOrderTitle')}">✕</button>`;
  if (uiEnabled) {
    for (const old of el.querySelectorAll('button')) {
      const btn = createButton({ text: old.textContent, label: old.title || undefined,
        variant: 'ghost', size: 'xs', className: old.className }).el;
      btn.dataset.k = old.dataset.k;
      btn.title = old.title;
      if (old.title) btn.setAttribute('aria-label', old.title);
      old.replaceWith(btn);
    }
  }
  document.getElementById('chart').appendChild(el);
  el.addEventListener('mousedown', (e) => e.stopPropagation(), true);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]');
    if (!b) return;
    e.stopPropagation();
    const sim = ctxRef?.sim;
    const t = sim?.activeTrade?.();
    if (!sim || !t) return;
    const k = b.dataset.k;
    const p = t.entry;
    if (k === 'sl') {
      const reference = t.kind === 'position' ? lastPrice() ?? p : t.ref.limit ?? p;
      const result = sim.setStop(t.sl == null ? defaultLevel(reference, t.side, 'sl') : null);
      if (result?.ok === false) toast(result.reason, 'error');
      syncTradeUI();
    } else if (k === 'tp') {
      if (t.tp != null) sim.setTarget(null);
      else sim.setTarget(defaultLevel(p, t.side, 'tp'));
      syncTradeUI();
    } else if (k === 'close') {
      if (t.kind === 'order') { sim.cancelOrder(t.id); syncTradeUI(); toast(tr('trade.cancelOrderDone'), 'info'); }
      else flatAtMarket();
    }
  });
  chip = el;
  return el;
}

/* 自绘拖拽热区：Vela 的 hline 命中区只有线宽那么点（1px 虚线上很难抓），
   这里在线上下各铺 16px 透明条，按下即进入拖动，价格用已标定的 y→价格 反算。 */
const HIT_H = 16;
const hits = { sl: null, tp: null, entry: null };

/* 草稿中的默认保护位和实际提交的价格保持一致。 */
function draftEntry(d) { return d.limit ?? d.price; }
function updateDefaultProtection(draft) {
  const entry = draftEntry(draft);
  if (!draft.slTouched) draft.sl = defaultLevel(entry, draft.side, 'sl');
  if (!draft.tpTouched) draft.tp = defaultLevel(entry, draft.side, 'tp');
}
function draftStopState() {
  if (!orderDraft) return null;
  const value = Number.isFinite(orderDraft.sl) ? orderDraft.sl : defaultLevel(draftEntry(orderDraft), orderDraft.side, 'sl');
  return { value, shown: value, entry: draftEntry(orderDraft) };
}
function protectionTarget() {
  if (orderDraft) {
    const sl = draftStopState();
    return { kind: 'draft', side: orderDraft.side, entry: draftEntry(orderDraft),
      sl: sl ? sl.shown : null, tp: orderDraft.tp, ref: orderDraft };
  }
  return ctxRef?.sim?.activeTrade?.() || null;
}
let dragTag = null;
let dragGrab = 0;      // 按下点相对线中心的偏移，拖动时保持，避免线跳到指针上

function hitElementId(tag) {
  return tag === TAG_SL ? 'ttHitSL' : tag === TAG_TP ? 'ttHitTP' : 'ttHitEntry';
}
function buildHit(tag) {
  let el = $id(hitElementId(tag));
  if (el) return el;
  el = document.createElement('div');
  el.id = hitElementId(tag);
  el.className = 'tt-line-hit';
  el.hidden = true;
  document.getElementById('chart').appendChild(el);
  const host = document.getElementById('chart');
  let dragTarget = null;
  let dragError = null;

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (orderDraft) {
      if (tag === TAG_ORDER) {
        if (orderDraft.type === 'market') return;
      } else if (tag !== TAG_SL && tag !== TAG_TP) return;
    } else if (tag === TAG_ORDER) {
      return;
    }
    const t = protectionTarget();
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    dragTag = tag;
    dragTarget = orderDraft ? orderDraft : t.ref;
    dragError = null;
    const hostTop = host.getBoundingClientRect().top;
    const linePrice = tag === TAG_SL ? t.sl : tag === TAG_TP ? t.tp : (orderDraft ? draftEntry(orderDraft) : null);
    const yLine = yForPrice(linePrice);
    dragGrab = yLine == null ? 0 : (e.clientY - hostTop) - yLine;
    try { el.setPointerCapture?.(e.pointerId); } catch {}
    document.body.classList.add('tt-dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (dragTag !== tag) return;
    e.preventDefault();
    e.stopPropagation();
    const rawY = e.clientY - host.getBoundingClientRect().top - dragGrab;   // 保持抓取偏移
    const y = Math.max(12, Math.min((host.clientHeight || 600) - 44, rawY)); // 别把线拖出可视区
    const p = priceAtY(y);
    if (p == null) return;
    let price = round2(p);
    if (!Number.isFinite(price)) return;
    if (orderDraft && dragTarget === orderDraft) {
      if (tag === TAG_ORDER) {
        if (orderDraft.type === 'market') return;
        updateOrderDraft(orderDraft.type === 'stopLimit' ? { limit: price } : { price });
        dragError = null;
        return;
      }
      if (tag === TAG_SL) {
        orderDraft.sl = price;
        orderDraft.slTouched = true;
        dragError = orderStopError(orderDraft, price);
      } else {
        orderDraft.tp = price;
        orderDraft.tpTouched = true;
        dragError = orderTargetError(orderDraft, price);
      }
      renderOrderStopValidation();
      return;
    }
    const sim = ctxRef?.sim;
    const t = sim?.activeTrade?.();
    if (t?.ref !== dragTarget) return;
    if (tag === TAG_TP) {
      const eps = Math.max(1e-9, Math.abs(t.entry) * 2e-5);
      price = t.side === 'long' ? Math.max(price, t.entry + eps) : Math.min(price, t.entry - eps);
    }
    const result = tag === TAG_SL ? sim.setStop(price) : sim.setTarget(price);
    dragError = result?.ok === false ? result.reason : null;
    if (!dragError) syncTradeUI();
  });
  const end = (e) => {
    if (dragTag !== tag) return;
    dragTag = null;
    dragTarget = null;
    try { el.releasePointerCapture?.(e.pointerId); } catch {}
    document.body.classList.remove('tt-dragging');
    if (dragError && e.type === 'pointerup') toast(dragError, 'error');
    dragError = null;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  hits[tag === TAG_SL ? 'sl' : tag === TAG_TP ? 'tp' : 'entry'] = el;
  return el;
}

function positionHits() {
  const host = document.getElementById('chart');
  if (!host) return;
  const t = protectionTarget();
  const set = (el, price) => {
    if (!el) return;
    const y = t && price != null ? yForPrice(price) : null;
    if (y == null) { el.hidden = true; return; }
    el.hidden = false;
    el.style.top = Math.round(y - HIT_H / 2) + 'px';
  };
  set(hits.sl, t ? t.sl : null);
  set(hits.tp, t ? t.tp : null);
  const entryHit = t && t.kind === 'draft' && orderDraft?.type !== 'market' ? draftEntry(orderDraft) : null;
  set(hits.entry, entryHit);
}

function positionChip() {
  const t = ctxRef?.sim?.activeTrade?.();
  const host = document.getElementById('chart');
  const place = (el, price, fallback = null) => {
    if (!el) return;
    const y = host && price != null ? yForPrice(price) ?? fallback : null;
    el.hidden = y == null;
    if (y == null) return;
    const height = el.offsetHeight, top = Math.round(y - height / 2);
    el.style.top = Math.max(2, Math.min(host.clientHeight - height - 2, top)) + 'px';
  };
  place(chip, orderDraft ? null : t?.entry);
  place(orderConfirmation, orderDraft?.price, (host?.clientHeight ?? 0) / 2);
  positionHits();
}

function updateChip() {
  const el = buildChip();
  const t = ctxRef?.sim?.activeTrade?.();
  if (!t) { positionChip(); return; }
  el.classList.toggle('buy', t.side === 'long');
  el.classList.toggle('sell', t.side === 'short');
  el.querySelector('.tt-chip-side').textContent = t.kind === 'order'
    ? (t.side === 'long' ? tr('trade.ui.limitBuy') : tr('trade.ui.limitSell'))
    : (t.side === 'long' ? tr('trade.ticket.longPosition') : tr('trade.ticket.shortPosition'));
  el.querySelector('.tt-chip-qty').textContent = String(t.qty);
  el.querySelector('.tt-chip-px').textContent = money(t.entry);
  const slB = el.querySelector('[data-k="sl"]');
  slB.textContent = t.sl == null ? '+SL' : money(t.sl);
  slB.classList.toggle('on', t.sl != null);
  slB.title = t.kind === 'order'
    ? (t.sl == null ? tr('trade.ui.slOrderHint') : tr('trade.ui.slDragHint'))
    : (t.sl == null ? tr('trade.ui.slSetHint') : tr('trade.ui.slClearHint'));
  const tpB = el.querySelector('[data-k="tp"]');
  tpB.textContent = t.tp == null ? '+TP' : money(t.tp);
  tpB.classList.toggle('on', t.tp != null);
  tpB.title = t.tp == null ? tr('trade.ui.tpSetHint') : tr('trade.ui.tpClearHint');
  el.querySelector('[data-k="close"]').title = t.kind === 'order' ? tr('trade.ui.cancelOrderTitle') : tr('trade.closePosition');
  positionChip();
}

/** 未成交挂单画一条灰虚线（TV 同款），成交后自动撤掉 */
function syncOrderLine() {
  if (orderDraft) {
    upsertLine(TAG_ORDER, draftEntry(orderDraft), COLOR_ORDER, '');
    return;
  }
  const t = ctxRef?.sim?.activeTrade?.();
  if (!t || t.kind !== 'order') { removeLine(TAG_ORDER); return; }
  upsertLine(TAG_ORDER, t.entry, COLOR_ORDER, '');
}

function rMultipleFor(t, price) {
  if (!t || price == null || !Number.isFinite(price)) return null;
  const entry = t.entry;
  if (!Number.isFinite(entry)) return null;
  const dir = t.side === 'long' ? 1 : -1;
  let riskUnit = null;
  const ref = t.ref;
  if (t.kind === 'position' && Number.isFinite(ref?.initialRisk) && ref.initialRisk > 0) {
    const sim = ctxRef?.sim;
    const pointValue = Number.isFinite(sim?._pointValue?.()) ? sim._pointValue() : 1;
    const qty = Number(t.qty) || 0;
    if (qty > 0 && pointValue > 0) riskUnit = ref.initialRisk / (qty * pointValue);
  }
  if (!(riskUnit > 0) && Number.isFinite(t.sl)) riskUnit = Math.abs(entry - t.sl);
  if (!(riskUnit > 0)) return null;
  return dir * (price - entry) / riskUnit;
}

function rLabelFor(t, price) {
  const r = rMultipleFor(t, price);
  return Number.isFinite(r) ? `${r >= 0 ? '+' : ''}${r.toFixed(1)}R` : '';
}

function syncLines() {
  const t = protectionTarget();
  if (!t) { removeLine(TAG_SL); removeLine(TAG_TP); return; }
  const slR = rLabelFor(t, t.sl), tpR = rLabelFor(t, t.tp);
  const slLabel = `SL ${t.sl != null ? money(t.sl) : ''}${slR ? ` · ${slR}` : ''}`.trim();
  const tpLabel = `TP ${t.tp != null ? money(t.tp) : ''}${tpR ? ` · ${tpR}` : ''}`.trim();

  upsertLine(TAG_SL, t.sl, COLOR_SL, slLabel);
  upsertLine(TAG_TP, t.tp, COLOR_TP, tpLabel);
}

/* ---------------- 面板渲染 ---------------- */

export function syncTradeUI(snap) {
  if (!snap && ctxRef?.sim && !ctxRef.sim.exam && !ctxRef.sim.readOnly) {
    const p = lastPrice();
    if (p != null) ctxRef.sim._lastPrice = p;    // 浮动盈亏统一按图上最新价算
  }
  const s = snap || ctxRef?.sim?.snapshot?.();
  if (!s) return;
  if (panel) {
    const readOnly = !!ctxRef?.sim?.readOnly;
    const eq = $id('ttEq');
    if (eq) eq.disabled = readOnly || !!s.exam || !!s.futures;
    if (eq && document.activeElement !== eq) eq.value = String(Math.round(s.equity));
    const q = $id('ttQty');
    const modeEl = $id('ttQtyMode');
    if (modeEl) {
      modeEl.disabled = readOnly || !!s.exam || !!s.futures;
      const contracts = modeEl.querySelector('option[value="contracts"]');
      if (contracts) contracts.hidden = !s.exam && !s.futures;
    }
    if (modeEl && modeEl.value !== s.qtyMode) modeEl.value = s.qtyMode;
    if (q) {
      q.disabled = readOnly;
      if (s.futures) q.max = String(s.micro ? 40 : 4); else q.removeAttribute?.('max');
    }
    for (const id of ['ttBuy', 'ttSell']) $id(id).disabled = readOnly;
    if (q && document.activeElement !== q) q.value = String(s.qtyMode === 'pct' ? s.pct : s.qty);
    const fl = $id('ttFloat');
    if (fl) {
      fl.textContent = s.floating == null ? '—' : (s.floating >= 0 ? '+' : '') + money(s.floating);
      fl.className = s.floating == null ? '' : (s.floating >= 0 ? 'up' : 'down');
    }
    const re = $id('ttReal');
    if (re) { re.textContent = (s.realized >= 0 ? '+' : '') + money(s.realized); re.className = s.realized >= 0 ? 'up' : 'down'; }
    const bal = $id('ttBal');
    if (bal) bal.textContent = money(s.balance);
    const pl = $id('ttPosLine');
    if (pl) {
      if (s.pos) {
        pl.textContent = `${s.pos.side === 'long' ? tr('trade.side.long') : tr('trade.side.short')} ${s.pos.qty} @ ${money(s.pos.entry)}`;
        pl.className = s.pos.side === 'long' ? 'up' : 'down';
      } else {
        const pend = s.pendingOrders ?? (s.orders || []).filter((o) => !o.done);
        pl.textContent = pend.length ? tr('trade.ui.pendingOrders', { n: pend.length }) : tr('trade.ui.flat');
        pl.className = '';
      }
    }
  }
  syncLines();
  syncOrderLine();
  updateChip();
}

export function setTradeUIVisible(on) {
  // 悬浮「模拟账户」面板已移除：下单改用顶部「03 下单面板」（#tradePanel）。
  // 面板 DOM 仍保留为隐藏节点，兼容现有下单确认/自动化选择器。
  visible = false;
  if (!on) cancelOrderConfirmation();
  if (!panel) return;
  panel.hidden = true;
  if (on) { dropOrphanLines(); syncTradeUI(); }
}

/** Keep the chart panel bound to the account selected by the session. */
export function setTradeUISim(sim) {
  if (!ctxRef) return;
  if (ctxRef.sim !== sim) cancelOrderConfirmation();
  ctxRef.sim = sim;
  syncTradeUI();
}

/** 换图表实例（考试里换品种会重建 cell）：交易面板的下单/平仓都读 ctxRef.app */
export function setTradeUIApp(app) {
  if (!ctxRef || !app || ctxRef.app === app) return;
  cancelOrderConfirmation();
  for (const tag of [TAG_SL, TAG_TP, TAG_ORDER]) removeLine(tag);
  ctxRef.app = app;
  lastCross = null;
  cal.samples.length = 0;
  cal.k = cal.b = null;
  bindTradeChart(app.chart);
  syncTradeUI();
}

/* ---------------- 下单入口（右键菜单 / 面板共用） ---------------- */

export function executionBar(app, sim) {
  return sim?.exam?.lastBar ?? sim?.challengeBar ?? app?.lastBar?.() ?? null;
}

function barNow() { return executionBar(ctxRef?.app, ctxRef?.sim); }

function challengeBlock({ sim, side, price, limit, qty }, sl) {
  const g = window.__TT_CHALLENGE_GUARD__;
  return typeof g === 'function' ? g({ sim, side, price: limit ?? price, qty, sl }) : null;
}

export function orderPanelProtectionOptions() {
  const read = id => {
    const input = $id(id);
    return Number.isFinite(input?.valueAsNumber) ? input.valueAsNumber : null;
  };
  return { sl: read('sl'), tp: read('tp') };
}

function buildOrderConfirmation() {
  if (orderConfirmation) return orderConfirmation;
  const el = document.createElement('div');
  el.id = 'ttOrderConfirm';
  el.className = 'tt-chip tt-order-confirm';
  el.hidden = true;
  el.tabIndex = -1;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', tr('trade.ui.confirmOrderAria'));
  el.innerHTML = `<span class="tt-chip-side"></span><span class="tt-chip-qty" role="button" tabindex="0" title="${tr('trade.ui.editQty')}" aria-label="${tr('trade.ui.editQty')}"></span><strong class="tt-chip-px"></strong>
    <button type="button" class="tt-chip-btn tt-order-ok" id="ttOrderSubmit">${tr('trade.ui.confirm')}</button>
    <button type="button" class="tt-chip-x" id="ttOrderCancel" aria-label="${tr('trade.ui.cancelOrderAria')}" title="${tr('trade.ui.cancelOrderAria')}">✕</button>
    <span class="tt-order-notice" id="ttOrderNotice" role="status"></span>`;
  if (uiEnabled) {
    for (const old of el.querySelectorAll('button')) {
      const btn = createButton({ text: old.textContent, label: old.getAttribute('aria-label') || undefined,
        variant: old.id === 'ttOrderSubmit' ? 'default' : 'ghost', size: 'xs', className: old.className }).el;
      btn.id = old.id;
      btn.title = old.title;
      if (old.hasAttribute('aria-label')) btn.setAttribute('aria-label', old.getAttribute('aria-label'));
      old.replaceWith(btn);
    }
  }
  el.addEventListener('pointerdown', event => event.stopPropagation());
  const qtyEl = el.querySelector('.tt-chip-qty');
  qtyEl.addEventListener('click', editDraftQty);
  qtyEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); editDraftQty(); }
  });
  el.querySelector('#ttOrderSubmit').addEventListener('click', confirmOrder);
  el.querySelector('#ttOrderCancel').addEventListener('click', cancelOrderConfirmation);
  document.getElementById('chart').append(el);
  orderConfirmation = el;
  return el;
}

function draftQtyError(sim, value) {
  if (!Number.isFinite(value) || value <= 0) return tr('trade.ui.qtyInvalid');
  const contracts = sim?.futures || sim?.exam || sim?.qtyMode === 'contracts';
  if (contracts && !Number.isInteger(value)) return tr('trade.ui.qtyInteger');
  if (contracts && value < 1) return tr('trade.ui.qtyMin');
  if (sim?.exam || sim?.futures) {
    const max = sim.micro ? 40 : 4;
    if (value > max) return tr('trade.ui.qtyMax', { max });
  }
  if (Number.isFinite(sim?.qty) && contracts && value > sim.qty && sim.exam) return tr('trade.ui.qtyOver');
  return null;
}

function editDraftQty() {
  if (!orderDraft) return;
  const el = orderConfirmation?.querySelector('.tt-chip-qty');
  if (!el || el.querySelector('input')) return;
  const current = orderDraft.qty;
  const input = document.createElement('input');
  input.type = 'number';
  input.className = 'tt-chip-qty-input';
  input.id = 'ttOrderQtyInput';
  input.min = orderDraft.sim?.qtyMode === 'oz' ? '0.01' : '1';
  input.step = orderDraft.sim?.futures || orderDraft.sim?.exam ? '1' : 'any';
  input.value = String(current);
  input.setAttribute('aria-label', tr('trade.ui.lotsAria'));
  el.textContent = '';
  el.appendChild(input);
  input.focus({ preventScroll: true });
  input.select();
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    if (!orderDraft || !el.isConnected) return;
    if (commit) {
      const value = Number(input.value);
      const err = draftQtyError(orderDraft.sim, value);
      if (err) { toast(err, 'error'); el.textContent = String(orderDraft.qty); el.focus({ preventScroll: true }); return; }
      orderDraft.qty = orderDraft.sim?.futures || orderDraft.sim?.exam || orderDraft.sim?.qtyMode === 'contracts'
        ? Math.round(value) : value;
      orderDraft.qtyTouched = true;
    } else {
      el.textContent = String(orderDraft.qty);
    }
    el.textContent = String(orderDraft.qty);
    renderOrderConfirmation();
    el.focus({ preventScroll: true });
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', e => e.stopPropagation());
}

function renderOrderConfirmation(message = '') {
  const { side, type, price, limit, qty } = orderDraft;
  const el = buildOrderConfirmation();
  el.classList.toggle('buy', side === 'long');
  el.classList.toggle('sell', side === 'short');
  el.querySelector('.tt-chip-side').textContent = tr('trade.ui.orderSummary', {
    type: orderLabel(type),
    side: side === 'long' ? tr('trade.ticket.buy') : tr('trade.ticket.sell'),
  });
  const qtyEl = el.querySelector('.tt-chip-qty');
  if (!qtyEl.querySelector('input')) qtyEl.textContent = String(qty);
  const format = value => Number.isFinite(value) && value > 0 ? orderPriceText.format(value) : '—';
  el.querySelector('.tt-chip-px').textContent = type === 'stopLimit' ? `${format(price)} → ${format(limit)}` : format(price);
  renderOrderStopValidation(message);
}

function orderStopPrice() {
  return orderDraft && Number.isFinite(orderDraft.sl) ? orderDraft.sl : null;
}

function orderStopError(draft, stop) {
  return entryStopError(draft.side, draft.limit ?? draft.price, stop) || challengeBlock(draft, stop);
}

function orderTargetPrice() {
  return orderDraft && Number.isFinite(orderDraft.tp) ? orderDraft.tp : null;
}

function orderTargetError(draft, target) {
  if (target == null) return null;
  if (!Number.isFinite(target) || target <= 0) return tr('trade.ui.tpInvalid');
  const entry = draft.limit ?? draft.price;
  if (draft.side === 'long' ? !(target > entry) : !(target < entry)) return tr('trade.ui.tpWrongSide');
  return null;
}

function draftError(draft) {
  if (!Number.isFinite(draft.price) || draft.price <= 0) return tr('trade.ui.entryPriceInvalid');
  if (draft.type === 'stopLimit' && (!Number.isFinite(draft.limit) || draft.limit <= 0)) return tr('trade.ui.limitInvalid');
  return draftQtyError(draft.sim, draft.qty) || orderStopError(draft, draft.sl) || orderTargetError(draft, draft.tp);
}

function publishOrderDraft(message = '', error = null) {
  const draft = orderDraft && {
    side: orderDraft.side, type: orderDraft.type, price: orderDraft.price, limit: orderDraft.limit,
    qty: orderDraft.qty, sl: orderDraft.sl, tp: orderDraft.tp, message, error,
  };
  for (const listener of draftListeners) listener(draft);
}

export function subscribeOrderDraft(listener) {
  draftListeners.add(listener);
  return () => draftListeners.delete(listener);
}

/** Both the chart and the order ticket edit the same unsubmitted order. */
export function updateOrderDraft(patch) {
  const draft = orderDraft;
  if (!draft) return false;
  const previousEntry = draftEntry(draft);
  if ('price' in patch && draft.type !== 'market') draft.price = patch.price;
  if ('limit' in patch && draft.type === 'stopLimit') draft.limit = patch.limit;
  if ('sl' in patch) { draft.sl = patch.sl; draft.slTouched = true; }
  if ('tp' in patch) { draft.tp = patch.tp; draft.tpTouched = true; }
  if (draftEntry(draft) !== previousEntry) updateDefaultProtection(draft);
  if ('qty' in patch) { draft.qty = patch.qty; draft.qtyTouched = true; }
  renderOrderConfirmation();
  return true;
}

function renderOrderStopValidation(message = '') {
  if (!orderDraft) return;
  const error = draftError(orderDraft);
  $id('ttOrderSubmit').disabled = !!error;
  $id('ttOrderNotice').textContent = [message, error].filter(Boolean).join(tr('trade.ui.noticeJoin'));
  syncLines();
  syncOrderLine();
  positionChip();
  publishOrderDraft(message, error);
}

export function cancelOrderConfirmation() {
  if (!orderDraft) return;
  const { focus } = orderDraft;
  orderDraft = null;
  if (ctxRef) { try { syncLines(); syncOrderLine(); } catch {} }
  if (orderConfirmation?.contains(document.activeElement)) focus?.focus({ preventScroll: true });
  positionChip();
  publishOrderDraft();
}

export function requestOrderConfirmation({ side, type = 'market', price, limit = null, options = {}, readBar = barNow } = {}) {
  cancelOrderConfirmation();
  const { app, sim } = ctxRef || {};
  const bar = readBar();
  if (!app?.chart || !sim || !bar) { toast(tr('trade.ui.noMarket'), 'error'); return; }
  if (sim.readOnly) { toast(tr('trade.ui.accountEnded'), 'error'); return; }
  const market = type === 'market';
  const quote = market ? bar.close : price;
  if (!Number.isFinite(quote) || quote <= 0) { toast(tr('trade.ui.entryPriceInvalid'), 'error'); return; }
  if (type === 'stopLimit' && (!Number.isFinite(limit) || limit <= 0)) { toast(tr('trade.ui.limitInvalid'), 'error'); return; }
  const draft = { app, chart: app.chart, sim, side, type, price: quote, limit, options: { ...options }, readBar,
    qty: sim.sizeFor(quote), qtyTouched: false, focus: document.activeElement };
  const optSl = Number.isFinite(Number(options.sl)) && Number(options.sl) > 0 ? Number(options.sl) : null;
  const optTp = Number.isFinite(Number(options.tp)) && Number(options.tp) > 0 ? Number(options.tp) : null;
  draft.sl = optSl;
  draft.tp = optTp;
  draft.slTouched = optSl != null;
  draft.tpTouched = optTp != null;
  updateDefaultProtection(draft);
  orderDraft = draft;
  const el = buildOrderConfirmation();
  renderOrderConfirmation();
  el.querySelector('#ttOrderSubmit')?.focus({ preventScroll: true });
  return true;
}

export function confirmOrder() {
  const draft = orderDraft;
  if (!draft) return;
  const { app, chart, sim, side, type, options, limit, readBar } = draft;
  if (ctxRef.app !== app || app.chart !== chart || ctxRef.sim !== sim || sim.readOnly) {
    cancelOrderConfirmation();
    toast(tr('trade.ui.changed'), 'error');
    return;
  }
  const bar = readBar();
  const market = type === 'market';
  const price = market ? bar?.close : draft.price;
  if (!bar || !Number.isFinite(price) || price <= 0) { renderOrderConfirmation(tr('trade.ui.marketUnavailable')); return; }
  const autoQty = sim.sizeFor(price);
  if (price !== draft.price || (!draft.qtyTouched && autoQty !== draft.qty)) {
    draft.price = price;
    if (!draft.qtyTouched) draft.qty = autoQty;
    updateDefaultProtection(draft);
    renderOrderConfirmation(tr('trade.ui.priceQtyChanged'));
    return;
  }
  const qty = draft.qty;
  const sl = orderStopPrice();
  const tp = orderTargetPrice();
  if (draftError(draft)) { renderOrderStopValidation(); return; }
  cancelOrderConfirmation();
  const result = market ? sim.openMarket(side, price, bar, { ...options, sl, tp, qty }) :
    sim.placeOrder(side, type, bar, { ...options, price, limit, sl, tp, qty });
  if (result?.ok === false) { toast(tr('trade.ui.orderFailed', { reason: result.reason }), 'error'); return; }
  syncTradeUI();
  toast(tr('trade.ui.orderFilled', {
    summary: tr('trade.ui.orderSummary', {
      type: orderLabel(type),
      side: side === 'long' ? tr('trade.ticket.buy') : tr('trade.ticket.sell'),
    }),
    qty,
    price: orderPriceText.format(price),
  }), 'success');
}

function setStopAt(price, which) {
  const sim = ctxRef?.sim;
  if (!sim) return;
  const r = which === 'sl' ? sim.setStop(price) : sim.setTarget(price);
  if (r && r.ok === false) { toast(tr('trade.ui.protectionFailed', { reason: r.reason }), 'error'); return; }
  syncTradeUI();
  toast(tr('trade.ui.protectionSet', {
    label: which === 'sl' ? tr('trade.ticket.stopLoss') : tr('trade.ticket.takeProfit'),
    price: money(price),
  }), 'success');
}

/* ---------------- 右键菜单：挂到 app 自己的 #ctxMenu 上 ----------------
   Vela 的 bare chart 没有右键菜单（registerWidgetAction 只在 widget shell 里生效），
   本 app 已有 #ctxMenu（main.js:openCtx），交易项直接加进那套菜单，风格天然一致。 */
let lastCross = null;      // {price, at}

function trackCrosshair(chart) {
  try {
    chart.renderer?.onCrosshairMove?.((e) => {
      if (ctxRef?.app?.chart !== chart) return;
      if (e && e.price != null && (e.paneKind == null || e.paneKind === 'price')) {
        lastCross = { price: e.price, at: Date.now() };
        // 顺手喂一个价格↔像素样本（胶囊定位靠这个线性拟合）
        // 价格↔像素样本由 pointermove 的防抖采样来喂（见 initTradeUI），这里只记十字光标价
      }
    });
  } catch (e) { console.warn('[tt-trade:cross]', e?.message); }
}

/** 右键落点价格：优先十字光标（同一位置刚移过），否则退回最后一根收盘价 */
export function priceUnderPointer() {
  if (lastCross && Date.now() - lastCross.at < 6000) return lastCross.price;
  return lastPrice();
}

export function placeLimitAtPrice(side, price) {
  requestOrderConfirmation({ side, type: 'limit', price, options: orderPanelProtectionOptions() });
}

export function applyStopAtPrice(which, price) { setStopAt(price, which); }

export function flatAtMarket() {
  const sim = ctxRef?.sim;
  const bar = barNow();
  const px = bar?.close;
  if (!sim?.pos) { toast(tr('trade.ui.noPositionError'), 'error'); return; }
  const rec = sim.closePos(px, bar, 'manual');
  if (!rec) { toast(tr('trade.ui.closeFailed'), 'error'); return; }
  syncTradeUI();
  toast(tr('trade.ui.closedAt', {
    price: money(px),
    pnl: `${rec && rec.pnl >= 0 ? '+' : ''}${money(rec && rec.pnl)}`,
  }), rec && rec.pnl >= 0 ? 'success' : 'error');
}

export function cancelAllOrders() {
  const sim = ctxRef?.sim;
  const n = typeof sim?.pendingOrders === 'function' ? sim.pendingOrders().length
    : sim?.orders?.filter((o) => !o.done).length || 0;
  sim?.cancelOrders?.();
  syncTradeUI();
  toast(n ? tr('trade.ui.ordersCanceled', { n }) : tr('trade.ui.noOrders'), n ? 'info' : 'error');
}

/** 右键菜单里交易行的可用状态（main.js:openCtx 调用） */
export function tradeMenuState() {
  const sim = ctxRef?.sim;
  if (sim?.readOnly) return { hasSim: false, hasTrade: false, hasPos: false, pending: 0 };
  const t = sim?.activeTrade?.();
  return { hasSim: !!sim, hasTrade: !!t, hasPos: !!sim?.pos,
    pending: typeof sim?.pendingOrders === 'function' ? sim.pendingOrders().length
      : (sim?.orders || []).filter((o) => !o.done).length };
}

/* ---------------- 接线 ---------------- */

function bindTradeChart(chart) {
  if (!chart || boundCharts.has(chart)) return;
  boundCharts.add(chart);
  chart.on('drawing:edited', ({ id }) => {
    if (updatingTradeDrawing || ctxRef?.app?.chart !== chart) return;
    const d = chart.drawings?.toJSON()?.drawings?.find(drawing => drawing.id === id);
    if (!isOurs(d)) return;
    const price = d.anchors?.[0]?.price;
    if (!Number.isFinite(price)) return;
    const tag = tradeDrawingTags.get(id);
    if (orderDraft) {
      if (tag === TAG_SL) updateOrderDraft({ sl: price });
      else if (tag === TAG_TP) updateOrderDraft({ tp: price });
      else if (tag === TAG_ORDER && orderDraft.type !== 'market') {
        updateOrderDraft(orderDraft.type === 'stopLimit' ? { limit: price } : { price });
      }
      return;
    }
    const trade = ctxRef.sim?.activeTrade?.();
    if (!trade) return;
    if (tag === TAG_SL && price !== trade.sl) {
      const result = ctxRef.sim.setStop(price);
      if (result?.ok === false) toast(result.reason, 'error');
    } else if (tag === TAG_TP && price !== trade.tp) ctxRef.sim.setTarget(price);
    syncTradeUI();
  });
  chart.on('drawing:removed', ({ id }) => {
    if (ctxRef?.app?.chart !== chart) return;
    for (const [tag, lid] of ourIds) {
      if (lid !== id) continue;
      ourIds.delete(tag);
      if (orderDraft) {
        if (tag === TAG_SL) { orderDraft.sl = null; orderDraft.slTouched = true; }
        if (tag === TAG_TP) { orderDraft.tp = null; orderDraft.tpTouched = true; }
        renderOrderConfirmation();
        return;
      }
      if (tag === TAG_SL) ctxRef.sim?.setStop(null);
      else if (tag === TAG_TP) ctxRef.sim?.setTarget(null);
      syncTradeUI();
      return;
    }
  });
  trackCrosshair(chart);
}

export function initTradeUI({ app, sim, toast: toastFn } = {}) {
  try { _tradeUiCleanup?.(); } catch {}
  _tradeUiCleanup = null;
  cancelOrderConfirmation();
  ctxRef = { app, sim, toast: toastFn };
  if (!app?.chart || !sim) return null;
  ourIds.clear();
  panel = buildPanel();
  panelDrag = makeFloatingPanelDraggable({ panel, handle: panel.querySelector('.tt-tp-head'),
    host: document.getElementById('chart'), key: 'ui:float:trade' });
  panelCtx = ctxRef;

  // 面板按钮
  $id('ttEq').onchange = (e) => {
    const current = ctxRef?.sim;
    if (!current || current.exam) { syncTradeUI(); return; }
    current.setEquity(e.target.value);
    import('./db.js').then(({ kvSet }) => kvSet(KV_EQ, current.equity)).catch(() => {});
    syncTradeUI();
  };
  $id('ttQty').onchange = (e) => {
    const current = ctxRef?.sim;
    if (!current) return;
    const result = current.setQtyMode(current.qtyMode, e.target.value);
    if (result?.ok === false) { toast(result.reason, 'error'); syncTradeUI(); return; }
    if (!current.exam) import('./db.js').then(({ kvSet }) => kvSet(KV_QTY, { mode: current.qtyMode, value: current.qtyMode === 'pct' ? current.pct : current.qty })).catch(() => {});
  };
  $id('ttQtyMode').onchange = (e) => {
    const current = ctxRef?.sim;
    if (!current) return;
    current.setQtyMode(e.target.value, e.target.value === 'pct' ? current.pct : current.qty);
    if (!current.exam) import('./db.js').then(({ kvSet }) => kvSet(KV_QTY, { mode: current.qtyMode, value: current.qtyMode === 'pct' ? current.pct : current.qty })).catch(() => {});
    syncTradeUI();
  };
  $id('ttBuy').onclick = () => requestOrderConfirmation({ side: 'long', options: orderPanelProtectionOptions() });
  $id('ttSell').onclick = () => requestOrderConfirmation({ side: 'short', options: orderPanelProtectionOptions() });

  // 恢复上次的权益 / 数量口径
  import('./db.js').then(async ({ kvGet }) => {
    const eq = await kvGet(KV_EQ);
    if (ctxRef?.sim === sim && !sim.exam && !sim.contract && Number.isFinite(Number(eq)) && Number(eq) > 0) sim.setEquity(eq);
    const q = await kvGet(KV_QTY);
    if (ctxRef?.sim === sim && !sim.exam && !sim.contract && q && q.mode) sim.setQtyMode(q.mode, q.value);
    syncTradeUI();
  }).catch(() => {});

  bindTradeChart(app.chart);
  buildChip();
  buildHit(TAG_SL);
  buildHit(TAG_TP);
  buildHit(TAG_ORDER);
  const host = document.getElementById('chart');
  const cleanups = [];
  const listen = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };
  listen(host, 'pointermove', (e) => {
    lastPointerY = e.clientY;
    if (sampleTimer) clearTimeout(sampleTimer);
    sampleTimer = setTimeout(() => {
      sampleTimer = null;
      const p = lastCross && Date.now() - lastCross.at < 400 ? lastCross.price : null;
      if (p != null && lastPointerY != null) feedSample(lastPointerY - host.getBoundingClientRect().top, p);
    }, 80);
  }, { passive: true });
  listen(host, 'scroll', positionChip, { passive: true });
  // 平移/缩放（拖拽、滚轮、双击复位）后胶囊与热区要跟着走：投影器变了 y 就变了
  listen(host, 'wheel', () => repositionSoon(), { passive: true });
  listen(host, 'pointerdown', () => repositionSoon(), { passive: true });
  listen(host, 'pointerup', () => repositionSoon(), { passive: true });
  listen(window, 'resize', () => { refit(); positionChip(); });
  // 兜底轻量跟随（持仓/挂单存在时每 120 ms 校一次）：实时新增 bar、自动缩放、分屏改高都不会漏
  const followTimer = setInterval(() => { try { if (orderDraft || ctxRef?.sim?.activeTrade?.()) { positionChip(); } } catch {} }, 120);
  cleanups.push(() => clearInterval(followTimer));
  dropOrphanLines();                                  // 图还没恢复完时先试一次
  const orphanTimer = setTimeout(dropOrphanLines, 1500);  // 图表存档异步恢复，再补一次
  cleanups.push(() => clearTimeout(orphanTimer));
  _tradeUiCleanup = () => {
    for (const fn of cleanups) { try { fn(); } catch {} }
    if (sampleTimer) { clearTimeout(sampleTimer); sampleTimer = null; }
  };
  syncTradeUI();
  return { panel, sync: syncTradeUI, setVisible: setTradeUIVisible, reposition: positionChip,
    dispose: () => { try { _tradeUiCleanup?.(); } catch {} _tradeUiCleanup = null; } };
}

/* 平移/缩放后的下一帧再量（图表此时才把新 viewport 写进投影器） */
let _repositionRaf = 0;
function repositionSoon() {
  if (_repositionRaf) return;
  _repositionRaf = requestAnimationFrame(() => { _repositionRaf = 0; try { positionChip(); } catch {} });
}

export { TAG_SL, TAG_TP };
export const isTradeDrawing = d => isOurs(d);
export const isUpdatingTradeDrawing = () => updatingTradeDrawing;
