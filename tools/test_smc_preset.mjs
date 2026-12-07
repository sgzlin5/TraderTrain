import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinList } from '../app/src/indicators.js';
import { scanCompat } from '../app/src/pine.js';
import { readFileSync } from 'node:fs';
import { LUX_SMC_ID, loadLuxSmc } from '../app/src/smcPreset.js';

test('the official drawing-only script is recognized as visible output', () => {
  const src = readFileSync(new URL('../app/fixtures/luxalgo-smart-money-concepts.pine', import.meta.url), 'utf8');
  const compat = scanCompat(src);
  assert.equal(compat.hasPlot, false);
  assert.equal(compat.hasDrawings, true);
});

test('the official preset is fetched lazily as a separately licensed Pine script', async () => {
  let requested = '';
  const script = '// CC BY-NC-SA 4.0 — LuxAlgo\n//@version=6\nindicator("Smart Money Concepts")';
  const entry = await loadLuxSmc(async url => {
    requested = String(url);
    return { ok: true, text: async () => script };
  });
  assert.match(requested, /fixtures\/luxalgo-smart-money-concepts\.pine$/);
  assert.deepEqual(entry, { id: LUX_SMC_ID, name: 'Smart Money Concepts (LuxAlgo 原版)', src: script, overlay: true });
});

test('SMC catalog presents only the official LuxAlgo Pine preset', () => {
  const smc = builtinList().filter(item => item.cat === 'smc');
  assert.deepEqual(smc.map(item => item.name), ['LUX_SMC']);
  assert.equal(smc[0].pine, true);
});
