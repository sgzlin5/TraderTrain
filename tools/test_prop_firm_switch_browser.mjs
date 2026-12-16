// 换考核品种（同一考试号在 ES/NQ/GC 间切换）的浏览器回归。
// 用两份 1 分钟合成行情（时间轴相同）验证：有持仓不能换、空仓能换、账本延续、退出回到原档案。
import { encode } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet } from '../app/src/db.js';

const start = Date.parse('2026-06-01T15:00:00Z');
const assert = (ok, text) => { if (!ok) throw Error(text); };
const waitFor = async (fn, label, ms = 15000) => {
  const rounds = Math.ceil(ms / 100);
  for (let i = 0; i < rounds; i++) {
    try { if (await fn()) return true; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error(`timeout: ${label}`);
};

const bars = (base) => Array.from({ length: 1500 }, (_, i) => ({
  timestamp: start + i * 60000,
  open: base + i / 100, high: base + 1 + i / 100, low: base - 1 + i / 100, close: base + i / 100, volume: 0
}));

async function saveSym(id, symbol, base) {
  const list = bars(base);
  const buffer = encode(list);
  const chunk = { year: 2026, key: `fixture/${id}`, bars: list.length, first: list[0].timestamp, last: list.at(-1).timestamp };
  await putChunk(chunk.key, buffer);
  await saveProfile({ id, symbol, period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: list.length, bytes: buffer.byteLength,
    first: chunk.first, last: chunk.last, chunks: [chunk] });
}

export async function setupSwitch() {
  await saveSym('ES-1m', 'ES', 5000);
  await saveSym('GC-1m', 'GC', 4000);
  await kvSet('ui:profile', 'ES-1m');
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
  return 'two fixtures ready';
}

export async function runSwitch() {
  await waitFor(() => window.__UI_READY__, 'application boot', 30000);
  const app = window.__APP__;
  assert(app.profile?.symbol === 'ES', `expected ES profile, got ${app.profile?.symbol}`);
  const cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'initial cursor');

  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'create exam', 20000);
  const sim = app.trade;
  assert(sim.exam.symbol === 'ES', 'exam did not record ES');
  assert(sim.contract.pointValue === 50, `ES must be $50/point, got ${sim.contract.pointValue}`);

  const sel = document.getElementById('pfSwitchSymbol');
  await waitFor(() => [...sel.options].some(o => o.value === 'GC-1m'), 'GC option in switch select');

  // ① 有持仓时不许换
  const bar0 = app.app.lastBar();
  assert(sim.openMarket('long', bar0.close, bar0, { sl: bar0.close * 0.9 }).ok === true, 'ES order rejected');
  sel.value = 'GC-1m';
  sel.dispatchEvent(new Event('change'));
  await new Promise(r => setTimeout(r, 600));
  assert(sim.exam.symbol === 'ES', 'symbol switched while in position');
  assert(/持仓/.test(document.getElementById('pfPreviewStatus').textContent), 'no in-position warning shown');

  // ② 平仓后换到 GC，账本延续
  await app.replay.step(1);
  await waitFor(() => app.app.lastBar().timestamp > bar0.timestamp, 'next bar');
  const bar1 = app.app.lastBar();
  sim.closePos(bar1.close, bar1);
  await waitFor(() => !sim.pos, 'flat');
  const realizedFlat = sim.realized;
  const balanceFlat = sim.balance;
  const cursorBefore = app.replay.cursor;
  assert(sel.disabled === false, 'switch select still disabled after flattening');

  sel.value = 'GC-1m';
  sel.dispatchEvent(new Event('change'));
  await waitFor(() => app.trade?.exam?.symbol === 'GC', 'switch to GC', 25000);
  assert(app.profile?.id === 'GC-1m', `profile did not follow the switch: ${app.profile?.id}`);
  assert(sim.contract.pointValue === 100, `GC must be $100/point, got ${sim.contract.pointValue}`);
  assert(sim.realized === realizedFlat && sim.balance === balanceFlat, 'ledger changed across the switch');
  assert(sim.exam.switches?.length === 1 && sim.exam.switches[0].from === 'ES' && sim.exam.switches[0].to === 'GC', 'switch not recorded');
  assert(app.replay.cursor >= cursorBefore, `cursor went backwards: ${app.replay.cursor} < ${cursorBefore}`);
  const switchedBar = app.app.lastBar();
  assert(switchedBar && switchedBar.timestamp >= cursorBefore, 'chart not positioned on the new symbol');

  // ③ 新品种按 $100/点结算
  assert(sim.setQtyMode('contracts', 1).ok === true, 'GC qty failed');
  const g0 = app.app.lastBar();
  assert(sim.openMarket('long', g0.close, g0, { sl: g0.close * 0.9 }).ok === true, 'GC order rejected');
  await app.replay.step(1);
  await waitFor(() => app.app.lastBar().timestamp > g0.timestamp, 'GC next bar');
  const g1 = app.app.lastBar();
  sim.closePos(g1.close, g1);
  const gcPnl = sim.realized - realizedFlat;
  const gcFee = sim.contract.fee * 2;
  const expected = (g1.close - g0.close) * 100 - gcFee;
  assert(Math.abs(gcPnl - expected) < 1e-6, `GC pnl ${gcPnl} != ${expected}`);

  // ④ 写入的记录跟着换品种，且保留切换点
  const store = await import('/app/src/propFirmStore.js');
  await waitFor(async () => {
    const active = await store.getActiveExam();
    return active?.account?.exam?.symbol === 'GC' && active.account.exam.switches?.length === 1
      && active.profileId === 'GC-1m';
  }, 'store record follows the switch', 20000);

  // ⑤ 退出考试回到进入时的档案
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave exam', 30000);
  assert(app.profile?.id === 'ES-1m', `did not restore the original profile: ${app.profile?.id}`);
  assert(!app.trade.exam, 'trade panel still bound to an exam');

  return JSON.stringify({ esPnl: realizedFlat, gcPnl: +gcPnl.toFixed(2), switches: sim.exam.switches.length,
    cursor: app.replay.cursor, profile: app.profile.id, examSymbol: sim.exam.symbol });
}
