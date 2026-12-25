import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SAMPLE_STRATEGY, STRATEGY_LAUNCH_ERROR, STRATEGY_LAUNCH_KEY, hasStrategyDeclaration, parseUtcLocal, strategyRangeFor,
} from '../app/src/strategyLaunch.js';
import { validateStrategyDraft } from '../app/src/strategyEditor.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const DAY = 86_400_000;
const profile = {
  id: 'p-es',
  symbol: 'ES',
  first: Date.UTC(2024, 0, 2),
  last: Date.UTC(2024, 3, 1),
};

test('strategy setup range presets clamp to available history and support all/custom', () => {
  const week = strategyRangeFor(profile, '7');
  assert.equal(week.endTs, profile.last);
  assert.equal(week.startTs, profile.last - 7 * DAY);
  const year = strategyRangeFor(profile, '365');
  assert.equal(year.startTs, profile.first);
  assert.equal(year.endTs, profile.last);
  assert.deepEqual(strategyRangeFor(profile, 'all'), { startTs: profile.first, endTs: profile.last });
  const from = '2024-01-10T00:00';
  const to = '2024-02-01T12:30';
  assert.deepEqual(strategyRangeFor(profile, 'custom', from, to), {
    startTs: Date.UTC(2024, 0, 10), endTs: Date.UTC(2024, 1, 1, 12, 30),
  });
});

test('strategy setup rejects invalid or non-overlapping ranges and non-strategy source', () => {
  assert.throws(() => strategyRangeFor(profile, 'custom', '2024-02-01T00:00', '2024-02-01T00:00'), /晚于/);
  assert.throws(() => strategyRangeFor(profile, 'custom', '2025-01-01T00:00', '2025-02-01T00:00'), /没有重叠/);
  assert.throws(() => strategyRangeFor(profile, 'custom', 'bad', '2024-02-01T00:00'), /有效/);
  assert.equal(parseUtcLocal('2024-01-02T03:04'), Date.UTC(2024, 0, 2, 3, 4));
  assert.equal(hasStrategyDeclaration(SAMPLE_STRATEGY), true);
  assert.equal(hasStrategyDeclaration('//@version=5\nindicator("x")\nplot(close)'), false);
  assert.equal(STRATEGY_LAUNCH_KEY, 'tt:strategy-launch');
  assert.equal(STRATEGY_LAUNCH_ERROR, 'tt:strategy-launch-error');
  assert.match(validateStrategyDraft(''), /粘贴/);
  assert.match(validateStrategyDraft('//@version=5\nindicator("x")'), /strategy\(\)/);
  assert.equal(validateStrategyDraft(SAMPLE_STRATEGY), '');
});

test('tick matching options are disabled and greyed when local tick data is missing', () => {
  const setup = read('app/src/strategySetupUi.js');
  assert.match(setup, /kvGet\(`ticks:\$\{pineDataSymbol\(profile\.symbol\)\}`\)/);
  assert.match(setup, /syncTickAvailability/);
  assert.match(setup, /tickEl\.disabled = true/);
  assert.match(setup, /tickEl\.disabled = false/);
  assert.match(setup, /tickEl\.checked = false/);
  assert.match(setup, /tick: tickEl\.checked && tickAvailable && !tickEl\.disabled/);
  assert.match(setup, /t\('strategy\.tickOff'\)/);
  assert.match(read('app/setup.css'), /label\.db-strategy-check\.unavailable/);
  const btUi = read('app/src/btUi.js');
  assert.match(btUi, /async function syncTickAvailability/);
  assert.match(btUi, /pineDataSymbol\(pfContractLabel\(profile\.symbol, micro\)\)/);
  assert.match(btUi, /if \(tick && \$\('btTick'\)\?\.disabled\)/);
  assert.match(btUi, /await syncTickAvailability\(\)/);
  assert.match(btUi, /syncTickAvailability,/);
  assert.match(read('app/src/main.js'), /btUi\.syncTickAvailability/);
  assert.match(read('app/styles.css'), /\.strat-check\.unavailable/);
  const factorUi = read('app/src/factorLabUi.js');
  assert.match(factorUi, /ensureFactorTickAvailability/);
  assert.match(factorUi, /applyFactorTickButtonState/);
  assert.match(factorUi, /factorRecheckTick" disabled/);
  const factorTest = read('tools/test_factor_lab.mjs');
  assert.match(factorTest, /factorRecheckTick/);
});

test('strategy panel is separate from the indicator panel and receives setup config', () => {
  const html = read('app/index.html');
  const pine = html.slice(html.indexOf('<aside id="pinePanel"'), html.indexOf('<aside id="alertPanel"'));
  const strat = html.slice(html.indexOf('<aside id="stratPanel"'), html.indexOf('<aside id="drawer"'));
  assert.match(pine, /自编指标/);
  assert.doesNotMatch(pine, /id="pineBacktest"/);
  assert.doesNotMatch(pine, /stratSrc/);
  assert.match(strat, /id="stratSrc"/);
  assert.match(strat, /id="stratName"/);
  assert.match(strat, /id="btCapital"/);
  assert.match(strat, /id="stratStatusBadge"/);
  assert.match(strat, /id="stratTabs"/);
  assert.match(strat, /id="stratCustomDates"/);
  assert.match(strat, /data-strat-tab="history"/);
  assert.match(strat, /id="stratEdit"/);
  assert.match(strat, /id="stratCardName"/);
  assert.match(strat, /id="stratCardMeta"/);
  assert.match(strat, /id="stratSourceBadge"/);
  assert.match(strat, /<textarea id="stratSrc"[^>]*hidden/);
  assert.match(html, /id="stratEditorOverlay"/);
  assert.match(html, /id="stratEditorName"/);
  assert.match(html, /id="stratEditorSrc"/);
  assert.match(html, /id="stratEditorGutter"/);
  assert.match(html, /id="stratEditorSave"/);
  assert.match(html, /id="stratEditorSaveRun"/);
  assert.match(html, /id="stratEditorCancel"/);
  assert.match(read('app/src/btUi.js'), /applyStrategyLaunch/);
  assert.match(read('app/src/btUi.js'), /setStratTab/);
  assert.match(read('app/src/btUi.js'), /createStrategyEditor/);
  const setupHtml = read('app/strategy.html');
  assert.match(setupHtml, /id="stratEditorOverlay"/);
  assert.match(read('app/src/strategySetupUi.js'), /dbStrategyEdit/);
  assert.doesNotMatch(read('app/src/strategySetupUi.js'), /dbStrategySample/);
  assert.match(read('app/src/strategySetupUi.js'), /dbStrategyCardName/);
  assert.match(read('app/src/strategySetupUi.js'), /createStrategyEditor/);
  assert.match(read('app/src/main.js'), /strategyLaunchRequested/);
  assert.match(read('app/src/main.js'), /STRATEGY_LAUNCH_KEY/);
});
