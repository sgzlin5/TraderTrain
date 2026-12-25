// Independent exam simulator. The chart symbol decides which contract applies;
// The normal TradeSim remains unchanged, including its ordinary account units.
import { TradeSim } from './trade.js';
import { splitCheckpoint } from './propFirmCheckpoint.js';
import { planPfBar } from './pfRules.js';
import { pfContractFor, pfMaxQty, pfSymbolSupported, pfClosingFloor, pfExamResult, pfRiskMark, pfTradingAllowed, pfTradingDay, pfEasternTime, pfTradingDayFromEastern, pfTradingAllowedFromEastern } from './propFirm.js';
import { t as tr } from './i18n.js';

const money = n => Math.round((n + Number.EPSILON) * 100) / 100;
const validPrice = n => Number.isFinite(n) && n > 0;
const validOptionalPrice = n => n == null || validPrice(n);

const PF_TICK = { ES: 0.25, NQ: 0.25, GC: 0.1, MES: 0.25, MNQ: 0.25, MGC: 0.1 };

export class PropFirmTrade extends TradeSim {
  constructor({ micro = false, symbol = 'GC', startTs, startPrice = null, mode = 'random', endTs = null, onChange } = {}) {
    super();
    if (!Number.isFinite(startTs)) throw new RangeError('An exam start time is required');
    if (!['random', 'range'].includes(mode) || (mode === 'range' && (!Number.isFinite(endTs) || endTs <= startTs))) throw new RangeError('Invalid exam interval');
    const sym = String(symbol || '').toUpperCase();
    if (!pfSymbolSupported(sym)) throw new RangeError(`Unsupported exam symbol: ${symbol}`);
    this.onChange = onChange || null;
    this.micro = !!micro;
    this.symbol = sym;
    this.contract = pfContractFor(sym, this.micro);
    this.equity = 50000;
    this.qtyMode = 'contracts';
    this.qty = 1;
    this.exam = {
      version: 1, riskPolicy: 'stop-first-v2', status: 'active', symbol: sym, startTs, cursor: startTs, mode, endTs: mode === 'range' ? endTs : null, floor: 48000,
      day: pfTradingDay(startTs), dayStartBalance: 50000, daily: {}, settled: false,
      lastBar: Number.isFinite(startPrice) ? { timestamp: startTs, close: startPrice } : null,
      reason: null, finishedAt: null
    };
    this._batch = 0;
  }

  // The transactional preview simulator has no UI listener. It still saves
  // every minute through accountSnapshot(), without constructing discarded UI snapshots.
  emit() { if (!this._batch && this.onChange) super.emit(); }
  setEquity() { return { ok: false, reason: tr('pfTrade.err.equityLocked') }; }
  resetAccount() {
    if (this.suspended || this.exam?.status !== 'active') return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    return { ok: false, reason: tr('pfTrade.err.resetDisabled') };
  }
  markPrice(price) {
    if (this.suspended || this.exam?.status !== 'active') return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    super.markPrice(price);
    return { ok: true };
  }
  setQty(q) { return this.setQtyMode('contracts', q); }
  setQtyMode(mode, value) {
    if (this.suspended || this.exam?.status !== 'active') return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    if (mode !== 'contracts') return { ok: false, reason: tr('pfTrade.err.qtyUnitContracts') };
    const q = Number(value);
    if (!Number.isInteger(q) || q < 1 || q > pfMaxQty(this.micro)) return { ok: false, reason: tr('pfTrade.err.qtyLimit') };
    this.qty = q; this.emit(); return { ok: true };
  }
  sizeFor() { return this.qty; }
  /**
   * 换考核品种（同一个考试号）。只有空仓、无未成交挂单时才允许，
   * 余额/已实现/日终账本原样延续，只有点数价值与手续费换成本品种的。
   */
  setSymbol(symbol, bar = null) {
    if (this.suspended || this.exam?.status !== 'active') return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    if (this.pos) return { ok: false, reason: tr('pfTrade.err.switchWithPosition') };
    if (this.pendingOrders().length) return { ok: false, reason: tr('pfTrade.err.switchWithOrders') };
    const sym = String(symbol || '').toUpperCase();
    if (!pfSymbolSupported(sym)) return { ok: false, reason: tr('pfTrade.err.unsupportedSymbol', { symbol }) };
    if (bar && (bar.timestamp !== this.exam.cursor || !validPrice(bar.close))) return { ok: false, reason: tr('pfTrade.err.newSymbolNoCursorBar') };
    if (sym !== this.symbol && !bar) return { ok: false, reason: tr('pfTrade.err.newSymbolNoCursorBar') };
    if (bar) {
      this._lastPrice = bar.close;
      this.exam.lastBar = { timestamp: bar.timestamp, close: bar.close };
    }
    if (sym === this.symbol) {
      if (bar) this.emit();
      return { ok: true, unchanged: true, symbol: sym, contract: this.contract };
    }
    const from = this.symbol;
    this.symbol = sym;
    this.contract = pfContractFor(sym, this.micro);
    this.exam.symbol = sym;
    (this.exam.switches ||= []).push({ ts: this.exam.cursor, from, to: sym });
    this.emit();
    return { ok: true, from, to: sym, contract: this.contract };
  }
  setStop(price) {
    if (this.exam.status !== 'active' || this.suspended) return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    return validOptionalPrice(price) ? super.setStop(price) : { ok: false, reason: tr('pfTrade.err.invalidStop') };
  }
  setTarget(price) {
    if (this.exam.status !== 'active' || this.suspended) return { ok: false, reason: tr('pfTrade.err.endedOrSuspended') };
    return validOptionalPrice(price) ? super.setTarget(price) : { ok: false, reason: tr('pfTrade.err.invalidTp') };
  }
  cancelOrder(id) { if (this.exam.status === 'active' && !this.suspended) super.cancelOrder(id); }
  cancelOrders() { if (this.exam.status === 'active' && !this.suspended) super.cancelOrders(); }
  _pointValue() { return this.contract.pointValue; }
  _protectiveOpen(pos, bar) {
    return this.exam.riskPolicy === 'stop-first-v2' ? super._protectiveOpen(pos, bar) : bar.open;
  }
  _pnl(price, pos = this.pos) { return super._pnl(price, pos) * this.contract.pointValue; }

  snapshot() {
    return { ...super.snapshot(), exam: structuredClone(this.exam), micro: this.micro, symbol: this.symbol,
      target: this.result().target };
  }
  accountSnapshot() {
    return { ...super.accountSnapshot(), exam: structuredClone(this.exam), micro: this.micro };
  }
  checkpointSnapshot() {
    return { ...this._accountState(), orders: this.pendingOrders().map(o => ({ ...o })), trades: [],
      exam: structuredClone(this.exam), micro: this.micro };
  }
  _restoreExamState(saved) {
    if (!saved?.exam || saved.exam.version !== 1) throw new Error('Invalid exam account');
    this.micro = !!saved.micro;
    const sym = String(saved.exam.symbol || 'XAUUSD').toUpperCase();
    this.symbol = sym;
    this.contract = pfContractFor(sym, this.micro);
    this.exam = structuredClone(saved.exam);
    this.exam.symbol = sym;
  }
  restoreAccount(saved) {
    this._batch++;
    try {
      this._restoreExamState(saved);
      super.restoreAccount(saved);
    } finally { this._batch--; }
    this.emit();
  }
  /** Apply only the state and events from a successfully persisted minute. */
  applyCheckpoint(checkpoint) {
    const before = this.pendingOrders();
    splitCheckpoint(before, checkpoint);
    const { account, orderIndices } = checkpoint;
    const updates = new Map(orderIndices.map((index, i) => [index, account.orders[i]]));
    const removed = new Set();
    this._batch++;
    try {
      for (let i = 0; i < before.length; i++) {
        const update = updates.get(i), order = before[i];
        if (!update) { removed.add(order); continue; }
        Object.assign(order, update);
        if (order.done) this._completeOrder(order);
      }
      if (removed.size) this.orders = this.orders.filter(order => !removed.has(order));
      this.trades.push(...structuredClone(account.trades));
      this._restoreExamState(account);
      this._restoreAccountState(account);
    } finally { this._batch--; }
    this.emit();
  }
  result() {
    return pfExamResult(this.exam, this.equity + this.realized);
  }
  _canTrade(bar) {
    if (this.suspended) return tr('pfTrade.err.suspendedReload');
    if (this.exam.status !== 'active') return tr('pfTrade.err.examEnded');
    if (!bar || !Number.isFinite(bar.timestamp) || bar.timestamp !== this.exam.cursor) return tr('pfTrade.err.cursorMismatch');
    if (!pfTradingAllowed(bar.timestamp)) return tr('pfTrade.err.marketClosed');
    return null;
  }
  openMarket(side, price, bar, options = {}) {
    const reason = this._canTrade(bar);
    if (reason) return { ok: false, reason };
    if (!['long', 'short'].includes(side) || !validPrice(price) ||
        !validOptionalPrice(options?.sl) || !validOptionalPrice(options?.tp)) return { ok: false, reason: tr('pfTrade.err.sidePriceInvalid') };
    const qty = options.qty == null ? this.qty : Number(options.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > pfMaxQty(this.micro)) return { ok: false, reason: tr('pfTrade.err.qtyLimit') };
    this._batch++;
    let result;
    try {
      result = super.openMarket(side, price, bar, { ...options, qty });
      if (result.ok) this.realized = money(this.realized - result.pos.qty * this.contract.fee);
      this._evaluate(bar.timestamp);
    } finally { this._batch--; }
    this.emit(); return result;
  }
  placeOrder(side, type = 'limit', bar, options = {}) {
    const reason = this._canTrade(bar);
    if (reason) return { ok: false, reason };
    if (!['long', 'short'].includes(side) || !['limit', 'stop', 'stopLimit'].includes(type) || !validPrice(options.price) ||
        !validOptionalPrice(options.sl) || !validOptionalPrice(options.tp)) return { ok: false, reason: tr('pfTrade.err.sidePriceInvalid') };
    const qty = options.qty == null ? this.qty : Number(options.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > pfMaxQty(this.micro)) return { ok: false, reason: tr('pfTrade.err.qtyLimit') };
    return super.placeOrder(side, type, bar, { ...options, qty });
  }
  onLimitFill(order, bar) {
    this.realized = money(this.realized - order.qty * this.contract.fee);
    this._evaluateBarRisk(bar, { newEntry: true });
    return this.exam.status === 'active';
  }
  closePos(price, bar, why = 'manual') {
    if (!this.pos || this.exam.status !== 'active' || !validPrice(price)) return null;
    if (why === 'manual' && this._canTrade(bar)) return null;
    const fee = this.pos.qty * this.contract.fee;
    this._batch++;
    let record;
    try {
      record = super.closePos(price, bar, why);
      if (record) {
        this.realized = money(this.realized - fee);
        // Include both fees in the trade's net P&L; entry was already charged.
        record.pnl = money(record.pnl - 2 * fee);
        record.fees = money(2 * fee);
        record.rMultiple = record.risk ? +(record.pnl / record.risk).toFixed(2) : null;
      }
      this._evaluate(bar?.timestamp ?? this.exam.cursor);
    } finally { this._batch--; }
    this.emit(); return record;
  }
  _evaluate(timestamp, mark = this._lastPrice) {
    if (this.exam.status !== 'active') return;
    const floating = this.pos && Number.isFinite(mark) ? this._pnl(mark) : 0;
    if (money(this.equity + this.realized + floating) <= this.exam.floor) {
      if (this.pos && Number.isFinite(mark)) {
        const fee = this.pos.qty * this.contract.fee;
        const record = super.closePos(mark, { timestamp }, '回撤强平');
        this.realized = money(this.realized - fee);
        record.pnl = money(record.pnl - 2 * fee);
        record.fees = money(2 * fee);
        record.rMultiple = record.risk ? +(record.pnl / record.risk).toFixed(2) : null;
      }
      this.exam.status = 'failed'; this.exam.reason = 'drawdown'; this.exam.finishedAt = timestamp;
      this.dropPendingOrders();
      return;
    }
    // Profit is assessed on settled balance, not an unrealized intrabar high.
    if (!this.pos && this.result().status === 'passed') {
      this.exam.status = 'passed'; this.exam.reason = 'target'; this.exam.finishedAt = timestamp;
      this.dropPendingOrders();
    }
  }

  /** Opening gaps take priority; otherwise a protective stop before the
   *  drawdown floor closes the position before the later adverse extreme. */
  _evaluateBarRisk(bar, { newEntry = false } = {}) {
    const pos = this.pos;
    if (!pos) return;
    // Older persisted exams keep their original adverse-extreme-first rule.
    if (this.exam.riskPolicy !== 'stop-first-v2') {
      this._evaluate(bar.timestamp, pos.side === 'long' ? bar.low : bar.high);
      return;
    }
    if (!newEntry && ['open', 'high', 'low', 'close'].every(key => Number.isFinite(bar[key]))) {
      const plan = planPfBar({
        positions: [{ id: 'position', side: pos.side, qty: pos.qty, entryPrice: pos.entry }],
        orders: [{ id: 'bracket', category: 'exit', qty: pos.qty, stop: pos.sl, limit: pos.tp }],
        candle: bar, baseEquity: this.equity + this.realized, pointValue: this._pointValue(),
        feePerContract: this.contract.fee, floor: this.exam.floor, mintick: PF_TICK[this.symbol] ?? 0.01
      });
      const liquidation = plan.events.find(event => event.reason === 'drawdown');
      if (liquidation) this._evaluate(bar.timestamp, liquidation.price);
      return;
    }
    const initialMark = newEntry ? pos.entry : bar.open;
    const adverse = pos.side === 'long' ? bar.low : bar.high;
    // A stop-entry's adverse extreme may have occurred before execution.
    const afterEntry = newEntry && pos.entryOrder?.kind === 'stop' && initialMark !== bar.open
      ? (pos.side === 'long' ? Math.min(pos.entry, bar.close) : Math.max(pos.entry, bar.close)) : adverse;
    const mark = pfRiskMark({ opening: initialMark, adverse: afterEntry, stop: pos.sl, side: pos.side,
      floor: this.exam.floor, equityAt: p => this.equity + this.realized + this._pnl(p, pos) });
    if (mark != null) this._evaluate(bar.timestamp, mark);
  }
  _settle(timestamp, price) {
    if (this.pos) this.closePos(price, { timestamp }, '强平');
    this.dropPendingOrders();
    const balance = money(this.equity + this.realized);
    this.exam.daily[this.exam.day] = money(balance - this.exam.dayStartBalance);
    this.exam.dayStartBalance = balance;
    this.exam.settled = true;
    if (this.exam.status === 'active') this.exam.floor = pfClosingFloor(this.exam.floor, balance);
  }
  expireAtEnd() {
    if (this.suspended || this.exam.status !== 'active' || this.exam.mode !== 'range') return false;
    const price = this.exam.lastBar?.close ?? this._lastPrice;
    if (this.pos && !validPrice(price)) {
      this.suspended = true; this.suspendReason = tr('pfTrade.err.noFinalPrice');
      return false;
    }
    this._batch++;
    try {
      if (this.pos) this.closePos(price, { timestamp: this.exam.endTs }, '区间结束');
      this.dropPendingOrders();
      if (this.exam.status === 'active') {
        this.exam.status = 'failed'; this.exam.reason = 'range_expired'; this.exam.finishedAt = this.exam.endTs;
      }
    } finally { this._batch--; this.emit(); }
    return true;
  }
  onBar(bar) {
    if (this.suspended || this.exam.status !== 'active') return null;
    if (!bar || !Number.isFinite(bar.timestamp) || bar.timestamp <= this.exam.cursor) return null;
    const last = this.exam.lastBar;
    const et = pfEasternTime(bar.timestamp);
    const nextDay = pfTradingDayFromEastern(et);
    const tradingAllowed = pfTradingAllowedFromEastern(et);
    this._batch++;
    try {
      if (this.exam.mode === 'range' && bar.timestamp >= this.exam.endTs) {
        // The boundary is exclusive: use only the last observed price and do
        // not execute orders against the first bar beyond the selected range.
        this.expireAtEnd();
        return null;
      }
      // If the cutoff bar is absent, use the last observed close. Never use an
      // unseen future price to close the previous trading day.
      const cutoff = !tradingAllowed;
      if (!this.exam.settled && (cutoff || nextDay !== this.exam.day) && last) {
        const atCutoff = cutoff && et.minutes === 16 * 60 + 45;
        const price = atCutoff ? bar.open : last.close;
        const settleTs = atCutoff ? bar.timestamp : last.timestamp;
        this._settle(settleTs, price);
      }
      if (nextDay !== this.exam.day) { this.exam.day = nextDay; this.exam.settled = false; }
      this.exam.cursor = bar.timestamp;
      this.exam.lastBar = { timestamp: bar.timestamp, close: bar.close };
      if (this.exam.status !== 'active') return null;
      if (!tradingAllowed) { this._lastPrice = bar.close; return null; }
      if (this.pos) this._evaluateBarRisk(bar);
      if (this.exam.status !== 'active') return null;
      const before = this.pos;
      const result = super.onBar(bar);
      if (!before && this.pos) this._evaluateBarRisk(bar, { newEntry: true });
      this._evaluate(bar.timestamp);
      return result;
    } finally { this._batch--; this.emit(); }
  }
}
