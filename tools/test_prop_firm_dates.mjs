import test from 'node:test';
import assert from 'node:assert/strict';
import { pfChooseRandomStart, pfMidnight, pfRange } from '../app/src/propFirmDates.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

test('New York midnight accounts for summer and winter offsets', () => {
  assert.equal(new Date(pfMidnight('2026-01-05')).toISOString(), '2026-01-05T05:00:00.000Z');
  assert.equal(new Date(pfMidnight('2026-07-06')).toISOString(), '2026-07-06T04:00:00.000Z');
  assert.equal(new Date(pfMidnight('2026-03-08')).toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(new Date(pfMidnight('2026-11-01')).toISOString(), '2026-11-01T04:00:00.000Z');
  assert.throws(() => pfMidnight('2026-02-30'));
});

test('range requires a calendar year, including leap-day boundary', () => {
  assert.throws(() => pfRange('2025-01-02', '2026-01-01'), /至少需要一年/);
  assert.throws(() => pfRange('2024-02-29', '2025-02-28'), /至少需要一年/);
  const range = pfRange('2024-02-29', '2025-03-01');
  assert.equal(new Date(range.endTs).toISOString(), '2025-03-01T05:00:00.000Z');
});

test('random selection starts at first available bar on selected ET day', async () => {
  const start = pfMidnight('2026-01-05');
  const bars = [{ timestamp: start + 10 * 60000 }, { timestamp: start + 11 * 60000 }];
  const source = { async nextBars(ts) { return bars.filter(b => b.timestamp > ts).slice(0, 1); } };
  assert.equal((await pfChooseRandomStart(source, start, start + 86400000, () => 0)).timestamp, bars[0].timestamp);
  await assert.rejects(pfChooseRandomStart(source, start, start + 86400000, () => 0.99), /未找到/);
});
