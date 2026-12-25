import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCombo, builtinList } from '../app/src/indicators.js';
import { scanCompat } from '../app/src/pine.js';
import { PineManagerV } from '../app/src/vela-ind.js';
import { readFileSync } from 'node:fs';
import { LUX_SMC_ID, loadLuxSmc } from '../app/src/smcPreset.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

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

test('the two ICT presets are fetched with their own licensed Pine files', async () => {
  const { loadSmcPreset } = await import('../app/src/smcPreset.js');
  for (const [id, file, name] of [
    ['LUX_ICT_CONCEPTS', 'luxalgo-ict-concepts.pine', 'ICT Concepts (LuxAlgo 原版)'],
    ['LUX_ICT_UNICORN', 'luxalgo-ict-unicorn-model.pine', 'ICT Unicorn Model (LuxAlgo 原版)']
  ]) {
    const script = `// CC BY-NC-SA 4.0 © LuxAlgo\n//@version=6\nindicator(${JSON.stringify(name)})`;
    let requested = '';
    const entry = await loadSmcPreset(id, async url => {
      requested = String(url);
      return { ok: true, text: async () => script };
    });
    assert.match(requested, new RegExp(`fixtures/${file.replace('.', '\\.')}$`));
    assert.deepEqual(entry, { id, name, src: script, overlay: true });
  }
});

test('SMC catalog presents the official LuxAlgo Pine presets', () => {
  const smc = builtinList().filter(item => item.cat === 'smc');
  assert.deepEqual(smc.map(item => item.name), ['LUX_SMC', 'LUX_ICT_CONCEPTS', 'LUX_ICT_UNICORN']);
  assert.ok(smc.every(item => item.pine === true));
  assert.ok(smc.some(item => item.label.includes('ICT Concepts')));
  assert.ok(smc.some(item => item.label.includes('ICT Unicorn Model')));
});

test('a mixed template restores the saved Pine source and parameters through the Pine manager', async () => {
  const script = { id: 'ema-script', src: '//@version=5\nindicator("EMA")', inputs: { Length: 6 } };
  const calls = [];
  const chart = { isVela: true, getIndicators: () => [], indicators: () => [],
    addNativeIndicator: name => calls.push(name) };
  const pine = { async clear() { calls.push('clear'); }, async apply(entry) { calls.push(entry); return { ok: true }; } };
  const result = await applyCombo(chart, { items: ['EMA', 'PINE_ema-script'], pine: { 'PINE_ema-script': script } }, pine);
  assert.deepEqual(calls, ['clear', 'TT_EMA', script]);
  assert.deepEqual(result, { applied: 2, failed: [] });
});

test('a replay period transition pauses only active Pine scripts and restores them after an error', async () => {
  const handle = (id, visible) => ({ id, visible, setVisible(value) { this.visible = value; } });
  const active = handle('active', true), hidden = handle('hidden', false), native = handle('native', true);
  const manager = new PineManagerV({ indicators: () => [active, hidden, native] });
  manager.items = [{ kernelId: 'active' }, { kernelId: 'hidden' }];
  await assert.rejects(manager.withExecutionPaused(async () => {
    assert.equal(active.visible, false);
    assert.equal(hidden.visible, false);
    assert.equal(native.visible, true);
    throw new Error('market change failed');
  }), /market change failed/);
  assert.equal(active.visible, true);
  assert.equal(hidden.visible, false);
  assert.equal(native.visible, true);
});
