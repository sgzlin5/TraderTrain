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
  bars[105].low = 1800; // An actual replayed candle fails the micro exam after reload.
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
  const nativeNext = app.app.chart.replay.state.nextTime;
  const expectedNext = (await app.replay.source.nextBars(cursor, 1))[0];
  const bufferedNext = app.app.feed.barAt(nativeNext);
  assert(nativeNext === expectedNext.timestamp && bufferedNext?.close === expectedNext.close,
    'native next bar does not match the local source');
  assert(app.app.bars.barAt(nativeNext) === null, 'business bar query exposed the next replay bar');
  assert(app.app.bars.allBars().every(b => b.timestamp <= cursor), 'business bar list included future replay data');
  // Start a real challenge using a one-day profile range, then exercise the
  // chart entry and cutoff against genuine replay events.
  const first = app.profile.first, last = app.profile.last;
  app.profile.first = Date.parse('2026-01-05T14:00:00Z');
  app.profile.last = Date.parse('2026-01-05T23:59:00Z');
  const oldPrice = app.app.lastBar().close;
  app.trade.openMarket('long', oldPrice, app.app.lastBar());
  document.getElementById('chStart').click();
  assert(!app.challenge?.active, 'challenge started with an existing position');
  app.trade.closePos(oldPrice, app.app.lastBar()); app.trade.resetAccount();
  document.getElementById('chStart').click();
  await waitFor(() => app.challenge?.active, 'start challenge');
  app.profile.first = first; app.profile.last = last;
  const challengeCursor = app.replay.cursor;
  app.challenge.endTs = challengeCursor + 60000;
  const initialPrice = app.app.lastBar().close;
  document.getElementById('sl').value = String(initialPrice - 10);
  document.getElementById('ttBuy').click();
  assert(app.trade.pos?.sl === initialPrice - 10, 'chart order omitted its challenge stop');
  assert(app.trade.setStop(null).ok === false, 'challenge allowed removing its stop');
  assert(await app.replay.step(1) === 0, 'challenge disclosed the cutoff bar');
  assert(!app.challenge.active && !app.trade.pos && app.replay.cursor === challengeCursor, 'challenge did not close at the last disclosed bar');
  assert(app.trade.trades.at(-1)?.exit === initialPrice, 'challenge used a future price for settlement');
  app.challenge = null; app.trade.resetAccount();
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'restore cursor after challenge');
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
  const disclosed = [];
  app.app.chart.on('bar', payload => {
    const b = payload?.bar || payload;
    if (b?.time != null && app.pfController?.sim) {
      disclosed.push({ timestamp: b.time, persisted: app.pfController.writer.record.account.exam.cursor });
    }
  });
  assert(await app.replay.step(4) === 4, 'exam replay failed to advance');
  assert(disclosed.length === 4 && disclosed.every(b => b.timestamp === b.persisted), 'exam revealed a bar before its cursor was saved');
  assert(app.trade.realized === -1.92 && !app.trade.suspended, 'exam changed fees or left account frozen');
  assert(!document.getElementById('pfPreviewStatus').textContent.includes('已暂停'), 'exam status still shows a temporary commit pause');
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
  assert(app.trade.exam.cursor === start + 104 * 60000, 'cursor lost after reload');
  const current = app.trade.exam.cursor;
  let terminalEvent = false, terminalCommitted = false;
  app.app.chart.on('bar', payload => {
    const b = payload?.bar || payload;
    if (b?.time === current + 60000) {
      terminalEvent = true;
      terminalCommitted = app.pfController.writer.record.account.exam.status === 'failed';
    }
  });
  assert(await app.replay.step(1) === 1 && terminalEvent && terminalCommitted, 'terminal candle was not committed before disclosure');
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
  const beforeEnd = app.replay.cursor;
  const activeSource = app.replay.source, savedNext = activeSource.nextBars;
  activeSource.nextBars = async () => [{ ...app.app.lastBar(), timestamp: app.trade.exam.endTs }];
  try { assert(await app.replay.step(1) === 0, 'range boundary candle was disclosed'); }
  finally { activeSource.nextBars = savedNext; }
  await app.pfController.writer.flush();
  assert(app.trade.exam.reason === 'range_expired' && app.replay.cursor === beforeEnd, 'range did not expire at the previous candle');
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
  await app.pfController.writer.flush();
  const savedCursor = app.replay.cursor;
  app.pfController.writer.save = async () => { throw Error('模拟存储失败'); };
  assert(await app.replay.step(1) === 0, 'failed precommit was counted as a replay step');
  assert(app.replay.cursor === savedCursor && app.trade.exam.cursor === savedCursor, 'failed precommit disclosed or applied a new bar');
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
  const played = [];
  app.app.chart.on('bar', payload => {
    const b = payload?.bar || payload;
    if (b?.time != null && app.pfController?.writer) played.push([b.time, app.pfController.writer.record.account.exam.cursor]);
  });
  app.replay.setSpeed(16);
  app.replay.play();
  await waitFor(() => played.length >= 2, 'controlled exam autoplay');
  app.replay.pause();
  await waitFor(() => !app.replay._stepBusy, 'autoplay commit finishes');
  assert(played.every(([shown, saved]) => shown === saved), 'autoplay disclosed a candle before saving it');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave GC exam');
  return 'PASS: GC profile opens an exam with the GC contract';
}

export async function runGap() {
  await waitFor(() => window.__UI_READY__, 'application boot');
  const app = window.__APP__, cursor = start + 1499 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app?.lastBar()?.timestamp === cursor, 'gap starting cursor');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'create exam before gap');
  const controller = app.pfController, replay = app.replay.primary;
  const [next] = await replay.source.nextBars(cursor, 1);
  assert(next.timestamp - cursor > 300 * 86400000, 'fixture does not contain a long gap');
  const rs = app.app.chart.replay.state;
  assert(!rs.active || rs.nextTime !== next.timestamp, 'gap unexpectedly already buffered');
  await controller.prepareBar(next);
  const valid = () => app.pfController === controller && controller.sim?.suspended &&
    controller.writer?.record.account.exam.cursor === next.timestamp && !!controller._pendingReveal;
  const shown = await replay.revealCommittedByReload(next, valid);
  assert(shown.timestamp === next.timestamp && replay.cursor === next.timestamp, 'rebuilt chart did not show committed gap bar');
  await controller.acknowledgeBar(shown);
  assert(await app.replay.step(1) === 1, 'controlled replay failed after gap rebuild');
  assert(controller.writer.record.account.exam.cursor === app.replay.cursor, 'post-gap cursor was not committed');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave gap exam');
  return 'PASS: isolated committed chart rebuild across a year-long gap';
}
