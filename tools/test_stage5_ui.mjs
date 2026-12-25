import test from 'node:test';
import assert from 'node:assert/strict';
import { csvCell } from '../app/src/csv.js';
import { tradesToCsv } from '../app/src/session.js';
import { btCsvText } from '../app/src/btUi.js';
import { initDataUi, wireCsvImport } from '../app/src/dataUi.js';
import { BT_KV } from '../app/src/btArchive.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const stores = { chunks: new Map(), kv: new Map(), live: new Map(), blobs: new Map() };
const gates = new Map();
const fakeDB = {
  objectStoreNames: { contains: name => name in stores },
  transaction(name) {
    const names = Array.isArray(name) ? name : [name];
    let pending = 0;
    const tx = { error: null, objectStore(storeName) {
      if (!names.includes(storeName)) throw new Error('store not in transaction');
      const map = stores[storeName] || (stores[storeName] = new Map());
      const request = (method, key, value) => {
        pending++;
        const r = { result: undefined, error: null };
        const finish = () => {
          try {
            if (method === 'get') r.result = structuredClone(map.get(key));
            if (method === 'getAllKeys') r.result = [...map.keys()];
            if (method === 'put') map.set(key, structuredClone(value));
            if (method === 'delete') map.delete(key);
            r.onsuccess?.();
            if (--pending === 0) globalThis.queueMicrotask(() => tx.oncomplete?.());
          } catch (e) {
            r.error = e; tx.error = e;
            r.onerror?.();
            globalThis.queueMicrotask(() => tx.onabort?.());
          }
        };
        const gate = method === 'get' && storeName === 'kv' ? gates.get(key) : null;
        if (gate) gate.then(() => globalThis.queueMicrotask(finish));
        else globalThis.queueMicrotask(finish);
        return r;
      };
      return {
        get: key => request('get', key),
        getAllKeys: () => request('getAllKeys'),
        put: (v, key) => request('put', key, v),
        delete: key => request('delete', key)
      };
    } };
    return tx;
  }
};
globalThis.indexedDB = { open() {
  const r = { result: fakeDB };
  globalThis.queueMicrotask(() => r.onsuccess?.());
  return r;
} };

function resetStores() {
  for (const store of Object.values(stores)) store.clear();
  gates.clear();
}
function holdKvKey(key) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  gates.set(key, gate);
  return () => { gates.delete(key); release(); };
}
const flush = () => new Promise(resolve => setTimeout(resolve, 5));
const archive = (id, name, first) => ({
  id, name, first, last: first + 1000, count: 2,
  pages: [{ key: `ticks:ES:${id}:0`, first, last: first + 1000, count: 2 }]
});
const tickSymbol = { value: 'ES', onchange: null };
const tickMsg = { textContent: '', classList: { toggle() {} } };
const tickFile = { files: [], value: '' };
const tickImport = { onclick: null, disabled: false };
const tickList = {
  children: [],
  replaceChildren(...items) { this.children = [...items]; },
  append(...items) { this.children.push(...items); }
};
const usage = { textContent: '' };
function fakeElement(tag) {
  return {
    tag, className: '', textContent: '', children: [], onclick: null, disabled: false,
    append(...items) { this.children.push(...items); }
  };
}
globalThis.document = { createElement: fakeElement, getElementById: () => null };

test('tick archive list ignores stale symbol responses and binds delete to its row symbol', async () => {
  resetStores();
  const t0 = Date.UTC(2020, 0, 2, 14, 30);
  const es = archive('es-1', 'ES tick', t0);
  const nq = archive('nq-1', 'NQ tick', t0);
  const gc = archive('gc-1', 'GC tick', t0);
  stores.kv.set('ticks:ES', [es]);
  stores.kv.set('ticks:NQ', [nq]);
  stores.kv.set('ticks:GC', [gc]);
  const releaseEs = holdKvKey('ticks:ES');
  tickSymbol.value = 'ES';
  initDataUi({
    state: { profiles: [] },
    $: id => ({ tickFile, tickSymbol, tickList, tickImport, tickMsg, usage })[id] || null,
    MB: n => String(n), msg: () => {}, store: { shotBytes: async () => 0 },
    refresh: async () => {}, loadProfile: () => {}
  });
  wireCsvImport();
  tickSymbol.value = 'NQ';
  await tickSymbol.onchange();
  await flush();
  tickSymbol.value = 'GC';
  await tickSymbol.onchange();
  await flush();
  assert.deepEqual(tickList.children.map(li => li.children[0].textContent), ['GC tick \u00b7 2 \u7b14 \u00b7 2020-01-02 \u2192 2020-01-02']);
  releaseEs();
  await flush();
  assert.deepEqual(tickList.children.map(li => li.children[0].textContent), ['GC tick \u00b7 2 \u7b14 \u00b7 2020-01-02 \u2192 2020-01-02']);

  tickSymbol.value = 'ES';
  await tickSymbol.onchange();
  await flush();
  const esRow = tickList.children[0];
  const deleteButton = esRow.children[1];
  assert.match(esRow.children[0].textContent, /^ES tick/);
  tickSymbol.value = 'NQ';
  await tickSymbol.onchange();
  await flush();
  deleteButton.onclick();
  assert.equal(deleteButton.textContent, '\u786e\u8ba4\u5220\u9664');
  await deleteButton.onclick();
  await flush();
  assert.deepEqual(stores.kv.get('ticks:ES'), []);
  assert.ok(Array.isArray(stores.kv.get('ticks:NQ')));
  assert.match(tickList.children[0].children[0].textContent, /^NQ tick/);
});

test('CSV exports neutralize formula text while keeping numeric columns numeric', async () => {
  assert.equal(csvCell(-1557.5), '-1557.5');
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(csvCell('@cmd'), "'@cmd");
  assert.equal(csvCell('\t=1+1'), "'\t=1+1");
  assert.equal(csvCell(' =1+1'), "' =1+1");
  assert.equal(csvCell('a,"b"\nc'), '"a,""b""\nc"');
  assert.equal(csvCell('text'), 'text');

  const sessionCsv = tradesToCsv([{ side: 'long', qty: 2, entry: 100.5, exit: 99.25,
    pnl: -55.5, why: '=1+1', openTs: 1000, closeTs: 61000 }], 'oz');
  const sessionLines = sessionCsv.split('\n');
  assert.ok(sessionLines[1].includes("'=1+1"));
  assert.ok(sessionLines[1].includes(',2,100.5,99.25,-55.5,'));
  assert.ok(!sessionLines[1].includes("'-55.5"));

  resetStores();
  const origin = Date.UTC(2020, 0, 2, 14, 30);
  const record = { id: 'bt-csv', schemaVersion: 2, name: '=1+1', symbol: 'ES', contractSymbol: 'ES',
    hasDetail: true, periodMin: 1, from: origin, to: origin + 60000, bars: 2,
    metrics: { trades: 1, net: -55.5, winRate: 0, pf: 0, maxDDpct: 0, sharpe: null, buyHold: null,
      fees: 3.5, expectancy: -55.5, bars: 2, periodMin: 1, computeMs: 1 }, curve: [50000, 49944.5] };
  const detail = { schemaVersion: 2, src: '=HYPERLINK("http://x")', summary: { rows: [{
    i: 1, side: '\u591a', qty: 2, entryTime: origin, entryPrice: 100.5, exitTime: origin + 60000,
    exitPrice: 99.25, pnl: -55.5, commission: 3.5, entryCommission: 1.25, bars: 1,
    id: '+SUM(A1:A2)', exitId: '@cmd'
  }] } };
  stores.kv.set(BT_KV, [record]);
  stores.kv.set('bt:detail:bt-csv', detail);
  const out = await btCsvText('bt-csv');
  assert.ok(out);
  assert.ok(out.text.includes("'=1+1"));
  assert.ok(out.text.includes("'=HYPERLINK"));
  assert.ok(out.text.includes('""http://x""'));
  assert.ok(out.text.includes("'+SUM(A1:A2)"));
  assert.ok(out.text.includes("'@cmd"));
  assert.ok(out.text.includes(',-55.5,'));
  assert.ok(out.text.includes(',100.5,'));
  assert.ok(out.text.includes(',99.25,'));
  assert.ok(out.text.includes(',3.5,'));
  assert.ok(out.text.includes(',1.25,'));
  assert.ok(!out.text.includes("'-55.5"));
});
