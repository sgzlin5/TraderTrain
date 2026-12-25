import { t as tr } from './i18n.js';
import { ARCHIVED_TRADE_REASON, TradeSim } from './trade.js';
import { PF_START_EQUITY, pfContractFor, pfMaxQty, pfSymbolSupported } from './propFirm.js';

const money = n => Math.round((n + Number.EPSILON) * 100) / 100;

// CR FLEX 50K 普通/挑战账户：期货合约规格 + 资金固定 $50,000 + 手数上限（标准 4 / Micro 40）+ 双边手续费。
export class FuturesTrade extends TradeSim {
  constructor({ symbol, micro = false, fee = 0, equity = PF_START_EQUITY, onChange } = {}) {
    super({ onChange });
    if (!pfSymbolSupported(symbol) || !Number.isFinite(fee) || fee < 0 || !Number.isFinite(equity) || equity <= 0) throw new RangeError(tr('futures.err.invalidAccount'));
    this.symbol = symbol; this.micro = !!micro; this.fee = fee; this.futures = true;
    this.contract = pfContractFor(symbol, this.micro);
    this.equity = equity; this.qtyMode = 'contracts'; this.qty = 1; this._batch = 0;
  }
  emit() { if (!this._batch) super.emit(); }
  setEquity() { return { ok: false, reason: tr('futures.err.fixedEquity') }; }
  setQty(q) { return this.setQtyMode('contracts', q); }
  setQtyMode(mode, q) {
    if (this.readOnly) return { ok: false, reason: ARCHIVED_TRADE_REASON() };
    if (mode !== 'contracts' || !Number.isSafeInteger(Number(q)) || Number(q) < 1) return { ok: false, reason: tr('futures.err.qtyInteger') };
    if (Number(q) > pfMaxQty(this.micro)) return { ok: false, reason: tr('futures.err.qtyLimit', { max: pfMaxQty(this.micro) }) };
    this.qty = Number(q); this.emit(); return { ok: true };
  }
  sizeFor() { return this.qty; }
  _pointValue() { return this.contract.pointValue; }
  _pnl(price, pos = this.pos) { return super._pnl(price, pos) * this.contract.pointValue; }
  snapshot() { return { ...super.snapshot(), futures: true, micro: this.micro, symbol: this.symbol, fee: this.fee }; }
  accountSnapshot() { return { ...super.accountSnapshot(), kind: 'futures', symbol: this.symbol, micro: this.micro, fee: this.fee }; }
  restoreAccount(saved) {
    if (saved?.kind !== 'futures' || !Number.isFinite(saved.fee) || saved.fee < 0) throw new Error(tr('futures.err.invalidRestore'));
    this.symbol = saved.symbol; this.micro = !!saved.micro; this.fee = saved.fee; this.contract = pfContractFor(this.symbol, this.micro);
    super.restoreAccount(saved);
  }
  openMarket(side, price, bar, options = {}) {
    const qty = options.qty == null ? this.qty : Number(options.qty);
    if (!Number.isSafeInteger(qty) || qty < 1) return { ok: false, reason: tr('futures.err.qtyInteger') };
    if (qty > pfMaxQty(this.micro)) return { ok: false, reason: tr('futures.err.qtyLimit', { max: pfMaxQty(this.micro) }) };
    this._batch++;
    let result;
    try {
      result = super.openMarket(side, price, bar, { ...options, qty });
      if (result.ok) this.realized = money(this.realized - result.pos.qty * this.fee);
    }
    finally { this._batch--; }
    if (result?.ok) this.emit();
    return result;
  }
  placeOrder(side, type, bar, options = {}) {
    const qty = options.qty == null ? this.qty : Number(options.qty);
    if (!Number.isSafeInteger(qty) || qty < 1) return { ok: false, reason: tr('futures.err.qtyInteger') };
    if (qty > pfMaxQty(this.micro)) return { ok: false, reason: tr('futures.err.qtyLimit', { max: pfMaxQty(this.micro) }) };
    return super.placeOrder(side, type, bar, { ...options, qty });
  }
  onLimitFill(order) { this.realized = money(this.realized - order.qty * this.fee); }
  closePos(price, bar, why = 'manual') {
    if (!this.pos) return null;
    const fee = this.pos.qty * this.fee;
    this._batch++;
    let rec;
    try {
      rec = super.closePos(price, bar, why);
      if (rec) {
        this.realized = money(this.realized - fee);
        rec.pnl = money(rec.pnl - 2 * fee); rec.fees = money(2 * fee);
        rec.rMultiple = rec.risk ? +(rec.pnl / rec.risk).toFixed(2) : null;
      }
    } finally { this._batch--; }
    if (rec) this.emit();
    return rec;
  }
}
