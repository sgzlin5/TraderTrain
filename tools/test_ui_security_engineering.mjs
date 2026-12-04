import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { initArchiveUi, renderArchive } from '../app/src/archiveUi.js';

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
  vm.runInNewContext(`${helper}\n${section}\nrenderTabs()`, { state, $: () => box, layoutByKey: () => ({ label: '' }) });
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

test('stored session report keeps name, note and trade reason as text', async () => {
  const source = read('app/src/main.js');
  const helper = source.slice(source.indexOf('const escapeHtml ='), source.indexOf('/** 通用二次确认'));
  const section = source.slice(source.indexOf('async function exportSessionReport(session)'), source.indexOf('/** 绘图管理（D3）'));
  const host = { innerHTML: '' };
  const ctx = {
    state: { store: { shotUrl: async () => null } }, $: () => host,
    computeStats: () => ({ count: 1, netProfit: 1 }), fmtPrice: () => '1', fmtTs: () => '2024-01-01',
    updateStatus: () => {}, setTimeout: () => {},
  };
  vm.runInNewContext(`${helper}\n${section}\nthis.exportReport = exportSessionReport`, ctx);
  await ctx.exportReport({ name: payload, note: payload, symbol: 'XAUUSD', period: '1m', createdAt: 1,
    trades: [{ side: 'long', qty: payload, entry: 1, exit: 2, pnl: 1, why: payload }] });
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
  assert.match(installer, /#define MyAppExeName "TraderTrain-" \+ MyAppVersion \+ "\.exe"/);
  assert.match(build, /VERSION.*VER|VER.*VERSION/);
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
