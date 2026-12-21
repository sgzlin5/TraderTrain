import { encode } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet } from '../app/src/db.js';

const start = Date.parse('2026-01-05T15:00:00Z');
const assert = (ok, text) => { if (!ok) throw Error(text); };
const waitFor = async (fn, label) => {
  for (let i = 0; i < 150; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw Error(`timeout: ${label}`);
};
function fillNativeTradeField(id, value) {
  const input = document.getElementById(id);
  input.focus(); input.value = String(value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.blur();
}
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
  await saveProfile({ id: 'GC-1m', symbol: 'GC', period: { span: 1, type: 'minute' },
    recordBytes: 28, priceScale: 1000, zeroVolume: true, bars: bars.length + laterBars.length, bytes: buffer.byteLength + laterBuffer.byteLength,
    first: chunk.first, last: later.last, chunks: [chunk, later] });
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
  return 'fixture ready';
}

export async function prepareHomeNavigation() {
  const app = window.__APP__;
  const home = document.getElementById('wsHome');
  assert(home && home.getAttribute('href') === 'dashboard.html', 'home control is missing');
  assert(getComputedStyle(home).display !== 'none' && home.getBoundingClientRect().width > 0, 'home control is not visible');
  const cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === cursor, 'home test cursor');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'home test exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'home test exam');
  document.getElementById('ttBuy').click();
  document.getElementById('ttOrderSubmit').click();
  assert(app.trade.pos, 'home test position did not open');
  globalThis.sessionStorage.setItem('home-exam-id', app.pfController.writer.record.id);
  return 'exam active';
}

export async function run() {
  await waitFor(() => window.__UI_READY__, 'application boot');
  await waitFor(() => document.body.dataset.uiKit === 'on', 'Vela theme host');
  const dark = getComputedStyle(document.body);
  assert(dark.getPropertyValue('--vela-accent').trim() === '#2962ff', 'Vela accent is not the native blue');
  assert(getComputedStyle(document.documentElement).getPropertyValue('--chart-bg').trim() === '#151619', 'dark chart background does not match Vela');
  const { applyThemeMode } = await import('../app/src/theme.js');
  applyThemeMode('light');
  assert(getComputedStyle(document.body).getPropertyValue('--vela-bg').trim() !== '#151619', 'Vela UI did not follow light mode');
  applyThemeMode('dark');
  const app = window.__APP__;
  const period = document.querySelector('.tt-period-picker [data-slot="select-trigger"]');
  assert(period, 'native-style timeframe selector is missing');
  const choosePeriod = async key => {
    period.click();
    await waitFor(() => [...document.querySelectorAll('[data-slot="select-item"]')].some(el => el.textContent.trim() === key), `timeframe menu ${key}`);
    [...document.querySelectorAll('[data-slot="select-item"]')].find(el => el.textContent.trim() === key).click();
    await waitFor(() => app.app?.periodKey === key, `change timeframe to ${key}`);
  };
  await choosePeriod('5m');
  await choosePeriod('1m');
  {
    const fav = document.querySelector('.tt-period-picker .tf-fav[data-key="5m"]');
    assert(fav?.getClientRects().length, 'favorited timeframe is not kept inline in the toolbar');
    const star = document.querySelector('.tt-period-picker .tf-menu .tf-star[data-star="1d"]');
    assert(star, 'timeframe menu has no favorite star');
    star.click();
    assert(document.querySelector('.tt-period-picker .tf-fav[data-key="1d"]'), 'favoriting a timeframe did not pin it inline');
    star.click();
    assert(!document.querySelector('.tt-period-picker .tf-fav[data-key="1d"]'), 'unfavoriting did not unpin it');
  }
  assert(app.profile?.symbol === 'GC', 'fixture profile not loaded');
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
  const practice = app.trade;
  practice.setQty(4);
  app.trade.openMarket('long', oldPrice, app.app.lastBar(), { sl: oldPrice * 0.9 });
  document.getElementById('chRandom').click();
  assert(!app.challenge?.active, 'challenge started with an existing position');
  practice.closePos(oldPrice + 3, app.app.lastBar());
  await app._tradeSave;
  const practiceCursor = app.replay.cursor;
  const practicePnl = practice.realized;
  assert(practicePnl === 1181.6, `ordinary trade fixture did not earn its expected P&L: ${practicePnl}`);
  document.getElementById('chRandom').click();
  await waitFor(() => app.challenge?.active, 'start challenge');
  assert(app.trade !== practice && app.trade.realized === 0 && app.trade.trades.length === 0, 'challenge inherited the ordinary account');
  assert(await app.replay.step(6) === 6, 'challenge could not advance to a 5m bucket');
  const challengeCursor = app.replay.cursor;
  const executionBar = app.trade.challengeBar;
  await document.querySelector('#periods button[data-key="5m"]').onclick();
  assert(app.app.periodKey === '5m' && document.querySelector('#periods .active')?.dataset.key === '5m',
    'challenge blocked timeframe switching');
  assert(app.trade.challengeBar?.timestamp === executionBar?.timestamp && app.trade.challengeBar?.close === executionBar?.close,
    'period switch replaced the 1-minute challenge execution bar with an aggregate bar');
  app.profile.first = first; app.profile.last = last;
  app.challenge.endTs = challengeCursor + 60000;
  const initialPrice = app.trade.challengeBar.close;
  document.getElementById('sl').value = String(initialPrice - 10);
  document.getElementById('ttBuy').click();
  document.getElementById('ttOrderSubmit').click();
  assert(app.trade.pos?.entry === executionBar.close && app.trade.pos?.openTs === executionBar.timestamp,
    'challenge order on the 5m chart did not use the 1-minute bar');
  assert(app.trade.pos?.sl === initialPrice - 10, 'chart order omitted its challenge stop');
  assert(app.trade.setStop(null).ok === false, 'challenge allowed removing its stop');
  assert(await app.replay.step(1) === 0, 'challenge disclosed the cutoff bar');
  assert(!app.challenge.active && !app.challenge.account.pos && app.trade === practice && app.replay.cursor === practiceCursor,
    'challenge failed to settle and restore the ordinary account and cursor');
  assert(app.challenge.account.trades.at(-1)?.exit === initialPrice, 'challenge used a future price for settlement');
  const { SessionStore } = await import('../app/src/session.js');
  const practiceRecord = await new SessionStore().get(app.session.id);
  assert(practice.realized === practicePnl && practice.trades.length === 1 && practiceRecord.trades.length === 1 &&
    practiceRecord.account.realized === practicePnl, 'challenge settlement changed the ordinary ledger');
  app.challenge = null;
  await document.querySelector('#periods button[data-key="1m"]').onclick();
  assert(app.app.periodKey === '1m', 'challenge did not allow returning to the 1m timeframe');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  const selectStyle = getComputedStyle(document.getElementById('pfMode'));
  assert(parseFloat(selectStyle.height) - parseFloat(selectStyle.paddingTop) - parseFloat(selectStyle.paddingBottom) >= parseFloat(selectStyle.fontSize) * 1.3,
    'exam mode select text is vertically clipped');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfTag').value = '<img src=x onerror=alert(1)>';
  document.getElementById('pfMicro').checked = true;
  document.getElementById('pfPreviewCreate').click();
  try { await waitFor(() => app.pfController?.sim, 'create exam'); }
  catch (error) { throw Error(`${error.message}: ${document.getElementById('pfPreviewStatus').textContent}`); }
  assert(app.trade.micro && app.trade.equity === 50000 && app.trade.realized === 0, 'exam account is missing or inherited ordinary P&L');
  period.click();
  await waitFor(() => [...document.querySelectorAll('[data-slot="select-item"]')].some(el => el.textContent.trim() === '5m'), 'exam timeframe menu');
  [...document.querySelectorAll('[data-slot="select-item"]')].find(el => el.textContent.trim() === '5m').click();
  await waitFor(() => app.app.periodKey === '5m' && app.draw.periodKey === '5m' && period.textContent.trim() === '5m', 'exam timeframe change to 5m');
  assert(app.replay.cursor === cursor && app.app.lastBar()?.timestamp === cursor && app.app.lastBar()?.close === 2001,
    'exam timeframe switch lost the cursor or the forming bar');
  period.click();
  await waitFor(() => [...document.querySelectorAll('[data-slot="select-item"]')].some(el => el.textContent.trim() === '1m'), 'exam timeframe menu back');
  [...document.querySelectorAll('[data-slot="select-item"]')].find(el => el.textContent.trim() === '1m').click();
  await waitFor(() => app.app.periodKey === '1m' && app.draw.periodKey === '1m' && period.textContent.trim() === '1m', 'exam timeframe change back to 1m');
  assert(app.replay.cursor === cursor && app.app.lastBar()?.timestamp === cursor, 'exam timeframe switch back lost the cursor');
  document.getElementById('ttQty').value = '2';
  document.getElementById('ttQty').dispatchEvent(new Event('change'));
  document.getElementById('ttBuy').click();
  // Keep this position open through the quiet candles. The later opening
  // gap must reach the exam drawdown floor before its protective stop.
  const { updateOrderDraft } = await import('../app/src/trade-ui.js');
  assert(updateOrderDraft({ sl: 1700, tp: null }), 'exam review draft missing');
  document.getElementById('ttOrderSubmit').click();
  assert(app.trade.pos?.qty === 2, 'order did not open with two contracts');
  assert(app.trade.pos.sl === 1700 && app.trade.pos.tp == null, 'exam fixture protection was not applied');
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
  assert(app.trade === practice && app.trade.realized === practicePnl, 'ordinary account or its P&L was not restored');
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
  await waitFor(() => app.pfController?.sim && !app._pfTransition, 'resume after reload');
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
  const terminalStep = await app.replay.step(1);
  assert(terminalStep === 1 && terminalEvent && terminalCommitted, `terminal candle was not committed before disclosure (step=${terminalStep}, event=${terminalEvent}, committed=${terminalCommitted}, status=${app.trade.exam.status}, cursor=${app.replay.cursor}, suspended=${app.trade.suspended}, reason=${app.trade.suspendReason})`);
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
  await waitFor(() => document.getElementById('pfDetails').textContent.includes('回撤强平'), 'trade detail missing');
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
  await waitFor(() => document.getElementById('pfDetails').textContent.includes('行情扫描'), 'coverage is missing from exam details');
  await waitFor(() => document.getElementById('pfDetails').textContent.includes('超过 2 小时'), 'coverage intervals are not described');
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
  app.pfController.writer.saveCheckpoint = async () => { throw Error('模拟存储失败'); };
  assert(await app.replay.step(1) === 0, 'failed precommit was counted as a replay step');
  assert(app.replay.cursor === savedCursor && app.trade.exam.cursor === savedCursor, 'failed precommit disclosed or applied a new bar');
  assert(app.trade.suspended && await app.replay.step(1) === 0, 'save failure did not freeze exam replay');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave random exam');
  return 'PASS: reload recovery, range validation and expiry, random creation';
}

/* ---- GC 品种：确认考试不再硬判 GC ---- */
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
  assert(app.trade.openMarket('long', bar.close, bar, { sl: bar.close * 0.9 }).ok === true, 'GC order rejected');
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

export async function runGap(failRebuild = false) {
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
  if (failRebuild) {
    const originalSeek = app.app.seek.bind(app.app);
    app.app.seek = async () => { throw Error('模拟换窗失败'); };
    try { assert(await app.replay.step(1) === 0, 'failed rebuild advanced the chart'); }
    finally { app.app.seek = originalSeek; }
    assert(controller.sim.suspended && controller.writer.record.account.exam.cursor === next.timestamp, 'committed checkpoint was not preserved');
    assert(app.app.container.style.visibility === 'hidden', 'failed rebuild did not hide the chart');
    document.getElementById('pfLeave').click();
    await waitFor(() => !app.pfController, 'leave failed gap rebuild');
    assert(app.app.container.style.visibility !== 'hidden' && app.replay.cursor === cursor, 'ordinary chart did not recover');
    await waitFor(() => !document.getElementById('pfResume').disabled, 'resume after failed rebuild');
    document.getElementById('pfResume').click();
    await waitFor(() => app.pfController?.sim, 'resume committed gap checkpoint');
    assert(app.replay.cursor === next.timestamp && app.trade.exam.cursor === next.timestamp, 'committed gap checkpoint did not restore');
    return 'PASS: failed gap rebuild restores ordinary chart and committed exam';
  }
  let rebuilt = false;
  const rebuild = replay.revealCommittedByReload.bind(replay);
  replay.revealCommittedByReload = async (bar, valid) => {
    assert(controller.writer.record.account.exam.cursor === bar.timestamp, 'gap bar was not committed before rebuild');
    rebuilt = true;
    return rebuild(bar, valid);
  };
  const steps = await app.replay.step(1);
  assert(steps === 1 && rebuilt && replay.cursor === next.timestamp,
    `controlled replay did not cross gap: steps=${steps} rebuilt=${rebuilt} cursor=${replay.cursor} status=${controller.sim?.suspendReason}`);
  assert(await app.replay.step(1) === 1, 'controlled replay failed after gap rebuild');
  assert(controller.writer.record.account.exam.cursor === app.replay.cursor, 'post-gap cursor was not committed');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave gap exam');
  return 'PASS: isolated committed chart rebuild across a year-long gap';
}

export async function runGapFailure() { return runGap(true); }

export async function setupSplit() {
  await setup();
  const bars = Array.from({ length: 1500 }, (_, i) => ({ timestamp: start + i * 60000,
    open: 4000 + i, high: 4001 + i, low: 3999 + i, close: 4000 + i, volume: 0 }));
  const data = encode(bars), chunk = { year: 2026, key: 'fixture/split-gc', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  await putChunk(chunk.key, data);
  await saveProfile({ id: 'NQ-1m', symbol: 'NQ', period: { span: 1, type: 'minute' }, recordBytes: 28,
    priceScale: 1000, zeroVolume: true, bars: bars.length, bytes: data.byteLength, first: chunk.first, last: chunk.last, chunks: [chunk] });
  await kvSet('ui:profile', 'GC-1m');
  await kvSet('ui:tabs', [{ id: 'split-test', name: 'split', layout: '2v', periods: ['1m', '1m'], symbols: ['GC-1m', 'NQ-1m'], period: '1m' }]);
}

export async function runSplit() {
  await waitFor(() => window.__UI_READY__, 'split application boot');
  const app = window.__APP__;
  assert(app.workspace.cells.length === 2, 'split layout was not restored');
  assert(app.workspace.cells[0].profile.id === 'GC-1m' && app.workspace.cells[1].profile.id === 'NQ-1m', 'split symbols were overwritten on startup');
  return 'PASS: saved split symbols restored independently';
}

export async function runSplitAudit() {
  const app = window.__APP__, cells = app.workspace.cells;
  await cells[1].app.switchPeriod('5m');
  const cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  const loads = cells[1].app.stats.loads;
  const inspect = () => ({ primary: app.replay.cursor, secondaryVisible: cells[1].app.chart.replay.state.cursorTime,
    secondaryReported: cells[1].replay.cursor, secondaryBar: cells[1].app.lastBar() });
  const before = inspect(), steps = await app.replay.step(1), after = inspect();
  assert(before.secondaryBar.close === 4100, 'initial secondary bar disclosed future');
  assert(steps === 1 && after.primary === cursor + 60000 && after.secondaryBar.close === 4101, 'secondary bar is not aligned with the primary cursor');
  for (let i = 2; i <= 7; i++) {
    assert(await app.replay.step(1) === 1 && cells[1].replay.cursor === cursor + i * 60000,
      'secondary replay lost the clock at a higher-timeframe boundary');
    assert(cells[1].app.lastBar()?.close === (4100 + i), 'secondary replay revealed the wrong partial candle');
  }
  assert(cells[1].app.stats.loads === loads, 'secondary replay reloaded an already-covered window');
  return JSON.stringify({ before, steps, after });
}

export async function runHealAudit() {
  const app = window.__APP__, cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === cursor, 'audit cursor');
  const chart = app.app, oldSeek = chart.seek;
  let target = null;
  chart.seek = async ts => { target = ts; };
  try { chart._controlledRebuild = true; app.replay.emit(); }
  finally { chart._controlledRebuild = false; chart.seek = oldSeek; }
  assert(target === null, 'status healing tried to seek during replay');
  return JSON.stringify({ cursor, target, deltaMinutes: target == null ? null : (target - cursor) / 60000 });
}

export async function setupSymbols() { await setupSplit(); await kvSet('ui:tabs', null); }

export async function runSymbolAudit() {
  const app = window.__APP__, cursor = start + 100 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === cursor, 'symbol audit cursor');
  const account = app.trade, oldBar = app.app.lastBar();
  const opened = account.openMarket('long', oldBar.close, oldBar, { sl: oldBar.close * 0.9 });
  assert(opened.ok, 'ordinary position did not open');
  const switched = await window.__TT_PICK_PROFILE__('NQ-1m');
  assert(switched === false && app.profile.id === 'GC-1m' && app.trade === account && app.trade.pos, 'switching symbols with a position was not blocked');
  return JSON.stringify({ symbol: app.profile.symbol, sameAccount: app.trade === account,
    position: app.trade.pos, chartPrice: app.app.lastBar()?.close });
}

export async function runPeriodAudit() {
  const app = window.__APP__, cursor = start + 102 * 60000;
  await app.replay.setStart(cursor, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === cursor, 'period audit cursor');
  const choose = key => document.querySelector(`#periods button[data-key="${key}"]`).onclick();
  const loads = app.app.stats.loads;
  await choose('5m');
  assert(app.app.stats.loads === loads + 1, 'switching the replay period reloaded twice');
  assert(app.replay.cursor === cursor && app.app.lastBar()?.timestamp === cursor - 2 * 60000 && app.app.lastBar()?.close === 2001.02, 'period switch failed to restore the forming bar');
  const first = choose('1h');
  await new Promise(resolve => setTimeout(resolve, 10));
  await Promise.all([first, choose('5m')]);
  assert(app.app.periodKey === '5m' && app.draw.periodKey === '5m' &&
    app.tabs.find(tab => tab.id === app.activeTab)?.period === '5m', 'rapid switching saved the wrong period');
  await choose('1m');
  const { CUSTOM_INDS } = await import('../app/src/customIndicators.js');
  for (const tpl of CUSTOM_INDS) app.app.createIndicator({ name: tpl.name });
  async function verifyOrdinaryIndicators() {
    await waitFor(() => {
      const bars = app.app.bars.allBars(), time = bars.at(-1)?.timestamp;
      const indicators = app.app.indicators();
      return bars.length && CUSTOM_INDS.every(tpl => {
        const indicator = indicators.find(h => h.nativeType === 'TT_' + tpl.name);
        const expected = tpl.calc(bars, { calcParams: tpl.calcParams || [] }).at(-1);
        return JSON.stringify(indicator?.valueAt(time)) === JSON.stringify(expected);
      });
    }, 'ordinary native indicator values agree with disclosed bars');
    const mounted = app.app.chart.inspect().indicators;
    assert(CUSTOM_INDS.every(tpl => mounted.some(h => h.nativeType === 'TT_' + tpl.name && h.series.line === tpl.figures.length)),
      'native ordinary indicator series were not mounted');
  }
  await verifyOrdinaryIndicators();
  assert(await app.replay.step(2) === 2, 'replay stalled with ordinary native indicators');
  await verifyOrdinaryIndicators();
  await choose('5m');
  await verifyOrdinaryIndicators();
  await choose('1m');
  await verifyOrdinaryIndicators();
  for (const tpl of CUSTOM_INDS) app.app.removeIndicator({ name: tpl.name });
  const end = start + 1499 * 60000;
  const [next] = await app.replay.source.nextBars(end, 1);
  await app.replay.setStart(end, { enter: true });
  const primary = app.replay.primary, onTick = primary.onTick, revealed = [];
  primary.onTick = (...args) => { revealed.push(args[0].timestamp); onTick(...args); };
  try {
    assert(await app.replay.step(1) === 1 && app.replay.cursor === next.timestamp, 'ordinary replay did not cross the gap');
  } finally {
    primary.onTick = onTick;
  }
  const known = app.app.bars.allBars();
  assert(revealed.length === 1 && revealed[0] === next.timestamp &&
    known.length === 1 && known[0].timestamp === next.timestamp, 'gap rebuild carried stale candles or disclosed future ones');
  await waitFor(() => {
    const view = app.app.chart.getVisibleRange();
    return view && view.from <= next.timestamp && view.to >= next.timestamp;
  }, 'replay viewport shows the first candle after the gap');
  return 'PASS: period switching, rapid selection, ordinary native indicator values, and the gap viewport';
}

export async function runDashboard() {
  const body = document.body, root = document.documentElement;
  const initial = getComputedStyle(body).getPropertyValue('--vela-bg').trim();
  assert(initial === '#151619', `dashboard is not using Vela dark: ${initial}`);
  const button = document.querySelector('[aria-label="切换明暗"]');
  assert(button, 'dashboard theme button not found');
  button.click();
  await waitFor(() => root.dataset.mode === 'light', 'dashboard light theme');
  assert(getComputedStyle(body).getPropertyValue('--vela-bg').trim() === '#ffffff', 'dashboard Vela theme did not become light');
  button.click();
  await waitFor(() => root.dataset.mode === 'dark', 'dashboard dark theme');
  assert(getComputedStyle(body).getPropertyValue('--vela-bg').trim() === '#151619', 'dashboard Vela theme did not return to dark');
  const nav = hash => document.querySelector(`.db-nav a[href="${hash}"]`).click();
  const $ = id => document.getElementById(id);
  const dashboardOnly = () => location.pathname.endsWith('/dashboard.html') && !document.getElementById('chart');
  nav('#help');
  await waitFor(() => $('dbShortcuts').getBoundingClientRect().height > 0, 'tutorial appears without chart');
  assert(dashboardOnly() && $('dbShortcuts').textContent.includes('播放 / 暂停回放'), 'tutorial left the dashboard');
  nav('#data');
  await waitFor(() => $('profileList')?.textContent.includes('GC'), 'data lists imported market profiles');
  assert(dashboardOnly() && $('csvGo').getBoundingClientRect().height > 0, 'data manager left the dashboard');
  const dt = new DataTransfer();
  dt.items.add(new File(['datetime,open,high,low,close,volume\n2026-01-05T15:00:00Z,10,11,9,10,0\n2026-01-05T15:01:00Z,10,11,9,10,0\n'], 'DEMO.csv'));
  $('csvSymbol').value = 'DEMO';
  $('csvFile').files = dt.files;
  $('csvFile').dispatchEvent(new Event('change'));
  $('csvGo').click();
  await waitFor(() => $('csvMsg').textContent.includes('ES、NQ、GC'), 'unsupported CSV was rejected');
  $('csvSymbol').value = 'ES';
  $('csvFile').files = dt.files;
  $('csvFile').dispatchEvent(new Event('change'));
  $('csvGo').click();
  await waitFor(() => $('profileList').textContent.includes('ES'), 'supported CSV updates the data page');
  assert(dashboardOnly(), 'CSV import opened the chart');
  nav('#home');
  await waitFor(() => $('dbInstruments').getBoundingClientRect().height > 0 && $('dbInstruments').textContent.includes('ES'), 'console shows the new profile');
  $('dbNewRun').click();
  assert(![...$('newRunSymbol').options].some(option => option.value === 'DEMO-1m'),
    'new backtest offered a non-prop symbol');
  $('newRunCancel').click();
  const { SessionStore } = await import('../app/src/session.js');
  const store = new SessionStore();
  const newer = await store.create({ symbol: 'GC', name: '开盘结构', period: '5m', startTs: start });
  const older = await store.create({ symbol: 'GC', name: '前日复盘', period: '1m', startTs: start });
  for (const [session, net, offset] of [[newer, 120, 12], [older, -40, 5]]) {
    const trade = { side: 'long', entry: 2000, exit: 2000 + net, qty: 1, pnl: net, openTs: start,
      closeTs: start + offset * 60000, rMultiple: net / 100 };
    Object.assign(session, { profileId: 'GC-1m', isolatedDrawings: true, initialCapital: 100000, trades: [trade],
      lastReviewedAt: Date.now() + offset, cursor: start + (offset + 1) * 60000 });
    await store.save(session);
  }
  await store.end(older);
  const blank = await store.create({ symbol: 'GC' });
  await kvSet('ui:tabs', [{ id: 'ordinary-test', name: '普通图表', layout: '2v', periods: ['1m', '15m'] }]);
  await kvSet('ui:profile', 'DEMO-1m');
  globalThis.sessionStorage.setItem('dashboard-audit:ordinary', newer.id);
  globalThis.sessionStorage.setItem('dashboard-audit:older', older.id);
  globalThis.sessionStorage.setItem('dashboard-audit:blank', blank.id);
  return 'PASS: dashboard theme, tutorial, data import and new backtest setup';
}

export async function removeBlankSession() {
  const { SessionStore } = await import('../app/src/session.js');
  await new SessionStore().remove(globalThis.sessionStorage.getItem('dashboard-audit:blank'));
}

export async function preparePfPage() {
  const $ = id => document.getElementById(id);
  const { getActiveExam } = await import('../app/src/propFirmStore.js');
  assert(location.pathname.endsWith('/propfirm.html') && !$('dbPfForm').closest('dialog') && !$('chart') && $('dbPfRange').hidden,
    'PF setup is not a separate page');
  $('dbPfSymbol').value = 'GC-1m';
  $('dbPfSymbol').dispatchEvent(new Event('change'));
  $('dbPfForm').querySelector('[value="range"]').click();
  assert(!$('dbPfRange').hidden, 'range mode does not ask for dates');
  $('dbPfStart').value = '2026-01-05';
  $('dbPfEnd').value = '2026-01-06';
  $('dbPfSubmit').click();
  await waitFor(() => $('dbPfStatus').textContent.includes('至少需要一年') && !$('dbPfSubmit').disabled, 'short range rejected');
  assert(location.pathname.endsWith('/propfirm.html') && !(await getActiveExam()), 'invalid range entered the chart');
  $('dbPfEnd').value = '2027-01-05';
  $('dbPfMicro').click();
  $('dbPfTag').value = '首页模拟考核';
  $('dbPfSubmit').click();
  assert($('dbPfRulesDialog').open && $('dbPfRulesConfirm').disabled && !await getActiveExam(), 'opening the rules created an account or allowed an unchecked confirmation');
  const confirmRect = $('dbPfRulesConfirm').getBoundingClientRect();
  assert(confirmRect.height > 0 && confirmRect.bottom <= innerHeight, 'the confirmation footer is clipped on a narrow screen');
  $('dbPfRulesCancel').click();
  assert(!$('dbPfRulesDialog').open && !await getActiveExam(), 'cancelling the rules created an account');
  $('dbPfSubmit').click();
  $('dbPfRulesAck').click();
  assert(!$('dbPfRulesConfirm').disabled, 'agreeing to the rules did not enable claiming the account');
  return 'PASS: standalone PF page validates settings and requires acknowledgement before claiming';
}

export async function seedPfSelectionProfiles() {
  const { getProfile } = await import('../app/src/db.js');
  const fixture = await getProfile('GC-1m');
  await saveProfile({ ...fixture, id: 'ES-1m', symbol: 'ES' });
  await saveProfile({ ...fixture, id: 'GC-1m', symbol: 'GC' });
}

export async function assertPfAccountIssued() {
  const $ = id => document.getElementById(id);
  const { getActiveExam } = await import('../app/src/propFirmStore.js');
  const saved = await getActiveExam();
  assert(saved?.account.micro && $('dbPfSuccessDialog').open && !$('dbPfRulesDialog').open && !$('chart'),
    'confirmed claim should open the account card without a chart');
  assert(!$('dbPfActive').hidden && $('dbPfIssuedSize').textContent.includes('40'), 'the account card does not reflect the claimed contract');
  assert(document.querySelector('[data-symbol="NQ"]').disabled && !document.querySelector('[data-symbol="ES"]').disabled,
    'available and missing local contracts are not distinguished');
  globalThis.sessionStorage.setItem('dashboard-audit:pf-issued', JSON.stringify({ id: saved.id, cursor: saved.account.exam.cursor }));
  return 'PASS: account issued and symbol selection stays on the PF page';
}

export async function assertSessionOverview() {
  const $ = id => document.getElementById(id);
  const reportId = globalThis.sessionStorage.getItem('dashboard-audit:older');
  assert($('dbSub').textContent.includes('2 个回测会话'), 'session count is incorrect');
  assert($('dbStartCard').textContent.includes('开盘结构') && $('dbPortfolioNet').textContent.includes('80.00'), 'recent or cumulative P&L is incorrect');
  assert($('dbSessions').textContent.includes('前日复盘') && !$('chart'), 'missing archived session or chart booted on home');
  document.querySelector(`[data-report="${reportId}"]`).click();
  await waitFor(() => !$('dbReportBody').hidden, 'archived session report renders');
  assert($('dbReportTitle').textContent === '前日复盘' && $('reportTrades').textContent.includes('40.00') && !$('chart'), 'report did not show the selected local trade');
  document.querySelector('.db-report-back').click();
  await waitFor(() => $('dbResume').getBoundingClientRect().width > 0, 'back to overview');
  return 'PASS: recent session, cumulative P&L and archived report on the dashboard';
}

export function assertDashboardResume() {
  const app = window.__APP__;
  assert(app.session.id === globalThis.sessionStorage.getItem('dashboard-audit:ordinary') && app.app.periodKey === '5m', 'resume opened a different session or period');
  assert(app.replay.cursor === start + 13 * 60000 && app.trade.trades[0]?.pnl === 120, 'resume lost the saved minute or the account');
  const follower = app.workspace.cells[1];
  assert(follower.app.periodKey === '1m' && follower.app.lastBar()?.timestamp === app.replay.cursor,
    'a follower at the first aggregate candle revealed data after the saved cursor');
  return 'PASS: resume restores the selected account, 5m chart and exact minute cursor';
}

export async function assertDashboardExam(symbol) {
  const app = window.__APP__;
  const { kvGet } = await import('../app/src/db.js');
  const { SessionStore } = await import('../app/src/session.js');
  const record = app.pfController.writer.record;
  const exam = app.pfController.sim.exam;
  const issued = JSON.parse(globalThis.sessionStorage.getItem('dashboard-audit:pf-progress') || globalThis.sessionStorage.getItem('dashboard-audit:pf-issued'));
  assert(record.id === issued.id && exam.cursor === issued.cursor && exam.symbol === symbol && app.profile.symbol === symbol,
    'symbol selection changed the exam, advanced the cursor or opened the wrong chart');
  if (issued.realized != null) assert(record.account.realized === issued.realized, 'continuing the exam changed its P&L');
  assert(record.tag === '首页模拟考核' && app.pfController.sim.micro && exam.mode === 'range', 'the chosen PF settings were lost');
  assert(app.workspace.cells.length === 1 && app.app.periodKey === '1m' && app.app.lastBar().timestamp === exam.cursor, 'PF chart did not open at the saved minute');
  assert((await kvGet('ui:tabs'))[0]?.layout === '2v' && await kvGet('ui:profile') === 'GC-1m', 'PF entry overwrote the ordinary chart preferences');
  assert(await new SessionStore().activeId() === globalThis.sessionStorage.getItem('dashboard-audit:ordinary'), 'PF entry changed the ordinary session');
  return record.id;
}

export async function bookDashboardExamTrade() {
  const app = window.__APP__, controller = app.pfController;
  const $ = id => document.getElementById(id);
  const choose5m = () => document.querySelector('#periods button[data-key="5m"]').onclick();
  await choose5m();
  assert(app.app.periodKey === '1m', 'PF switched to a 5m candle without preceding history');
  assert(await app.replay.step(6) === 6, 'PF could not reach a later 5m candle');
  await choose5m();
  assert(app.app.periodKey === '5m', 'PF did not switch periods with sufficient history');
  for (let step = 0; app.replay.cursor % (5 * 60000) === 0 && step < 5; step++) {
    assert(await app.replay.step(1) === 1, `5m exam replay could not advance: ${app.trade.suspendReason}`);
  }
  const bar = app.trade.exam.lastBar;
  assert(app.app.lastBar().timestamp !== bar.timestamp, 'test must use an unaligned 5m candle');
  if (!$('nativeTradeTicket').hidden) {
    $('btnTrade').click();
    await waitFor(() => !$('tradeTicketSubmit').disabled, 'PF native order ticket ready');
    assert($('nativeTradeTicket').textContent.includes('MES') && $('nativeTradeTicket').textContent.includes('PF 考试'), 'PF ticket showed the wrong contract or account');
    fillNativeTradeField('tradeTicketStop', bar.close - 10);
    fillNativeTradeField('tradeTicketTarget', bar.close + 1);
    $('tradeTicketSubmit').click();
    assert(!$('ttOrderConfirm').hidden && !app.trade.pos && Number($('tradeTicketEntry').value) === bar.close,
      'PF native market order skipped review or showed an aggregate price');
    $('tradeTicketSubmit').click();
    $('closeTrade').click();
  } else {
    $('sl').value = String(bar.close - 10);
    $('tp').value = String(bar.close + 1);
    $('ttBuy').click();
    $('ttOrderSubmit').click();
  }
  assert(app.trade.pos?.openTs === bar.timestamp && app.trade.pos?.entry === bar.close,
    `PF market order did not use the actual minute: ${JSON.stringify({ bar, pos: app.trade.pos,
      cursor: app.replay.cursor, suspended: app.trade.suspended, status: $('stMsg').textContent,
      notice: $('ttOrderNotice')?.textContent, disabled: $('ttBuy').disabled })}`);
  assert(await app.replay.step(1) === 1, 'PF test order did not advance');
  const record = await controller.writer.flush();
  assert(record.account.trades.length === 1 && record.account.realized === 3.78, 'PF P&L did not include the contract and fee rules');
  globalThis.sessionStorage.setItem('dashboard-audit:pf-progress', JSON.stringify({ id: record.id,
    cursor: record.account.exam.cursor, realized: record.account.realized }));
}

export async function seedDashboardChallenge() {
  const first = Date.parse('2026-02-03T05:00:00Z');
  const bars = Array.from({ length: 1440 }, (_, i) => ({ timestamp: first + i * 60000,
    open: 3000, high: 3001, low: 2999, close: 3000, volume: 1 }));
  bars[9 * 60 + 31] = { ...bars[9 * 60 + 31], high: 3006, close: 3006 };
  bars[9 * 60 + 32] = { ...bars[9 * 60 + 32], open: 3006, high: 3006 };
  bars[9 * 60 + 37].high = 3999; // The narrow fixed-hours test closes at 09:37 ET.
  const buffer = encode(bars), last = bars.at(-1).timestamp;
  const chunk = { year: 2026, key: 'challenge-fixture/2026', first, last, bars: bars.length };
  await putChunk(chunk.key, buffer);
  await saveProfile({ id: 'GC-1m', symbol: 'GC', first, last, bars: bars.length, priceScale: 1000, bytes: buffer.byteLength, chunks: [chunk] });
  // 每日挑战现在由服务端下发题面：这里为浏览器自动化准备当日题面 mock
  await saveProfile({ id: 'XAUUSD-1m', symbol: 'XAUUSD', first, last, bars: bars.length, chunks: [chunk] });
  const manifest = await (await fetch('/data/manifest.json')).json();
  const { canonicalSnapshotId } = await import('../app/src/dailyChallenge.js');
  const { dayKeyNow } = await import('../app/src/challenge.js');
  const { etAt } = await import('../app/src/replayModes.js');
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const dataSha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const tradeDay = '2026-02-03', openMin = 570, closeMin = 960;
  const question = {
    issueDay: dayKeyNow(), questionVersion: 1, symbol: 'GC', profileId: 'GC-1m', tradeDay, day: tradeDay,
    startTs: etAt(tradeDay, openMin), endTs: etAt(tradeDay, closeMin),
    year: '2026', dataSha, snapshotId: await canonicalSnapshotId(manifest), openMin, closeMin,
  };
  return question;
}

export function assertChallengeLayout(mobile) {
  const $ = id => document.getElementById(id);
  const rows = [...document.querySelectorAll('.db-challenge-row')];
  assert(location.pathname.endsWith('/challenge.html') && !document.querySelector('dialog') && !$('chart'), 'challenge setup is not a separate page');
  assert(rows.length === 2 && rows[0].getBoundingClientRect().bottom < rows[1].getBoundingClientRect().top,
    'daily and random challenges do not have their own stacked rows');
  assert(getComputedStyle(rows[0]).backgroundColor === getComputedStyle(rows[1]).backgroundColor &&
    getComputedStyle(rows[0]).borderColor === getComputedStyle(rows[1]).borderColor, 'challenge cards use different colors');
  assert(rows.every(row => row.scrollWidth <= row.clientWidth && row.getBoundingClientRect().right <= innerWidth),
    'challenge row overflows the viewport');
  if (!mobile) {
    for (const row of rows) {
      const summary = row.querySelector('.db-challenge-summary').getBoundingClientRect();
      const actions = row.querySelector('.db-challenge-actions').getBoundingClientRect();
      assert(summary.right <= actions.left, 'desktop challenge actions did not stay beside the description');
    }
  }
  const symbols = $('dbChallengeSymbols');
  assert(symbols.querySelector(':checked')?.value === '' && symbols.querySelector('[value="GC"]') &&
    symbols.querySelector('[value="ES"]') && !symbols.querySelector('[value="XAUUSD"]'), 'random options do not reflect supported installed data');
  return `PASS: distinct challenge rows and local contract options at ${innerWidth}px`;
}

export function prepareRandomChallenge() {
  const gc = document.querySelector('#dbChallengeSymbols input[value="GC"]');
  gc.click();
  assert(gc.checked, 'the GC contract was not selected');
}

export async function assertDashboardDailyChallenge() {
  const app = window.__APP__;
  const { dayKeyNow } = await import('../app/src/challenge.js');
  for (const id of ['btnPfPreview', 'btnData', 'btnDataKit', 'wsChallenge', 'wsChallengeKit',
    'btnSession', 'btnSessionKit', 'btnArchive', 'btnArchiveKit', 'wsReport', 'wsReportKit', 'wsJump', 'wsJumpKit']) {
    const control = document.getElementById(id);
    assert(!control?.getClientRects().length, `${id} is visible during the challenge`);
  }
  assert(app.challenge.mode === 'daily' && app.challenge.issueDay === dayKeyNow(), 'daily row opened the wrong challenge mode');
  assert(app.workspace.cells.length === 1 && app.app.periodKey === '1m' && app.app.lastBar().timestamp === app.challenge.startTs,
    'daily row did not open the chosen start candle');
  const $ = id => document.getElementById(id);
  assert(!$('replayDayBar').hidden && $('replayDayHours').textContent.includes('09:30–16:00'), 'missing daily progress strip');
  assert($('date').value === app.challenge.day && $('wsSearchName').textContent === app.challenge.symbol,
    'the chart toolbar disagrees with the drawn trading day or contract');
  const initial = $('replayDayProgress').value;
  await app.replay.step(2);
  assert($('replayDayProgress').value > initial && $('replayDayRemaining').textContent.includes('28 分'), 'daily progress did not follow the replay clock');
  const bar = app.app.lastBar();
  if (!$('nativeTradeTicket').hidden) {
    $('btnTrade').click();
    await waitFor(() => !$('tradeTicketSubmit').disabled, 'daily native order ticket ready');
    assert($('nativeTradeTicket').textContent.includes('挑战'), 'daily ticket displayed the wrong account');
    fillNativeTradeField('tradeTicketStop', bar.close - 2);
    $('tradeTicketSubmit').click();
    assert(!$('ttOrderConfirm').hidden && !app.trade.pos, 'daily native market order skipped review');
    // Keep this fixture open until the closing deadline, using the optional no-TP order.
    fillNativeTradeField('tradeTicketTarget', '');
    assert($('ttHitTP').hidden && !$('tradeTicketSubmit').disabled, 'clearing optional TP did not remove its draft line');
    $('tradeTicketSubmit').click();
    assert(app.trade.pos?.entry === bar.close && app.trade.pos?.sl === bar.close - 2 && app.trade.pos?.tp == null,
      'daily native order did not use the selected stop, cleared target and minute price');
    assert($('nativeTradeTicket').querySelector('.trade-ticket-position-heading').textContent.includes('多头'),
      'daily native positions view did not show the opened trade');
    $('closeTrade').click();
  } else assert(app.trade.openMarket('long', bar.close, bar, { sl: bar.close - 2 }).ok, 'daily position was rejected');
  assert(await app.replay.step(1) === 1, 'daily replay did not advance');
  globalThis.sessionStorage.setItem('daily-resume-test', JSON.stringify({ cursor: app.replay.cursor, id: app.challenge.run.attemptId }));
  return 'PASS: daily action starts a challenge and commits a position';
}

export function assertResumedDailyChallenge() {
  const app = window.__APP__, saved = JSON.parse(globalThis.sessionStorage.getItem('daily-resume-test'));
  assert(app.challenge.run.attemptId === saved.id && app.replay.cursor === saved.cursor && app.trade.pos?.sl === 2998,
    'daily challenge did not restore the same attempt, cursor and position');
  return 'PASS: daily challenge restored the same attempt, replay cursor and open position';
}

export async function advanceDailyToCutoff() {
  const app = window.__APP__, challenge = app.challenge;
  if (challenge.active) {
    if (app.app.periodKey === '1m') {
      const current = challenge.account.challengeBar;
      const order = challenge.account.placeLimit('long', current.close - 10, current, { sl: current.close - 12, qty: 1 });
      assert(order?.id, 'could not prepare an unfilled order for settlement');
      await document.querySelector('#periods button[data-key="5m"]').onclick();
      assert(app.app.periodKey === '5m', 'could not switch the daily challenge to 5m');
    }
    const advanced = await app.replay.step(40);
    assert(advanced > 0 || !challenge.active, `daily challenge stopped before automatic settlement: ${JSON.stringify({
      cursor: app.replay.cursor, through: app.replay.primary.revealedThrough,
      lastTs: challenge.lastTs, execution: challenge.account.challengeBar?.timestamp,
      engine: app.app.chart.replay.state, status: document.getElementById('stMsg').textContent,
    })}`);
  }
  if (challenge.active) return false;
  const account = challenge.account, last = account.trades.at(-1);
  const closeBar = await app.replay.source.prevBar(challenge.endTs);
  assert(!account.pos && account.readOnly && !account.orders.some(o => !o.done), 'daily cutoff left an active position or order');
  assert(last?.why === 'challenge-close' && last.closeTs === closeBar.timestamp && last.exit === closeBar.close,
    `daily cutoff did not settle at the final eligible minute: ${JSON.stringify({last, closeBar})}`);
  assert(document.getElementById('replayDayRemaining').textContent === '已结算', 'daily progress did not show settlement');
  assert(!document.getElementById('tradeTicketSubmit') || document.getElementById('tradeTicketSubmit').disabled,
    'settled challenge left native order entry enabled');
  return true;
}

export function prepareDayBacktest(kind) {
  const $ = id => document.getElementById(id);
  $('dbNewRun').click();
  $('newRunName').value = `${kind} 浏览器回测`;
  $('newRunSymbol').value = 'GC-1m';
  $('newRunSymbol').dispatchEvent(new Event('change'));
  $('newRunMode').value = kind;
  $('newRunMode').dispatchEvent(new Event('change'));
  assert($('newRunStartField').hidden && !$('newRunStart').required, 'single-day mode still requires a manual date');
  assert($('newRunHours').hidden === (kind === 'random'), 'fixed hours visibility is wrong');
  if (kind === 'session') $('newRunHourEnd').value = '09:37';
}

export async function prepareContinuousBacktest() {
  const { kvGet } = await import('../app/src/db.js');
  const tabs = await kvGet('ui:tabs');
  await kvSet('ui:tabs', tabs.map(tab => ({ ...tab, layout: '1', periods: ['1m'], symbols: ['GC-1m'], period: '1m' })));
  await kvSet('ui:split', { key: '1', periods: ['1m'] });
  const $ = id => document.getElementById(id);
  $('dbNewRun').click();
  $('newRunName').value = '连续回放归档测试';
  $('newRunSymbol').value = 'GC-1m';
  $('newRunSymbol').dispatchEvent(new Event('change'));
  $('newRunMode').value = 'continuous';
  $('newRunMode').dispatchEvent(new Event('change'));
}

export async function assertLegacyChallengeCutoffRestoresSession() {
  const app = window.__APP__;
  assert(app.replayMode && app.workspace.cells.length === 1 && app.app.periodKey === '1m' && !app.trade.pos,
    'ordinary fixture is not ready for a challenge');
  const previous = { account: app.trade, cursor: app.replay.cursor, cutoff: app.app.replayEndTs };
  document.getElementById('chRandom').click();
  await waitFor(() => app.challenge?.active || !app._challengeStarting, 'open challenge from ordinary replay');
  assert(app.challenge?.active, `ordinary challenge could not start: ${document.getElementById('chStatus').textContent}`);
  const challenge = app.challenge, bar = challenge.account.challengeBar;
  assert(challenge.account.openMarket('long', bar.close, bar, { sl: bar.close - 2 }).ok, 'challenge entry failed');
  challenge.endTs = bar.timestamp + 60000;
  challenge.lastTs = bar.timestamp;
  await app.replay.step(1);
  assert(!challenge.active && challenge.account.trades.at(-1)?.why === 'challenge-close', 'challenge did not settle at cutoff');
  assert(app.trade === previous.account && app.replay.cursor === previous.cursor && app.app.replayEndTs === previous.cutoff,
    'challenge settlement did not restore the previous account, cursor and coverage');
  return 'PASS: automatic challenge settlement restores the ordinary replay and its original data range';
}

export async function prepareContinuousArchive() {
  const app = window.__APP__;
  assert(!app._dayWindow && document.getElementById('replayDayBar').hidden, 'continuous session used the single-day progress strip');
  const { SessionStore } = await import('../app/src/session.js');
  const note = '在图表仍打开时保存的备注';
  await new SessionStore().updateMeta(app.session.id, { note });
  const bar = app.app.lastBar();
  assert(app.trade.openMarket('long', bar.close, bar, { sl: bar.close - 2 }).ok, 'could not open test position');
  assert(app.trade.closePos(bar.close, bar), 'could not close test position');
  await app._tradeSave;
  assert((await app.store.get(app.session.id)).note === note, 'chart trade save overwrote the report note');
}

export async function assertContinuousArchived() {
  const app = window.__APP__;
  const saved = await app.store.get(app.session.id);
  assert(saved?.endedAt && saved.trades.length === 1 && app.trade.readOnly, 'continuous archive did not preserve the ledger and freeze the account');
  globalThis.sessionStorage.setItem('dashboard-audit:finished', saved.id);
  return 'PASS: a visible continuous-replay control archives the account with its trades';
}

export async function assertReportManagement() {
  const $ = id => document.getElementById(id);
  const { SessionStore } = await import('../app/src/session.js');
  const id = globalThis.sessionStorage.getItem('dashboard-audit:finished');
  const name = '已复盘的连续回放', note = '记录入场与出场偏差';
  assert($('dbSessionNote').value === '在图表仍打开时保存的备注', 'report did not load the previously saved note');
  $('dbSessionName').value = name;
  $('dbSessionNote').value = note;
  $('dbSessionMeta').requestSubmit();
  await waitFor(() => !$('dbReportFields').disabled && $('dbReportTitle').textContent === name, 'save report note');
  const session = await new SessionStore().get(id);
  assert(session.note === note && session.name === name, 'the report did not save the correct session');

  const realAnchorClick = HTMLAnchorElement.prototype.click, realPrint = window.print;
  const downloads = [];
  let printed = '';
  HTMLAnchorElement.prototype.click = function () {
    downloads.push({ name: this.download, data: fetch(this.href).then(response => response.text()) });
  };
  window.print = () => {
    assert(document.body.classList.contains('printing-session-report'), 'print layout is not active');
    printed = $('reportRoot').textContent;
    window.dispatchEvent(new Event('afterprint'));
  };
  try {
    for (const [button, ext] of [['dbSessionJson', 'json'], ['dbSessionCsv', 'csv']]) {
      assert($(button).getClientRects().length, `${ext} export is hidden`);
      $(button).click();
      await waitFor(() => !$('dbReportFields').disabled, `${ext} export finished`);
      assert(downloads.at(-1)?.name.endsWith(`.${ext}`), `missing ${ext} export`);
    }
    assert(JSON.parse(await downloads[0].data).note === note && (await downloads[1].data).split('\n').length === 2,
      'downloads do not contain the selected session metadata or trade');
    assert($('dbSessionPrint').getClientRects().length, 'print action is hidden');
    $('dbSessionPrint').click();
    await waitFor(() => printed.includes(note), 'printed report contains this session');
  } finally {
    HTMLAnchorElement.prototype.click = realAnchorClick;
    window.print = realPrint;
  }
  return 'PASS: the session report saves notes and exports JSON, CSV and printable content';
}

export async function assertSingleSessionDeleted() {
  const { SessionStore } = await import('../app/src/session.js');
  const store = new SessionStore(), id = globalThis.sessionStorage.getItem('dashboard-audit:finished');
  assert(await store.get(id) === null && (await store.list()).length >= 2, 'deleting one report did not preserve the other backtests');
  return 'PASS: single-session delete preserves other archives';
}

async function assertOrderConfirmation(app) {
  const $ = id => document.getElementById(id);
  const sim = app.trade;
  const priceText = () => $('ttOrderConfirm').querySelector('.tt-chip-px').textContent;
  const targetPrice = () => app.app.chart.drawings.toJSON().drawings.find(d => /^TP /.test(d.text?.value || ''))?.anchors?.[0]?.price;
  const confirm = () => $('ttOrderSubmit').click();
  $('btnTrade').click();
  assert($('tpBalance').textContent.startsWith('US$') && $('tpEquity').textContent.startsWith('US$') &&
    $('tpFloat').textContent === 'US$0.00', 'account stats (balance/equity/floating) are missing or wrong');
  if (!$('nativeTradeTicket').hidden) {
    assert($('tradeTicketQty')?.getClientRects().length && $('tradeTicketSubmit')?.dataset.slot === 'button',
      'native order ticket did not mount visible Vela UI controls');
    const choose = (id, text) => [...$(id).querySelectorAll('button')].find(button => button.textContent.trim() === text).click();
    choose('tradeTicketDirection', '卖出');
    choose('tradeTicketTypes', '限价');
    await waitFor(() => !$('tradeTicketEntry').closest('label').hidden && $('tradeTicketSubmit').textContent.includes('卖出'), 'native side and order type selection');
    fillNativeTradeField('tradeTicketQty', 2);
    fillNativeTradeField('tradeTicketEntry', 3020);
    fillNativeTradeField('tradeTicketStop', 3025);
    $('tradeTicketSubmit').click();
    assert(!$('ttOrderConfirm').hidden && priceText() === '3,020.00' && !sim.orders.length,
      `native ticket did not create a chart order draft: ${JSON.stringify({price: priceText(), hidden: $('ttOrderConfirm').hidden,
        form: [$('tradeTicketQty').value, $('tradeTicketEntry').value, $('tradeTicketStop').value],
        submit: $('tradeTicketSubmit').textContent, disabled: $('tradeTicketSubmit').disabled, notice: $('tradeTicketNotice').textContent,
        status: $('stMsg').textContent, orders: sim.orders.length})}`);
    assert(Number($('tradeTicketTarget').value) === targetPrice(), 'native ticket did not show the chart default TP');
    fillNativeTradeField('tradeTicketStop', '');
    assert($('tradeTicketSubmit').disabled && $('ttOrderSubmit').disabled, 'cleared native stop did not block order submission');
    fillNativeTradeField('tradeTicketStop', 3030);
    const entryHit = $('ttHitEntry'), projector = app.app.chart.renderer.renderer.drawingProjector();
    const base = $('chart').getBoundingClientRect().top;
    for (const [event, price] of [['pointerdown', 3020], ['pointermove', 3022], ['pointerup', 3022]]) {
      entryHit.dispatchEvent(new PointerEvent(event, { pointerId: 12, button: 0, clientY: base + projector.yOf(price, 'price') }));
    }
    assert(Number($('tradeTicketEntry').value) !== 3020 && !$('tradeTicketSubmit').disabled,
      'dragged chart price did not update the native ticket');
    const requested = Number($('tradeTicketEntry').value);
    const requestedTp = Number($('tradeTicketTarget').value);
    assert(requestedTp === targetPrice() && requestedTp < requested, 'entry drag did not update the default TP on the correct side');
    $('tradeTicketSubmit').click();
    assert(sim.orders.length === 1 && sim.orders[0].price === requested && sim.orders[0].sl === 3030 && sim.orders[0].qty === 2 &&
      sim.orders[0].tp === requestedTp && targetPrice() === requestedTp,
      'native ticket submitted a different order than its reviewed draft');
    const ordersTab = [...$('tradeTicketTabs').querySelectorAll('button')].find(button => button.textContent.includes('挂单'));
    ordersTab.click();
    const cancelButton = () => $('nativeTradeTicket').querySelector('button[aria-label^="撤销挂单"]');
    await waitFor(() => cancelButton()?.getClientRects().length, 'native working-order cancellation');
    const cancel = cancelButton();
    cancel.click();
    assert(!sim.orders.length, 'native working-order cancellation did not reach the local account');
    choose('tradeTicketTypes', '止损限价');
    await waitFor(() => !$('tradeTicketLimit').closest('label').hidden, 'native stop-limit type selection');
    fillNativeTradeField('tradeTicketEntry', 2998);
    fillNativeTradeField('tradeTicketLimit', 3000);
    fillNativeTradeField('tradeTicketStop', 3030);
    $('tradeTicketSubmit').click();
    assert(priceText() === '2,998.00 → 3,000.00' && !sim.orders.length, 'native stop-limit draft omitted its trigger or limit');
    fillNativeTradeField('tradeTicketLimit', 3001);
    const stopLimitTp = targetPrice();
    $('tradeTicketSubmit').click();
    assert(sim.orders.at(-1)?.kind === 'stopLimit' && sim.orders.at(-1).price === 2998 && sim.orders.at(-1).limit === 3001 &&
      sim.orders.at(-1).tp === stopLimitTp && targetPrice() === stopLimitTp,
      'native stop-limit confirmation did not preserve both prices');
    $('tradeTicketCancelAll').click();
    assert(!sim.orders.length, 'native cancel-all did not cancel the stop-limit order');
    choose('tradeTicketTypes', '市价');
    await waitFor(() => $('tradeTicketEntry').closest('label').hidden, 'native market type selection');
    $('tradeTicketSubmit').click();
    assert(!$('ttOrderConfirm').hidden && !sim.pos, 'native market order bypassed review');
    const marketTp = targetPrice();
    assert(Number.isFinite(marketTp) && marketTp < app.app.lastBar().close, 'market draft did not show a valid default TP');
    $('tradeTicketSubmit').click();
    assert(sim.pos?.tp === marketTp && targetPrice() === marketTp, 'market confirmation lost the default TP');
    $('tradeTicketFlat').click();
    assert(!sim.pos, 'native market test position did not close');
    $('tradeTicketSubmit').click();
    $('tradeTicketCancel').click();
    assert($('ttOrderConfirm').hidden, 'native cancel did not dismiss the chart draft');
  } else assert($('qty')?.getClientRects().length, 'quantity input is not visible in the trade panel');
  $('qty').value = '3';
  $('qty').dispatchEvent(new Event('change', { bubbles: true }));
  $('limitPrice').value = '3020';
  $('limitSell').click();
  assert(document.querySelector('#ttOrderConfirm .tt-chip-qty').textContent.trim() === '3',
    'panel quantity input did not drive the order draft quantity');
  assert($('ttOrderConfirm').getClientRects().length && priceText() === '3,020.00', 'limit confirmation did not show the requested price');
  assert(!$('ttOrderStop') && !$('ttOrderTarget'), 'order confirmation still shows stop/target inputs');
  assert(!$('ttOrderSubmit').disabled, 'order confirmation should be enabled with default lines');
  assert(!$('ttHitEntry').hidden && !$('ttHitSL').hidden && !$('ttHitTP').hidden,
    'limit draft did not show draggable entry/SL/TP lines');
  {
    const labels = (app.app.chart.drawings.toJSON().drawings || []).map(d => String(d.text?.value || ''));
    assert(labels.some(v => /^SL .+-1\.0R$/.test(v)) && labels.some(v => /^TP .+\+\d+\.\dR$/.test(v)),
      'SL/TP lines do not show R multiples: ' + labels.filter(v => /^(SL|TP) /.test(v)).join(' | '));
  }
  $('ttOrderCancel').click();
  assert($('ttOrderConfirm').hidden && !sim.orders.length, 'cancel submitted the draft limit order');
  $('limitSell').click();
  const previewTp = targetPrice();
  confirm();
  assert(sim.orders.length === 1 && sim.orders[0].price === 3020 && sim.orders[0].sl > 3020 &&
    sim.orders[0].tp === previewTp && Number.isFinite(previewTp) && targetPrice() === previewTp,
    'limit confirmation lost the displayed take-profit price');
  assert(sim.orders[0].sl !== undefined, 'limit order missing its default stop');
  $('cancelOrders').click();

  const { placeLimitAtPrice } = await import('../app/src/trade-ui.js');
  placeLimitAtPrice('long', 2990);
  assert(!$('ttOrderConfirm').hidden && !sim.orders.length, 'chart limit order did not wait for confirmation');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert($('ttOrderConfirm').hidden && !sim.orders.length, 'Escape did not dismiss the chart order draft');

  {
    // 限价草稿：入场线 + 止损 + 止盈三条线都可拖动
    $('limitPrice').value = '3020';
    $('limitSell').click();
    const entryHit = $('ttHitEntry');
    assert(!entryHit.hidden && entryHit.getClientRects().length, 'limit draft entry drag handle is missing');
    const host = $('chart'), projector = app.app.chart.renderer.renderer.drawingProjector();
    const yOf = price => host.getBoundingClientRect().top + projector.yOf(price, 'price');
    const drag = (type, price) => entryHit.dispatchEvent(new PointerEvent(type, { pointerId: 2, button: 0, clientY: yOf(price) }));
    drag('pointerdown', 3020);
    drag('pointermove', 3026);
    drag('pointerup', 3026);
    assert(priceText() !== '3,020.00' && Number.isFinite(Number(priceText().replace(/[^0-9.]/g, ''))) &&
      $('ttOrderConfirm').getClientRects().length, 'dragging the limit entry line did not update the draft price');
    $('ttOrderCancel').click();
  }

  {
    $('ordKind').value = 'stopLimit';
    $('limitPrice').value = '2998';
    $('ordLimit').value = '3000';
    $('limitSell').click();
    const entryHit = $('ttHitEntry');
    const projector = app.app.chart.renderer.renderer.drawingProjector();
    const base = $('chart').getBoundingClientRect().top;
    for (const [type, price] of [['pointerdown', 3000], ['pointermove', 3001], ['pointerup', 3001]]) {
      entryHit.dispatchEvent(new PointerEvent(type, { pointerId: 5, button: 0, clientY: base + projector.yOf(price, 'price') }));
    }
    const previewTp = targetPrice();
    confirm();
    const order = sim.orders.at(-1);
    assert(order?.kind === 'stopLimit' && order.price === 2998 && order.limit !== 3000 &&
      order.tp === previewTp && Number.isFinite(previewTp) && order.tp < order.limit && targetPrice() === previewTp,
      'dragging the stop-limit entry changed its trigger or lost the reviewed TP');
    $('cancelOrders').click();
    $('ordKind').value = 'limit';
  }

  $('sell').click();
  assert(priceText() === '3,000.00' && !sim.pos, 'market order did not wait for confirmation');
  assert(!$('ttOrderSubmit').disabled, 'market confirmation should be enabled with default lines');
  const host = $('chart'), projector = app.app.chart.renderer.renderer.drawingProjector();
  const clientY = price => host.getBoundingClientRect().top + projector.yOf(price, 'price');
  const dragHit = (hit, id, price, fpId = 1) => hit.dispatchEvent(
    new PointerEvent(id, { pointerId: fpId, button: 0, clientY: clientY(price) }));
  {
    const hit = $('ttHitSL');
    assert(!hit.hidden && hit.getClientRects().length, 'market draft stop drag handle is missing');
    dragHit(hit, 'pointerdown', 3002, 1);
    dragHit(hit, 'pointermove', 3003, 1);
    dragHit(hit, 'pointerup', 3003, 1);
    const tpHit = $('ttHitTP');
    assert(!tpHit.hidden && tpHit.getClientRects().length, 'market draft take-profit drag handle is missing');
    dragHit(tpHit, 'pointerdown', 2996, 3);
    dragHit(tpHit, 'pointermove', 2990, 3);
    dragHit(tpHit, 'pointerup', 2990, 3);
  }
  await app.replay.step(1);
  confirm();
  assert(!sim.pos && priceText() === '3,006.00' && !$('ttOrderConfirm').hidden,
    `the updated market price did not re-quote the draft: ${JSON.stringify({price: priceText(), hidden: $('ttOrderConfirm').hidden,
      disabled: $('ttOrderSubmit').disabled, pos: sim.pos, current: app.app.lastBar()?.close, notice: $('ttOrderNotice').textContent,
      ticketNotice: $('tradeTicketNotice')?.textContent})}`);
  dragHit($('ttHitSL'), 'pointerdown', 3006, 4);
  dragHit($('ttHitSL'), 'pointermove', 3014, 4);
  dragHit($('ttHitSL'), 'pointerup', 3014, 4);
  {
    const qtySpan = document.querySelector('#ttOrderConfirm .tt-chip-qty');
    assert(qtySpan?.getAttribute('role') === 'button', 'order chip quantity is not clickable');
    qtySpan.click();
    const input = $('ttOrderQtyInput');
    assert(input, 'clicking quantity did not open the quantity editor');
    input.value = '2';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert(!$('ttOrderQtyInput') && document.querySelector('#ttOrderConfirm .tt-chip-qty').textContent.trim() === '2',
      'editing quantity did not commit');
  }
  confirm();
  assert(sim.pos?.entry === 3006 && sim.pos?.sl > 3006 && sim.pos?.tp < 3006 && sim.pos?.qty === 2 && $('ttOrderConfirm').hidden,
    'market order did not execute with the reconfirmed price, dragged stop and edited quantity');
  const { sl: liveStop, tp: liveTarget } = sim.pos;
  $('sl').value = '3030';
  $('tp').value = '2980';
  $('limitPrice').value = '3020';
  $('limitSell').click();
  $('ttOrderCancel').click();
  assert(sim.pos.sl === liveStop && sim.pos.tp === liveTarget, 'cancelled draft changed the live position protection');
  const { draw } = app.workspace.active;
  const marker = app.app.chart.drawings.add('hline', { anchors: [{ time: app.replay.cursor, price: 3002 }],
    style: { lineColor: '#787b86', lineWidth: 1, lineStyle: 'dashed' } });
  await draw.persist();
  const { kvGet } = await import('../app/src/db.js');
  const saved = (await kvGet(draw.key())).drawings;
  assert(saved.some(d => d.id === marker.id) && saved.every(d => !/^(SL|TP) /.test(d.text?.value || '')),
    'hand-drawn gray line was lost or a trade marker leaked into the drawing document');
  await draw.load();
  assert(app.app.chart.drawings.toJSON().drawings.some(d => d.id === marker.id), 'hand-drawn gray line did not survive restoration');
  $('closeTrade').click();
}

export async function assertDayBacktest(kind) {
  const $ = id => document.getElementById(id);
  const { SessionStore } = await import('../app/src/session.js');
  const app = window.__APP__, round = app.session.replayWindow;
  assert(app.session.replayCfg.kind === kind && round.day === '2026-02-03' && app.replay.cursor === round.startTs,
    'bounded backtest did not start at the sampled trading day');
  assert(!$('replayDayBar').hidden && $('replayDayProgress').value === 0, 'single-day backtest starts without a progress strip');
  if (kind === 'random') {
    await assertOrderConfirmation(app);
    await app.replay.step(1);
  } else await app.replay.step(2);
  assert($('replayDayProgress').value > 0, 'progress did not advance');
  assert(await app.replay.setStart(round.endTs) === false, 'backtest accepted a jump past its cutoff');
  if (kind === 'session') {
    assert(app.trade.openMarket('long', app.app.lastBar().close, app.app.lastBar(), { sl: 2990 }).ok, 'test position was not opened');
  }

  if (kind === 'session') {
    document.querySelector('.tt-period-picker [data-slot="select-trigger"]').click();
    const choice = () => [...document.querySelectorAll('[data-slot="select-item"]')].find(el => el.textContent.trim() === '5m');
    await waitFor(choice, '5m choice');
    choice().click();
    await waitFor(() => app.app.periodKey === '5m' && !app.replay._periodChange, '5m chart in fixed hours');
    await app.replay.step(10);
  } else $('replayDayFinish').click();

  await waitFor(() => $('replayDayRemaining').textContent === '已结算' && app.session.endedAt != null, 'single-day settlement');
  const saved = await new SessionStore().get(app.session.id);
  assert(saved.endedAt && !saved.account.pos && saved.trades.at(-1)?.closeTs < round.endTs, 'position was not settled and archived in its own window');
  assert(app.app.lastBar().timestamp < round.endTs && await app.replay.step(1) === 0, 'settled backtest revealed the next window');
  if (kind === 'session') {
    assert(app.app.lastBar().high === 3001 && saved.cursor === round.endTs - 60_000,
      'the closing 5m candle included a minute from after the cutoff or saved the wrong cursor');
  }
  return `PASS: ${kind} samples a single day, shows progress and settles without revealing post-cutoff data`;
}

export async function assertDashboardChallenge() {
  const app = window.__APP__;
  const { kvGet } = await import('../app/src/db.js');
  const { loadChallengeHistory } = await import('../app/src/challenge.js');
  const { SessionStore } = await import('../app/src/session.js');
  const { getActiveExam } = await import('../app/src/propFirmStore.js');
  const sessions = new SessionStore();
  const startTs = Date.parse('2026-02-03T14:30:00Z');
  assert(app.challenge.mode === 'random' && app.challenge.symbol === 'GC', 'launch did not use the choice from the setup page');
  assert(app.workspace.cells.length === 1 && app.app.periodKey === '1m' && app.app.lastBar().timestamp === startTs, 'challenge chart did not open at the selected market open');
  assert((await kvGet('ui:tabs'))[0]?.layout === '2v' && await kvGet('ui:profile') === 'GC-1m', 'challenge overwrote ordinary chart preferences');
  const ordinaryId = globalThis.sessionStorage.getItem('dashboard-audit:ordinary');
  assert(await sessions.activeId() === ordinaryId, 'challenge changed the ordinary session');
  const exam = await getActiveExam();
  assert(exam.account.realized === 3.78 && app.trade.realized === 0 && app.trade.trades.length === 0, 'challenge inherited the PF exam P&L');
  app.trade.setQty(2);
  const bar = app.app.lastBar();
  assert(app.trade.openMarket('long', bar.close, bar, { sl: 2998 }).ok, 'challenge test order failed');
  await app.replay.step(1);
  const hit = document.getElementById('ttHitSL');
  const host = document.getElementById('chart');
  const projector = app.app.chart.renderer.renderer.drawingProjector();
  const clientY = price => host.getBoundingClientRect().top + projector.yOf(price, 'price');
  assert(!hit.hidden && hit.getClientRects().length, 'stop drag handle is missing');
  const drag = (type, price) => hit.dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, clientY: clientY(price) }));
  drag('pointerdown', 2998);
  drag('pointermove', 3000);
  assert(app.trade.pos?.sl === 3000, 'dragging could not move the stop to the entry price');
  drag('pointermove', 3005);
  assert(app.trade.pos?.sl === 3005, 'dragging could not lock in a gain');
  drag('pointerup', 3005);
  await app.replay.step(1);
  assert(app.trade.trades.at(-1)?.why === 'SL' && app.trade.trades.at(-1).risk === 400, 'moved stop did not fill or changed the entry risk');
  assert(Math.abs(app.trade.realized - 990.8) < 0.01 && document.getElementById('replayDayPnl').textContent.includes('$990.80'),
    'challenge progress did not show its own P&L');
  document.getElementById('wsReport').click();
  assert(document.getElementById('reportHint').textContent.includes('挑战账户') &&
    document.getElementById('reportStats').textContent.includes('$990.80'), 'chart report did not use the challenge account');
  document.getElementById('closeReport').click();
  document.getElementById('replayDayFinish').click();
  await waitFor(() => document.getElementById('chStatus').textContent.includes('已结束'), 'finish challenge');
  assert((await loadChallengeHistory(kvGet)).some(row => row.mode === 'random' && row.symbol === 'GC' && row.net === 990.8), 'challenge result was not saved');
  const retainedExam = await getActiveExam(), ordinary = await sessions.get(ordinaryId);
  assert(retainedExam.id === exam.id && retainedExam.revision === exam.revision && retainedExam.account.realized === 3.78 &&
    ordinary.trades.length === 1 && ordinary.trades[0].pnl === 120, 'challenge changed PF or ordinary P&L');
  return 'PASS: challenge, PF exam, and ordinary backtest keep their own trade ledgers and P&L';
}

export async function assertDashboardClear() {
  const { SessionStore } = await import('../app/src/session.js');
  const { getActiveExam } = await import('../app/src/propFirmStore.js');
  const { loadChallengeHistory } = await import('../app/src/challenge.js');
  const { getBlob, getProfiles, kvGet } = await import('../app/src/db.js');
  const store = new SessionStore();
  const id = globalThis.sessionStorage.getItem('dashboard-audit:ordinary');
  const archivedId = globalThis.sessionStorage.getItem('dashboard-audit:older');
  const session = await store.get(id);
  const shot = await store.addShot(session, new Blob(['test screenshot'], { type: 'image/png' }));
  const examId = (await getActiveExam()).id;
  const $ = id => document.getElementById(id);
  const confirmButton = label => [...document.querySelectorAll('[data-slot="dialog-content"] button')]
    .find(button => button.textContent.trim() === label && button.getBoundingClientRect().width > 0);
  async function showClearConfirm() {
    $('dbClearSessions').click();
    await waitFor(() => confirmButton('确认清空'), 'clear backtest confirmation');
  }

  await showClearConfirm();
  await waitFor(() => document.activeElement === confirmButton('取消'), 'confirmation focuses Cancel');
  confirmButton('取消').click();
  await waitFor(() => !confirmButton('确认清空'), 'close clear confirmation');
  assert(await store.get(id) && await getBlob(shot.key), 'cancelling clear removed a session or screenshot');

  await showClearConfirm();
  const concurrent = await store.create({ symbol: 'GC', name: '确认期间新建' });
  confirmButton('确认清空').click();
  await waitFor(() => $('dbSessions').textContent.includes(concurrent.name) && !$('dbSessions').textContent.includes(session.name), 'refresh the cleared session list');
  assert(await store.get(id) === null && await store.get(archivedId) === null && !await getBlob(shot.key), 'active and archived backtests or their screenshots were retained');
  assert(await store.save(session) === null && !await store.addShot(session, new Blob(['late screenshot'])) && await store.setActive(id) === false, 'a stale chart could write a deleted backtest');
  assert(await store.activeId() === concurrent.id, 'clear removed a backtest created during confirmation');
  assert($('dbPortfolioNet').textContent === '—', 'cumulative P&L still included cleared trades');

  await waitFor(() => !confirmButton('确认清空'), 'close completed confirmation');
  await showClearConfirm();
  confirmButton('确认清空').click();
  await waitFor(() => $('dbClearSessions').disabled && $('dbSessions').textContent.includes('还没有回测会话'), 'dashboard empty state');
  assert(!(await store.list()).length && !await store.activeId(), 'clear did not remove the active pointer');
  assert((await getActiveExam()).id === examId && (await loadChallengeHistory(kvGet)).some(row => row.symbol === 'GC') &&
    (await getProfiles()).some(profile => profile.id === 'GC-1m'), 'clearing backtests modified other feature data');
  return 'PASS: cancel or clear backtests, refresh statistics, and preserve PF, challenge and market data';
}
