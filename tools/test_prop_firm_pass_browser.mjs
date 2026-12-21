import { encode } from '../app/src/record.js';
import { putChunk, saveProfile, kvSet, kvGet } from '../app/src/db.js';
import { getActiveExam, listExams } from '../app/src/propFirmStore.js';
import { PropFirmController } from '../app/src/propFirmController.js';

const stamp = s => Date.parse(s);
const assert = (ok, message) => { if (!ok) throw Error(message); };
const waitFor = async (fn, label) => {
  for (let i = 0; i < 150; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw Error(`timeout: ${label}`);
};
function openProtectedBuy() {
  // 止损/止盈由确认条默认线给出，或先在 03 下单面板预填再点击买入
  document.getElementById('sl').value = '1900';
  document.getElementById('tp').value = '2100';
  document.getElementById('ttBuy').click();
  document.getElementById('ttOrderSubmit').click();
}

export async function setup() {
  const start = stamp('2026-01-05T15:00:00Z');
  const mk = (timestamp, price) => ({ timestamp, open: price, high: price, low: price, close: price, volume: 0 });
  const bars = Array.from({ length: 600 }, (_, i) => mk(start - (600 - i) * 60000, 2000));
  for (const day of ['05', '06', '07']) {
    bars.push(mk(stamp(`2026-01-${day}T15:00:00Z`), 2000));
    bars.push(mk(stamp(`2026-01-${day}T15:01:00Z`), 2010.046));
    if (day !== '07') bars.push(mk(stamp(`2026-01-${day}T21:45:00Z`), 2010.046));
  }
  bars.push(mk(stamp('2026-01-07T15:02:00Z'), 2010.046));
  bars.push(mk(stamp('2026-01-07T15:03:00Z'), 1970));
  const buffer = encode(bars);
  const chunk = { year: 2026, key: 'pass/2026', bars: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp };
  const laterBars = [mk(stamp('2027-01-05T15:00:00Z'), 1900), mk(stamp('2027-01-05T15:01:00Z'), 1900)];
  const laterBuffer = encode(laterBars);
  const later = { year: 2027, key: 'pass/2027', bars: laterBars.length, first: laterBars[0].timestamp, last: laterBars.at(-1).timestamp };
  await putChunk(chunk.key, buffer);
  await putChunk(later.key, laterBuffer);
  await saveProfile({ id: 'GC-1m', symbol: 'GC', period: { span: 1, type: 'minute' }, recordBytes: 28,
    priceScale: 1000, zeroVolume: true, bars: bars.length + laterBars.length, bytes: buffer.byteLength + laterBuffer.byteLength,
    first: chunk.first, last: later.last, chunks: [chunk, later] });
  await kvSet('ui:live', false); await kvSet('ui:autogap', false); await kvSet('ui:replay', true);
}

async function tradeToPass(app) {
  await waitFor(() => app.pfController?.sim, 'exam start');
  assert(document.getElementById('tradeQtyLabel').textContent === '数量 (手)', 'order drawer unit is wrong');
  assert(document.getElementById('qty').value === '1', 'order drawer quantity is stale');
  for (const day of ['05', '06', '07']) {
    assert(app.replay.cursor === stamp(`2026-01-${day}T15:00:00Z`), `wrong day ${day}`);
    document.getElementById('sl').value = '1900';
    document.getElementById('tp').value = '2100';
    document.getElementById('ttBuy').click();
    assert(!app.trade.pos && !document.getElementById('ttOrderConfirm').hidden, `day ${day}: buy skipped price confirmation`);
    document.getElementById('ttOrderSubmit').click();
    assert(app.trade.pos?.qty === 1, `day ${day}: buy failed`);
    assert(await app.replay.step(1) === 1, `day ${day}: replay failed`);
    document.getElementById('flat').click();
    assert(app.trade.pos === null, `day ${day}: close failed`);
    if (day !== '07') {
      assert(app.trade.exam.status === 'active', 'exam passed too early');
      assert(await app.replay.step(2) === 2, `day ${day}: next session failed`);
    }
  }
  assert(app.trade.exam.status === 'passed', 'exam did not pass');
  assert(app.trade.realized === 3000, 'net profit differs from expected');
  assert(await app.replay.step(1) === 0, 'passed exam replay advanced');
  await app.pfController.writer.flush();
  assert(await getActiveExam() === null, 'completed exam remains active');
  const saved = (await listExams())[0];
  assert(saved.account.exam.status === 'passed' && saved.account.trades.length === 3, 'passed exam was not saved');
  assert(Number.isFinite(saved.completedAt) && saved.completedAt >= saved.createdAt, 'local pass date was not saved');
}

export async function run() {
  await waitFor(() => window.__UI_READY__, 'application boot');
  const app = window.__APP__;
  const start = stamp('2026-01-05T15:00:00Z');
  await app.replay.setStart(start, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === start, 'initial bar');
  document.getElementById('btnPfPreview').click();
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'exam panel');
  document.getElementById('pfMode').value = 'current';
  document.getElementById('pfPreviewCreate').click();
  await tradeToPass(app);
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController && document.getElementById('pfStats').textContent.includes('通过 1'), 'passed history');
  document.getElementById('pfHistory').querySelector('button').click();
  await waitFor(() => document.getElementById('pfDetails').textContent.includes('盈利目标'), 'passed detail is missing');
  const secondStart = stamp('2026-01-07T15:02:00Z');
  await app.replay.setStart(secondStart, { enter: true });
  await waitFor(() => app.app.lastBar()?.timestamp === secondStart, 'second exam start');
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'new exam available');
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'second exam started');
  openProtectedBuy();
  assert(app.trade.pos?.qty === 1, 'second exam order failed');
  assert(await app.replay.step(1) === 1, 'loss bar did not replay');
  assert(app.trade.exam.status === 'failed' && app.trade.exam.reason === 'drawdown', 'loss did not fail exam');
  await app.pfController.writer.flush();
  assert(await app.replay.step(1) === 0, 'failed exam replay advanced');
  assert((await listExams())[0].account.exam.status === 'failed', 'failure was not saved');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController && document.getElementById('pfStats').textContent.includes('失败 1'), 'failed history');
  await waitFor(() => !document.getElementById('pfPreviewCreate').disabled, 'range creation available');
  document.getElementById('pfMode').value = 'range';
  document.getElementById('pfMode').dispatchEvent(new Event('change'));
  document.getElementById('pfStartDate').value = '2026-01-05';
  document.getElementById('pfEndDate').value = '2027-01-05';
  document.getElementById('pfPreviewCreate').click();
  await waitFor(() => app.pfController?.sim, 'range exam started');
  const advanced = await app.replay.step(609);
  assert(advanced === 609, 'range replay did not reach the last pre-gap bar');
  const beforeGap = app.replay.cursor;
  assert(await app.replay.primary._extendIfNeeded() === false, 'exam must refuse uncommitted sparse replay extension');
  const visible = app.app.lastBar();
  assert(!visible || visible.timestamp <= beforeGap, 'future bar became visible before replay step');
  const engineCursor = app.app.chart.replay.state.cursorTime;
  assert(engineCursor == null || engineCursor <= beforeGap, 'replay engine revealed the next bar during extension');
  const source = app.replay.source, originalNext = source.nextBars;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  source.nextBars = async (...args) => { await gate; return originalNext.apply(source, args); };
  try {
    const first = app.replay.step(1), second = app.replay.step(1);
    assert(await second === 0, 'concurrent replay step was not rejected');
    release();
    assert(await first === 0, 'range replay exposed a bar past expiry');
  } finally { source.nextBars = originalNext; }
  assert(app.replay.cursor === beforeGap && app.trade.exam.cursor === beforeGap, 'range expiry moved the visible cursor');
  assert(app.trade.exam.status === 'failed' && app.trade.exam.reason === 'range_expired', `range did not end via replay: ${JSON.stringify({ advanced, chart: app.replay.cursor, exam: app.trade.exam, engine: app.replay.primary.app.chart.replay.state, feed: app.replay.primary.app.feed.calls.slice(-5) })}`);
  await app.pfController.writer.flush();
  assert(await app.replay.step(1) === 0, 'expired exam replay advanced');
  assert((await listExams())[0].account.exam.reason === 'range_expired', 'range result not saved');
  document.getElementById('pfLeave').click();
  await waitFor(() => !app.pfController, 'leave range exam');
  return 'PASS: replay pass, drawdown failure, range expiry and saved local history';
}

export async function setupHonors() {
  await setup();
  const controller = new PropFirmController();
  const profileId = 'GC-1m';
  const lossTs = stamp('2026-01-07T15:02:00Z');
  const sim = await controller.start({ id: 'pf-honors-failed', startTs: lossTs, startPrice: 2010.046, profileId });
  sim.openMarket('long', 2010.046, { timestamp: lossTs }, { sl: 1900 });
  sim.onBar({ timestamp: lossTs + 60000, open: 1970, high: 1970, low: 1970, close: 1970 });
  assert(sim.exam.status === 'failed', 'failed exam fixture was not settled');
  await controller.close();
  const id = 'pf-honors-passed';
  await controller.start({ id, startTs: stamp('2026-01-05T15:00:00Z'), startPrice: 2000, profileId });
  await controller.close();
  return `${location.origin}/app/index.html?exam=${id}&pfProfile=${profileId}`;
}

export async function passStandalone() {
  await tradeToPass(window.__APP__);
  for (const id of ['btnPfPreview', 'btnData', 'btnDataKit']) {
    const control = document.getElementById(id);
    assert(!control?.getClientRects().length, `${id} is visible during replay`);
  }
  const stats = document.getElementById('wsReportKit') ?? document.getElementById('wsReport');
  stats.click();
  const account = document.getElementById('reportPfAccount');
  assert(account.getClientRects().length, 'PF account is missing from the report');
  account.click();
  const button = document.getElementById('pfLeave');
  assert(button.getClientRects().length && button.textContent === '查看通过证书', 'standalone exam did not offer its certificate');
}

export async function assertHonors() {
  const select = key => document.querySelector(`[data-honor="${key}"]`);
  const cert = key => select('preview').querySelector(`[data-cert="${key}"]`).textContent;
  await waitFor(() => !document.getElementById('dbPfHonors')?.hidden && select('list')?.children.length, 'PF honor wall');
  assert(select('list').children.length === 1 && select('count').textContent === '1 张证书', 'failed exams appeared on the honor wall');
  const card = select('list').querySelector('button');
  await waitFor(() => select('dialog').open && !select('name').disabled, 'certificate opened from the passed exam');
  assert(cert('pnl') === '+$3,000.00' && cert('balance') === '$53,000.00', 'certificate shows the wrong balances');
  assert(cert('days') === '3 天' && cert('share') === '33.3%', 'certificate shows the wrong trading stats');
  const saved = (await listExams()).find(record => record.account.exam.status === 'passed');
  assert(cert('serial') === `TT-${saved.id.toUpperCase()}` && cert('dateLabel') === '通过日期', 'certificate identity or date is wrong');
  const name = select('name');
  name.value = '本地测试员';
  name.dispatchEvent(new Event('input'));
  name.dispatchEvent(new Event('change'));
  select('close').click();
  assert(!select('dialog').open, 'certificate did not close');
  assert(await kvGet(`pf:certificate:name:${saved.id}`) === '本地测试员', 'certificate name was not saved');
  card.click();
  await waitFor(() => !name.disabled && cert('name') === '本地测试员', 'saved certificate name');
  const originalPrint = window.print;
  window.print = () => {};
  try {
    select('print').click();
    const sheet = document.getElementById('pfCertificatePrint');
    assert(sheet?.querySelector('[data-cert="name"]').textContent === name.value, 'print did not contain the selected certificate');
    assert(document.body.classList.contains('pf-certificate-print'), 'print isolation was not applied');
  } finally { window.print = originalPrint; }
  return 'PASS: PF honor wall, real certificate stats, saved name and print preview';
}
