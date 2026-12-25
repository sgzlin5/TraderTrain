import test from 'node:test';
import assert from 'node:assert/strict';
import { FuturesTrade } from '../app/src/futuresTrade.js';
import { journalReportSpec, journalReconcile } from '../app/src/report.js';
import { PineTS } from '../app/vendor/pinets.min.browser.es.js';
import { runInThread, toPineBars } from '../app/src/pineCore.js';
import { analyze } from '../app/src/backtest.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const bar = (ts, price) => ({ timestamp: ts, open: price, high: price + 1, low: price - 1, close: price, volume: 0 });

test('Pine futures strategy uses the requested period, contract size and entry commission', async () => {
  const spanMs = 5 * 60_000;
  const friday = Date.parse('2026-01-09T20:55:00Z');
  const monday = Date.parse('2026-01-12T14:30:00Z');
  const bars = [bar(friday, 100), bar(monday, 100), bar(monday + spanMs, 102)];
  const pineBars = toPineBars(bars, spanMs);
  assert.equal(pineBars[0].closeTime, friday + spanMs);
  const src = `//@version=5
strategy("Test fees", initial_capital=10000, process_orders_on_close=true, commission_type=strategy.commission.cash_per_contract, commission_value=2)
if bar_index == 1
    strategy.entry(timeframe.period + syminfo.type, strategy.long, qty=1)`;
  const { strategy } = await runInThread(PineTS, src, pineBars, null, 'ES', spanMs);
  const report = analyze({ bars, strategy, spanMs, src });
  assert.equal(strategy.open[0].entry_id, '5futures');
  assert.equal(strategy.pointValue, 50);
  assert.deepEqual(report.equityByBar, [10000, 9998, 10098]);
  assert.equal(report.equity, 10098);
  assert.equal(report.fees, 2);
});

test('standard and micro backtests apply point values and both fees', () => {
  for (const [micro, point] of [[false, 50], [true, 5]]) {
    const t = new FuturesTrade({ symbol: 'ES', micro, fee: 1.75, equity: 25000 });
    t.setQty(2);
    assert.match(t.openMarket('long', 100, bar(1, 100)).reason, /必须填写止损/);
    assert.equal(t.realized, 0);
    assert.equal(t.openMarket('long', 100, bar(1, 100), { sl: 90 }).ok, true);
    assert.equal(t.realized, -3.5);
    const trade = t.closePos(102, bar(2, 102));
    assert.equal(trade.pnl, 4 * point - 7);
    assert.equal(trade.fees, 7);
    assert.equal(t.balance, 25000 + 4 * point - 7);
  }
});

test('CR FLEX 50K futures account fixes equity and caps lots', () => {
  const s = new FuturesTrade({ symbol: 'ES', fee: 1.75 });
  assert.equal(s.equity, 50000);
  assert.equal(s.qtyMode, 'contracts');
  assert.equal(s.setEquity(120000).ok, false);
  assert.equal(s.setQty(4).ok, true);
  assert.equal(s.setQty(5).ok, false);
  assert.match(s.placeOrder('long', 'limit', bar(1, 100), { price: 100, sl: 90, qty: 5 }).reason, /上限/);
  const m = new FuturesTrade({ symbol: 'ES', micro: true, fee: 0.61 });
  assert.equal(m.setQty(40).ok, true);
  assert.equal(m.setQty(41).ok, false);
});

test('limit entry fee and stop exit survive account restore', () => {
  const t = new FuturesTrade({ symbol: 'GC', micro: true, fee: 0.96 });
  t.placeOrder('long', 'limit', bar(1, 100), { price: 100, sl: 99 });
  t.onBar({ timestamp: 2, open: 100, high: 101, low: 99, close: 100 });
  assert.equal(t.trades.length, 1);
  assert.equal(t.trades[0].pnl, -11.92);
  assert.equal(t.realized, -11.92);
  const restored = new FuturesTrade({ symbol: 'ES', fee: 0 });
  restored.restoreAccount(t.accountSnapshot());
  assert.equal(restored.symbol, 'GC');
  assert.equal(restored.micro, true);
  assert.equal(restored.contract.pointValue, 10);
  assert.equal(restored.realized, -11.92);
  assert.equal(restored.setQty(1.5).ok, false);
});

test('journal reconciliation uses the session point value and custom fee', () => {
  const t = new FuturesTrade({ symbol: 'ES', micro: true, fee: 0.5 });
  t.setQty(2);
  t.openMarket('long', 100, bar(60000, 100), { sl: 90 });
  t.closePos(102, bar(120000, 102));
  const spec = journalReportSpec(t, { symbol: 'ES' });
  assert.equal(spec.pointValue, 5);
  assert.equal(spec.feePerSide, 0.5);
  assert.equal(journalReconcile(t.trades, spec).ok, true);
});
