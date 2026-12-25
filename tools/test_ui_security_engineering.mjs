import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { initArchiveUi, renderArchive } from '../app/src/archiveUi.js';
import { printSessionReport } from '../app/src/sessionPrint.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const payload = '<img src=x onerror=alert(1)>';

// Run the real renderer in isolation; no chart/IndexedDB startup or user profile needed.
test('stored tab name renders as text, not HTML', () => {
  const source = read('app/src/main.js');
  const section = source.slice(source.indexOf('function renderTabs() {'), source.indexOf('/** tab 右键菜单：'));
  const helper = source.slice(source.indexOf('const escapeHtml ='), source.indexOf('/** 通用二次确认'));
  const box = { innerHTML: '', querySelectorAll: () => [] };
  const state = { tabs: [{ id: 't1" onclick="alert(1)', name: payload, period: '1m', layout: '1' }], activeTab: 't1', profile: { symbol: payload } };
  vm.runInNewContext(`${helper}\n${section}\nrenderTabs()`, { state, $: () => box, tr: key => key, layoutByKey: () => ({ label: '' }) });
  assert.ok(box.innerHTML.includes('&lt;img'), box.innerHTML);
  assert.ok(!box.innerHTML.includes(payload), box.innerHTML);
  assert.ok(!box.innerHTML.includes('onclick="alert(1)"'), box.innerHTML);
});

test('archive list, symbol option, and editable detail encode stored fields', async () => {
  const elements = Object.fromEntries(['arSymbol', 'arSummary', 'arList'].map(id => [id, { dataset: {}, innerHTML: '', value: '', textContent: '' }]));
  const full = {
    id: 'a1', name: payload, tags: [payload], symbol: payload, period: '1m', createdAt: Date.UTC(2024, 0, 1),
    trades: [{ side: 'long', qty: payload, entry: 1, exit: 2, why: payload, closeTs: Date.UTC(2024, 0, 2), pnl: 1 }],
    conclusion: '</textarea><img src=x onerror=alert(1)>', rating: 1, netProfit: 1, count: payload,
  };
  let line, detail;
  const row = {
    dataset: { id: 'a1' },
    querySelector: (selector) => selector === '.ar-line' ? line : selector === '.ar-detail' ? detail : { onclick: null },
  };
  line = { onclick: null };
  detail = { innerHTML: '', hidden: true, querySelectorAll: () => [], querySelector: () => ({ onclick: null }) };
  elements.arList.querySelectorAll = () => [row];
  initArchiveUi({ state: { arq: null, profile: { symbol: 'XAUUSD' } }, $: id => elements[id], store: { list: async () => [full], get: async () => full }, renderStats: () => ({ netProfit: 1, winRate: 50, profitFactor: 1, expectancy: 1, maxDrawdown: 0, finalEquity: 1 }) });
  await renderArchive();
  assert.ok(!elements.arSymbol.innerHTML.includes(payload), elements.arSymbol.innerHTML);
  assert.ok(!elements.arList.innerHTML.includes(payload), elements.arList.innerHTML);
  await line.onclick({ target: { closest: () => null } });
  assert.ok(!detail.innerHTML.includes(payload), detail.innerHTML);
  assert.ok(!detail.innerHTML.includes('</textarea><img'), detail.innerHTML);
  assert.ok(detail.innerHTML.includes('&lt;img'), detail.innerHTML);
});

test('backtest panel renders trade fields and monthly labels as escaped text', async () => {
  const els = {};
  for (const id of ['stratStats', 'stratTrades', 'stratMeta', 'stratMonthly', 'stratTradeHint', 'stratCurve', 'btCompare']) {
    els[id] = { innerHTML: '', textContent: '', hidden: false, clientWidth: 400, clientHeight: 200, getContext: () => ({}) };
  }
  globalThis.document = { getElementById: id => els[id] || null };
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.requestAnimationFrame = () => 0;
  try {
    const { initBtUi, renderStratPanel } = await import('../app/src/btUi.js');
    initBtUi({ state: { profile: { symbol: 'ES' } }, $: id => els[id] || null });
    renderStratPanel({ name: payload, symbol: 'ES', range: { from: 1, to: 2, bars: 1, periodMin: 1 },
      sum: { trades: 1, net: 1, winRate: 1, pf: 1, maxDD: 0, maxDDPct: 0, sharpe: 0, buyHold: 0, fees: 0, expectancy: 1, bars: 1,
        rows: [{ i: payload, side: payload, qty: 1, entryTime: 1, entryPrice: 100, exitTime: 2, exitPrice: 101, pnl: 1 }],
        monthly: [{ ym: payload, pnl: 1 }], curve: [1, 2] } });
    assert.ok(!els.stratTrades.innerHTML.includes(payload));
    assert.ok(els.stratTrades.innerHTML.includes('&lt;img'));
    assert.ok(!els.stratMonthly.innerHTML.includes(payload));
    assert.ok(els.stratMonthly.innerHTML.includes('&lt;img'));
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.requestAnimationFrame;
  }
});

test('dashboard navigation exposes strategy backtest setup next to PF exam', () => {
  const html = read('app/dashboard.html');
  assert.match(html, /href="propfirm\.html"[^>]*>PF 考试<\/a>\s*<a[^>]*href="strategy\.html"[^>]*data-strategy-backtest[^>]*>策略回测<\/a>/);
  assert.doesNotMatch(html, /href="index\.html\?panel=strat"/);
  assert.match(read('app/src/dashboard.js'), /data-strategy-backtest/);
  assert.match(read('app/src/dashboard.js'), /launchSetup\('strategy\.html'\)/);
  assert.match(read('app/strategy.html'), /src="src\/setupPage\.js"/);
  assert.match(read('app/src/setupPage.js'), /route === 'strategy'/);
  assert.match(read('app/src/setupPage.js'), /mountStrategySetup/);
  assert.match(read('app/src/main.js'), /panel === 'strat'/);
  assert.match(read('app/src/main.js'), /applyStrategyLaunch/);
  assert.match(read('app/src/strategySetupUi.js'), /dbStrategyProfile/);
  assert.match(read('app/src/strategySetupUi.js'), /dbStrategyCapital/);
  assert.match(read('app/src/strategySetupUi.js'), /dbStrategyEdit/);
  assert.match(read('app/src/strategySetupUi.js'), /createStrategyEditor/);
  assert.match(read('app/strategy.html'), /href="strategy-editor\.css"/);
  assert.match(read('app/strategy.html'), /id="stratEditorOverlay"/);
  assert.match(read('app/strategy.html'), /id="stratEditorSrc"/);
  assert.match(read('app/index.html'), /href="strategy-editor\.css"/);
  assert.match(read('tools/serve.py'), /\["app", "strategy\.html"\]/);
  assert.match(read('tools/serve.py'), /\["app", "strategy-editor\.css"\]/);
});

test('stored session report keeps name, note and trade reason as text', async t => {
  const host = { innerHTML: '', querySelectorAll: () => [] };
  globalThis.document = { getElementById: () => host, body: { classList: { add() {} } } };
  globalThis.window = { addEventListener() {}, print() {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await printSessionReport({ name: payload, note: payload, symbol: 'GC', period: '1m', createdAt: 1,
    trades: [{ side: 'long', qty: payload, entry: 1, exit: 2, pnl: 1, why: payload }] }, {});
  assert.ok(!host.innerHTML.includes(payload), host.innerHTML);
  assert.ok(host.innerHTML.includes('&lt;img'), host.innerHTML);
});

test('layout close buttons have distinct IDs and each handler targets its own panel', () => {
  const html = read('app/index.html');
  assert.equal([...html.matchAll(/id="closeLayout"/g)].length, 1);
  assert.match(html, /id="closeLayoutPanel"/);
  assert.match(read('app/src/btUi.js'), /\$\('closeLayoutPanel'\)\.onclick/);
});

test('release version references agree with exe source and optional build override is rejected if inconsistent', () => {
  const sourceVersion = read('packaging/trader_train.py').match(/^VERSION = "([^"]+)"/m)?.[1];
  const build = read('packaging/build.sh');
  const installer = read('packaging/inno/TraderTrain.iss');
  assert.ok(sourceVersion);
  assert.equal(build.match(/VER="\$\{VER:-([^}]+)\}"/)?.[1], sourceVersion);
  assert.equal(installer.match(/#define MyAppVersion "([^"]+)"/)?.[1], sourceVersion);
  assert.match(installer, /#define MyAppExeName "TraderTrain\.exe"/);
  assert.match(installer, /#define MyPortableExeName "TraderTrain-" \+ MyAppVersion \+ "\.exe"/);
  assert.match(build, /VERSION.*VER|VER.*VERSION/);
  assert.match(build, /ISS_VERSION=/);
});

test('build enables pipefail so PyInstaller errors are not masked by tail', () => {
  assert.match(read('packaging/build.sh'), /^set -[a-z]*e[a-z]*.*\nset -o pipefail|^set -o pipefail/m);
});

test('reference scanner inspects sibling modules as well as main', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-refs-'));
  try {
    fs.mkdirSync(path.join(dir, 'app/src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app/src/main.js'), 'function good() {}\ngood();\n');
    fs.writeFileSync(path.join(dir, 'app/src/sibling.js'), 'missingHelper();\nmissingHelper();\n');
    const result = spawnSync(process.execPath, [path.join(root, 'tools/check_refs.mjs')], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /sibling\.js:.*missingHelper/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
