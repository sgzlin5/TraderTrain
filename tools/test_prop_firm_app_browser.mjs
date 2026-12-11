import { encode } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet } from '../app/src/db.js';

const start = Date.parse('2026-01-05T15:00:00Z');
const assert = (ok, text) => { if (!ok) throw Error(text); };
const waitFor = async (fn, label) => {
  for (let i = 0; i < 150; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw Error(`timeout: ${label}`);
};

export async function setup() {
  const bars = Array.from({ length: 1500 }, (_, i) => ({ timestamp: start + i * 60000,
    open: 2000 + i / 100, high: 2001 + i / 100, low: 1999 + i / 100, close: 2000 + i / 100, volume: 0 }));
  const buffer = encode(bars);
  const chunk = { year: 2026, key: 'fixture/2026', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  const laterStart = Date.parse('2027-01-05T15:00:00Z');
  const laterBars = bars.map((b, i) => ({ ...b, timestamp: laterStart + i * 60000 }));
  const laterBuffer = encode(laterBars);
  const later = { year: 2027, key: 'fixture/2027', bars: laterBars.length, first: laterBars[0].timestamp, last: laterBars.at(-1).timestamp };
  await putChunk(chunk.key, buffer);
  await putChunk(later.key, laterBuffer);
  await saveProfile({ id: 'XAUUSD-1m', symbol: 'XAUUSD', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: bars.length + laterBars.length, bytes: buffer.byteLength + laterBuffer.byteLength,
    first: chunk.first, last: later.last, chunks: [chunk, later] });
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
  return 'fixture ready';
}

export async function run() {
  await waitFor(() => window.__UI_READY__, 'application boot');
  const app = window.__APP__;
  assert(app.profile?.symbol === 'XAUUSD', 'fixture profile not loaded');
  const cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'initial cursor');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfTag').value = '<img src=x onerror=alert(1)>';
  document.getElementById('pfMicro').checked = true;
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'create exam');
  assert(app.trade.micro && app.trade.equity === 50000, 'exam account is not active');
  document.getElementById('ttQty').value = '2';
  document.getElementById('ttQty').dispatchEvent(new Event('change'));
  document.getElementById('ttBuy').click();
  assert(app.trade.pos?.qty === 2, 'order did not open with two contracts');
  assert(app.trade.realized === -1.92, 'entry commission incorrect');
  assert(await app.replay.setStart(cursor) === false, 'setting the current start must not modify the ordinary session');
  const panel = document.getElementById('pfPreview').getBoundingClientRect();
  const chip = document.querySelector('.tt-chip:not([hidden])')?.getBoundingClientRect();
  if (chip) {
    const left = Math.max(panel.left, chip.left), right = Math.min(panel.right, chip.right);
    const top = Math.max(panel.top, chip.top), bottom = Math.min(panel.bottom, chip.bottom);
    if (left < right && top < bottom) {
      const visible = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      assert(document.getElementById('pfPreview').contains(visible), 'chart trade chip overlaps exam panel');
    }
  }
  assert(await app.replay.setStart(cursor - 60000) === false, 'rewind was not blocked');
  assert(await app.replay.step(3) === 3, 'exam replay failed to advance');
  const examCursor = app.replay.cursor;
  assert(app.trade.exam.cursor === examCursor && examCursor > cursor, 'exam did not follow replay');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave exam');
  assert(!app.trade.exam, 'ordinary account was not restored');
  assert(app.replay.cursor === cursor, 'ordinary replay cursor was not restored');
  await waitFor(() => !document.getElementById('pfResume').disabled, 'resume enabled');
  document.getElementById('pfResume').click();
  await waitFor(() => app.pfController?.sim, 'resume exam');
  assert(app.trade.pos?.qty === 2 && app.trade.realized === -1.92, 'exam position not restored');
  assert(app.replay.cursor === examCursor, 'exam cursor not restored');
  await app.pfController.writer.flush();
  return 'PASS: app create, market order, rewind restriction, leave and resume';
}

export async function afterReload() {
  await waitFor(() => window.__UI_READY__, 'boot after reload');
  const app = window.__APP__;
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfResume').disabled, 'resume available after reload');
  document.getElementById('pfResume').click();
  await waitFor(() => app.pfController?.sim, 'resume after reload');
  assert(app.trade.pos?.qty === 2 && app.trade.realized === -1.92, 'position lost after reload');
  assert(app.trade.exam.cursor === start + 103 * 60000, 'cursor lost after reload');
  const current = app.trade.exam.cursor;
  app.trade.onBar({ timestamp: current + 60000, open: 2000, high: 2001, low: 1800, close: 2000 });
  await app.pfController.writer.flush();
  assert(app.trade.exam.status === 'failed', 'failed result did not settle');
  assert(await app.replay.step(1) === 0, 'replay advanced after exam failure');
  assert(await app.replay.setStart(current + 120000) === false, 'seek allowed after exam failure');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave after reload');
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'new exam available');
  document.getElementById('pfFilterStatus').value = 'failed';
  document.getElementById('pfFilterStatus').dispatchEvent(new Event('input'));
  document.getElementById('pfFilterTag').value = '<img';
  document.getElementById('pfFilterTag').dispatchEvent(new Event('input'));
  assert(document.getElementById('pfHistory').querySelectorAll('button').length === 1, 'history filter failed');
  assert(!document.getElementById('pfHistory').querySelector('img'), 'history tag injected HTML');
  document.getElementById('pfHistory').querySelector('button').click();
  assert(document.getElementById('pfDetails').textContent.includes('回撤强平'), 'trade detail missing');
  assert(document.getElementById('pfStats').textContent.includes('失败 1'), 'local statistics incorrect');
  document.getElementById('pfFilterStatus').value = 'all';
  document.getElementById('pfFilterStatus').dispatchEvent(new Event('input'));
  document.getElementById('pfFilterTag').value = '';
  document.getElementById('pfFilterTag').dispatchEvent(new Event('input'));
  document.getElementById('pfMode').value = 'range';
  document.getElementById('pfMode').dispatchEvent(new Event('change'));
  document.getElementById('pfStartDate').value = '2026-01-05';
  document.getElementById('pfEndDate').value = '2026-02-05';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => document.getElementById('pfPreviewStatus').textContent.includes('至少需要一年'), 'short range rejected');
  document.getElementById('pfEndDate').value = '2027-01-05';
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'range retry enabled');
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'range exam created');
  assert(app.trade.exam.mode === 'range', 'range mode missing from account');
  assert(app.trade.exam.endTs === Date.parse('2027-01-05T05:00:00Z'), 'range end time incorrect');
  assert(app.pfController.writer.record.coverage.count > 0, 'range coverage gap not recorded');
  assert(document.getElementById('pfPreviewStatus').textContent.includes('行情长间断'), 'range coverage warning not shown');
  const source = app.replay.source;
  const originalNextBars = source.nextBars;
  source.nextBars = async () => { throw Error('模拟行情读取失败'); };
  try {
    assert(await app.replay.step(1) === 0 && app.trade.suspended, 'data failure did not pause exam');
    assert(document.getElementById('pfPreviewStatus').textContent.includes('模拟行情读取失败'), 'data failure message missing');
  } finally { source.nextBars = originalNextBars; }
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave paused range exam');
  await waitFor(() => !document.getElementById('pfResume').disabled, 'resume paused range exam');
  document.getElementById('pfResume').click();
  await waitFor(() => app.pfController?.sim, 'recover paused range exam');
  app.trade.onBar({ timestamp: app.trade.exam.endTs + 60000, open: 2000, high: 2000, low: 2000, close: 2000 });
  await app.pfController.writer.flush();
  assert(app.trade.exam.reason === 'range_expired', 'range did not expire');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave range exam');
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'random exam available');
  document.getElementById('pfHistory').querySelector('button').click();
  assert(document.getElementById('pfDetails').textContent.includes('行情扫描'), 'coverage is missing from exam details');
  assert(document.getElementById('pfDetails').textContent.includes('超过 2 小时'), 'coverage intervals are not described');
  document.getElementById('pfMode').value = 'random';
  const originalRandom = Math.random;
  Math.random = () => 0.999;
  try {
    document.getElementById('pfPreviewCreate').click();
    await waitFor(() => app.pfController?.sim, 'random exam created');
  } finally { Math.random = originalRandom; }
  assert(app.trade.exam.mode === 'random', 'random mode missing');
  assert(app.trade.exam.startTs === Date.parse('2027-01-06T05:00:00Z'), 'random start must be New York midnight');
  app.pfController.writer.save = async () => { throw Error('模拟存储失败'); };
  app.trade.setQtyMode('contracts', 2);
  try { await app.pfController.writer.flush(); throw Error('save failure was ignored'); }
  catch (error) { assert(error.message === '模拟存储失败', 'wrong save failure'); }
  assert(app.trade.suspended && await app.replay.step(1) === 0, 'save failure did not freeze exam replay');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave random exam');
  return 'PASS: reload recovery, range validation and expiry, random creation';
}

/* ---- GC 品种：确认考试不再硬判 XAUUSD ---- */
export async function setupGc() {
  const bars = Array.from({ length: 1500 }, (_, i) => ({ timestamp: start + i * 60000,
    open: 4000 + i / 100, high: 4001 + i / 100, low: 3999 + i / 100, close: 4000 + i / 100, volume: 0 }));
  const buffer = encode(bars);
  const chunk = { year: 2026, key: 'fixture/gc-2026', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  await putChunk(chunk.key, buffer);
  await saveProfile({ id: 'GC-1m', symbol: 'GC', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: bars.length, bytes: buffer.byteLength,
    first: chunk.first, last: chunk.last, chunks: [chunk] });
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
  return 'GC fixture ready';
}

export async function runGc() {
  await waitFor(() => window.__UI_READY__, 'application boot');
  const app = window.__APP__;
  assert(app.profile?.symbol === 'GC', 'GC fixture profile not loaded');
  const cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'initial cursor');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'create GC exam');
  assert(app.trade.exam.symbol === 'GC', 'exam did not record the chart symbol');
  assert(app.trade.contract.pointValue === 100, 'GC must be $100 per point');
  assert(app.trade.setQtyMode('contracts', 5).ok === false, 'standard GC cap must be 4 lots');
  assert(app.trade.setQtyMode('contracts', 2).ok === true, 'two GC lots were rejected');
  const bar = app.app.lastBar();
  assert(app.trade.openMarket('long', bar.close, bar).ok === true, 'GC order rejected');
  assert(Math.abs(app.trade.realized + 4.6) < 1e-9, 'GC entry commission is wrong');
  assert(document.getElementById('pfPreviewStatus').textContent.includes('GC 标准'), 'status line omits the contract');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave GC exam');
  return 'PASS: GC profile opens an exam with the GC contract';
}
