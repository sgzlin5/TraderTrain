import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeCalendar, eventsOnEasternDay, describeEventDay,
  formatCountdown, formatEtClock, formatCountdownText, formatEventLine,
} from '../app/src/eventCalendar.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const sample = normalizeCalendar({
  events: [
    { id: 'nfp', title: '美国非农就业报告', timeUtc: '2024-01-05T13:30:00.000Z', impact: 'high' },
    { id: 'cpi', title: '美国 CPI 通胀数据', timeUtc: '2024-01-11T13:30:00.000Z', impact: 'high' },
    { id: 'fomc', title: '美联储 FOMC 利率决议', timeUtc: '2024-01-11T19:00:00.000Z', impact: 'high' },
    { id: 'summer', title: '美国 CPI 通胀数据', timeUtc: '2026-07-14T12:30:00.000Z', impact: 'high' },
    { id: 'bad', title: 'bad time', timeUtc: 'not-a-date' },
    { id: 'nfp', title: 'duplicate', timeUtc: '2024-01-05T13:30:00.000Z' },
  ],
});

test('event calendar normalizes, sorts and deduplicates events', () => {
  assert.equal(sample.length, 4);
  assert.deepEqual(sample.map(e => e.id), ['nfp', 'cpi', 'fomc', 'summer']);
  assert.equal(sample[0].ts, Date.parse('2024-01-05T13:30:00.000Z'));
  assert.equal(sample[0].impact, 'high');
  assert.equal(sample[0].currency, 'USD');
});

test('events are filtered by Eastern calendar day including UTC boundary and DST', () => {
  // 2024-01-11 02:00Z = 2024-01-10 21:00 ET -> previous ET day
  assert.equal(eventsOnEasternDay(sample, Date.parse('2024-01-11T02:00:00.000Z')).length, 0);
  // 2024-01-11 05:00Z = 2024-01-11 00:00 ET -> both CPI and FOMC are today
  const day = eventsOnEasternDay(sample, Date.parse('2024-01-11T05:00:00.000Z'));
  assert.deepEqual(day.map(e => e.id), ['cpi', 'fomc']);
  // 2026-07-14 03:59Z = 2026-07-13 23:59 EDT; 04:00Z = 2026-07-14 00:00 EDT
  assert.equal(eventsOnEasternDay(sample, Date.parse('2026-07-14T03:59:00.000Z')).length, 0);
  assert.equal(eventsOnEasternDay(sample, Date.parse('2026-07-14T04:00:00.000Z')).length, 1);
});

test('describeEventDay selects next event, soon window and released state', () => {
  const before = describeEventDay(sample, Date.parse('2024-01-11T05:00:00.000Z'));
  assert.equal(before.state, 'upcoming');
  assert.equal(before.next.id, 'cpi');
  assert.equal(formatEtClock(before.next.ts), '08:30');
  assert.equal(formatCountdown(before.next.ts - Date.parse('2024-01-11T05:00:00.000Z')), '08:30:00');
  assert.match(formatCountdownText(before, Date.parse('2024-01-11T05:00:00.000Z')), /今日数据 · 美国 CPI 通胀数据 08:30 ET · 还有 08:30:00 · 今日 2 项/);

  const soon = describeEventDay(sample, Date.parse('2024-01-11T13:10:00.000Z'));
  assert.equal(soon.state, 'soon');
  assert.equal(soon.next.id, 'cpi');

  const between = describeEventDay(sample, Date.parse('2024-01-11T14:00:00.000Z'));
  assert.equal(between.state, 'upcoming');
  assert.equal(between.next.id, 'fomc');
  assert.equal(between.last.id, 'cpi');
  assert.match(formatEventLine(between.last, Date.parse('2024-01-11T14:00:00.000Z')), /已发布/);

  const after = describeEventDay(sample, Date.parse('2024-01-11T20:00:00.000Z'));
  assert.equal(after.state, 'released');
  assert.equal(after.next, null);
  assert.equal(after.last.id, 'fomc');
  assert.match(formatCountdownText(after, Date.parse('2024-01-11T20:00:00.000Z')), /已发布/);

  const none = describeEventDay(sample, Date.parse('2024-01-12T15:00:00.000Z'));
  assert.equal(none.state, 'none');
  assert.equal(formatCountdownText(none, Date.parse('2024-01-12T15:00:00.000Z')), '');
});

test('event calendar data file is present and valid', () => {
  const raw = JSON.parse(read('app/data/events.json'));
  assert.equal(raw.timezone, 'America/New_York');
  const events = normalizeCalendar(raw);
  assert.ok(events.length >= 1800);
  assert.ok(events.every(e => e.impact === 'high'));
  assert.ok(events.some(e => e.id === 'cpi-2024-01-11' && e.ts === Date.parse('2024-01-11T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'fomc-2024-01-31' && e.ts === Date.parse('2024-01-31T19:00:00.000Z')));
  assert.ok(events.some(e => e.id === 'nfp-2024-01-05' && e.ts === Date.parse('2024-01-05T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'cpi-2026-07-14' && e.ts === Date.parse('2026-07-14T12:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'ppi-2024-01-12' && e.ts === Date.parse('2024-01-12T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'pce-2025-01-31' && e.ts === Date.parse('2025-01-31T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'gdp-2025-01-30' && e.ts === Date.parse('2025-01-30T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'ism-mfg-2026-01-02' && e.ts === Date.parse('2026-01-02T15:00:00.000Z')));
  assert.ok(events.some(e => e.id === 'ism-svc-2026-01-06' && e.ts === Date.parse('2026-01-06T15:00:00.000Z')));
  // 2007–2023 historical coverage, with US release times normalized across DST.
  assert.ok(events.some(e => e.id === 'cpi-2007-01-18' && e.ts === Date.parse('2007-01-18T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'nfp-2007-01-05' && e.ts === Date.parse('2007-01-05T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'gdp-2007-01-31' && e.ts === Date.parse('2007-01-31T13:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'fomc-2007-01-31' && e.ts === Date.parse('2007-01-31T19:15:00.000Z')));
  assert.ok(events.some(e => e.id === 'cpi-2023-07-12' && e.ts === Date.parse('2023-07-12T12:30:00.000Z')));
  assert.ok(events.some(e => e.id === 'fomc-2023-07-26' && e.ts === Date.parse('2023-07-26T18:00:00.000Z')));
  assert.ok(events.some(e => e.id === 'ism-mfg-2007-01-03' && e.ts === Date.parse('2007-01-03T15:00:00.000Z')));
  for (const category of ['PPI', 'PCE', 'GDP', 'PMI']) {
    assert.ok(events.some(e => e.category === category), `missing category ${category}`);
  }
});

test('replay bar wires local event calendar countdown', () => {
  const html = read('app/index.html');
  assert.match(html, /id="eventCountdown"/);
  assert.match(read('app/src/main.js'), /loadEventCalendar\(\)/);
  assert.match(read('app/src/main.js'), /renderEventCountdown\(st\.cursor\)/);
  assert.match(read('tools/serve.py'), /rel\[1\] == "data"/);
});
