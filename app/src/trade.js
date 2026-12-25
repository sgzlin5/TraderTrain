// 模拟撮合：市价 / 限价挂单 / TP-SL；每根 1m bar 先撮合挂单，再判 SL→TP（同根都触及时保守取 SL）
// 仓位规模支持「%权益 / 盎司 / 美元」三种口径（对齐 TradingView 模拟账户的下单口径）。
import { t as tr } from './i18n.js';

export const ARCHIVED_TRADE_REASON = () => tr('trade.reason.archived');

export function entryStopError(side, entry, stop) {
  if (stop == null) return tr('trade.reason.stopRequired');
  if (!Number.isFinite(stop) || stop <= 0) return tr('trade.reason.stopInvalid');
  if (side === 'long' && stop >= entry) return tr('trade.reason.buyStopBelow');
  if (side === 'short' && stop <= entry) return tr('trade.reason.sellStopAbove');
  return null;
}

export class TradeSim {
  constructor({ onChange } = {}) {
    this.equity = 100000;       // 账户权益（USD）
    this.qtyMode = 'pct';       // 'pct' 按权益百分比 / 'oz' 盎司 / 'usd' 名义金额
    this.qty = 10;              // 单位：盎司（XAUUSD 用 oz，1 oz 价格变动 1 美元 = 1 美元盈亏）
    this.pct = 5;               // qtyMode='pct' 时的权益百分比
    this.pos = null;            // {side, entry, qty, sl, tp, openTs}
    this.orders = [];           // {id, side, price, qty, sl, tp, ts, done}
    this.trades = [];           // 已平仓
    this.realized = 0;
    this.onChange = onChange || (() => {});
    this._seq = 0;
    this.tradeGuard = null;
    this.readOnly = false;
    this._lastTs = null;
  }

  // The public array is still the complete ordered history. Matching only
  // walks the active set, whose insertion order is the placement order.
  get orders() { return this._orders; }
  set orders(orders) {
    this._orders = orders;
    this._pendingOrders = new Set(orders.filter(o => !o.done));
    this._orderCount = orders.length;
  }

  _activeOrders() {
    // Account restoration and older callers may replace or append to the
    // public array. A direct completion also leaves no stale active order.
    if (this._orderCount !== this._orders.length) this.orders = this._orders;
    for (const order of this._pendingOrders) if (order.done) this._pendingOrders.delete(order);
    return this._pendingOrders;
  }

  pendingOrders() { return [...this._activeOrders()]; }

  _completeOrder(order) {
    order.done = true;
    this._pendingOrders.delete(order);
  }

  /** Drop active orders without rescanning/reallocating completed history when
   * there is nothing pending (daily settlement runs on every day boundary). */
  dropPendingOrders() {
    if (!this._activeOrders().size) return;
    const kept = this.orders.filter(o => o.done);
    this._orders = kept;
    this._pendingOrders = new Set();
    this._orderCount = kept.length;
  }

  // 抽屉里手填数量 = 明确指定盎司数，口径随之切到 oz（面板的 %权益 走 setQtyMode）
  setQty(q) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    this.qty = Math.max(0.01, Number(q) || 1); this.qtyMode = 'oz'; this.emit();
  }
  setEquity(v) { if (!this.readOnly) { this.equity = Math.max(1, Number(v) || 1); this.emit(); } }
  setQtyMode(mode, value) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    if (!['pct', 'oz', 'usd'].includes(mode)) return;
    this.qtyMode = mode;
    if (value != null) {
      const v = Math.max(0.01, Number(value) || 1);
      if (mode === 'pct') this.pct = Math.min(100, v); else this.qty = v;
    }
    this.emit();
  }

  /** 按当前口径换算下单数量（oz）；price 为成交/挂单参考价 */
  sizeFor(price) {
    const p = Number(price);
    if (!(p > 0)) return 0;
    if (this.qtyMode === 'pct') return Math.max(0.01, Math.round((this.equity * (this.pct / 100) / p) * 100) / 100);
    if (this.qtyMode === 'usd') return Math.max(0.01, Math.round((this.qty / p) * 100) / 100);
    return Math.max(0.01, this.qty);
  }

  /** 当前权益（含浮动） */
  get balance() {
    const fl = this.pos && this._lastPrice != null ? this._pnl(this._lastPrice) : 0;
    return +(this.equity + this.realized + fl).toFixed(2);
  }

  emit() { this.onChange(this.snapshot()); }

  snapshot() {
    const floating = this.pos && this._lastPrice != null ? +this._pnl(this._lastPrice).toFixed(2) : null;
    return {
      equity: this.equity, qtyMode: this.qtyMode, pct: this.pct,
      qty: this.qty, pos: this.pos, orders: this.orders, pendingOrders: this.pendingOrders(), trades: this.trades,
      realized: +this.realized.toFixed(2),
      floating,
      balance: this.balance,
      margin: this.pos ? +(this.pos.entry * this.pos.qty).toFixed(2) : 0
    };
  }

  /** Persistable detached account state, unlike the UI snapshot's live references. */
  _clonePos(pos) {
    if (!pos) return null;
    return {
      ...pos,
      ...(pos.entryOrder ? { entryOrder: { ...pos.entryOrder } } : {}),
      ...(Array.isArray(pos.stopHistory) ? { stopHistory: pos.stopHistory.map(e => ({ ...e })) } : {})
    };
  }

  _accountState() {
    return {
      equity: this.equity, qtyMode: this.qtyMode, qty: this.qty, pct: this.pct,
      pos: this._clonePos(this.pos), realized: this.realized,
      seq: this._seq, lastPrice: this._lastPrice ?? null, lastTs: this._lastTs ?? null
    };
  }

  accountSnapshot() {
    return { ...this._accountState(), orders: this.orders.map(o => ({ ...o })),
      trades: this.trades.map(t => ({ ...t })) };
  }

  _restoreAccountState(saved) {
    this.equity = saved.equity;
    this.qtyMode = saved.qtyMode;
    this.qty = saved.qty;
    this.pct = saved.pct;
    this.pos = this._clonePos(saved.pos);
    this.realized = saved.realized;
    this._seq = saved.seq ?? this.orders.reduce((max, o) => Math.max(max, o.id), 0);
    this._lastPrice = saved.lastPrice ?? null;
    this._lastTs = Number.isFinite(saved.lastTs) ? saved.lastTs : null;
  }

  restoreAccount(saved) {
    this.orders = saved.orders.map(o => ({ ...o }));
    this.trades = saved.trades.map(t => ({ ...t }));
    this._restoreAccountState(saved);
    this.emit();
  }

  /** Refresh mark-to-market at a seek target without replaying trades or matching orders. */
  markPrice(price) {
    if (Number.isFinite(price)) { this._lastPrice = price; this.emit(); }
  }

  resetAccount() {
    if (this.readOnly) return;
    this.pos = null; this.orders = []; this.trades = []; this.realized = 0;
    this._lastPrice = null;
    this._lastTs = null;
    this.emit();
  }

  _pnl(price, pos = this.pos) {
    if (!pos) return 0;
    return (pos.side === 'long' ? price - pos.entry : pos.entry - price) * pos.qty;
  }

  _pointValue() { return 1; }

  // A bar's open may precede an intrabar entry. After such an entry, an
  // attached stop cannot fill at a price observed before the position existed.
  _protectiveOpen(pos, bar) {
    return pos.openTs != null && pos.openTs === bar.timestamp ? pos.entry : bar.open;
  }

  _initialRisk(side, entry, stop, qty) {
    if (!Number.isFinite(stop) || !(stop > 0) || !Number.isFinite(entry) || !(entry > 0) ||
        !Number.isFinite(qty) || !(qty > 0) || (side === 'long' ? stop >= entry : stop <= entry)) return null;
    return Math.abs(entry - stop) * qty * this._pointValue();
  }

  openMarket(side, price, bar, { sl, tp, qty } = {}) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    if (this.pos) return { ok: false, reason: tr('trade.reason.hasPosition') };
    if (!['long', 'short'].includes(side) || !Number.isFinite(price) || price <= 0) return { ok: false, reason: tr('trade.reason.sidePriceInvalid') };
    const stop = sl == null || sl === '' ? null : Number(sl);
    const stopError = entryStopError(side, price, stop);
    if (stopError) return { ok: false, reason: stopError };
    const take = tp == null || tp === '' ? null : Number(tp);
    if (take != null && (!Number.isFinite(take) || take <= 0 || (side === 'long' ? take <= price : take >= price))) {
      return { ok: false, reason: tr('trade.reason.tpWrongSide') };
    }
    const q = qty != null ? Math.max(0.01, Number(qty) || 0) : this.sizeFor(price);
    if (!(q > 0)) return { ok: false, reason: tr('trade.reason.qtyInvalid') };
    const reason = this.tradeGuard?.({ action: 'entry', sim: this, side, price, qty: q, sl: stop });
    if (reason) return { ok: false, reason };
    if (Number.isFinite(bar?.timestamp)) this._lastTs = bar.timestamp;
    this.pos = { side, entry: price, qty: q, sl: stop, tp: take, initialStop: stop,
      initialRisk: this._initialRisk(side, price, stop, q), openTs: bar?.timestamp ?? null, mae: 0, mfe: 0,
      entryOrder: { kind: 'market' }, stopHistory: [] };
    this._lastPrice = price;
    this.emit();
    return { ok: true, pos: this.pos };
  }

  /**
   * 挂单（复刻 Charts Replay 的四类）：limit / stop / stopLimit。
   * - limit：价格回踩成交
   * - stop：价格突破触发，按触发价（跳空按开盘）成交
   * - stopLimit：先触发 stop，再变成 limit 挂单等回踩（从下一根起撮合）
   * 括号单 = 入场单同时带 sl/tp（openMarket / placeOrder 都支持）。
   */
  placeOrder(side, type = 'limit', bar, { price, limit = null, sl = null, tp = null, qty } = {}) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    const kind = ['limit', 'stop', 'stopLimit'].includes(type) ? type : 'limit';
    const px = Number(price);
    if (!['long', 'short'].includes(side) || !Number.isFinite(px) || px <= 0) return { ok: false, reason: tr('trade.reason.sidePriceInvalid') };
    const lim = kind === 'stopLimit' ? Number(limit) : null;
    if (kind === 'stopLimit' && (!Number.isFinite(lim) || lim <= 0)) return { ok: false, reason: tr('trade.reason.stopLimitMissing') };
    const q = qty != null ? Math.max(0.01, Number(qty) || 0) : this.sizeFor(px);
    if (!(q > 0)) return { ok: false, reason: tr('trade.reason.qtyInvalid') };
    const slN = sl == null || sl === '' ? null : Number(sl);
    const tpN = tp == null || tp === '' ? null : Number(tp);
    const ref = kind === 'stopLimit' ? lim : px;      // 方向以「真正成交的那条价」为准
    const stopError = entryStopError(side, ref, slN);
    if (stopError) return { ok: false, reason: stopError };
    if (tpN != null && !(tpN > 0)) return { ok: false, reason: tr('trade.reason.tpInvalid') };
    if (tpN != null && (side === 'long' ? !(tpN > ref) : !(tpN < ref))) return { ok: false, reason: tr('trade.reason.tpWrongSide') };
    const reason = this.tradeGuard?.({ action: 'entry', sim: this, side, price: ref, qty: q, sl: slN });
    if (reason) return { ok: false, reason };
    const o = {
      id: ++this._seq, side, kind, price: px, limit: lim, qty: q, sl: slN, tp: tpN,
      ts: bar?.timestamp ?? null, done: false, triggered: false
    };
    this._activeOrders();
    this.orders.push(o);
    this._pendingOrders.add(o);
    this._orderCount = this.orders.length;
    this.emit();
    return o;
  }

  placeLimit(side, price, bar, opts = {}) {
    return this.placeOrder(side, 'limit', bar, { ...opts, price });
  }

  /** 括号单：入场单 + 止损 + 可选止盈。 */
  placeBracket(side, type, bar, { price, limit, sl, tp, qty } = {}) {
    return this.placeOrder(side, type, bar, { price, limit, sl, tp, qty });
  }

  cancelOrder(id) { if (!this.readOnly) { this.orders = this.orders.filter(o => o.id !== id); this.emit(); } }
  cancelOrders() { if (!this.readOnly) { this.orders = this.orders.filter(o => o.done); this.emit(); } }

  /** 设置或清除当前持仓的止损，无持仓时作用于最近的未成交挂单。 */
  setStop(price) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    const target = this._stopTarget();
    if (!target) return { ok: false, reason: tr('trade.reason.noPositionOrOrder') };
    const stop = price == null ? null : Number(price);
    const isPosition = target === this.pos;
    if (!isPosition && stop == null) return { ok: false, reason: tr('trade.reason.pendingNeedsStop') };
    if (stop != null) {
      if (!Number.isFinite(stop) || stop <= 0) return { ok: false, reason: tr('trade.reason.stopPriceInvalid') };
      const entry = target.kind === 'stopLimit' ? target.limit : target.price;
      const reference = isPosition ? this._lastPrice : entry;
      if (!Number.isFinite(reference) || reference <= 0) return { ok: false, reason: tr('trade.reason.stopRefMissing') };
      const isLong = target.side === 'long';
      if (isLong ? stop >= reference : stop <= reference) {
        return { ok: false, reason: tr(isLong ? 'trade.reason.stopBelow' : 'trade.reason.stopAbove', { target: isPosition ? tr('trade.reason.currentPrice') : tr('trade.reason.orderEntry') }) };
      }
    }
    const reason = this.tradeGuard?.({ action: 'stop', sim: this, target, price: stop });
    if (reason) return { ok: false, reason };
    const previous = target.sl;
    target.sl = stop;
    if (isPosition && previous !== stop) {
      if (!Array.isArray(target.stopHistory)) target.stopHistory = [];
      target.stopHistory.push({
        ts: Number.isFinite(this._lastTs) ? this._lastTs : target.openTs,
        price: stop
      });
    }
    this.emit();
    return { ok: true, target };
  }

  setTarget(price) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    const o = this._stopTarget();
    if (!o) return { ok: false, reason: tr('trade.reason.noPositionOrOrder') };
    const take = price == null ? null : Number(price);
    if (take != null) {
      if (!Number.isFinite(take) || take <= 0) return { ok: false, reason: tr('trade.reason.tpInvalid') };
      const isPosition = o === this.pos;
      const reference = isPosition ? this._lastPrice : (o.kind === 'stopLimit' ? o.limit : o.price);
      if (!Number.isFinite(reference) || reference <= 0) return { ok: false, reason: tr('trade.reason.tpRefMissing') };
      const isLong = o.side === 'long';
      if (isLong ? take <= reference : take >= reference) {
        return { ok: false, reason: tr(isLong ? 'trade.reason.tpAbove' : 'trade.reason.tpBelow', { target: isPosition ? tr('trade.reason.currentPrice') : tr('trade.reason.orderEntry') }) };
      }
    }
    o.tp = take;
    this.emit();
    return { ok: true, target: o };
  }

  _stopTarget() {
    if (this.pos) return this.pos;
    let latest = null;
    for (const order of this._activeOrders()) latest = order;
    return latest;
  }

  /** 当前 SL/TP 生效对象（图上画线用）：持仓优先，其次最近挂单 */
  activeTrade() {
    if (this.pos) return { kind: 'position', side: this.pos.side, entry: this.pos.entry, qty: this.pos.qty, sl: this.pos.sl, tp: this.pos.tp, ref: this.pos };
    const o = this._stopTarget();
    if (o) {
      return { kind: 'order', id: o.id, side: o.side, entry: o.price, qty: o.qty, sl: o.sl, tp: o.tp, ref: o };
    }
    return null;
  }

  closePos(price, bar, why = 'manual') {
    if (this.readOnly || !this.pos) return null;
    const p = this.pos;
    if (p.openTs != null && bar?.timestamp != null && bar.timestamp < p.openTs) return null;
    const pnl = this._pnl(price, p);
    this.realized += pnl;
    // 风险（R）保留入场时的止损；旧持仓或无初始止损时保持未知。
    const risk = Number.isFinite(p.initialRisk) && p.initialRisk > 0 ? p.initialRisk : null;
    const rec = {
      side: p.side, entry: p.entry, exit: price, qty: p.qty, pnl: +pnl.toFixed(2),
      openTs: p.openTs, closeTs: bar?.timestamp ?? null, why,
      sl: p.sl ?? null, tp: p.tp ?? null, initialStop: p.initialStop ?? null, risk,
      entryOrder: p.entryOrder ? { ...p.entryOrder } : null,
      stopHistory: Array.isArray(p.stopHistory) ? p.stopHistory.map(e => ({ ts: e.ts, price: e.price })) : [],
      mae: +(p.mae ?? 0).toFixed(4), mfe: +(p.mfe ?? 0).toFixed(4),
      maeMoney: +((p.mae ?? 0) * p.qty * this._pointValue()).toFixed(2), mfeMoney: +((p.mfe ?? 0) * p.qty * this._pointValue()).toFixed(2),
      rMultiple: risk ? +(pnl / risk).toFixed(2) : null,
      maeR: risk ? +(((p.mae ?? 0) * p.qty * this._pointValue()) / risk).toFixed(2) : null,
      mfeR: risk ? +(((p.mfe ?? 0) * p.qty * this._pointValue()) / risk).toFixed(2) : null
    };
    this.trades.push(rec);
    this.pos = null;
    this._lastPrice = price;
    this.emit();
    return rec;
  }

  /** 每根 bar 调用 */
  onBar(bar) {
    if (this.readOnly) return null;
    if (this.pos?.openTs != null && bar.timestamp != null && bar.timestamp < this.pos.openTs) return null;
    if (Number.isFinite(bar.timestamp)) this._lastTs = bar.timestamp;
    this._lastPrice = bar.close;
    let changed = false;
    let intrabarKind = null;
    // 1) 限价撮合（成交时带上挂单里的 SL/TP）
    for (const o of this._activeOrders()) {
      if (o.done) continue;
      if (o.ts != null && bar.timestamp != null && bar.timestamp <= o.ts) continue;
      if (this.pos) continue;            // 已有持仓：挂单继续挂着（标 done 会让这笔单凭空消失）
      const kind = o.kind || 'limit';
      const reference = kind === 'stopLimit' ? o.limit : o.price;
      // 旧存档的无止损挂单可继续编辑，补齐止损前不触发或成交。
      if (entryStopError(o.side, reference, o.sl)) continue;
      const open = bar.open ?? o.price;
      const entryOrder = { kind, price: o.price, ts: o.ts ?? null };
      if (kind === 'stopLimit') entryOrder.limit = o.limit;

      if (kind === 'stop') {
        const hit = o.side === 'long' ? bar.high >= o.price : bar.low <= o.price;
        if (!hit) continue;
        // 跳空穿过触发价：按更差的开盘价成交（真实成交不会比触发价更优）
        const fill = o.side === 'long' ? Math.max(o.price, open) : Math.min(o.price, open);
        if (!this._validFill(o, fill) || !this._allowFill(o, fill)) { changed = true; continue; }
        this._completeOrder(o);
        changed = true;
        if (fill !== open) intrabarKind = 'stop';
        this.pos = { side: o.side, entry: fill, qty: o.qty, sl: o.sl ?? null, tp: o.tp ?? null, initialStop: o.sl,
          initialRisk: this._initialRisk(o.side, fill, o.sl, o.qty), openTs: bar.timestamp, mae: 0, mfe: 0,
          entryOrder, stopHistory: [] };
        if (this.onLimitFill?.(o, bar) === false) return null;
        continue;
      }

      if (kind === 'stopLimit' && !o.triggered) {
        const hit = o.side === 'long' ? bar.high >= o.price : bar.low <= o.price;
        if (!hit) continue;
        o.triggered = true;              // 已触发，变成限价单，从下一根起撮合
        changed = true;
        continue;
      }

      const hit = o.side === 'long' ? bar.low <= reference : bar.high >= reference;
      if (!hit) continue;
      const fill = o.side === 'long' ? Math.min(reference, open) : Math.max(reference, open);
      if (!this._validFill(o, fill) || !this._allowFill(o, fill)) { changed = true; continue; }
      this._completeOrder(o);
      changed = true;
      if (fill !== open) intrabarKind = 'limit';
      this.pos = { side: o.side, entry: fill, qty: o.qty, sl: o.sl ?? null, tp: o.tp ?? null, initialStop: o.sl,
        initialRisk: this._initialRisk(o.side, fill, o.sl, o.qty), openTs: bar.timestamp, mae: 0, mfe: 0,
        entryOrder, stopHistory: [] };
      if (this.onLimitFill?.(o, bar) === false) return null;
    }
    // 同一根 K 线内已成交的挂单不能使用成交前的极值判断保护价/MAE/MFE：
    // 只保留成交后确定可达的价格路径（close 与对应方向的极值）。
    const evalBar = this.pos && intrabarKind ? this._afterFillBar(this.pos, bar, intrabarKind) : bar;
    // 2) 记录持仓期最大不利/有利偏移（MAE/MFE，价格单位）
    if (this.pos) {
      const q = this.pos;
      const fav = q.side === 'long' ? (evalBar.high ?? q.entry) - q.entry : q.entry - (evalBar.low ?? q.entry);
      const adv = q.side === 'long' ? (evalBar.low ?? q.entry) - q.entry : q.entry - (evalBar.high ?? q.entry);
      if (Number.isFinite(fav)) q.mfe = Math.max(q.mfe ?? 0, fav);
      if (Number.isFinite(adv)) q.mae = Math.min(q.mae ?? 0, adv);
    }
    // 3) SL / TP（同一根内先判 SL —— 已定口径：保守处理，宁可按止损算）
    //    无法知道这根内部先走哪边，取对交易者最不利的顺序；tools/test_trade_orders.mjs 有断言。
    if (this.pos) {
      const p = this.pos;
      const protectiveOpen = this._protectiveOpen(p, evalBar);
      if (p.side === 'long') {
        if (p.sl != null && evalBar.low <= p.sl) return this.closePos(Math.min(p.sl, protectiveOpen ?? p.sl), bar, 'SL');
        // 同一根 K 线内刚由挂单成交时不能确认 TP 发生在成交之后（与每日挑战服务端校验一致）。
        if (p.tp != null && !intrabarKind && evalBar.high >= p.tp) return this.closePos(p.tp, bar, 'TP');
      } else {
        if (p.sl != null && evalBar.high >= p.sl) return this.closePos(Math.max(p.sl, protectiveOpen ?? p.sl), bar, 'SL');
        if (p.tp != null && !intrabarKind && evalBar.low <= p.tp) return this.closePos(p.tp, bar, 'TP');
      }
    }
    // 只有状态真的变了才通知 UI（回放每根都 emit 会把图表 overlay 重建成瓶颈）
    if (changed) this.emit();
    return null;
  }

  _validFill(order, fill) {
    if (entryStopError(order.side, fill, order.sl ?? null)) {
      this._completeOrder(order);
      order.cancelled = true;
      order.cancelReason = tr('trade.reason.fillStopMismatch');
      return false;
    }
    if (order.tp != null && !(order.side === 'long' ? order.tp > fill : order.tp < fill)) {
      this._completeOrder(order);
      order.cancelled = true;
      order.cancelReason = tr('trade.reason.fillTpMismatch');
      return false;
    }
    return true;
  }

  _afterFillBar(pos, bar, kind) {
    const entry = pos.entry;
    const close = Number.isFinite(bar.close) ? bar.close : entry;
    if (pos.side === 'long') {
      return kind === 'limit'
        ? { ...bar, high: Math.max(entry, close), low: bar.low }
        : { ...bar, high: bar.high, low: Math.min(entry, close) };
    }
    return kind === 'limit'
      ? { ...bar, high: bar.high, low: Math.min(entry, close) }
      : { ...bar, high: Math.max(entry, close), low: bar.low };
  }

  _allowFill(order, price) {
    const reason = this.tradeGuard?.({ action: 'entry', sim: this, side: order.side, price, qty: order.qty, sl: order.sl });
    if (!reason) return true;
    this._completeOrder(order);
    order.cancelled = true;
    order.cancelReason = reason;
    return false;
  }

}
