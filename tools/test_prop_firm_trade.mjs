import test from 'node:test';
import assert from 'node:assert/strict';
import { PropFirmTrade } from '../app/src/propFirmTrade.js';
import { TradeSim } from '../app/src/trade.js';
import { initSessionUi, activateAccount } from '../app/src/sessionUi.js';
import { MultiReplay } from '../app/src/workspace.js';
import { ReplayV } from '../app/src/replayV.js';
import { pfDailyProfits, pfResult, pfEasternTime, pfTradingDay, pfTradingAllowed } from '../app/src/propFirm.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const ts = s => Date.parse(s);
const bar = (s, open = 2000, high = open, low = open, close = open) =>
  ({ timestamp: ts(s), open, high, low, close });

test('exam ledger evaluation matches the full daily profit calculation and snapshots stay detached', () => {
  const sim = new PropFirmTrade({ symbol: 'ES', startTs: ts('2024-03-11T15:00:00Z') });
  sim.exam.daily = { '2024-03-08': 1400.01, '2024-03-11': -250.12 };
  sim.exam.dayStartBalance = 51300.01;
  for (const realized of [-2000, 0, 1500, 3000, 4000]) {
    sim.realized = realized;
    const balance = sim.equity + realized;
    assert.deepEqual(sim.result(), pfResult({ balance, floor: sim.exam.floor,
      dailyProfits: Object.values(pfDailyProfits(sim.exam, balance)) }));
  }
  const snapshot = sim.snapshot();
  sim.exam.daily['2024-03-08'] = 9;
  assert.equal(snapshot.exam.daily['2024-03-08'], 1400.01);
});

test('ET trading day and cutoff follow both sides of the daylight saving transition', () => {
  for (const [timestamp, day, minutes, allowed, tradingDay] of [
    ['2024-03-08T21:45:00Z', '2024-03-08', 1005, false, '2024-03-08'],
    ['2024-03-11T20:45:00Z', '2024-03-11', 1005, false, '2024-03-11'],
    ['2024-03-11T22:00:00Z', '2024-03-11', 1080, true, '2024-03-12'],
    ['2024-11-04T23:00:00Z', '2024-11-04', 1080, true, '2024-11-05']
  ]) {
    assert.deepEqual(pfEasternTime(ts(timestamp)), { day, minutes });
    assert.equal(pfTradingDay(ts(timestamp)), tradingDay);
    assert.equal(pfTradingAllowed(ts(timestamp)), allowed);
  }
});

test('cached ET conversion matches ICU through historical and modern DST and cache eviction', () => {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const check = timestamp => {
    const parts = Object.fromEntries(clock.formatToParts(timestamp).map(p => [p.type, p.value]));
    const expected = { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
    assert.deepEqual(pfEasternTime(timestamp), expected, new Date(timestamp).toISOString());
    assert.equal(pfTradingAllowed(timestamp), expected.minutes < 1005 || expected.minutes >= 1080);
  };
  for (const date of ['1883-11-18', '1969-12-31', '1974-01-06', '1975-02-23', '2006-04-02', '2006-10-29',
    '2007-03-11', '2007-11-04', '2024-03-10', '2024-11-03', '2100-03-14', '2101-01-01']) {
    const start = Date.parse(`${date}T00:00:00Z`);
    for (let minute = 0; minute < 1440; minute++) check(start + minute * 60000 + 59999);
  }
  const start = Date.UTC(2005, 0, 1);
  for (let day = 0; day < 800; day++) check(start + day * 86400000 + 3 * 3600000);
  check(start);
  const result = pfEasternTime(start); result.day = 'modified';
  check(start);
  assert.throws(() => pfEasternTime(NaN), RangeError);
  assert.throws(() => pfEasternTime(9e15), RangeError);
});

test('exam contracts and both sides of GC fees are applied to settled P&L', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  assert.equal(sim.setQtyMode('contracts', 5).ok, false);
  assert.equal(sim.setEquity(100000).ok, false);
  assert.equal(sim.openMarket('long', 2000, start, { sl: 1900 }).ok, true);
  assert.equal(sim.realized, -2.3);
  const next = bar('2026-01-05T15:01:00Z', 2010);
  sim.onBar(next);
  const trade = sim.closePos(2010, next);
  assert.equal(trade.pnl, 995.4);
  assert.equal(sim.realized, 995.4);
});

test('invalid order and stop prices cannot corrupt an exam account', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  assert.equal(sim.openMarket('long', NaN, start).ok, false);
  assert.equal(sim.openMarket('other', 2000, start).ok, false);
  assert.equal(sim.placeLimit('long', -1, start).ok, false);
  assert.equal(sim.openMarket('long', 2000, start, { sl: Infinity }).ok, false);
  assert.match(sim.openMarket('long', 2000, start).reason, /必须填写止损/);
  assert.match(sim.placeLimit('long', 1999, start).reason, /必须填写止损/);
  assert.equal(sim.realized, 0);
  assert.equal(sim.openMarket('long', 2000, start, { sl: 1900 }).ok, true);
  assert.equal(sim.setStop(NaN).ok, false);
  assert.equal(sim.setTarget(-5).ok, false);
  assert.equal(sim.pos.sl, 1900);
  assert.equal(sim.closePos(Infinity, start), null);
  assert.ok(Number.isFinite(sim.balance));
});

test('all exam order types enforce the same account, session and quantity limits', () => {
  const start = bar('2026-01-05T15:00:00Z');
  for (const type of ['limit', 'stop', 'stopLimit']) {
    const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
    const opts = { price: 2000, limit: 2000, sl: 1900 };
    assert.equal(sim.placeOrder('long', type, start, { ...opts, qty: 5 }).ok, false);
    assert.equal(sim.placeOrder('long', type, start, { ...opts, qty: 1.5 }).ok, false);
    assert.equal(sim.placeOrder('long', type, bar('2026-01-05T15:01:00Z'), opts).ok, false);
    sim.suspended = true;
    assert.equal(sim.placeOrder('long', type, start, opts).ok, false);
    sim.suspended = false;
    sim.exam.status = 'failed';
    assert.equal(sim.placeOrder('long', type, start, opts).ok, false);
    assert.equal(sim.orders.length, 0);
    const closed = bar('2026-01-05T21:45:00Z');
    const afterHours = new PropFirmTrade({ startTs: closed.timestamp, startPrice: closed.close });
    assert.equal(afterHours.placeOrder('long', type, closed, opts).ok, false);
    assert.equal(afterHours.orders.length, 0);
    const allowed = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
    assert.equal(allowed.placeOrder('long', type, start, opts).kind, type);
  }
});

test('initial risk remains fixed after moving a stop and includes contract value and fees', () => {
  const start = bar('2026-01-05T15:00:00Z', 2000);
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  assert.equal(sim.openMarket('long', 2000, start, { sl: 1990 }).ok, true);
  assert.equal(sim.setStop(1999).ok, true);
  const next = bar('2026-01-05T15:01:00Z', 2010);
  sim.onBar(next);
  assert.equal(sim.setStop(2005).ok, true);
  const trade = sim.closePos(2010, next);
  assert.equal(trade.risk, 1000);
  assert.equal(trade.pnl, 995.4);
  assert.equal(trade.rMultiple, 1);
});

test('a protective stop before the floor is settled before a later adverse extreme', () => {
  const start = bar('2026-01-05T15:00:00Z', 100);
  for (const [side, stop, high, low] of [['long', 99, 101, 94], ['short', 101, 106, 99]]) {
    const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: 100 });
    sim.setQty(4);
    assert.equal(sim.openMarket(side, 100, start, { sl: stop }).ok, true);
    sim.onBar(bar('2026-01-05T15:01:00Z', 100, high, low, 100));
    assert.equal(sim.exam.status, 'active');
    assert.equal(sim.trades[0].why, 'SL');
    assert.equal(sim.trades[0].exit, stop);
  }
});

test('an opening gap through the floor fails before a stop can fill at its trigger', () => {
  const start = bar('2026-01-05T15:00:00Z', 100);
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: 100 });
  sim.setQty(4);
  sim.openMarket('long', 100, start, { sl: 99 });
  sim.onBar(bar('2026-01-05T15:01:00Z', 94, 95, 93, 94));
  assert.equal(sim.exam.status, 'failed');
  assert.equal(sim.trades[0].exit, 94);
});

test('an intrabar stop entry ignores pre-entry extremes and stops on a later bar', () => {
  const start = bar('2026-01-05T15:00:00Z', 100);
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: 100 });
  sim.setQty(4);
  assert.ok(sim.placeOrder('long', 'stop', start, { price: 110, sl: 109 }).id);
  sim.onBar(bar('2026-01-05T15:01:00Z', 100, 112, 99, 110));
  assert.equal(sim.exam.status, 'active');
  assert.equal(sim.trades.length, 0, 'pre-entry low must not trigger the stop');
  assert.equal(sim.pos?.entry, 110);
  assert.equal(sim.pos?.stopHistory !== undefined, true);
  sim.onBar(bar('2026-01-05T15:02:00Z', 110, 111, 108, 109));
  assert.equal(sim.trades.length, 1);
  assert.equal(sim.trades[0].entry, 110);
  assert.equal(sim.trades[0].exit, 109);
  assert.equal(sim.trades[0].why, 'SL');
});

test('an older restored exam keeps its original adverse-extreme-first rule', () => {
  const start = bar('2026-01-05T15:00:00Z', 100);
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: 100 });
  sim.setQty(4);
  sim.openMarket('long', 100, start, { sl: 99 });
  const old = sim.accountSnapshot();
  delete old.exam.riskPolicy;
  const restored = new PropFirmTrade({ startTs: start.timestamp });
  restored.restoreAccount(old);
  restored.onBar(bar('2026-01-05T15:01:00Z', 100, 101, 94, 100));
  assert.equal(restored.exam.status, 'failed');
  assert.equal(restored.trades[0].why, '回撤强平');
});

test('a legacy position without initial risk does not invent risk from its current stop', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new TradeSim();
  sim.setQty(1);
  sim.openMarket('long', 2000, start, { sl: 1900 });
  const old = sim.accountSnapshot();
  delete old.pos.initialRisk;
  old.pos.sl = null;
  sim.restoreAccount(old);
  sim.setStop(1990);
  const trade = sim.closePos(2010, start);
  assert.equal(trade.risk, null);
  assert.equal(trade.rMultiple, null);
});

test('intrabar limit fill defers TP until a later bar and charges both sides once', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close, micro: true });
  sim.placeLimit('long', 1999, start, { sl: 1900, tp: 2001 });
  sim.onBar(bar('2026-01-05T15:01:00Z', 2000, 2002, 1998, 2001));
  assert.equal(sim.trades.length, 0, 'intrabar entry cannot claim same-bar TP');
  assert.equal(sim.pos?.entry, 1999);
  sim.onBar(bar('2026-01-05T15:02:00Z', 2000, 2002, 1999, 2001));
  assert.equal(sim.trades.length, 1);
  assert.equal(sim.trades[0].pnl, 18.08);
  assert.equal(sim.realized, 18.08);
});

test('daily cutoff force closes once and updates the floor after fees', () => {
  const start = bar('2026-01-05T21:44:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  sim.openMarket('long', 2000, start, { sl: 1900 });
  sim.onBar(bar('2026-01-05T21:45:00Z', 2010));
  assert.equal(sim.pos, null);
  assert.equal(sim.trades[0].why, '强平');
  assert.equal(sim.exam.floor, 48995.4);
  sim.onBar(bar('2026-01-05T21:46:00Z', 2010));
  assert.equal(sim.exam.daily['2026-01-05'], 995.4);
  assert.equal(sim.openMarket('long', 2010, bar('2026-01-05T21:46:00Z')).ok, false);
});

test('missing cutoff uses last observed close and attributes P&L to the prior trading day', () => {
  const start = bar('2026-01-05T21:44:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  sim.openMarket('long', 2000, start, { sl: 1900 });
  sim.onBar(bar('2026-01-05T23:01:00Z', 2050));
  assert.equal(sim.trades[0].exit, 2000);
  assert.equal(sim.exam.daily['2026-01-05'], -4.6);
  assert.equal(sim.exam.day, '2026-01-06');
});

test('one large profitable day raises the required target and does not pass at 3000', () => {
  const start = bar('2026-07-06T14:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  sim.setQtyMode('contracts', 4);
  sim.openMarket('long', 2000, start, { sl: 1900 });
  const end = bar('2026-07-06T14:01:00Z', 2008);
  sim.onBar(end);
  sim.closePos(2008, end);
  assert.equal(sim.exam.status, 'active');
  assert.equal(sim.result().target, 7954);
});

test('three balanced profitable days pass after closing the final trade', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  for (let day = 5; day <= 7; day++) {
    const date = `2026-01-0${day}`;
    const open = bar(`${date}T15:00:00Z`);
    if (day !== 5) sim.onBar(open);
    assert.equal(sim.openMarket('long', 2000, open, { sl: 1900 }).ok, true);
    const close = bar(`${date}T15:01:00Z`, 2010.046);
    sim.onBar(close);
    sim.closePos(close.close, close);
    if (day < 7) {
      assert.equal(sim.exam.status, 'active');
      sim.onBar(bar(`${date}T21:45:00Z`, close.close));
    }
  }
  assert.equal(sim.realized, 3000);
  assert.equal(sim.result().target, 3000);
  assert.equal(sim.exam.status, 'passed');
  assert.equal(sim.exam.reason, 'target');
  assert.equal(sim.openMarket('long', 2000, bar('2026-01-07T15:01:00Z')).ok, false);
});

test('interval expiry closes at the last known price and does not fill a later bar', () => {
  const start = bar('2026-07-06T14:00:00Z');
  const endTs = ts('2026-07-06T14:02:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close, mode: 'range', endTs });
  sim.openMarket('long', 2000, start, { sl: 1900 });
  sim.placeLimit('short', 2200, start, { sl: 2300 });
  sim.onBar(bar('2026-07-06T14:01:00Z', 2002, 2003, 2001, 2002));
  sim.onBar(bar('2026-07-06T14:05:00Z', 2200, 2250, 1900, 2100));
  assert.equal(sim.exam.status, 'failed');
  assert.equal(sim.exam.reason, 'range_expired');
  assert.equal(sim.exam.finishedAt, endTs);
  assert.equal(sim.exam.cursor, ts('2026-07-06T14:01:00Z'));
  assert.equal(sim.trades[0].exit, 2002);
  assert.equal(sim.orders.filter(o => !o.done).length, 0);
});

test('an adverse minute extreme triggers failure and stays failed on subsequent bars', () => {
  const start = bar('2026-07-06T14:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  sim.openMarket('long', 2000, start, { sl: 1900 });
  sim.onBar(bar('2026-07-06T14:01:00Z', 2000, 2001, 1979, 2000));
  assert.equal(sim.exam.status, 'failed');
  assert.equal(sim.pos, null);
  assert.equal(sim.trades[0].why, '回撤强平');
  assert.equal(sim.openMarket('short', 2000, bar('2026-07-06T14:01:00Z')).ok, false);
});

test('exam account snapshot restores mode, orders and cursor', () => {
  const start = bar('2026-07-06T14:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close, micro: true });
  sim.setQtyMode('contracts', 7);
  sim.placeLimit('long', 1999, start, { sl: 1900 });
  const saved = sim.accountSnapshot();
  const restored = new PropFirmTrade({ startTs: start.timestamp });
  restored.restoreAccount(saved);
  assert.equal(restored.micro, true);
  assert.equal(restored.qty, 7);
  assert.equal(restored.orders[0].qty, 7);
  assert.equal(restored.exam.cursor, start.timestamp);
});

test('session activation swaps simulator and restores the exam without affecting an ordinary account', async () => {
  const start = bar('2026-07-06T14:00:00Z');
  const exam = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close, micro: true });
  exam.setQtyMode('contracts', 7);
  exam.openMarket('long', 2000, start, { sl: 1900 });
  const saved = exam.accountSnapshot();
  const ordinary = new TradeSim();
  ordinary.setEquity(120000);
  const switched = [];
  const state = { trade: ordinary, onTradeInstanceChanged: sim => switched.push(sim) };
  initSessionUi({ state, store: {} });
  await activateAccount({ id: 'exam', account: saved });
  assert.ok(state.trade instanceof PropFirmTrade);
  assert.equal(state.trade.qty, 7);
  assert.equal(state.trade.realized, -6.72);
  assert.equal(state.trade.pos.entry, 2000);
  await activateAccount({ id: 'ordinary', account: ordinary.accountSnapshot() });
  assert.equal(state.trade instanceof PropFirmTrade, false);
  assert.equal(state.trade.equity, 120000);
  assert.equal(switched.length, 2);
});

test('shared replay rejects a seek before any chart changes', async () => {
  const seeks = [];
  const replay = () => ({ cursor: 120000, pause() {},
    source: { async prevBar() { return { timestamp: 60000 }; } },
    async setStart(time) { seeks.push(time); } });
  const multi = new MultiReplay([replay(), replay()], { canSeek: time => time === 120000 });
  assert.equal(await multi.setStart(180000), false);
  assert.equal(await multi.back(1), false);
  assert.deepEqual(seeks, []);
  assert.equal(await multi.setStart(120000), true);
  assert.deepEqual(seeks, [120000, 120000]);
});

test('replay checks exam state between bars when advancing multiple steps', async () => {
  let allowed = true, revealed = 0;
  const handlers = {};
  const engine = { state: { active: true }, step() {
    revealed++;
    handlers.bar({ time: revealed * 60000, open: 1, high: 1, low: 1, close: 1 });
    return true;
  } };
  const app = { profile: { last: 600000 }, periodKey: '1m', source: {}, chart: {
    replay: engine, on(name, fn) { handlers[name] = fn; }
  } };
  const replay = new ReplayV(app, { canAdvance: () => allowed, onTick: () => { allowed = false; } });
  assert.equal(await replay.step(5), 1);
  assert.equal(revealed, 1);
  assert.equal(await replay.step(1), 0);
});

test('async boundary guard runs before any subsequent bar is revealed', async () => {
  let revealed = 0, checks = 0;
  const handlers = {};
  const engine = { state: { active: true }, step() {
    revealed++;
    handlers.bar({ time: revealed * 60000, open: 1, high: 1, low: 1, close: 1 });
    return true;
  } };
  const app = { profile: { last: 600000 }, periodKey: '1m', source: {}, chart: {
    replay: engine, on(name, fn) { handlers[name] = fn; }
  } };
  const replay = new ReplayV(app, { beforeAdvance: async () => ++checks < 2 });
  assert.equal(await replay.step(5), 1);
  assert.equal(revealed, 1);
  assert.equal(checks, 2);
});

test('shared replay cannot play or step after exam is suspended', async () => {
  let steps = 0;
  const replay = { pause() {}, async step() { steps++; return 1; } };
  const multi = new MultiReplay([replay], { canAdvance: () => false });
  multi.play();
  assert.equal(multi.playing, false);
  assert.equal(await multi.step(3), 0);
  assert.equal(steps, 0);
});

test('simultaneous step requests cannot overtake an asynchronous boundary check', async () => {
  let release, called = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const replay = { pause() {}, async step() { called++; await gate; return 1; } };
  const multi = new MultiReplay([replay]);
  const first = multi.step(1);
  const second = multi.step(1);
  assert.equal(await second, 0);
  release();
  assert.equal(await first, 1);
  assert.equal(called, 1);
});

test('stepping across a sparse window reveals and processes the next real bar once', async () => {
  const old = Date.parse('2026-01-07T15:03:00Z');
  const next = Date.parse('2027-01-05T15:00:00Z');
  const anchors = [], starts = [], ticks = [];
  const nextBar = { timestamp: next, close: 101 };
  const engine = { state: { active: true, remaining: 0, cursorTime: old }, stop() { this.state.active = false; },
    step() { return false; }, async start({ from }) { starts.push(from); this.state.active = true; this.state.cursorTime = from; } };
  const app = { profile: { last: next }, periodKey: '1m', source: { async nextBars(ts) {
    assert.equal(ts, old); return [nextBar];
  } }, chart: { replay: engine, on() {}, getVisibleRange: () => ({ from: next, to: next }) },
  feed: { barAt: ts => ts === next ? nextBar : null }, async seek(ts) { anchors.push(ts); } };
  const replay = new ReplayV(app, { onTick: bar => ticks.push(bar.timestamp) });
  replay.cursor = old;
  assert.equal(await replay.step(1), 1);
  assert.equal(replay.cursor, next);
  assert.deepEqual(anchors, [next]);
  assert.deepEqual(starts, [next]);
  assert.deepEqual(ticks, [next]);
});

test('parked replay does not extend into future data', async () => {
  let reads = 0;
  const app = { replayParked: true, profile: { last: 999999 }, periodKey: '1m',
    source: { async nextBars() { reads++; return []; } },
    chart: { replay: { state: { active: false, remaining: 0 } }, on() {} } };
  const replay = new ReplayV(app);
  replay.cursor = 60000;
  assert.equal(await replay._extendIfNeeded(), false);
  assert.equal(reads, 0);
});

test('exam replay never extends a sparse window outside the committed-bar gate', async () => {
  let reads = 0;
  const app = { profile: { last: 999999 }, periodKey: '1m', chart: { replay: { state: { active: false, remaining: 0 } }, on() {} },
    source: { async nextBars() { reads++; return [{ timestamp: 600000 }]; } } };
  const replay = new ReplayV(app, { controlledReplay: () => true });
  replay.cursor = 60000;
  assert.equal(await replay._extendIfNeeded(), false);
  assert.equal(replay.cursor, 60000);
  assert.equal(reads, 0);
});

test('exam symbol decides the contract and survives a restore', () => {
  const start = bar('2026-01-05T15:00:00Z', 5000);
  const es = new PropFirmTrade({ startTs: start.timestamp, startPrice: 5000, symbol: 'ES' });
  assert.equal(es.contract.pointValue, 50);
  assert.equal(es.setQtyMode('contracts', 5).ok, false);
  assert.equal(es.openMarket('long', 5000, start, { sl: 4900 }).ok, true);
  const next = bar('2026-01-05T15:01:00Z', 5002);
  es.onBar(next);
  assert.equal(es.closePos(5002, next).pnl, 96.5);   // 2 点 × $50 − 双边 2×$1.75

  const mes = new PropFirmTrade({ startTs: start.timestamp, startPrice: 5000, symbol: 'ES', micro: true });
  assert.equal(mes.contract.pointValue, 5);
  assert.equal(mes.setQtyMode('contracts', 40).ok, true);
  assert.equal(mes.setQtyMode('contracts', 41).ok, false);

  const nq = new PropFirmTrade({ startTs: start.timestamp, startPrice: 5000, symbol: 'NQ' });
  assert.equal(nq.contract.pointValue, 20);
  assert.equal(nq.snapshot().symbol, 'NQ');

  const saved = es.accountSnapshot();
  saved.exam.symbol = 'GC';
  const restored = new PropFirmTrade({ startTs: start.timestamp, symbol: 'GC' });
  restored.restoreAccount(saved);
  assert.equal(restored.symbol, 'GC');
  assert.equal(restored.contract.pointValue, 100);
  assert.equal(restored.accountSnapshot().exam.symbol, 'GC');

  assert.throws(() => new PropFirmTrade({ startTs: start.timestamp, symbol: 'BTCUSDT' }), RangeError);
});

test('symbol switching needs a flat book and keeps the ledger', () => {
  const start = bar('2026-01-05T15:00:00Z', 5000);
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: 5000, symbol: 'ES' });
  sim.openMarket('long', 5000, start, { sl: 4900 });
  assert.equal(sim.setSymbol('GC').ok, false);                 // 有持仓
  const next = bar('2026-01-05T15:01:00Z', 5010);
  sim.onBar(next);
  sim.closePos(5010, next);
  const realized = sim.realized;
  sim.placeLimit('long', 4000, next, { sl: 3900 });
  assert.equal(sim.setSymbol('GC').ok, false);                 // 有挂单
  sim.cancelOrder(sim.orders[0].id);

  assert.equal(sim.setSymbol('GC', bar('2026-01-05T15:02:00Z', 1950)).ok, false);
  assert.equal(sim.symbol, 'ES');
  const gc = bar('2026-01-05T15:01:00Z', 1950);
  const r = sim.setSymbol('GC', gc);
  assert.equal(r.ok, true);
  assert.equal(sim.symbol, 'GC');
  assert.equal(sim.contract.pointValue, 100);
  assert.equal(sim.realized, realized, '换品种不该动账本');
  assert.equal(sim.accountSnapshot().lastPrice, 1950);
  assert.deepEqual(sim.exam.lastBar, { timestamp: next.timestamp, close: 1950 });
  assert.deepEqual(sim.exam.switches.map(x => [x.ts, x.from, x.to]), [[next.timestamp, 'ES', 'GC']]);
  assert.equal(sim.accountSnapshot().exam.symbol, 'GC');
  assert.equal(sim.snapshot().symbol, 'GC');
  assert.equal(sim.setSymbol('GC').unchanged, true);
  assert.equal(sim.setSymbol('BTCUSDT').ok, false);
  // Switching to a different symbol cannot silently keep the old symbol's quote.
  assert.equal(sim.setSymbol('ES').ok, false);
  const esBar = bar('2026-01-05T15:01:00Z', 5000);
  assert.equal(sim.setSymbol('ES', esBar).ok, true);
  assert.equal(sim.exam.lastBar.close, 5000);
  assert.equal(sim.accountSnapshot().lastPrice, 5000);
});

test('daily settlement leaves completed history in place when no order is pending', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  sim.orders = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, done: true }));
  const before = sim.orders;
  sim._settle(start.timestamp + 60000, 2000);
  assert.equal(sim.orders, before);
  assert.equal(sim.orders.length, 5000);
});

test('daily settlement still drops pending orders and keeps completed ones', () => {
  const start = bar('2026-01-05T15:00:00Z');
  const sim = new PropFirmTrade({ startTs: start.timestamp, startPrice: start.close });
  const done = { id: 1, done: true };
  const pending = { id: 2, done: false };
  sim.orders = [done, pending];
  sim._settle(start.timestamp + 60000, 2000);
  assert.deepEqual(sim.orders, [done]);
  assert.equal(sim.pendingOrders().length, 0);
});
