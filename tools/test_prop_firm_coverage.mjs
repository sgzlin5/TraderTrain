import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPfCoverage } from '../app/src/propFirmCoverage.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

function source(parts) {
  return {
    chunks: parts.map((bars, year) => ({ year, first: bars[0], last: bars.at(-1) })),
    async decoder(year) {
      const bars = parts[year];
      return { total: bars.length, lowerBound: ts => { const i = bars.findIndex(x => x >= ts); return i < 0 ? bars.length : i; }, tsAt: i => bars[i] };
    }
  };
}

test('scan counts gaps across chunks and returns the largest in descending order', async () => {
  const result = await scanPfCoverage(source([[0, 5, 20], [25, 80, 90]]), 0, 100, { thresholdMs: 10 });
  assert.equal(result.bars, 6);
  assert.equal(result.count, 2);
  assert.deepEqual(result.largest.map(g => [g.from, g.to]), [[25, 80], [5, 20]]);
});

test('scan includes range boundary gaps and rejects bad intervals', async () => {
  const result = await scanPfCoverage(source([[20, 25]]), 0, 100, { thresholdMs: 10, sampleLimit: 1 });
  assert.equal(result.count, 2);
  assert.deepEqual(result.largest.map(g => [g.from, g.to]), [[25, 100]]);
  await assert.rejects(scanPfCoverage(source([]), 100, 0), /无效/);
});
