// Regression: a partial server result must not be silently imported, including gap-fill runs.
import assert from 'node:assert/strict';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    value: '', hidden: false, disabled: false, title: '', textContent: '', innerHTML: '',
    classList: { toggle() {} }, dataset: {},
    querySelectorAll(sel) { return sel === '.dl-opt' ? [option] : []; },
  });
  return elements.get(id);
}
const option = { dataset: { code: 'EURUSD' } };
const ids = ['dlSearch', 'dlResults', 'dlSymbol', 'dlName', 'dlPrice', 'dlMsg', 'dlAppend',
  'dlFrom', 'dlTo', 'dlTf', 'dlCancel', 'dlProgWrap', 'dlProg', 'dlText', 'dlStart'];
ids.forEach(element);
element('dlFrom').value = '2025-01-06';
element('dlTo').value = '2025-01-07';
element('dlPrice').value = 'BID';
element('dlTf').value = 'M1';
globalThis.document = { getElementById: element, addEventListener() {} };
globalThis.window = {};
globalThis.indexedDB = { open() {
  const rq = { result: { transaction() { return { objectStore() { return { get() {
    const read = { result: [] };
    Promise.resolve().then(() => read.onsuccess());
    return read;
  } }; } }; } } };
  Promise.resolve().then(() => rq.onsuccess());
  return rq;
} };
const requested = [];
globalThis.fetch = async (url, opts) => {
  requested.push(url);
  if (opts?.method === 'DELETE') return { ok: true };
  if (url === '/api/instruments') return { ok: true };
  if (url === '/api/job' && opts?.method === 'POST') return { ok: true, json: async () => ({ id: 'abc123', total: 2, source: 'dukascopy' }) };
  if (url === '/api/job/abc123') return { ok: true, json: async () => ({
    id: 'abc123', state: 'done', total: 2, done: 2, bars: 1, failedDays: 1, skipped: 0,
  }) };
  if (url === '/api/job/abc123/csv') return { ok: true, text: async () => 'bad partial data' };

  throw Error(`unexpected fetch: ${url}`);
};
let tick;
globalThis.setInterval = (fn) => { tick = fn; return 123; };
globalThis.clearInterval = () => { tick = null; };
const { wireDownload } = await import('../app/src/download.js');
wireDownload();
element('dlSearch').value = 'EURUSD';
await element('dlSearch').oninput();
option.onclick();
await element('dlStart').onclick();
assert.equal(typeof tick, 'function');
await tick();
assert.equal(requested.filter(x => x.endsWith('/csv')).length, 0, 'no CSV download on partial result');
assert.match(element('dlMsg').textContent, /失败|不完整|缺失/);
console.log('partial download blocked with visible warning');
