import test from 'node:test';
import assert from 'node:assert/strict';
import { pfEasternTime } from '../app/src/propFirm.js';
import {
  DEFAULT_SESSION, normalizeReplayCfg, parseHM, fmtHM, addDays, etAt,
  snapForward, sessionSkip, nextDayStart, randomDayStart, randomReplayDay, sessionReplayDay
} from '../app/src/replayModes.js';

const OPEN = 9 * 60 + 30, CLOSE = 16 * 60;
const cfg = { kind: 'session', start: '09:30', end: '16:00' };

/** 假数据源：只认「>= 请求时刻」的第一根，按 1 分钟步进；skipDays 里的日子没有数据 */
function fakeSource({ first, last, skipDays = [] }) {
  const skipped = new Set(skipDays);
  return {
    async nextBars(afterTs, n = 1) {
      let ts = Math.floor(afterTs / 60000) * 60000 + 60000;
      const out = [];
      while (out.length < n && ts <= last) {
        if (ts >= first && !skipped.has(pfEasternTime(ts).day)) out.push({ timestamp: ts, close: 1 });
        ts += 60000;
      }
      return out;
    }
  };
}

test('etAt round-trips ET wall time in both DST seasons', () => {
  for (const [day, minutes] of [['2026-01-06', OPEN], ['2026-07-06', OPEN], ['2026-11-02', 18 * 60]]) {
    const ts = etAt(day, minutes);
    const p = pfEasternTime(ts);
    assert.equal(p.day, day);
    assert.equal(p.minutes, minutes);
  }
});

test('normalizeReplayCfg falls back to continuous and sane hours', () => {
  assert.deepEqual(normalizeReplayCfg({}), { kind: 'continuous', start: DEFAULT_SESSION.start, end: DEFAULT_SESSION.end });
  assert.equal(normalizeReplayCfg({ kind: 'session', start: '9:5' }).start, '09:05');   // 归一化成 HH:MM
  assert.equal(normalizeReplayCfg({ kind: 'random', end: '25:00' }).end, DEFAULT_SESSION.end);
  assert.equal(parseHM('09:30'), OPEN);
  assert.equal(parseHM('24:00'), null);
  assert.equal(fmtHM(OPEN), '09:30');
  assert.equal(addDays('2026-03-01', 1), '2026-03-02');
});

test('sessionSkip keeps the cursor inside the window', () => {
  const src = fakeSource({ first: Date.parse('2026-01-02T00:00:00Z'), last: Date.parse('2026-01-10T23:59:00Z') });
  const inside = etAt('2026-01-06', 11 * 60);
  return sessionSkip(inside, cfg, src).then(v => assert.equal(v, null));
});

test('fixed-session mode never jumps an exam or active challenge clock', async () => {
  const outside = etAt('2026-01-06', 17 * 60);
  const source = { async nextBars() { throw new Error('restricted replay must not query a seek target'); } };
  assert.equal(await sessionSkip(outside, cfg, source, { exam: true }), null);
  assert.equal(await sessionSkip(outside, cfg, source, { challenge: true }), null);
});

test('sessionSkip jumps to the same day when before the open, next day when after the close', async () => {
  const src = fakeSource({ first: Date.parse('2026-01-02T00:00:00Z'), last: Date.parse('2026-01-10T23:59:00Z') });
  const before = await sessionSkip(etAt('2026-01-06', 8 * 60), cfg, src);
  assert.equal(pfEasternTime(before).day, '2026-01-06');
  assert.equal(pfEasternTime(before).minutes, OPEN);

  const after = await sessionSkip(etAt('2026-01-06', 17 * 60), cfg, src);
  assert.equal(pfEasternTime(after).day, '2026-01-07');
  assert.equal(pfEasternTime(after).minutes, OPEN);
});

test('sessionSkip skips days without data (weekend / holiday)', async () => {
  const src = fakeSource({ first: Date.parse('2026-01-02T00:00:00Z'), last: Date.parse('2026-01-12T23:59:00Z'),
    skipDays: ['2026-01-03', '2026-01-04', '2026-01-05'] });
  const ts = await sessionSkip(etAt('2026-01-02', 17 * 60), cfg, src);
  assert.equal(pfEasternTime(ts).day, '2026-01-06');
});

test('nextDayStart always moves one ET day forward', async () => {
  const src = fakeSource({ first: Date.parse('2026-01-02T00:00:00Z'), last: Date.parse('2026-01-10T23:59:00Z') });
  const ts = await nextDayStart(etAt('2026-01-06', 11 * 60), cfg, src);
  assert.equal(pfEasternTime(ts).day, '2026-01-07');
  assert.equal(pfEasternTime(ts).minutes, OPEN);
});

test('randomDayStart lands on a day inside the profile and at the window open', async () => {
  const first = Date.parse('2026-01-02T00:00:00Z'), last = Date.parse('2026-01-10T23:59:00Z');
  const src = fakeSource({ first, last });
  const ts = await randomDayStart({ first, last }, cfg, src, () => 0.5);
  const p = pfEasternTime(ts);
  assert.equal(p.minutes, OPEN);
  assert.ok(ts >= first && ts <= last, 'jump landed outside the profile');
});

test('randomDayStart gives up on a source with no data in range', async () => {
  const first = Date.parse('2026-01-02T00:00:00Z'), last = Date.parse('2026-01-10T23:59:00Z');
  const empty = { async nextBars() { return []; } };
  assert.equal(await randomDayStart({ first, last }, cfg, empty, () => 0.5), null);
});

test('a sampled gap resolves to an actual trading day without crossing its cutoff', async () => {
  const day = '2026-01-06';
  const start = etAt(day, OPEN), end = etAt(day, OPEN + 7);
  const timestamps = [start, start + 60_000, end - 60_000, end + 60_000];
  const src = {
    async nextBars(after) { return timestamps.filter(ts => ts > after).slice(0, 1).map(timestamp => ({ timestamp })); },
    async prevBar(before) { const timestamp = timestamps.findLast(ts => ts < before); return timestamp && { timestamp }; }
  };
  const result = await randomReplayDay({ first: etAt('2026-01-05', OPEN), last: timestamps.at(-1) },
    { kind: 'session', start: '09:30', end: '09:37' }, src, () => 0);
  assert.deepEqual(result, { day, openTs: start, startTs: start, endTs: end, lastTs: end - 60_000 });
  assert.equal(await randomReplayDay({ first: start, last: start + 60_000 },
    { kind: 'random' }, src, () => 0), null);
});

test('legacy sessions keep their saved position even when it was already past their configured close', () => {
  const day = '2026-01-06', cursor = etAt(day, 17 * 60);
  assert.deepEqual(sessionReplayDay({ cursor, replayCfg: cfg }), {
    day, openTs: etAt(day, OPEN), startTs: cursor, endTs: cursor + 60_000
  });
});

test('snapForward returns null when the source runs dry', async () => {
  assert.equal(await snapForward({ async nextBars() { return []; } }, Date.now()), null);
  assert.equal(await snapForward(null, Date.now()), null);
});
