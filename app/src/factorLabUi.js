// 因子实验室页面：配置实验、读取本地行情、调用 Worker 搜索、展示排行榜/详情/权益曲线，并导出 Pine 策略。
import { getProfiles, kvGet } from './db.js';
import { escapeHtml } from './html.js';
import { PF_START_EQUITY, pfContractFor, pfContractLabel, pfSymbolSupported } from './propFirm.js';
import { fmtDay, fmtLocalInput, fmtTs } from './fmt.js';
import { STRATEGY_LAUNCH_KEY, parseUtcLocal, strategyRangeFor } from './strategyLaunch.js';
import { BT_MAX_BARS, fetchStrategyRange, periodTimeframe } from './backtest.js';
import { FEATURES, OPERATORS, DEFAULT_FEATURES, validateTokens } from './factorVocab.js';
import { computeFeatureMatrix } from './factorFeatures.js';
import { executeTokens } from './factorVm.js';
import { analyzeFactor, experimentExecutionMeta, experimentWarmupForConfig, splitStartForConfig } from './factorScore.js';
import { buildPineSource } from './factorPine.js';
import { loadFactorHistory, saveFactorExperiment, updateFactorExperiment, deleteFactorExperiment } from './factorStore.js';
import { drawCurve } from './pineStrategy.js';
import {
  buildDataSnapshot, factorVersions, profileSignature, versionsCompatible, sameDataSnapshot,
  downsampleCurve, fingerprintBars, contentFingerprintMatches, resolveSnapshotRange,
  captureMinuteSnapshot, pfProfileIdentityError, pfMinuteVerificationError, fetchVerifiedRecheckBars,
} from './factorVersion.js';
import { marketDataSnapshot, tickDataSnapshot } from './btArchive.js';
import { pineDataSymbol } from './pineCore.js';
import { summarizePfExact } from './factorPf.js';
import { restoreSelections, resolveRestoreProfile, restoredConfigMatches } from './factorRestore.js';
import { evaluateHistoryGuard } from './factorHistoryGuard.js';
import { shouldUseLongRange, estimateRangeBars } from './factorLongRange.js';
import { normalizeParamSearch, paramLabel, defaultParamsFromConfig } from './factorParams.js';
import { summarizeStrategyRecheck, diffRecheckSummary } from './factorRecheck.js';
import {
  evaluateAnalysisFreshness, describeAnalysisFreshness, computeAnalysisSplits, resolveVisibleRange,
  mergeAnalysisEntry, validCorrelationDuplicateMap,
} from './factorAnalysis.js';
import { t as tr } from './i18n.js';

const PERIODS = [
  ['1', '1m'], ['5', '5m'], ['15', '15m'], ['30', '30m'], ['60', '1h'], ['240', '4h'], ['1440', '1D'],
];

const DEFAULTS = {
  range: '90', period: '15', candidates: '300', maxLen: '8', seed: '42', minTrades: '10', trainRatio: '0.6',
  fee: '1.75', slippage: '0',
};

function signed(value, digits = 2, suffix = '') {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return `${number >= 0 ? '+' : ''}${number.toFixed(digits)}${suffix}`;
}

function pct(value, digits = 2) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return `${number >= 0 ? '+' : ''}${(number * 100).toFixed(digits)}%`;
}

function metricClass(value) {
  const number = Number(value);
  return number > 0 ? 'pos' : (number < 0 ? 'neg' : '');
}

export function mountFactorLab(root) {
  root.innerHTML = `<div class="factor-layout">
    <aside id="factorSettings" class="factor-settings db-section db-new-fields">
      <div class="factor-card-head">
        <div><span class="factor-eyebrow">SETTINGS</span><h2>${tr('factor.settings.title')}</h2><p>${tr('factor.settings.sub')}</p></div>
      </div>
      <div class="factor-group">
        <h3>${tr('factor.settings.group.market')}</h3>
        <div class="factor-grid">
          <label class="factor-field"><span>${tr('factor.settings.profile')}</span><select id="factorProfile" required></select><small id="factorCoverage"></small></label>
          <label class="factor-field"><span>${tr('factor.settings.period')}</span><select id="factorPeriod">${PERIODS.map(([value, text]) => `<option value="${value}"${value === DEFAULTS.period ? ' selected' : ''}>${text}</option>`).join('')}</select></label>
          <label class="factor-field"><span>${tr('factor.settings.range')}</span><select id="factorRange">
            <option value="7">${tr('factor.settings.range.7')}</option>
            <option value="30">${tr('factor.settings.range.30')}</option>
            <option value="90" selected>${tr('factor.settings.range.90')}</option>
            <option value="180">${tr('factor.settings.range.180')}</option>
            <option value="365">${tr('factor.settings.range.365')}</option>
            <option value="all">${tr('factor.settings.range.all')}</option>
            <option value="custom">${tr('factor.settings.range.custom')}</option>
          </select></label>
          <label class="factor-field"><span>${tr('factor.settings.account')}</span><select id="factorAccount"><option value="normal">${tr('factor.settings.account.normal')}</option><option value="pf">${tr('factor.settings.account.pf')}</option></select><small>${tr('factor.settings.account.hint')}</small></label>
        </div>
        <div class="factor-grid" id="factorCustom" hidden style="margin-top:10px">
          <label class="factor-field"><span>${tr('factor.settings.from')}</span><input id="factorFrom" type="datetime-local" step="60"></label>
          <label class="factor-field"><span>${tr('factor.settings.to')}</span><input id="factorTo" type="datetime-local" step="60"></label>
        </div>
        <div class="factor-grid" style="margin-top:10px">
          <label class="factor-field"><span>${tr('factor.settings.capital')}</span><input id="factorCapital" type="number" min="1" step="1000" value="100000" required></label>
          <label class="factor-field"><span>${tr('factor.settings.contract')}</span><select id="factorContract"><option value="standard">${tr('factor.settings.contract.standard')}</option><option value="micro">${tr('factor.settings.contract.micro')}</option></select><small id="factorContractInfo"></small></label>
          <label class="factor-field"><span>${tr('factor.settings.fee')}</span><input id="factorFee" type="number" min="0" step="0.01" value="${DEFAULTS.fee}"></label>
          <label class="factor-field"><span>${tr('factor.settings.slippage')}</span><input id="factorSlippage" type="number" min="0" step="0.01" value="${DEFAULTS.slippage}"></label>
          <label class="factor-field"><span>${tr('factor.settings.stopType')}</span><select id="factorStopType"><option value="none" selected>${tr('factor.settings.stopType.none')}</option><option value="atr">${tr('factor.settings.stopType.atr')}</option><option value="points">${tr('factor.settings.stopType.points')}</option></select><small>${tr('factor.settings.stopType.hint')}</small></label>
          <label class="factor-field"><span>${tr('factor.settings.stopValue')}</span><input id="factorStopValue" type="number" min="0.01" step="0.01" value="2"></label>
        </div>
        <p class="factor-status" id="factorRangeHint"></p>
        <div class="factor-no-data" id="factorNoData" hidden>${tr('factor.settings.noDataPrefix')} <a href="dashboard.html#data">${tr('factor.settings.dataPage')}</a> ${tr('factor.settings.noDataSuffix')}</div>
      </div>
      <div class="factor-group">
        <h3>${tr('factor.settings.group.features')}</h3>
        <div class="factor-checks" id="factorFeatures">${FEATURES.map(feature => `<label class="factor-check${feature.group === 'base' || DEFAULT_FEATURES.includes(feature.token) ? ' on' : ''}" title="${escapeHtml(feature.desc)}"><input type="checkbox" data-feature="${feature.token}"${feature.group === 'base' ? ' checked' : ''}><span><strong>${escapeHtml(feature.token)}</strong> <small>${escapeHtml(feature.name)}</small></span></label>`).join('')}</div>
        <details class="factor-details">
          <summary>${tr('factor.settings.operators')}</summary>
          <div class="factor-checks" id="factorOperators">${OPERATORS.map(op => `<label class="factor-check on" title="${escapeHtml(op.desc)}"><input type="checkbox" data-operator="${op.token}" checked><span><strong>${escapeHtml(op.token)}</strong> <small>${escapeHtml(op.name)}</small></span></label>`).join('')}</div>
        </details>
      </div>
      <div class="factor-group">
        <h3>${tr('factor.settings.group.search')}</h3>
        <div class="factor-grid">
          <label class="factor-field"><span>${tr('factor.settings.mode')}</span><select id="factorMode"><option value="random">${tr('factor.settings.mode.random')}</option><option value="genetic">${tr('factor.settings.mode.genetic')}</option></select></label>
          <label class="factor-field"><span>${tr('factor.settings.candidates')}</span><select id="factorCandidates"><option value="100">100</option><option value="300" selected>300</option><option value="500">500</option><option value="1000">1000</option></select></label>
          <label class="factor-field"><span>${tr('factor.settings.maxLen')}</span><select id="factorMaxLen"><option value="6">6</option><option value="8" selected>8</option><option value="12">12</option></select></label>
          <label class="factor-field"><span>${tr('factor.settings.seed')}</span><input id="factorSeed" type="number" step="1" value="${DEFAULTS.seed}"></label>
          <label class="factor-field"><span>${tr('factor.settings.minTrades')}</span><input id="factorMinTrades" type="number" min="1" step="1" value="${DEFAULTS.minTrades}"></label>
          <label class="factor-field"><span>${tr('factor.settings.split')}</span><select id="factorTrainRatio">
            <option value="0.6" data-valid="0.2" selected>60% / 20% / 20%</option>
            <option value="0.7" data-valid="0.15">70% / 15% / 15%</option>
            <option value="0.5" data-valid="0.25">50% / 25% / 25%</option>
            <option value="0.8" data-valid="0.1">80% / 10% / 10%</option>
          </select></label>
          <label class="factor-field"><span>${tr('factor.settings.runMode')}</span><select id="factorRunMode"><option value="single" selected>${tr('factor.settings.runMode.single')}</option><option value="walkforward">${tr('factor.settings.runMode.walkforward')}</option></select></label>
          <label class="factor-field"><span>${tr('factor.settings.paramMode')}</span><select id="factorParamMode"><option value="off" selected>${tr('factor.settings.paramMode.off')}</option><option value="grid">${tr('factor.settings.paramMode.grid')}</option><option value="random">${tr('factor.settings.paramMode.random')}</option></select></label>
        </div>
        <div class="factor-grid" id="factorParamFields" hidden style="margin-top:10px">
          <label class="factor-field"><span>${tr('factor.settings.paramMaxCombos')}</span><input id="factorParamMaxCombos" type="number" min="1" max="500" step="1" value="12"><small>${tr('factor.settings.paramMaxCombosHint')}</small></label>
          <label class="factor-field"><span>${tr('factor.settings.lookbackMin')}</span><input id="factorParamLookbackMin" type="number" min="5" max="500" step="1" value="30"></label>
          <label class="factor-field"><span>${tr('factor.settings.lookbackMax')}</span><input id="factorParamLookbackMax" type="number" min="5" max="500" step="1" value="120"></label>
          <label class="factor-field"><span>${tr('factor.settings.lookbackStep')}</span><input id="factorParamLookbackStep" type="number" min="1" max="500" step="1" value="30"></label>
          <label class="factor-field"><span>${tr('factor.settings.thresholdMin')}</span><input id="factorParamThresholdMin" type="number" min="0" max="10" step="0.01" value="0.3"></label>
          <label class="factor-field"><span>${tr('factor.settings.thresholdMax')}</span><input id="factorParamThresholdMax" type="number" min="0" max="10" step="0.01" value="1.2"></label>
          <label class="factor-field"><span>${tr('factor.settings.thresholdStep')}</span><input id="factorParamThresholdStep" type="number" min="0.01" max="10" step="0.01" value="0.3"></label>
          <label class="factor-field"><span>${tr('factor.settings.minTradesMin')}</span><input id="factorParamMinTradesMin" type="number" min="1" max="10000" step="1" value="5"></label>
          <label class="factor-field"><span>${tr('factor.settings.minTradesMax')}</span><input id="factorParamMinTradesMax" type="number" min="1" max="10000" step="1" value="15"></label>
          <label class="factor-field"><span>${tr('factor.settings.minTradesStep')}</span><input id="factorParamMinTradesStep" type="number" min="1" max="10000" step="1" value="5"></label>
        </div>
        <div class="factor-grid" id="factorWfFields" hidden style="margin-top:10px">
          <label class="factor-field"><span>${tr('factor.settings.wfTrain')}</span><input id="factorWfTrain" type="number" min="20" step="1" value="600"></label>
          <label class="factor-field"><span>${tr('factor.settings.wfTest')}</span><input id="factorWfTest" type="number" min="5" step="1" value="150"></label>
          <label class="factor-field"><span>${tr('factor.settings.wfStep')}</span><input id="factorWfStep" type="number" min="1" step="1" value="150"><small>${tr('factor.settings.wfStepHint')}</small></label>
          <label class="factor-field"><span>${tr('factor.settings.wfWarmup')}</span><input id="factorWfWarmup" type="number" min="0" step="1" value="0"><small>${tr('factor.settings.wfWarmupHint')}</small></label>
        </div>
        <p class="factor-status">${tr('factor.settings.note')}</p>
        <div class="factor-actions">
          <button type="button" class="factor-btn primary" id="factorStart">${tr('factor.settings.start')}</button>
          <button type="button" class="factor-btn" id="factorCancel" disabled>${tr('common.cancel')}</button>
        </div>
        <p class="factor-status" id="factorStatus" role="status"></p>
        <progress class="factor-progress" id="factorProgress" max="100" value="0" hidden></progress>
      </div>
    </aside>

    <section class="factor-results">
      <section class="factor-card">
        <div class="factor-card-head">
          <div><span class="factor-eyebrow">RESULTS</span><h2>${tr('factor.results.title')}</h2><p id="factorSummary">${tr('factor.results.initialSummary')}</p></div>
          <div class="factor-results-tools">
            <label>${tr('factor.results.sort')} <select id="factorSort">
              <option value="score">${tr('factor.results.sort.score')}</option>
              <option value="screen">${tr('factor.results.sort.screen')}</option>
              <option value="net">${tr('factor.results.sort.net')}</option>
              <option value="drawdown">${tr('factor.results.sort.drawdown')}</option>
              <option value="trades">${tr('factor.results.sort.trades')}</option>
              <option value="valid">${tr('factor.results.sort.valid')}</option>
            </select></label>
            <label>${tr('factor.results.filter')} <select id="factorFilter"><option value="all">${tr('factor.results.filter.all')}</option><option value="pass">${tr('factor.results.filter.pass')}</option><option value="unique">${tr('factor.results.filter.unique')}</option></select></label>
          </div>
        </div>
        <div id="factorResults"><p class="factor-empty">${tr('factor.results.empty')}</p></div>
      </section>
      <section class="factor-card" id="factorDetail" hidden>
        <div class="factor-card-head"><div><span class="factor-eyebrow">DETAIL</span><h2>${tr('factor.detail.title')}</h2><p id="factorDetailSub"></p></div></div>
        <div id="factorDetailBody"></div>
      </section>
      <section class="factor-card" id="factorCompareCard" hidden>
        <div class="factor-card-head"><div><span class="factor-eyebrow">COMPARE</span><h2>${tr('factor.compare.title')}</h2><p id="factorCompareSub"></p></div></div>
        <div id="factorCompareBody"></div>
      </section>
      <section class="factor-card">
        <div class="factor-card-head">
          <div><span class="factor-eyebrow">HISTORY</span><h2>${tr('factor.history.title')}</h2><p>${tr('factor.history.sub')}</p></div>
        </div>
        <div id="factorHistory" class="factor-history-list"><p class="factor-empty">${tr('factor.history.loading')}</p></div>
      </section>
    </section>
  </div>`;

  const $ = id => root.querySelector(`#${id}`);
  const state = {
    profiles: [],
    busy: false,
    worker: null,
    runId: 0,
    run: null,
    history: [],
    selectedId: null,
    sort: 'score',
    filter: 'all',
    analysis: null,
    compareIds: [],
    detailCache: new Map(),
    featureCache: new Map(),
    tickAvailability: new Map(),
    frozen: new Map(),
    workerRunId: null,
  };
  let normalCapital = '100000';
  let longRequestSeq = 0;
  const pendingLongRequests = new Map();
  const cacheSet = (map, key, value, limit) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value);
  };

  const statusEl = $('factorStatus');
  const progressEl = $('factorProgress');
  const setStatus = (text = '', kind = '') => {
    statusEl.textContent = text;
    statusEl.className = `factor-status${kind ? ` ${kind}` : ''}`;
  };
  const setBusy = (busy) => {
    state.busy = busy;
    root.querySelectorAll('.factor-settings input, .factor-settings select').forEach(el => { el.disabled = busy; });
    $('factorStart').disabled = busy || !state.profiles.length;
    $('factorCancel').disabled = !busy;
    if (!busy) syncAccount();
    else $('factorCapital').disabled = true;
  };
  const currentProfile = () => state.profiles.find(profile => profile.id === $('factorProfile').value) || null;
  const selectedFeatures = () => [...root.querySelectorAll('#factorFeatures input[data-feature]:checked')].map(input => input.dataset.feature);
  const selectedOperators = () => [...root.querySelectorAll('#factorOperators input[data-operator]:checked')].map(input => input.dataset.operator);

  function syncAccount() {
    const pf = $('factorAccount').value === 'pf';
    if (pf) {
      if ($('factorCapital').value && $('factorCapital').value !== String(PF_START_EQUITY)) normalCapital = $('factorCapital').value;
      $('factorCapital').value = String(PF_START_EQUITY);
      $('factorCapital').disabled = true;
      if ($('factorStopType').value === 'none') $('factorStopType').value = 'atr';
    } else {
      if (!$('factorCapital').disabled) return;
      $('factorCapital').disabled = false;
      if ($('factorCapital').value === String(PF_START_EQUITY) && normalCapital) $('factorCapital').value = normalCapital;
    }
  }

  function syncRunMode() {
    const walk = $('factorRunMode').value === 'walkforward';
    $('factorWfFields').hidden = !walk;
  }

  function syncParamFields() {
    $('factorParamFields').hidden = $('factorParamMode').value === 'off';
  }

  function syncContract() {
    const profile = currentProfile();
    const info = $('factorContractInfo');
    if (!profile || !pfSymbolSupported(profile.symbol)) { info.textContent = ''; return; }
    const micro = $('factorContract').value === 'micro';
    const contract = pfContractFor(profile.symbol, micro);
    info.textContent = tr('factor.contractInfo', { contract: pfContractLabel(profile.symbol, micro), point: contract.pointValue, fee: contract.fee });
    if (!$('factorFee').dataset.edited) $('factorFee').value = String(contract.fee);
  }

  function syncCustomDefaults() {
    const profile = currentProfile();
    if (!profile) return;
    const min = fmtLocalInput(profile.first);
    const max = fmtLocalInput(profile.last);
    for (const el of [$('factorFrom'), $('factorTo')]) { el.min = min; el.max = max; }
    const from = parseUtcLocal($('factorFrom').value);
    const to = parseUtcLocal($('factorTo').value);
    if (!Number.isFinite(from) || from < profile.first || from > profile.last) {
      $('factorFrom').value = fmtLocalInput(Math.max(profile.first, profile.last - 90 * 86400000));
    }
    if (!Number.isFinite(to) || to < profile.first || to > profile.last) $('factorTo').value = max;
  }

  function syncRangeHint() {
    const profile = currentProfile();
    const custom = $('factorRange').value === 'custom';
    $('factorCustom').hidden = !custom;
    if (!profile) { $('factorRangeHint').textContent = ''; return; }
    if (custom) {
      $('factorRangeHint').textContent = tr('factor.range.available', { first: fmtTs(profile.first), last: fmtTs(profile.last) });
      return;
    }
    try {
      const range = strategyRangeFor(profile, $('factorRange').value);
      $('factorRangeHint').textContent = tr('factor.range.expected', { start: fmtTs(range.startTs), end: fmtTs(range.endTs) });
    } catch (error) {
      $('factorRangeHint').textContent = error.message;
    }
  }

  function syncProfile() {
    const profile = currentProfile();
    $('factorCoverage').textContent = profile ? `${fmtDay(profile.first)} – ${fmtDay(profile.last)}` : '';
    if (profile) syncCustomDefaults();
    syncContract();
    syncRangeHint();
  }

  function readConfig() {
    const profile = currentProfile();
    if (!profile) throw new Error(tr('factor.error.importData'));
    const periodMin = Math.max(1, Number($('factorPeriod').value) || 15);
    const range = strategyRangeFor(profile, $('factorRange').value, $('factorFrom').value, $('factorTo').value);
    const features = selectedFeatures();
    if (!features.length) throw new Error(tr('factor.error.needFeature'));
    const operators = selectedOperators();
    if (!operators.length) throw new Error(tr('factor.error.needOperator'));
    const pf = $('factorAccount').value === 'pf';
    const capital = pf ? PF_START_EQUITY : Number($('factorCapital').value);
    if (!pf && (!Number.isFinite(capital) || capital <= 0)) throw new Error(tr('factor.error.invalidCapital'));
    const fee = Number($('factorFee').value);
    const slippage = Number($('factorSlippage').value);
    if (!Number.isFinite(fee) || fee < 0) throw new Error(tr('factor.error.invalidFee'));
    if (!Number.isFinite(slippage) || slippage < 0) throw new Error(tr('factor.error.invalidSlippage'));
    const minTrades = Math.max(1, Math.floor(Number($('factorMinTrades').value) || 10));
    const candidates = Math.max(1, Math.floor(Number($('factorCandidates').value) || 300));
    const maxLen = Math.max(2, Math.min(12, Math.floor(Number($('factorMaxLen').value) || 8)));
    const seed = Math.floor(Number($('factorSeed').value) || 42);
    const trainSelect = $('factorTrainRatio');
    const trainRatio = Number(trainSelect.value) || 0.6;
    const validRatio = Number(trainSelect.selectedOptions?.[0]?.dataset?.valid)
      || (Math.abs(trainRatio - 0.7) < 1e-6 ? 0.15 : (Math.abs(trainRatio - 0.5) < 1e-6 ? 0.25 : (Math.abs(trainRatio - 0.8) < 1e-6 ? 0.1 : 0.2)));
    const runMode = $('factorRunMode')?.value === 'walkforward' ? 'walkforward' : 'single';
    const wfTrainBars = Math.max(20, Math.floor(Number($('factorWfTrain')?.value) || 600));
    const wfTestBars = Math.max(5, Math.floor(Number($('factorWfTest')?.value) || 150));
    const wfStepBars = Math.max(1, Math.floor(Number($('factorWfStep')?.value) || wfTestBars));
    const wfWarmupBars = Math.max(0, Math.floor(Number($('factorWfWarmup')?.value) || 0));
    if (runMode === 'walkforward' && wfStepBars < wfTestBars) throw new Error(tr('factor.error.wfStepTooSmall'));
    const stopType = ['atr', 'points', 'none'].includes($('factorStopType')?.value) ? $('factorStopType').value : 'none';
    const stopValueRaw = Number($('factorStopValue')?.value);
    if (stopType !== 'none' && (!Number.isFinite(stopValueRaw) || stopValueRaw <= 0)) throw new Error(tr('factor.error.stopValuePositive'));
    const stopValue = Number.isFinite(stopValueRaw) && stopValueRaw > 0 ? stopValueRaw : 2;
    if (pf && stopType === 'none') throw new Error(tr('factor.error.pfNeedsStop'));
    const paramMode = ['grid', 'random'].includes($('factorParamMode')?.value) ? $('factorParamMode').value : 'off';
    let paramSearch = null;
    if (paramMode !== 'off') {
      try {
        paramSearch = normalizeParamSearch({
          mode: paramMode,
          maxCombos: $('factorParamMaxCombos')?.value,
          lookback: {
            min: $('factorParamLookbackMin')?.value, max: $('factorParamLookbackMax')?.value,
            step: $('factorParamLookbackStep')?.value,
          },
          threshold: {
            min: $('factorParamThresholdMin')?.value, max: $('factorParamThresholdMax')?.value,
            step: $('factorParamThresholdStep')?.value,
          },
          minTrades: {
            min: $('factorParamMinTradesMin')?.value, max: $('factorParamMinTradesMax')?.value,
            step: $('factorParamMinTradesStep')?.value,
          },
        });
      } catch (error) {
        throw new Error(tr('factor.error.paramSearchInvalid', { error: error?.message || error }));
      }
    }
    return {
      profileId: profile.id,
      symbol: profile.symbol,
      periodMin,
      startTs: range.startTs,
      endTs: range.endTs,
      pf,
      micro: $('factorContract').value === 'micro',
      capital,
      fee,
      slippage,
      stopType,
      stopValue,
      features,
      operators,
      mode: $('factorMode').value === 'genetic' ? 'genetic' : 'random',
      runMode,
      wfTrainBars,
      wfTestBars,
      wfStepBars,
      wfWarmupBars,
      paramSearch,
      candidates,
      maxLen,
      seed,
      minTrades,
      trainRatio,
      validRatio,
      lookback: 60,
      threshold: 0.5,
      maxDDPct: 0.5,
    };
  }

  function scoreOptions(config, warmup = 0, params = null) {
    const override = params && typeof params === 'object' ? params : {};
    const minTrades = Number.isFinite(Number(override.minTrades))
      ? Number(override.minTrades) : config.minTrades;
    const lookback = Number.isFinite(Number(override.lookback))
      ? Number(override.lookback) : (config.lookback ?? 60);
    const threshold = Number.isFinite(Number(override.threshold))
      ? Number(override.threshold) : (config.threshold ?? 0.5);
    return {
      symbol: config.symbol,
      micro: !!config.micro,
      capital: config.capital,
      periodMin: config.periodMin,
      fee: config.fee,
      slippage: config.slippage,
      minTrades,
      trainRatio: config.trainRatio,
      validRatio: config.validRatio ?? 0.2,
      lookback,
      threshold,
      maxDDPct: config.maxDDPct ?? 0.5,
      pf: !!config.pf,
      splitStartIndex: splitStartForConfig(config),
      warmup,
    };
  }

  function pineConfigForCandidate(candidate, config, pointValue = 1) {
    const params = candidate?.params && typeof candidate.params === 'object'
      ? candidate.params : defaultParamsFromConfig(config);
    return {
      name: candidate?.name,
      capital: config.capital,
      fee: config.fee,
      slippage: config.slippage,
      pointValue,
      warmup: experimentWarmupForConfig(config),
      lookback: Number.isFinite(Number(params.lookback)) ? Number(params.lookback) : (config.lookback ?? 60),
      threshold: Number.isFinite(Number(params.threshold)) ? Number(params.threshold) : (config.threshold ?? 0.5),
      startBar: splitStartForConfig(config) - 1,
      stopType: config.stopType,
      stopValue: config.stopValue,
    };
  }

  async function fetchBarsFor(config, { onProgress, profile: activeProfile = null } = {}) {
    const profile = activeProfile || state.profiles.find(item => item.id === config.profileId);
    if (!profile) throw new Error(tr('factor.error.profileNotFoundImport'));
    const spanMs = Math.max(60_000, config.periodMin * 60_000);
    const result = await fetchStrategyRange(profile, {
      startTs: config.startTs,
      endTs: config.endTs,
      spanMs,
      timeframe: periodTimeframe(config.periodMin),
      maxBars: BT_MAX_BARS,
      onProgress: progress => {
        if (onProgress) onProgress(progress);
      },
    });
    result.maxBars = BT_MAX_BARS;
    if (!result.bars.length) throw new Error(tr('factor.error.noBarsInRange'));
    return result;
  }

  function frozenEntry(id) {
    return state.frozen.get(id) || null;
  }

  function frozenTestFor(candidate) {
    const entry = frozenEntry(candidate.id);
    return entry?.analysis?.metrics?.test || entry?.snapshot?.metrics?.test || candidate.metrics?.test || null;
  }

  function candidatePassed(item) {
    return !!item.passed && item.validPassed !== false;
  }

  function duplicateMap() {
    const run = state.run;
    return validCorrelationDuplicateMap(run?.analyses, {
      dataSnapshot: run?.rangeInfo || run?.historyRecord?.dataSnapshot || null,
      config: run?.config || null,
    });
  }

  function sortedResults() {
    const run = state.run;
    let list = (run?.results || []).slice();
    if (state.filter === 'pass') list = list.filter(item => candidatePassed(item));
    if (state.filter === 'unique') {
      const duplicates = duplicateMap();
      list = list.filter(item => !duplicates[item.id]);
    }
    const num = (item, getter) => {
      const value = Number(getter(item));
      return Number.isFinite(value) ? value : 0;
    };
    const key = state.sort;
    list.sort((a, b) => {
      let diff = 0;
      if (key === 'screen') diff = num(b, x => x.screenScore ?? x.score) - num(a, x => x.screenScore ?? x.score);
      else if (key === 'net') diff = num(b, x => x.metrics?.train?.netPct) - num(a, x => x.metrics?.train?.netPct);
      else if (key === 'drawdown') diff = num(a, x => x.metrics?.train?.maxDDPct) - num(b, x => x.metrics?.train?.maxDDPct);
      else if (key === 'trades') diff = num(b, x => x.metrics?.train?.trades) - num(a, x => x.metrics?.train?.trades);
      else if (key === 'valid') diff = num(b, x => x.metrics?.valid?.netPct) - num(a, x => x.metrics?.valid?.netPct);
      else diff = num(b, x => x.score) - num(a, x => x.score);
      if (diff) return diff;
      if (candidatePassed(b) !== candidatePassed(a)) return candidatePassed(b) ? 1 : -1;
      return num(b, x => x.score) - num(a, x => x.score);
    });
    return list;
  }

  function renderWalkForward() {
    const run = state.run;
    const box = $('factorResults');
    const summary = $('factorSummary');
    const wf = run?.walkForward;
    const rawWindows = Array.isArray(wf?.windows) ? wf.windows : [];
    const windows = rawWindows.filter(win => win && typeof win === 'object' && !Array.isArray(win));
    if (!wf || !windows.length) {
      box.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.wf.empty'))}</p>`;
      summary.textContent = tr('factor.results.initialSummary');
      $('factorDetail').hidden = true;
      return;
    }
    const s = wf.summary || {};
    const invalidWindows = rawWindows.length - windows.length;
    const truncated = !!(s.windowDataTruncated || wf.truncated || wf.windowDataTruncated);
    const requestedWindows = Number(s.requestedWindows ?? wf.requestedWindows ?? windows.length);
    const retained = wf.retainedSummary && typeof wf.retainedSummary === 'object' ? wf.retainedSummary : null;
    const truncatedNote = truncated
      ? tr('factor.wf.truncatedNote', { saved: windows.length, requested: requestedWindows })
      : '';
    const invalidNote = invalidWindows > 0 ? tr('factor.wf.invalidNote', { n: invalidWindows }) : '';
    const fullLabel = truncated ? tr('factor.wf.fullSummary') : tr('factor.wf.label');
    summary.textContent = tr('factor.wf.summary', {
      label: fullLabel, qualified: s.qualifiedWindows ?? s.completedWindows ?? 0,
      windows: s.windows ?? windows.length, skipped: Number(s.skippedWindows || 0),
      empty: Number(s.emptyWindows || 0), net: signed(s.netPct, 2, '%'), trades: Number(s.trades || 0),
      evaluated: run.stats?.evaluated ? tr('factor.wf.evaluatedSuffix', { n: run.stats.evaluated }) : '',
      truncated: truncatedNote, invalid: invalidNote,
    });
    const retainedHtml = truncated && retained ? `<div class="factor-metrics" style="margin-bottom:12px">
      ${metricCell(tr('factor.wf.retained.windows'), String(Number(retained.windows || 0)))}
      ${metricCell(tr('factor.wf.retained.qualified'), `${Number(retained.qualifiedWindows || 0)}/${Number(retained.windows || 0)}`)}
      ${metricCell(tr('factor.wf.retained.skipped'), String(Number(retained.skippedWindows || 0)))}
      ${metricCell(tr('factor.wf.retained.empty'), String(Number(retained.emptyWindows || 0)))}
      ${metricCell(tr('factor.wf.retained.trades'), String(Number(retained.trades || 0)))}
      ${metricCell(tr('factor.wf.retained.net'), `$${Number(retained.net || 0).toFixed(2)}`, true)}
    </div>
    <p class="factor-status">${tr('factor.wf.retainedNote', { total: Number(s.windows ?? requestedWindows), saved: windows.length, first: windows.length + 1, last: requestedWindows })}</p>` : '';
    const rows = windows.map((win, index) => {
      const m = win.metrics && typeof win.metrics === 'object' ? win.metrics : {};
      const statusText = win.status === 'no_candidate'
        ? tr('factor.wf.status.noCandidate')
        : (win.status === 'error'
          ? tr('factor.wf.status.error', { error: String(win.error || tr('factor.common.unknownError')) })
          : (win.metrics ? ((Number(win.metrics.trades) || 0) === 0 ? tr('factor.wf.status.testedEmpty') : tr('factor.wf.status.frozenTested')) : String(win.error || tr('factor.wf.status.noCandidateShort'))));
      return `<tr>
        <td class="num muted">#${index + 1}</td>
        <td>${escapeHtml(fmtTs(Number(win.trainFromTs) || 0).slice(0, 16))} – ${escapeHtml(fmtTs(Number(win.testToTs) || 0).slice(0, 10))}</td>
        <td class="expr">${escapeHtml(String(win.frozen?.expr ?? '—'))}</td>
        <td class="num ${metricClass(m.netPct)}">${m.trades != null ? signed(m.netPct, 2, '%') : '—'}</td>
        <td class="num">${m.maxDDPct != null ? `${(Number(m.maxDDPct) * 100).toFixed(1)}%` : '—'}</td>
        <td class="num">${m.trades != null ? Number(m.trades) : '—'}</td>
        <td>${escapeHtml(statusText)}</td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="factor-metrics" style="margin-bottom:12px">
      ${metricCell(tr('factor.wf.metric.netPct'), signed(s.netPct, 2, '%'), true)}
      ${metricCell(tr('factor.wf.metric.finalEquity'), `$${Number(s.finalEquity || 0).toFixed(2)}`)}
      ${metricCell(tr('factor.common.maxDrawdown'), `${(Number(s.maxDDPct || 0) * 100).toFixed(1)}%`)}
      ${metricCell(tr('factor.wf.metric.trades'), String(Number(s.trades || 0)))}
      ${metricCell(tr('factor.wf.metric.qualifiedWindows'), `${Number(s.qualifiedWindows ?? s.completedWindows ?? 0)}/${Number(s.windows ?? windows.length)}`)}
      ${metricCell(tr('factor.wf.metric.skippedWindows'), tr('factor.wf.metric.skippedDetail', { skipped: Number(s.skippedWindows || 0), noCandidate: Number(s.noCandidateWindows || 0), failed: Number(s.errorWindows || 0) }))}
      ${metricCell(tr('factor.wf.metric.emptyWindows'), String(Number(s.emptyWindows || 0)))}
      ${metricCell(tr('factor.wf.metric.profitableWindows'), `${Number(s.positiveWindows || 0)}/${Number(s.completedWindows || 0)}`)}
      ${metricCell(tr('factor.wf.metric.windowMean'), signed(s.avgWindowNetPct, 2, '%'), true)}
      ${metricCell(tr('factor.wf.metric.worstWindow'), signed(s.minWindowNetPct, 2, '%'), true)}
      ${metricCell(tr('factor.common.fees'), `$${Number(s.fees || 0).toFixed(2)}`)}
    </div>
    ${retainedHtml}
    <canvas id="factorWfCurve" class="factor-curve" aria-label="${escapeHtml(tr('factor.wf.curveAria'))}"></canvas>
    <div class="factor-table-wrap" style="margin-top:12px"><table class="factor-table"><thead><tr>
      <th>${tr('factor.wf.col.window')}</th><th>${tr('factor.wf.col.range')}</th><th>${tr('factor.wf.col.frozenExpr')}</th><th style="text-align:right">${tr('factor.wf.col.testNet')}</th><th style="text-align:right">${tr('factor.common.maxDrawdown')}</th><th style="text-align:right">${tr('factor.wf.col.trades')}</th><th>${tr('factor.wf.col.status')}</th>
    </tr></thead><tbody>${rows}</tbody></table></div>
    <p class="factor-status">${tr('factor.wf.note', {
      warmup: Number(wf.stats?.config?.warmupStart || 0), train: Number(wf.stats?.config?.trainBars || 0),
      test: Number(wf.stats?.config?.testBars || 0), step: Number(wf.stats?.config?.stepBars || 0),
      truncated: truncatedNote ? tr('factor.wf.detailTruncated', { saved: windows.length, requested: requestedWindows }) : '',
    })}</p>`;
    $('factorDetail').hidden = true;
    if (s.curve?.length) {
      requestAnimationFrame(() => {
        try { drawCurve($('factorWfCurve'), s.curve); } catch {}
      });
    }
  }

  function renderResults() {
    const run = state.run;
    const box = $('factorResults');
    const summary = $('factorSummary');
    if (run?.walkForward) {
      renderWalkForward();
      return;
    }
    if (!run || !run.results?.length) {
      box.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.results.empty'))}</p>`;
      summary.textContent = tr('factor.results.initialSummary');
      $('factorDetail').hidden = true;
      return;
    }
    const passed = run.results.filter(candidatePassed).length;
    const list = sortedResults();
    const duplicates = duplicateMap();
    const redundantCount = Object.keys(duplicates).length;
    const rangeText = run.rangeInfo ? tr('factor.results.rangeBars', { n: Number(run.rangeInfo.bars || 0).toLocaleString() }) : '';
    const configText = run.config?.periodMin
      ? tr('factor.results.configSuffix', { symbol: run.config.symbol, period: run.config.periodMin === 1440 ? '1D' : `${run.config.periodMin}m` }) : '';
    summary.textContent = tr('factor.results.summary', {
      found: run.results.length, passed,
      redundant: redundantCount ? tr('factor.results.redundantSuffix', { n: redundantCount }) : '',
      evaluated: run.stats?.evaluated ? tr('factor.results.evaluatedSuffix', { n: run.stats.evaluated }) : '',
      config: configText, range: rangeText,
    });
    if (!list.length) {
      box.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.results.emptyFiltered'))}</p>`;
      return;
    }
    const rows = list.map((item, index) => {
      const train = item.metrics?.train || {};
      const valid = item.metrics?.valid || {};
      const test = frozenTestFor(item);
      const selected = item.id === state.selectedId;
      const compared = state.compareIds.includes(item.id);
      const reasons = [...(item.reasons || []), ...(item.validReasons || [])].join('；');
      const ok = candidatePassed(item);
      const duplicateOf = duplicates[item.id] || null;
      const status = duplicateOf ? tr('factor.results.status.duplicate', { id: duplicateOf }) : (!item.passed ? tr('factor.results.status.trainFailed') : (!item.validPassed ? tr('factor.results.status.validFailed') : (test ? tr('factor.results.status.frozen') : tr('factor.results.status.pending'))));
      return `<tr data-factor-id="${escapeHtml(item.id)}" class="${selected ? 'on' : ''}" title="${escapeHtml(reasons)}">
        <td class="num muted">#${index + 1}</td>
        <td class="compare-cell"><input type="checkbox" data-compare="${escapeHtml(item.id)}"${compared ? ' checked' : ''} aria-label="${escapeHtml(tr('factor.compare.addAria'))}"></td>
        <td class="expr">${escapeHtml(item.expr || item.expression || '')}</td>
        <td class="num ${metricClass(item.score)}">${signed(item.score)}</td>
        <td class="num ${metricClass(train.netPct)}">${signed(train.netPct, 2, '%')}</td>
        <td class="num">${(Number(train.maxDDPct || 0) * 100).toFixed(1)}%</td>
        <td class="num">${Number(train.trades || 0)}</td>
        <td class="num ${metricClass(valid.netPct)}">${signed(valid.netPct, 2, '%')}</td>
        <td class="num ${metricClass(test?.netPct)}">${test ? signed(test.netPct, 2, '%') : tr('factor.results.status.unfrozen')}</td>
        <td><span class="status-chip${ok ? ' pass' : ''}">${escapeHtml(status)}</span></td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="factor-table-wrap"><table class="factor-table"><thead><tr>
      <th>${tr('factor.results.col.rank')}</th><th>${tr('factor.results.col.compare')}</th><th>${tr('factor.results.col.expr')}</th><th style="text-align:right">${tr('factor.results.col.trainScore')}</th><th style="text-align:right">${tr('factor.results.col.trainNet')}</th><th style="text-align:right">${tr('factor.results.col.trainDD')}</th><th style="text-align:right">${tr('factor.results.col.trainTrades')}</th><th style="text-align:right">${tr('factor.results.col.validNet')}</th><th style="text-align:right">${tr('factor.results.col.test')}</th><th>${tr('factor.results.col.status')}</th>
    </tr></thead><tbody>${rows}</tbody></table></div>`;
    box.querySelectorAll('tr[data-factor-id]').forEach(row => {
      row.addEventListener('click', event => {
        if (event.target?.closest?.('[data-compare]')) return;
        void selectCandidate(row.dataset.factorId);
      });
    });
    box.querySelectorAll('[data-compare]').forEach(input => {
      input.addEventListener('change', event => {
        event.stopPropagation();
        toggleCompare(input.dataset.compare, input.checked);
      });
    });
  }

  function toggleCompare(id, checked) {
    if (!state.run?.results?.some(item => item.id === id)) return;
    if (checked) {
      if (!state.compareIds.includes(id)) {
        if (state.compareIds.length >= 2) {
          setStatus(tr('factor.compare.maxTwo'), 'error');
          renderResults();
          return;
        }
        state.compareIds.push(id);
      }
    } else {
      state.compareIds = state.compareIds.filter(item => item !== id);
    }
    renderResults();
    void renderCompare();
  }

  async function renderCompare() {
    const card = $('factorCompareCard');
    const body = $('factorCompareBody');
    if (!card || !body) return;
    if (state.compareIds.length !== 2 || !state.run) {
      card.hidden = true;
      body.innerHTML = '';
      return;
    }
    const [a, b] = state.compareIds.map(id => state.run.results.find(item => item.id === id)).filter(Boolean);
    if (!a || !b) { card.hidden = true; return; }
    card.hidden = false;
    $('factorCompareSub').textContent = tr('factor.compare.sub');
    body.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.compare.loading'))}</p>`;
    try {
      const [da, db] = [await detailFor(a), await detailFor(b)];
      if (state.compareIds.length !== 2) return;
      const block = (label, item, detail) => {
        const full = detail?.metrics?.full || item.metrics?.full || {};
        const train = detail?.metrics?.train || item.metrics?.train || {};
        const valid = detail?.metrics?.valid || item.metrics?.valid || {};
        const test = detail?.metrics?.test || frozenTestFor(item);
        return `<div class="factor-detail-block">
          <h3>${escapeHtml(label)} · ${escapeHtml(candidatePassed(item) ? tr('factor.compare.passed') : tr('factor.compare.notPassed'))}</h3>
          <p class="factor-detail-expr">${escapeHtml(item.expr || item.expression || '')}</p>
          <div class="factor-metrics" style="margin-top:10px">
            ${metricCell(tr('factor.compare.metric.fullNet'), signed(full.netPct, 2, '%'), true)}
            ${metricCell(tr('factor.metric.trainNet'), signed(train.netPct, 2, '%'), true)}
            ${metricCell(tr('factor.metric.validNet'), signed(valid.netPct, 2, '%'), true)}
            ${metricCell(tr('factor.metric.test'), test ? signed(test.netPct, 2, '%') : tr('factor.results.status.unfrozen'), true)}
            ${metricCell(tr('factor.metric.validSharpe'), Number(valid.sharpe || 0).toFixed(2))}
            ${metricCell(tr('factor.metric.validPF'), Number(valid.profitFactor || 0).toFixed(2))}
            ${metricCell(tr('factor.metric.trainValidTrades'), `${Number(train.trades || 0)} / ${Number(valid.trades || 0)}`)}
            ${metricCell(tr('factor.common.fees'), `$${Number(full.fees || 0).toFixed(2)}`)}
          </div>
        </div>`;
      };
      body.innerHTML = `<div class="factor-detail-grid">${block('A', a, da)}${block('B', b, db)}</div>
        <canvas id="factorCompareCurve" class="factor-curve" style="margin-top:12px" aria-label="${escapeHtml(tr('factor.compare.curveAria'))}"></canvas>`;
      requestAnimationFrame(() => {
        try {
          drawCurve($('factorCompareCurve'), [
            { curve: da?.curve || [], color: '#8adeff', label: 'A' },
            { curve: db?.curve || [], color: '#f0b90b', label: 'B' },
          ]);
        } catch {}
      });
    } catch (error) {
      body.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.compare.failed', { error: error?.message || error }))}</p>`;
    }
  }

  function detailOptions(config, warmup, { evaluateTest = false, params = null } = {}) {
    return { ...scoreOptions(config, warmup, params), evaluateTest };
  }

  function buildPreview(analysis, bars) {
    if (Array.isArray(analysis?.preview)) return analysis.preview;
    const rows = [];
    if (analysis?.values && analysis?.signals && Array.isArray(bars) && bars.length) {
      const signalLength = Math.min(analysis.signals.length, bars.length, analysis.values.length);
      const metricEnd = Number.isFinite(Number(analysis.metrics?.endIndex)) ? Number(analysis.metrics.endIndex) + 1 : signalLength;
      const end = Math.min(signalLength, metricEnd);
      for (let i = Math.max(0, end - 20); i < end; i++) {
        rows.push({
          time: bars[i].timestamp,
          value: Number(analysis.values[i]) || 0,
          signal: analysis.signals[i] || 0,
          pos: analysis.positions?.[i] || 0,
        });
      }
    }
    return rows;
  }

  function snapshotFromAnalysis(analysis, run) {
    return {
      at: Date.now(),
      metrics: analysis.metrics,
      curve: downsampleCurve(analysis.curve || [], 160),
      trades: (analysis.trades || []).slice(-50),
      openPosition: analysis.openPosition || null,
      preview: buildPreview(analysis, run?.bars),
      splitTimes: analysis.splitTimes || null,
      versions: factorVersions(),
      execution: experimentExecutionMeta(run?.config || {}),
    };
  }

  function analysisFromSnapshot(snapshot) {
    return {
      ok: true,
      metrics: snapshot.metrics,
      curve: snapshot.curve || [],
      trades: snapshot.trades || [],
      openPosition: snapshot.openPosition || null,
      preview: snapshot.preview || [],
      splitTimes: snapshot.splitTimes || null,
      saved: true,
      frozenAt: snapshot.at,
    };
  }

  async function ensureRunBars(run) {
    if (run.bars) return run.bars;
    const saved = run.rangeInfo || run.historyRecord?.dataSnapshot || null;
    const resolved = resolveSnapshotRange(saved, run.config);
    if (resolved?.legacy) run.legacyRange = resolved;
    const config = resolved
      ? { ...run.config, startTs: resolved.startTs, endTs: resolved.endTs }
      : run.config;
    setStatus(tr('factor.status.loadingRunBars'));
    const fetched = await fetchBarsFor(config);
    if (fetched.truncated) {
      throw new Error(tr('factor.error.detailCapacity', { max: BT_MAX_BARS.toLocaleString() }));
    }
    run.bars = fetched.bars;
    const current = buildDataSnapshot({ profile: run.profile, config: run.config, fetched, barCount: fetched.bars.length });
    if (saved?.fingerprint && !sameDataSnapshot(saved, current)) {
      run.dataMismatch = { saved, current };
    }
    return run.bars;
  }

  async function getFeatureMatrix(run, features) {
    const featureKey = [...features].sort().join(',');
    let matrix = state.featureCache.get(featureKey);
    if (matrix) {
      state.featureCache.delete(featureKey);
      state.featureCache.set(featureKey, matrix);
      return matrix;
    }
    matrix = computeFeatureMatrix(run.bars, features);
    cacheSet(state.featureCache, featureKey, matrix, 4);
    return matrix;
  }

  function assertExperimentVersionReady(run) {
    const guard = evaluateHistoryGuard(run, factorVersions());
    if (!guard.ok) throw new Error(guard.message);
  }

  async function detailFor(candidate) {
    const run = state.run;
    if (!run) return null;
    const frozen = state.frozen.get(candidate.id);
    if (frozen?.analysis) return frozen.analysis;
    if (frozen?.snapshot) return analysisFromSnapshot(frozen.snapshot);
    const cacheKey = candidate.id;
    if (state.detailCache.has(cacheKey)) return state.detailCache.get(cacheKey);
    const check = validateTokens(candidate.tokens);
    if (!check.ok) throw new Error(check.error);
    if (run.longRange) {
      await ensureLongRangeReady(run);
      const response = await requestLongWorker(run, {
        type: 'detail',
        tokens: candidate.tokens,
        options: detailOptions(run.config, check.warmup, { evaluateTest: false, params: candidate.params }),
      });
      const detail = { ...response.result, warmup: check.warmup };
      if (!detail.metrics) throw new Error(tr('factor.error.longDetailInvalid'));
      cacheSet(state.detailCache, cacheKey, detail, 8);
      return detail;
    }
    await ensureRunBars(run);
    assertExperimentVersionReady(run);
    const matrix = await getFeatureMatrix(run, candidate.features);
    const values = executeTokens(candidate.tokens, matrix.series, matrix.length);
    const analysis = analyzeFactor(run.bars, values, {
      ...detailOptions(run.config, check.warmup, { evaluateTest: false, params: candidate.params }),
      includeDetails: true,
    });
    const visibleEnd = analysis.ok ? analysis.metrics.endIndex : values.length - 1;
    const detail = analysis.ok ? { ...analysis, values: values.slice(0, visibleEnd + 1), warmup: check.warmup } : analysis;
    cacheSet(state.detailCache, cacheKey, detail, 8);
    return detail;
  }

  function metricCell(label, value, arrow = false) {
    const cls = arrow ? metricClass(value) : '';
    return `<div class="factor-metric"><span>${escapeHtml(label)}</span><b class="${cls}">${escapeHtml(String(value ?? ''))}</b></div>`;
  }

  function pfResultLabel(result) {
    const status = result?.exam?.status;
    if (status === 'passed') return tr('factor.pf.status.passed');
    if (status === 'failed') return tr('factor.pf.status.failed', { reason: result.exam?.reason || tr('factor.pf.status.failedFallback') });
    if (status === 'active') return tr('factor.pf.status.active');
    return tr('factor.pf.status.unknown');
  }

  function pfResultHtml(result) {
    if (!result) return '';
    const exam = result.exam || {};
    const sum = result.sum || {};
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.pf.title')}</h3>
      <div class="factor-metrics">
        ${metricCell(tr('factor.pf.metric.examStatus'), pfResultLabel(result))}
        ${metricCell(tr('factor.pf.metric.profit'), exam.profit != null ? `$${Number(exam.profit).toFixed(2)}` : '—', true)}
        ${metricCell(tr('factor.pf.metric.target'), exam.target != null ? `$${Number(exam.target).toFixed(2)}` : '—')}
        ${metricCell(tr('factor.pf.metric.floor'), exam.floor != null ? `$${Number(exam.floor).toFixed(2)}` : '—')}
        ${metricCell(tr('factor.pf.metric.rejected'), String(Number(exam.rejected || 0)))}
        ${metricCell(tr('factor.pf.metric.tradingDays'), String(Number(exam.tradingDays || 0)))}
        ${metricCell(tr('factor.pf.metric.exactTrades'), tr('factor.pf.metric.exactTradesValue', { closed: Number(result.closed || 0), open: Number(result.open || 0) }))}
        ${metricCell(tr('factor.pf.metric.exactNet'), sum.net != null ? signed(sum.net) : '—', true)}
        ${metricCell(tr('factor.pf.metric.exactMaxDD'), sum.maxDD != null ? `$${Number(sum.maxDD).toFixed(2)}` : '—')}
        ${metricCell(tr('factor.pf.metric.consistencyTarget'), exam.target != null ? `$${Number(exam.target).toFixed(2)}` : '—')}
        ${metricCell(tr('factor.pf.metric.maxDailyProfit'), exam.maxDailyProfit != null ? `$${Number(exam.maxDailyProfit).toFixed(2)}` : '—')}
      </div>
      <p class="factor-status">${tr('factor.pf.note', {
        account: escapeHtml(result.contractSymbol || ''), capital: Number(sum.initialCapital || PF_START_EQUITY).toFixed(0),
        stop: escapeHtml(runStopText()),
        from: escapeHtml(fmtTs(exam.execution?.from ?? result.range?.from ?? 0).slice(0, 16)),
        to: escapeHtml(fmtTs(exam.execution?.to ?? result.range?.to ?? 0).slice(0, 16)),
        end: escapeHtml(exam.reason || exam.execution?.endReason || '—'),
      })}</p>
    </div>`;
  }

  function recheckHtml(rechecks) {
    if (!rechecks || typeof rechecks !== 'object') return '';
    const entries = [['1m', rechecks['1m']], ['tick', rechecks.tick]].filter(([, value]) => value && typeof value === 'object');
    if (!entries.length) return '';
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.recheck.title')}</h3>
      ${entries.map(([mode, item]) => {
    const quick = item.quick || {};
    const exact = item.exact || {};
    const diff = item.diff || {};
    const statusText = item.status === 'matched' ? tr('factor.recheck.status.matched') : tr('factor.recheck.status.diff');
    const range = item.exact?.range || item.range || {};
    return `<div style="margin-top:8px">
        <div class="factor-metrics">
          ${metricCell(tr('factor.recheck.metric.status', { mode: mode === 'tick' ? 'Tick' : '1m' }), statusText)}
          ${metricCell(tr('factor.recheck.metric.quickNet'), quick.net != null ? `$${Number(quick.net).toFixed(2)}` : '—', true)}
          ${metricCell(tr('factor.recheck.metric.exactNet'), exact.net != null ? `$${Number(exact.net).toFixed(2)}` : '—', true)}
          ${metricCell(tr('factor.recheck.metric.netDiff'), diff.net != null ? signed(diff.net) : '—', true)}
          ${metricCell(tr('factor.recheck.metric.trades'), `${Number(quick.trades ?? 0)} / ${Number(exact.trades ?? 0)}`)}
          ${metricCell(tr('factor.recheck.metric.exactMaxDD'), exact.maxDD != null ? `$${Number(exact.maxDD).toFixed(2)}` : '—')}
          ${metricCell(tr('factor.recheck.metric.fingerprint'), String(item.dataFingerprint || '—'))}
        </div>
        <p class="factor-status">${tr('factor.recheck.note', {
          from: fmtTs(range.from || 0).slice(0, 16), to: fmtTs(range.to || 0).slice(0, 16),
          bars: Number(range.total ?? 0).toLocaleString(), mode: mode === 'tick' ? tr('factor.recheck.mode.tick') : tr('factor.recheck.mode.1m'),
        })}</p>
      </div>`;
  }).join('')}
    </div>`;
  }

  function runStopText() {
    const config = state.run?.config || {};
    if (config.stopType === 'atr') return `ATR × ${config.stopValue}`;
    if (config.stopType === 'points') return tr('factor.stop.points', { value: config.stopValue });
    return tr('factor.stop.none');
  }

  function fmtNum(value, digits = 4) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(digits) : '—';
  }

  function analysisWarningsHtml(warnings) {
    if (!Array.isArray(warnings) || !warnings.length) return '';
    return `<p class="factor-status">${warnings.slice(0, 8).map(item => escapeHtml(String(item))).join('；')}</p>`;
  }

  function tickSymbolForRun(run) {
    const config = run?.config || {};
    try {
      return pineDataSymbol(pfContractLabel(config.symbol, config.micro));
    } catch {
      return '';
    }
  }

  function applyFactorTickButtonState(run = state.run) {
    const button = $('factorRecheckTick');
    if (!button) return;
    const symbol = tickSymbolForRun(run);
    if (!symbol) {
      button.disabled = true;
      button.title = tr('factor.tick.unknownSymbol');
      return;
    }
    const available = state.tickAvailability.get(symbol);
    if (available === true) {
      button.disabled = false;
      button.title = tr('factor.tick.useRecheck');
    } else if (available === false) {
      button.disabled = true;
      button.title = tr('factor.tick.importHint');
    } else {
      button.disabled = true;
      button.title = tr('factor.tick.checking');
    }
  }

  async function ensureFactorTickAvailability(run = state.run) {
    const symbol = tickSymbolForRun(run);
    if (!symbol) { applyFactorTickButtonState(run); return; }
    if (state.tickAvailability.has(symbol)) {
      applyFactorTickButtonState(run);
      return;
    }
    applyFactorTickButtonState(run);
    let available = false;
    try {
      const ticks = await kvGet(`ticks:${symbol}`);
      available = Array.isArray(ticks) && ticks.length > 0;
    } catch {
      available = false;
    }
    state.tickAvailability.set(symbol, available);
    if (state.run === run) applyFactorTickButtonState(run);
  }

  function freshnessFor(entry, candidate, frozen, snap) {
    if (!entry) return null;
    return evaluateAnalysisFreshness(entry, {
      tokens: candidate?.tokens,
      params: candidate?.params || defaultParamsFromConfig(state.run?.config || {}),
      config: state.run?.config || null,
      dataSnapshot: snap,
      frozen,
    });
  }

  function freshnessHtml(freshness) {
    if (!freshness) return '';
    if (freshness.fresh) return '';
    return `<p class="factor-status error">${escapeHtml(describeAnalysisFreshness(freshness))}</p>`;
  }

  function icAnalysisHtml(entry, freshness) {
    if (!entry) return '';
    const sum = entry.summary || {};
    const ranges = sum.ranges || {};
    const rows = [];
    for (const range of ['train', 'valid', 'test']) {
      const horizons = ranges[range];
      if (!horizons) continue;
      for (const key of Object.keys(horizons).sort((a, b) => Number(a) - Number(b))) {
        const item = horizons[key] || {};
        const label = range === 'train' ? tr('factor.split.train') : (range === 'valid' ? tr('factor.split.valid') : tr('factor.split.test'));
        rows.push(`<tr>
          <td>${label}</td>
          <td class="num">${Number(item.horizon || key)}</td>
          <td class="num">${Number(item.samples || 0)}</td>
          <td class="num ${metricClass(item.pearson?.value)}">${fmtNum(item.pearson?.value, 4)}</td>
          <td class="num ${metricClass(item.rankIc?.value)}">${fmtNum(item.rankIc?.value, 4)}</td>
          <td class="num">${fmtNum(item.icir, 2)}</td>
          <td class="num">${item.positiveRatio == null ? '—' : `${(Number(item.positiveRatio) * 100).toFixed(1)}%`}</td>
          <td class="num">${fmtNum(item.pearson?.tStat, 2)}</td>
          <td class="num">${fmtNum(item.pearson?.qValue, 4)}</td>
          <td>${escapeHtml(item.reason || ((item.pearson?.value == null && item.rankIc?.value == null) ? tr('factor.ic.insufficientSamples') : 'ok'))}</td>
        </tr>`);
      }
    }
    const mt = sum.multipleTesting || {};
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.ic.title')}</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell(tr('factor.ic.metric.status'), entry.status || '—')}
        ${metricCell(tr('factor.ic.metric.usedRanges'), (entry.usedRanges || []).join(' / ') || '—')}
        ${metricCell(tr('factor.ic.metric.multipleTesting'), `${mt.method || 'BH-FDR'} α=${Number(mt.alpha ?? 0.05)}`)}
        ${metricCell(tr('factor.ic.metric.tests'), String(Number(mt.tests || 0)))}
        ${metricCell(tr('factor.ic.metric.version'), String(entry.version || '—'))}
        ${metricCell(tr('factor.ic.metric.visibleEnd'), String(Number(sum.visibleEndIndex ?? entry.visibleEndIndex ?? 0)))}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>${tr('factor.ic.col.range')}</th><th style="text-align:right">Horizon</th><th style="text-align:right">${tr('factor.ic.col.samples')}</th><th style="text-align:right">Pearson IC</th><th style="text-align:right">Rank IC</th><th style="text-align:right">ICIR</th><th style="text-align:right">${tr('factor.ic.col.positiveRatio')}</th><th style="text-align:right">t (NW)</th><th style="text-align:right">q(FDR)</th><th>${tr('factor.ic.col.status')}</th>
      </tr></thead><tbody>${rows.join('') || `<tr><td colspan="10" class="muted">${escapeHtml(tr('factor.ic.noResults'))}</td></tr>`}</tbody></table></div>
      <p class="factor-status">${tr('factor.ic.note')}</p>
      ${analysisWarningsHtml(entry.warnings)}
    </div>`;
  }

  function crossSymbolAnalysisHtml(entry, freshness) {
    if (!entry) return '';
    const sum = entry.summary || {};
    const stability = sum.stability || {};
    const symbols = Array.isArray(sum.symbols) ? sum.symbols : [];
    const rows = symbols.map(item => {
      const m = item.metrics || {};
      const actual = item.actualRange || {};
      const status = item.status === 'ok'
        ? (item.passed ? tr('factor.cross.status.passed') : tr('factor.cross.status.notPassed'))
        : (item.status === 'partial' ? tr('factor.cross.status.partial')
          : (item.status === 'skipped' ? tr('factor.cross.status.skipped') : (item.status === 'insufficient_data' ? tr('factor.cross.status.insufficient') : tr('factor.cross.status.failed'))));
      return `<tr>
        <td>${escapeHtml(item.symbol || '—')}${item.isPrimary ? ` ${escapeHtml(tr('factor.cross.primary'))}` : ''}</td>
        <td>${escapeHtml(status)}</td>
        <td class="num ${metricClass(m.netPct)}">${m.netPct == null ? '—' : signed(m.netPct, 2, '%')}</td>
        <td class="num">${Number(m.trades ?? 0)}</td>
        <td class="num">${m.maxDDPct == null ? '—' : `${(Number(m.maxDDPct) * 100).toFixed(1)}%`}</td>
        <td class="num">${fmtNum(m.profitFactor, 2)}</td>
        <td class="num">${fmtNum(m.avgTrade, 2)}</td>
        <td>${escapeHtml(actual.startTs ? tr('factor.cross.actualRange', { from: fmtTs(actual.startTs).slice(0, 16), to: fmtTs(actual.endTs).slice(0, 16), bars: Number(actual.bars || 0) }) : '—')}</td>
        <td>${escapeHtml(String(item.reason || (item.warnings || []).join('；') || ''))}</td>
      </tr>`;
    }).join('');
    const blocked = entry.status === 'blocked';
    const score = stability.stabilityScore;
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.cross.title')}</h3>
      ${freshnessHtml(freshness)}
      ${blocked ? `<p class="factor-status error">${escapeHtml(tr('factor.cross.blocked'))}</p>` : ''}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell(tr('factor.cross.metric.stabilityScore'), score == null ? '—' : tr('factor.cross.metric.scoreValue', { score, label: stability.stabilityLabel || '—' }))}
        ${metricCell(tr('factor.cross.metric.positiveSymbols'), `${Number(stability.positiveSymbols ?? 0)} / ${Number(stability.evaluated ?? 0)}`)}
        ${metricCell(tr('factor.cross.metric.passedSymbols'), `${Number(stability.passed ?? 0)} / ${Number(stability.evaluated ?? 0)}`)}
        ${metricCell(tr('factor.cross.metric.partial'), String(Number(stability.partialSymbols ?? 0)))}
        ${metricCell(tr('factor.cross.metric.meanNetPct'), stability.meanNetPct == null ? '—' : signed(stability.meanNetPct, 2, '%'), true)}
        ${metricCell(tr('factor.cross.metric.worstSymbol'), stability.worstNetPct == null ? '—' : signed(stability.worstNetPct, 2, '%'), true)}
        ${metricCell(tr('factor.cross.metric.missing'), (sum.missing || []).join(' / ') || tr('factor.common.none'))}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>${tr('factor.cross.col.symbol')}</th><th>${tr('factor.cross.col.status')}</th><th style="text-align:right">${tr('factor.cross.col.netPct')}</th><th style="text-align:right">${tr('factor.cross.col.trades')}</th><th style="text-align:right">${tr('factor.cross.col.drawdown')}</th><th style="text-align:right">${tr('factor.cross.col.pf')}</th><th style="text-align:right">${tr('factor.cross.col.avgTrade')}</th><th>${tr('factor.cross.col.actualRange')}</th><th>${tr('factor.cross.col.reason')}</th>
      </tr></thead><tbody>${rows || `<tr><td colspan="9" class="muted">${escapeHtml(tr('factor.cross.noSymbols'))}</td></tr>`}</tbody></table></div>
      <p class="factor-status">${tr('factor.cross.note')}</p>
      ${analysisWarningsHtml(entry.warnings)}
    </div>`;
  }

  function correlationAnalysisHtml(entry, freshness) {
    if (!entry) return '';
    const sum = entry.summary || {};
    const groups = Array.isArray(sum.groups) ? sum.groups : [];
    const rows = groups.map(group => `<tr>
      <td>${escapeHtml(group.id || '—')}</td>
      <td class="num">${Number(group.size || group.members?.length || 0)}</td>
      <td class="expr">${escapeHtml(group.representativeId || '—')}</td>
      <td class="expr">${escapeHtml((group.members || []).join(', '))}</td>
    </tr>`).join('');
    const duplicates = Object.keys(sum.duplicateOf || {});
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.corr.title')}</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell(tr('factor.corr.metric.pool'), `${Number(sum.candidateIds?.length ?? 0)} / ${Number(sum.candidatePoolRequested ?? sum.candidateIds?.length ?? 0)}`)}
        ${metricCell(tr('factor.corr.metric.unique'), String(Number(sum.uniqueCandidates ?? 0)))}
        ${metricCell(tr('factor.corr.metric.redundant'), String(Number(sum.redundantCandidates ?? duplicates.length)))}
        ${metricCell(tr('factor.corr.metric.algorithm'), String(sum.algorithm || 'complete-link'))}
        ${metricCell(tr('factor.corr.metric.thresholds'), `${Number(sum.thresholds?.factor ?? 0)} / ${Number(sum.thresholds?.signal ?? 0)} / ${Number(sum.thresholds?.returns ?? 0)}`)}
        ${metricCell(tr('factor.corr.metric.samples'), `${Number(sum.samples ?? 0)}${sum.sampled ? tr('factor.corr.metric.sampledSuffix', { step: Number(sum.sampleStep || 1) }) : ''}`)}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>${tr('factor.corr.col.group')}</th><th style="text-align:right">${tr('factor.corr.col.members')}</th><th>${tr('factor.corr.col.representative')}</th><th>${tr('factor.corr.col.candidates')}</th>
      </tr></thead><tbody>${rows || `<tr><td colspan="4" class="muted">${escapeHtml(tr('factor.corr.noGroups'))}</td></tr>`}</tbody></table></div>
      <p class="factor-status">${tr('factor.corr.note')}</p>
      ${analysisWarningsHtml(entry.warnings)}
    </div>`;
  }

  function robustnessAnalysisHtml(entry, freshness) {
    if (!entry) return '';
    const sum = entry.summary || {};
    const base = sum.base || {};
    const baseMetrics = base.metrics || {};
    const boot = sum.bootstrap || {};
    const bootSum = boot.summary || {};
    const netDist = bootSum.net || {};
    const cost = sum.costSensitivity || {};
    const costRows = Array.isArray(cost.rows) ? cost.rows.map(row => `<tr>
      <td class="num">${Number(row.feeMultiplier)}×</td>
      <td class="num">${Number(row.slippageMultiplier)}×</td>
      <td class="num">$${fmtNum(row.fee, 2)}</td>
      <td class="num">${fmtNum(row.slippage, 2)}</td>
      <td class="num ${metricClass(row.net)}">${row.net == null ? '—' : `$${signed(row.net)}`}</td>
      <td class="num">${Number(row.trades ?? 0)}</td>
      <td class="num">${fmtNum(row.profitFactor, 2)}</td>
      <td class="num">${row.maxDDPct == null ? '—' : `${(Number(row.maxDDPct) * 100).toFixed(1)}%`}</td>
    </tr>`).join('') : '';
    const pert = sum.parameterPerturbation || {};
    const pertSum = pert.summary || {};
    const pertRows = Array.isArray(pert.rows) ? pert.rows.map(row => `<tr>
      <td>${escapeHtml((row.changed || [tr('factor.robust.baseline')]).join(', '))}</td>
      <td class="num">${Number(row.lookback)}</td>
      <td class="num">${Number(row.threshold)}</td>
      <td class="num">${Number(row.minTrades)}</td>
      <td class="num ${metricClass(row.net)}">${row.net == null ? '—' : `$${signed(row.net)}`}</td>
      <td class="num">${Number(row.trades ?? 0)}</td>
      <td class="num">${fmtNum(row.profitFactor, 2)}</td>
      <td class="num">${row.maxDDPct == null ? '—' : `${(Number(row.maxDDPct) * 100).toFixed(1)}%`}</td>
    </tr>`).join('') : '';
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.robust.title')}</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell(tr('factor.robust.metric.baseNet'), baseMetrics.net == null ? '—' : `$${signed(baseMetrics.net)}`, true)}
        ${metricCell(tr('factor.robust.metric.closedTrades'), String(Number(base.trades ?? baseMetrics.trades ?? 0)))}
        ${metricCell(tr('factor.robust.metric.bootstrapMode'), `${String(boot.mode || '—')} · ${Number(boot.completed ?? 0)}/${Number(boot.iterations ?? 0)}`)}
        ${metricCell(tr('factor.robust.metric.netMeanMedian'), netDist.mean == null ? '—' : `$${Number(netDist.mean).toFixed(2)} / $${Number(netDist.median).toFixed(2)}`, true)}
        ${metricCell(tr('factor.robust.metric.netP05P95'), netDist.p05 == null ? '—' : `$${Number(netDist.p05).toFixed(2)} ~ $${Number(netDist.p95).toFixed(2)}`)}
        ${metricCell(tr('factor.robust.metric.probNonPositive'), boot.summary?.probabilityNetNonPositive == null ? '—' : `${(Number(boot.summary.probabilityNetNonPositive) * 100).toFixed(1)}%`)}
        ${metricCell(tr('factor.robust.metric.maxDDMedianP95'), bootSum.maxDrawdown?.median == null ? '—' : `$${Number(bootSum.maxDrawdown.median).toFixed(2)} / $${Number(bootSum.maxDrawdown.p95).toFixed(2)}`)}
        ${metricCell(tr('factor.robust.metric.plateau'), pertSum.plateau == null ? '—' : (pertSum.plateau ? tr('factor.robust.metric.plateauPass') : tr('factor.robust.metric.plateauFail')))}
      </div>
      ${boot.status === 'insufficient_data' ? `<p class="factor-status error">${escapeHtml((boot.warnings || []).join('；') || tr('factor.robust.insufficient'))}</p>` : ''}
      <h3 style="margin-top:10px">${tr('factor.robust.costTitle')}</h3>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>${tr('factor.robust.col.feeMultiplier')}</th><th>${tr('factor.robust.col.slippageMultiplier')}</th><th style="text-align:right">${tr('factor.common.fees')}</th><th style="text-align:right">${tr('factor.robust.col.slippage')}</th><th style="text-align:right">${tr('factor.robust.col.net')}</th><th style="text-align:right">${tr('factor.robust.col.trades')}</th><th style="text-align:right">${tr('factor.robust.col.pf')}</th><th style="text-align:right">${tr('factor.robust.col.drawdown')}</th>
      </tr></thead><tbody>${costRows || `<tr><td colspan="8" class="muted">${escapeHtml(tr('factor.robust.noCost'))}</td></tr>`}</tbody></table></div>
      <h3 style="margin-top:10px">${tr('factor.robust.perturbTitle')}</h3>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>${tr('factor.robust.col.changed')}</th><th style="text-align:right">Lookback</th><th style="text-align:right">Threshold</th><th style="text-align:right">MinTrades</th><th style="text-align:right">${tr('factor.robust.col.net')}</th><th style="text-align:right">${tr('factor.robust.col.trades')}</th><th style="text-align:right">${tr('factor.robust.col.pf')}</th><th style="text-align:right">${tr('factor.robust.col.drawdown')}</th>
      </tr></thead><tbody>${pertRows || `<tr><td colspan="8" class="muted">${escapeHtml(tr('factor.robust.noPerturb'))}</td></tr>`}</tbody></table></div>
      <p class="factor-status">${tr('factor.robust.note')}</p>
      ${analysisWarningsHtml(entry.warnings)}
    </div>`;
  }

  function renderDetailBody(candidate, analysis) {
    const run = state.run;
    const full = analysis?.metrics?.full || candidate.metrics?.full || {};
    const train = analysis?.metrics?.train || candidate.metrics?.train || {};
    const valid = analysis?.metrics?.valid || candidate.metrics?.valid || {};
    const test = analysis?.metrics?.test || frozenTestFor(candidate);
    const wf = analysis?.metrics?.walkForward || candidate.metrics?.walkForward || {};
    const openPos = analysis?.openPosition || full.openPositionAtEnd || null;
    const frozen = !!frozenEntry(candidate.id) || !!test;
    const pfResult = run?.pfRechecks?.[candidate.id] || candidate.pfRecheck || frozenEntry(candidate.id)?.snapshot?.pfRecheck || null;
    const recheckResult = run?.rechecks?.[candidate.id] || candidate.rechecks || null;
    const snap = run?.rangeInfo || run?.historyRecord?.dataSnapshot || null;
    const savedAnalyses = run?.analyses || {};
    const icEntry = savedAnalyses.ic?.[candidate.id] || null;
    const crossEntry = savedAnalyses.crossSymbol?.[candidate.id] || null;
    const correlationEntry = savedAnalyses.correlation && savedAnalyses.correlation.type === 'correlation'
      ? savedAnalyses.correlation : null;
    const robustnessEntry = savedAnalyses.robustness?.[candidate.id] || null;
    const icFresh = freshnessFor(icEntry, candidate, frozen, snap);
    const crossFresh = freshnessFor(crossEntry, candidate, frozen, snap);
    const robustnessFresh = freshnessFor(robustnessEntry, candidate, frozen, snap);
    const correlationFresh = correlationEntry
      ? evaluateAnalysisFreshness(correlationEntry, { dataSnapshot: snap, config: run?.config || null })
      : null;
    const body = $('factorDetailBody');
    $('factorDetail').hidden = false;
    const validOk = candidate.validPassed !== false;
    $('factorDetailSub').textContent = !candidate.passed
      ? tr('factor.detail.sub.trainFailed', { reasons: (candidate.reasons || []).join('；') || tr('factor.detail.sub.trainFailedFallback') })
      : (!validOk
        ? tr('factor.detail.sub.validFailed', { reasons: (candidate.validReasons || []).join('；') || tr('factor.detail.sub.validFailedFallback') })
        : (frozen ? tr('factor.detail.sub.frozen') : tr('factor.detail.sub.readyToFreeze')));
    const tokens = (candidate.tokens || []).map(token => `<span class="factor-token">${escapeHtml(token)}</span>`).join('');
    const paramText = paramLabel(candidate.params || defaultParamsFromConfig(run?.config || {}));
    const trades = (analysis?.trades || []).slice(-30).reverse();
    const tradeHtml = trades.length ? `<div class="factor-trades">${trades.map(trade => `<div class="factor-trade-row">
      <span>${trade.side === 'long' ? tr('trade.side.long') : tr('trade.side.short')}</span>
      <span>${escapeHtml(fmtTs(trade.entryTime).slice(0, 16))}</span>
      <span>${escapeHtml(fmtTs(trade.exitTime).slice(0, 16))}</span>
      <b class="${metricClass(trade.pnl)}">${signed(trade.pnl)}</b>
    </div>`).join('')}</div>` : `<p class="factor-empty">${escapeHtml(tr('factor.detail.noTrades'))}</p>`;
    const previewRows = buildPreview(analysis, run?.bars);
    const previewHtml = previewRows.length ? `<div class="factor-trades" style="margin-top:8px">${previewRows.slice().reverse().map(row => `<div class="factor-trade-row">
      <span>${escapeHtml(fmtTs(row.time).slice(5, 16))}</span>
      <span>${escapeHtml(tr('factor.detail.previewValue', { value: Number(row.value || 0).toFixed(4) }))}</span>
      <span>${escapeHtml(tr('factor.detail.previewSignal', { signal: row.signal > 0 ? tr('trade.side.long') : row.signal < 0 ? tr('trade.side.short') : tr('factor.detail.flat') }))}</span>
      <b class="${metricClass(row.pos)}">${row.pos > 0 ? tr('factor.detail.holdLong') : row.pos < 0 ? tr('factor.detail.holdShort') : tr('factor.detail.flat')}</b>
    </div>`).join('')}</div>` : `<p class="factor-empty">${escapeHtml(tr('factor.detail.noPreview'))}</p>`;
    const split = analysis?.metrics?.split || candidate.metrics?.split || null;
    const splitTimes = analysis?.splitTimes || null;
    let splitText = '';
    if (split && run?.bars?.length) {
      const ts = idx => (idx >= 0 && idx < run.bars.length ? fmtTs(run.bars[idx].timestamp).slice(0, 16) : '—');
      splitText = tr('factor.detail.splitText', {
        trainStart: escapeHtml(ts(split.trainStart)), trainEnd: escapeHtml(ts(split.trainEnd)),
        validStart: escapeHtml(ts(split.validStart)), validEnd: escapeHtml(ts(split.validEnd)),
        test: test ? tr('factor.detail.splitTest', { start: escapeHtml(ts(split.testStart)), end: escapeHtml(ts(split.testEnd)) }) : '',
      });
    } else if (splitTimes) {
      const ts = value => (value != null && Number.isFinite(Number(value)) ? fmtTs(Number(value)).slice(0, 16) : '—');
      splitText = tr('factor.detail.splitText', {
        trainStart: escapeHtml(ts(splitTimes.trainStartTs)), trainEnd: escapeHtml(ts(splitTimes.trainEndTs)),
        validStart: escapeHtml(ts(splitTimes.validStartTs)), validEnd: escapeHtml(ts(splitTimes.validEndTs)),
        test: test ? tr('factor.detail.splitTest', { start: escapeHtml(ts(splitTimes.testStartTs)), end: escapeHtml(ts(splitTimes.testEndTs)) }) : '',
      });
    }
    const rangeText = snap
      ? tr('factor.detail.rangeSnapshot', {
          from: escapeHtml(fmtTs(snap.actualStartTs || 0)), to: escapeHtml(fmtTs(snap.actualEndTs || 0)),
          bars: Number(snap.bars || 0).toLocaleString(),
          long: snap.longRange ? tr('factor.detail.longRangeSuffix') : '',
          fingerprint: escapeHtml(String(snap.fingerprint || '—')), engine: escapeHtml(run?.versions?.engine || '—'),
        })
      : tr('factor.detail.rangeConfig', { from: escapeHtml(fmtTs(run?.config?.startTs || 0)), to: escapeHtml(fmtTs(run?.config?.endTs || 0)) });
    const mismatch = run?.dataMismatch;
    const mismatchHtml = mismatch
      ? `<p class="factor-status error">${tr('factor.detail.mismatch', { saved: escapeHtml(String(mismatch.saved?.fingerprint || '—')), current: escapeHtml(String(mismatch.current?.fingerprint || '—')) })}</p>`
      : '';
    const versionMismatch = run?.versionMismatch;
    const versionHtml = versionMismatch
      ? `<p class="factor-status error">${tr('factor.detail.versionMismatch', { saved: escapeHtml(String(versionMismatch.saved?.engine || '—')), current: escapeHtml(String(versionMismatch.current?.engine || '—')) })}</p>`
      : '';
    const legacyHtml = run?.legacyRecord
      ? `<p class="factor-status error">${escapeHtml(tr('factor.detail.legacyRecord'))}</p>`
      : '';
    const legacyRangeHtml = run?.legacyRange
      ? `<p class="factor-status">${tr('factor.detail.legacyRange', { source: escapeHtml(run.legacyRange.source) })}</p>`
      : '';
    const savedHtml = analysis?.saved ? `<p class="factor-status">${escapeHtml(tr('factor.detail.savedSnapshot'))}</p>` : '';
    const openHtml = openPos
      ? tr('factor.detail.openPosition', { side: openPos.side === 'long' ? tr('trade.side.long') : tr('trade.side.short'), entry: Number(openPos.entryPrice).toFixed(2), unrealized: signed(openPos.unrealized) })
      : tr('factor.detail.flatAtEnd');
    const afterFreezeMetrics = test ? `
          ${metricCell(tr('factor.metric.testNet'), signed(test.netPct, 2, '%'), true)}
          ${metricCell(tr('factor.metric.testMaxDD'), `${(Number(test.maxDDPct || 0) * 100).toFixed(1)}%`)}
          ${metricCell(tr('factor.metric.testTrades'), String(Number(test.trades || 0)))}
          ${metricCell(tr('factor.metric.testSharpe'), Number(test.sharpe || 0).toFixed(2))}` : '';
    body.innerHTML = `<div class="factor-detail-grid">
      <div class="factor-detail-block">
        <h3>${tr('factor.detail.formula')}</h3>
        <p class="factor-detail-expr">${escapeHtml(candidate.expr || candidate.expression || '')}</p>
        <div class="factor-tokens">${tokens}</div>
        <p class="factor-status">${escapeHtml(tr('factor.detail.execParams', { params: paramText }))}</p>
        <div class="factor-actions">
          ${frozen ? '' : `<button type="button" class="factor-btn primary small" id="factorFreeze">${escapeHtml(tr('factor.action.freeze'))}</button>`}
          ${run?.config?.pf ? `<button type="button" class="factor-btn primary small" id="factorPfRecheck">${escapeHtml(tr('factor.action.pfRecheck'))}</button>` : ''}
          <button type="button" class="factor-btn small" id="factorRecheck1m">${tr('factor.action.recheck1m')}</button>
          <button type="button" class="factor-btn small" id="factorRecheckTick" disabled title="${escapeHtml(tr('factor.tick.checking'))}">${tr('factor.action.recheckTick')}</button>
          <button type="button" class="factor-btn small" id="factorIcBtn">IC / Rank IC</button>
          <button type="button" class="factor-btn small" id="factorCrossBtn">${tr('factor.action.cross')}</button>
          <button type="button" class="factor-btn small" id="factorCorrelationBtn">${tr('factor.action.correlation')}</button>
          <button type="button" class="factor-btn small" id="factorRobustnessBtn">${tr('factor.action.robustness')}</button>
          <button type="button" class="factor-btn small" id="factorAnalysisCancel" hidden>${tr('factor.action.cancelAnalysis')}</button>
          <button type="button" class="factor-btn small" id="factorToPine">${tr('factor.action.toPine')}</button>
          <button type="button" class="factor-btn small" id="factorCopyExpr">${tr('factor.action.copyExpr')}</button>
          <button type="button" class="factor-btn small" id="factorSaveLib">${tr('factor.action.saveLib')}</button>
        </div>
        <p class="factor-status" id="factorDetailStatus"></p>
        <p class="factor-status" id="factorAnalysisStatus" role="status"></p>
        ${savedHtml}
        ${mismatchHtml}
        ${versionHtml}
        ${legacyHtml}
        ${legacyRangeHtml}
      </div>
      <div class="factor-detail-block">
        <h3>${tr('factor.detail.scoreOverview')}</h3>
        <div class="factor-metrics">
          ${metricCell(tr('factor.metric.trainNet'), signed(train.netPct, 2, '%'), true)}
          ${metricCell(tr('factor.metric.validNet'), signed(valid.netPct, 2, '%'), true)}
          ${metricCell(tr('factor.metric.trainScore'), signed(candidate.score))}
          ${metricCell(tr('factor.metric.validScreenScore'), signed(candidate.screenScore ?? candidate.score))}
          ${metricCell(tr('factor.metric.validMaxDD'), `${(Number(valid.maxDDPct || 0) * 100).toFixed(1)}%`)}
          ${metricCell(tr('factor.metric.validSharpe'), Number(valid.sharpe || 0).toFixed(2))}
          ${metricCell(tr('factor.metric.validPF'), Number(valid.profitFactor || 0).toFixed(2))}
          ${metricCell(tr('factor.metric.trainValidTrades'), `${Number(train.trades || 0)} / ${Number(valid.trades || 0)}`)}
          ${metricCell(tr('factor.metric.validStability'), wf.foldCount ? tr('factor.metric.validStabilityValue', { positive: wf.positiveFolds || 0, count: wf.foldCount }) : '—')}
          ${metricCell(tr('factor.metric.validFoldMean'), signed(wf.avgNetPct ?? valid.netPct, 2, '%'), true)}
          ${metricCell(tr('factor.metric.realizedPnl'), signed(full.netRealized ?? full.net), true)}
          ${metricCell(tr('factor.metric.unrealizedPnl'), signed(full.netUnrealized ?? 0), true)}
          ${metricCell(tr('factor.metric.finalEquity'), `$${Number(full.finalEquity ?? 0).toFixed(2)}`)}
          ${metricCell(tr('factor.common.fees'), `$${Number(full.fees ?? 0).toFixed(2)}`)}
          ${afterFreezeMetrics}
        </div>
        <p class="factor-status">${rangeText}${splitText}${openHtml}</p>
        <p class="factor-status">${run?.config?.pf ? tr('factor.detail.pfApproxNote') : tr('factor.detail.fastScoreNote')}</p>
        <p class="factor-status">${test ? tr('factor.detail.testResult', { net: signed(test.netPct, 2, '%'), trades: Number(test.trades || 0) }) : tr('factor.detail.testPending')}</p>
      </div>
    </div>
    ${pfResultHtml(pfResult)}
    ${recheckHtml(recheckResult)}
    ${icAnalysisHtml(icEntry, icFresh)}
    ${crossSymbolAnalysisHtml(crossEntry, crossFresh)}
    ${correlationAnalysisHtml(correlationEntry, correlationFresh)}
    ${robustnessAnalysisHtml(robustnessEntry, robustnessFresh)}
    <div class="factor-detail-block" style="margin-top:12px">
      <h3>${tr('factor.detail.equityCurve')}</h3>
      <canvas id="factorCurve" class="factor-curve" aria-label="${escapeHtml(tr('factor.detail.curveAria'))}"></canvas>
      <h3 style="margin-top:12px">${tr('factor.detail.recentSignals')}</h3>
      ${previewHtml}
      <h3 style="margin-top:12px">${tr('factor.detail.recentTrades')}</h3>
      ${tradeHtml}
    </div>`;
    $('factorToPine')?.addEventListener('click', () => launchPine(candidate));
    $('factorCopyExpr')?.addEventListener('click', () => copyExpression(candidate));
    $('factorSaveLib')?.addEventListener('click', () => { void saveToPineLibrary(candidate); });
    $('factorFreeze')?.addEventListener('click', () => { void freezeCandidate(candidate); });
    $('factorPfRecheck')?.addEventListener('click', () => { void exactPfRecheck(candidate); });
    $('factorRecheck1m')?.addEventListener('click', () => { void exactRecheck(candidate, '1m'); });
    $('factorRecheckTick')?.addEventListener('click', () => { void exactRecheck(candidate, 'tick'); });
    applyFactorTickButtonState(run);
    void ensureFactorTickAvailability(run);
    $('factorIcBtn')?.addEventListener('click', () => { void runAnalysis(candidate, 'ic'); });
    $('factorCrossBtn')?.addEventListener('click', () => { void runAnalysis(candidate, 'crossSymbol'); });
    $('factorCorrelationBtn')?.addEventListener('click', () => { void runAnalysis(candidate, 'correlation'); });
    $('factorRobustnessBtn')?.addEventListener('click', () => { void runAnalysis(candidate, 'robustness'); });
    $('factorAnalysisCancel')?.addEventListener('click', cancelAnalysis);
    if (state.analysis) {
      const cancelBtn = $('factorAnalysisCancel');
      if (cancelBtn) cancelBtn.hidden = false;
    }
    if (analysis?.curve?.length) {
      requestAnimationFrame(() => {
        try { drawCurve($('factorCurve'), analysis.curve); } catch {}
      });
    }
  }

  async function freezeCandidate(candidate) {
    const run = state.run;
    if (!run || !candidate) return;
    const statusEl = () => $('factorDetailStatus');
    try {
      if (statusEl()) statusEl().textContent = tr('factor.freeze.running');
      const check = validateTokens(candidate.tokens);
      if (!check.ok) throw new Error(check.error);
      let analysis;
      if (run.longRange) {
        await ensureLongRangeReady(run);
        const response = await requestLongWorker(run, {
          type: 'detail',
          tokens: candidate.tokens,
          options: detailOptions(run.config, check.warmup, { evaluateTest: true, params: candidate.params }),
        });
        analysis = { ...response.result, warmup: check.warmup };
      } else {
        await ensureRunBars(run);
        assertExperimentVersionReady(run);
        const matrix = await getFeatureMatrix(run, candidate.features);
        const values = executeTokens(candidate.tokens, matrix.series, matrix.length);
        analysis = analyzeFactor(run.bars, values, {
          ...detailOptions(run.config, check.warmup, { evaluateTest: true, params: candidate.params }),
          includeDetails: true,
        });
      }
      if (!analysis?.ok) throw new Error(analysis?.error || tr('factor.freeze.failed'));
      const snapshot = snapshotFromAnalysis(analysis, run);
      state.frozen.set(candidate.id, { analysis, snapshot });
      state.detailCache.set(candidate.id, analysis);
      candidate.metrics = { ...(candidate.metrics || {}), test: snapshot.metrics.test };
      renderResults();
      renderDetailBody(candidate, analysis);
      const recordId = run.historyRecordId || run.historyRecord?.id;
      if (recordId) {
        try {
          state.history = await updateFactorExperiment(recordId, old => ({
            ...old,
            frozen: { ...(old.frozen || {}), [candidate.id]: snapshot },
            results: (old.results || []).map(item => (item.id === candidate.id
              ? { ...item, metrics: { ...(item.metrics || {}), test: snapshot.metrics.test } }
              : item)),
          }));
          if (!run.historyRecordId) run.historyRecord = state.history.find(item => item.id === recordId) || run.historyRecord;
          renderHistory();
        } catch (error) {
          if (statusEl()) statusEl().textContent = tr('factor.freeze.savedFailed', { error: error?.message || error });
          return;
        }
      }
      if (statusEl()) statusEl().textContent = tr('factor.freeze.done');
    } catch (error) {
      if (statusEl()) statusEl().textContent = tr('factor.freeze.failedWith', { error: error?.message || error });
    }
  }

  async function exactPfRecheck(candidate) {
    const run = state.run;
    if (!run || !candidate) return;
    const runToken = run.id;
    const isActive = () => state.run === run && state.run.id === runToken;
    const config = run.config || {};
    const statusEl = () => $('factorDetailStatus');
    try {
      if (config.stopType !== 'atr' && config.stopType !== 'points') {
        throw new Error(tr('factor.error.pfNeedsStop'));
      }
      if (statusEl()) statusEl().textContent = tr('factor.pf.running');
      let bars = null;
      let actualInputFingerprint = null;
      let actualMinuteSnapshot = null;
      const savedSnapshot = run.rangeInfo || run.historyRecord?.dataSnapshot || null;
      if (run.longRange) {
        await ensureLongRangeReady(run);
        if (!isActive()) return;
      } else {
        assertExperimentVersionReady(run);
      }
      const rawProfiles = await getProfiles();
      if (!isActive()) return;
      const fullProfile = rawProfiles.find(item => item.id === config.profileId) || null;
      const listedProfile = state.profiles.find(item => item.id === config.profileId) || null;
      const profile = listedProfile || fullProfile;
      const identityError = pfProfileIdentityError({ savedSnapshot, config, profile, fullProfile });
      if (identityError) throw new Error(identityError);
      const currentProfileSignature = profileSignature(fullProfile);
      const savedProfileSignature = savedSnapshot?.profileSignature || null;
      const profileSignatureChanged = !!(savedProfileSignature && currentProfileSignature && savedProfileSignature !== currentProfileSignature);
      const savedMinutePrecheck = pfMinuteVerificationError({
        savedSnapshot,
        config,
        actualMinuteSnapshot: savedSnapshot?.minuteSnapshot,
        longRange: !!run.longRange,
      });
      if (savedMinutePrecheck) throw new Error(savedMinutePrecheck);
      const check = validateTokens(candidate.tokens);
      if (!check.ok) throw new Error(check.error);
      if (!run.longRange) {
        const fresh = await fetchVerifiedRecheckBars({ profile: fullProfile, savedSnapshot, config });
        if (!isActive()) return;
        bars = fresh.bars;
        actualInputFingerprint = fresh.fingerprint;
      }
      let pointValue = 1;
      try { pointValue = pfContractFor(config.symbol, config.micro).pointValue; } catch {}
      const src = buildPineSource(candidate, pineConfigForCandidate(candidate, config, pointValue));
      const contractSymbol = pfContractLabel(config.symbol, config.micro);
      const allProfiles = rawProfiles.map(marketDataSnapshot);
      const profileSnapshot = marketDataSnapshot(fullProfile);
      const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(item => item.id !== profileSnapshot.id)];
      const { compileBacktest } = await import('./pine.js');
      const result = run.longRange
        ? await compileBacktest({
          src,
          longRange: { startTs: run.longRange.startTs, endTs: run.longRange.endTs },
          symbol: contractSymbol,
          spanMs: 60_000,
          timeframe: '1',
          profileId: profile.id,
          profileSnapshot,
          profilesSnapshot,
          capital: config.capital,
          pf: true,
          magnifier: false,
          tick: false,
        })
        : await compileBacktest({
          src,
          bars,
          symbol: contractSymbol,
          spanMs: Math.max(60_000, Number(config.periodMin) * 60_000),
          timeframe: periodTimeframe(config.periodMin),
          profileId: profile.id,
          profileSnapshot,
          profilesSnapshot,
          capital: config.capital,
          pf: true,
          magnifier: false,
          tick: false,
        });
      if (!isActive()) return;
      if (!result.ok) throw new Error(result.error || tr('factor.pf.failed'));
      let actualFingerprint = actualInputFingerprint;
      if (run.longRange) {
        const range = result.range || null;
        const contentFingerprint = result.dataFingerprint ?? range?.fingerprint ?? null;
        if (!contentFingerprint) {
          throw new Error(tr('factor.pf.noFingerprint'));
        }
        actualFingerprint = contentFingerprint;
        if (savedSnapshot?.fingerprint && !contentFingerprintMatches(savedSnapshot, actualFingerprint)) {
          throw new Error(tr('factor.pf.contentMismatch', { saved: savedSnapshot.fingerprint, actual: actualFingerprint }));
        }
        const info = run.rangeInfo || run.historyRecord?.dataSnapshot;
        const rangeMismatch = info && range && (
          (range.total != null && info.bars != null && Number(range.total) !== Number(info.bars)) ||
          (range.from != null && info.actualStartTs != null && Number(range.from) !== Number(info.actualStartTs)) ||
          (range.to != null && info.actualEndTs != null && Number(range.to) !== Number(info.actualEndTs))
        );
        if (rangeMismatch) {
          throw new Error(tr('factor.pf.rangeMismatch'));
        }
      }
      actualMinuteSnapshot = result.minuteVerification || null;
      const minuteError = pfMinuteVerificationError({
        savedSnapshot,
        config,
        actualMinuteSnapshot,
        longRange: !!run.longRange,
      });
      if (minuteError) throw new Error(minuteError);
      const pfSummary = summarizePfExact({
        bars: bars || [],
        strategy: result.strategy || null,
        exam: result.exam || null,
        src,
        symbol: config.symbol,
        contractSymbol,
        spanMs: run.longRange ? 60_000 : Math.max(60_000, Number(config.periodMin) * 60_000),
        precomputedSum: run.longRange ? result.sum : null,
        precomputedRange: run.longRange ? result.range : null,
      });
      const actualBars = run.longRange ? (result.range?.total ?? savedSnapshot?.bars ?? null) : (bars?.length ?? savedSnapshot?.bars ?? null);
      const actualFrom = run.longRange ? (result.range?.from ?? savedSnapshot?.actualStartTs ?? null) : (savedSnapshot?.actualStartTs ?? null);
      const actualTo = run.longRange ? (result.range?.to ?? savedSnapshot?.actualEndTs ?? null) : (savedSnapshot?.actualEndTs ?? null);
      const summary = {
        at: Date.now(),
        ...pfSummary,
        dataFingerprint: actualFingerprint ?? null,
        dataset: {
          fingerprint: actualFingerprint ?? null,
          bars: actualBars,
          from: actualFrom,
          to: actualTo,
          profileSignature: currentProfileSignature ?? savedSnapshot?.profileSignature ?? null,
          savedProfileSignature,
          profileSignatureChanged,
          minuteFingerprint: actualMinuteSnapshot?.fingerprint ?? savedSnapshot?.minuteSnapshot?.fingerprint ?? null,
          savedMinuteFingerprint: savedSnapshot?.minuteSnapshot?.fingerprint ?? null,
          profileId: profile.id,
          symbol: profile.symbol,
          periodMin: Number(config.periodMin) || null,
          longRange: !!run.longRange,
        },
        dataSnapshot: savedSnapshot ? {
          fingerprint: actualFingerprint ?? savedSnapshot.fingerprint ?? null,
          expectedFingerprint: savedSnapshot.fingerprint ?? null,
          bars: actualBars,
          actualStartTs: actualFrom,
          actualEndTs: actualTo,
          coverageEndTs: savedSnapshot.coverageEndTs ?? null,
          profileSignature: currentProfileSignature ?? savedSnapshot.profileSignature ?? null,
          savedProfileSignature,
          profileSignatureChanged,
          minuteSnapshot: savedSnapshot.minuteSnapshot ?? actualMinuteSnapshot ?? null,
          longRange: !!savedSnapshot.longRange,
        } : (actualFingerprint ? {
          fingerprint: actualFingerprint,
          bars: actualBars,
          actualStartTs: actualFrom,
          actualEndTs: actualTo,
          profileSignature: currentProfileSignature ?? null,
          profileSignatureChanged,
          minuteSnapshot: actualMinuteSnapshot,
          longRange: !!run.longRange,
        } : null),
        versions: factorVersions(),
        range: {
          ...pfSummary.range,
          requestedFrom: run.longRange?.startTs ?? config.startTs ?? null,
          requestedTo: run.longRange?.endTs ?? config.endTs ?? null,
        },
      };
      if (!isActive()) return;
      run.pfRechecks = { ...(run.pfRechecks || {}), [candidate.id]: summary };
      candidate.pfRecheck = summary;
      const recordId = run.historyRecordId || run.historyRecord?.id;
      if (recordId) {
        try {
          const updated = await updateFactorExperiment(recordId, old => ({
            ...old,
            pfRechecks: { ...(old.pfRechecks || {}), [candidate.id]: summary },
            frozen: old.frozen?.[candidate.id]
              ? { ...old.frozen, [candidate.id]: { ...old.frozen[candidate.id], pfRecheck: summary } }
              : old.frozen,
          }));
          if (!isActive()) return;
          state.history = updated;
          if (!run.historyRecordId) run.historyRecord = state.history.find(item => item.id === recordId) || run.historyRecord;
          renderHistory();
        } catch (error) {
          if (statusEl()) statusEl().textContent = tr('factor.recheck.savedFailed', { error: error?.message || error });
          return;
        }
      }
      if (!isActive()) return;
      const analysis = state.frozen.get(candidate.id)?.analysis || state.detailCache.get(candidate.id) || analysisFromSnapshot(state.frozen.get(candidate.id)?.snapshot || { metrics: candidate.metrics, curve: [], trades: [] });
      renderDetailBody(candidate, analysis);
      if (statusEl()) statusEl().textContent = tr('factor.pf.done');
    } catch (error) {
      if (statusEl()) statusEl().textContent = tr('factor.pf.failedWith', { error: error?.message || error });
    }
  }

  async function exactRecheck(candidate, mode) {
    const run = state.run;
    if (!run || !candidate) return;
    const runToken = run.id;
    const isActive = () => state.run === run && state.run.id === runToken;
    const config = run.config || {};
    const statusEl = () => $('factorDetailStatus');
    try {
      if (!['1m', 'tick'].includes(mode)) throw new Error(tr('factor.error.unsupportedRecheckMode'));
      const frozenNow = state.frozen.get(candidate.id);
      const frozenAnalysis = frozenNow?.analysis || (frozenNow?.snapshot ? analysisFromSnapshot(frozenNow.snapshot) : null);
      if (!frozenAnalysis?.metrics) throw new Error(tr('factor.error.freezeBeforeRecheck'));
      const modeLabel = mode === 'tick' ? tr('factor.recheck.mode.tick') : tr('factor.recheck.mode.1m');
      if (statusEl()) statusEl().textContent = tr('factor.recheck.running', { mode: modeLabel });
      let bars = null;
      let actualInputFingerprint = null;
      const savedSnapshot = run.rangeInfo || run.historyRecord?.dataSnapshot || null;
      if (run.longRange) {
        await ensureLongRangeReady(run);
        if (!isActive()) return;
      } else {
        assertExperimentVersionReady(run);
      }
      const rawProfiles = await getProfiles();
      if (!isActive()) return;
      const fullProfile = rawProfiles.find(item => item.id === config.profileId) || null;
      const listedProfile = state.profiles.find(item => item.id === config.profileId) || null;
      const profile = listedProfile || fullProfile;
      const identityError = pfProfileIdentityError({ savedSnapshot, config, profile, fullProfile });
      if (identityError) throw new Error(identityError);
      const currentProfileSignature = profileSignature(fullProfile);
      const savedProfileSignature = savedSnapshot?.profileSignature || null;
      const profileSignatureChanged = !!(savedProfileSignature && currentProfileSignature && savedProfileSignature !== currentProfileSignature);
      const check = validateTokens(candidate.tokens);
      if (!check.ok) throw new Error(check.error);
      if (!run.longRange) {
        const fresh = await fetchVerifiedRecheckBars({ profile: fullProfile, savedSnapshot, config });
        if (!isActive()) return;
        bars = fresh.bars;
        actualInputFingerprint = fresh.fingerprint;
      }
      let pointValue = 1;
      try { pointValue = pfContractFor(config.symbol, config.micro).pointValue; } catch {}
      const src = buildPineSource(candidate, pineConfigForCandidate(candidate, config, pointValue));
      const contractSymbol = pfContractLabel(config.symbol, config.micro);
      const allProfiles = rawProfiles.map(marketDataSnapshot);
      const profileSnapshot = marketDataSnapshot(fullProfile);
      const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(item => item.id !== profileSnapshot.id)];
      let tickSnapshot = null;
      if (mode === 'tick') {
        const tickSymbol = pineDataSymbol(contractSymbol);
        const currentTicks = await kvGet(`ticks:${tickSymbol}`) || [];
        tickSnapshot = tickDataSnapshot(currentTicks);
        if (!tickSnapshot.length) {
          throw new Error(tr('factor.error.tickNotImported', { symbol: tickSymbol }));
        }
      }
      const { compileBacktest } = await import('./pine.js');
      const spanMs = run.longRange ? 60_000 : Math.max(60_000, Number(config.periodMin) * 60_000);
      const magnifier = mode === '1m' && !run.longRange;
      const result = run.longRange
        ? await compileBacktest({
          src,
          longRange: { startTs: run.longRange.startTs, endTs: run.longRange.endTs },
          symbol: contractSymbol,
          spanMs: 60_000,
          timeframe: '1',
          profileId: profile.id,
          profileSnapshot,
          profilesSnapshot,
          tickSnapshot,
          capital: config.capital,
          pf: false,
          magnifier: false,
          tick: mode === 'tick',
        })
        : await compileBacktest({
          src,
          bars,
          symbol: contractSymbol,
          spanMs,
          timeframe: periodTimeframe(config.periodMin),
          profileId: profile.id,
          profileSnapshot,
          profilesSnapshot,
          tickSnapshot,
          capital: config.capital,
          pf: false,
          magnifier,
          tick: mode === 'tick',
        });
      if (!isActive()) return;
      if (!result.ok) throw new Error(result.error || tr('factor.recheck.failed'));
      let actualFingerprint = actualInputFingerprint;
      if (run.longRange) {
        const range = result.range || null;
        const contentFingerprint = result.dataFingerprint ?? range?.fingerprint ?? null;
        if (!contentFingerprint) {
          throw new Error(tr('factor.recheck.noFingerprint'));
        }
        actualFingerprint = contentFingerprint;
        if (savedSnapshot?.fingerprint && !contentFingerprintMatches(savedSnapshot, actualFingerprint)) {
          throw new Error(tr('factor.recheck.contentMismatch', { saved: savedSnapshot.fingerprint, actual: actualFingerprint }));
        }
        const info = run.rangeInfo || run.historyRecord?.dataSnapshot;
        const rangeMismatch = info && range && (
          (range.total != null && info.bars != null && Number(range.total) !== Number(info.bars)) ||
          (range.from != null && info.actualStartTs != null && Number(range.from) !== Number(info.actualStartTs)) ||
          (range.to != null && info.actualEndTs != null && Number(range.to) !== Number(info.actualEndTs))
        );
        if (rangeMismatch) throw new Error(tr('factor.recheck.rangeMismatch'));
      }
      const summary = summarizeStrategyRecheck({
        mode,
        bars: bars || [],
        strategy: result.strategy || null,
        src,
        symbol: config.symbol,
        contractSymbol,
        spanMs,
        capital: config.capital,
        precomputedSum: run.longRange ? result.sum : null,
        precomputedRange: run.longRange ? result.range : null,
        fingerprint: actualFingerprint,
      });
      const fm = frozenAnalysis.metrics.full || {};
      const quick = {
        net: fm.netRealized ?? fm.net,
        trades: fm.trades,
        open: fm.openPositionAtEnd || frozenAnalysis.openPosition ? 1 : 0,
        maxDD: fm.maxDD,
        maxDDPct: fm.maxDDPct,
      };
      const diff = diffRecheckSummary(quick, summary);
      const combined = {
        ...diff,
        mode,
        at: Date.now(),
        dataFingerprint: actualFingerprint ?? null,
        versions: factorVersions(),
        range: summary.range,
        dataSnapshot: savedSnapshot ? {
          fingerprint: actualFingerprint ?? savedSnapshot.fingerprint ?? null,
          expectedFingerprint: savedSnapshot.fingerprint ?? null,
          bars: summary.range?.total ?? savedSnapshot.bars ?? null,
          profileSignature: currentProfileSignature ?? savedSnapshot.profileSignature ?? null,
          savedProfileSignature,
          profileSignatureChanged,
          longRange: !!run.longRange,
        } : null,
      };
      if (!isActive()) return;
      const existing = run.rechecks?.[candidate.id] || {};
      run.rechecks = { ...(run.rechecks || {}), [candidate.id]: { ...existing, [mode]: combined } };
      candidate.rechecks = { ...(candidate.rechecks || {}), [mode]: combined };
      const recordId = run.historyRecordId || run.historyRecord?.id;
      if (recordId) {
        try {
          const updated = await updateFactorExperiment(recordId, old => ({
            ...old,
            rechecks: {
              ...(old.rechecks || {}),
              [candidate.id]: { ...(old.rechecks?.[candidate.id] || {}), [mode]: combined },
            },
          }));
          if (!isActive()) return;
          state.history = updated;
          if (!run.historyRecordId) run.historyRecord = state.history.find(item => item.id === recordId) || run.historyRecord;
          renderHistory();
        } catch (error) {
          if (statusEl()) statusEl().textContent = tr('factor.recheck.savedFailed', { error: error?.message || error });
          return;
        }
      }
      if (!isActive()) return;
      const analysis = state.frozen.get(candidate.id)?.analysis ||
        state.detailCache.get(candidate.id) || frozenAnalysis;
      renderDetailBody(candidate, analysis);
      if (statusEl()) statusEl().textContent = tr('factor.recheck.done', { mode: modeLabel });
    } catch (error) {
      if (statusEl()) statusEl().textContent = tr('factor.recheck.failedWith', { error: error?.message || error });
    }
  }

  async function selectCandidate(id) {
    const run = state.run;
    const candidate = run?.results?.find(item => item.id === id);
    if (!candidate) return;
    state.selectedId = id;
    renderResults();
    $('factorDetail').hidden = false;
    $('factorDetailSub').textContent = tr('factor.detail.calculating');
    $('factorDetailBody').innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.detail.calculatingBody'))}</p>`;
    try {
      const analysis = await detailFor(candidate);
      if (state.selectedId !== id) return;
      if (!analysis?.ok) {
        renderDetailBody(candidate, null);
        $('factorDetailStatus').textContent = analysis?.error || tr('factor.detail.cannotCalculate');
        return;
      }
      renderDetailBody(candidate, analysis);
    } catch (error) {
      if (state.selectedId !== id) return;
      renderDetailBody(candidate, null);
      const detailStatus = $('factorDetailStatus');
      if (detailStatus) detailStatus.textContent = tr('factor.detail.failed', { error: error?.message || error });
    }
  }

  function setAnalysisStatus(text = '', kind = '') {
    const el = $('factorAnalysisStatus');
    if (!el) return;
    el.textContent = text;
    el.className = `factor-status${kind ? ` ${kind}` : ''}`;
  }

  function splitTimesForCandidate(run, candidate, analysis) {
    const preserved = analysis?.splitTimes || frozenEntry(candidate.id)?.snapshot?.splitTimes || null;
    if (preserved && Number.isFinite(Number(preserved.testStartTs)) && Number.isFinite(Number(preserved.testEndTs))) {
      return preserved;
    }
    const split = analysis?.metrics?.split || frozenEntry(candidate.id)?.snapshot?.metrics?.split || null;
    if (!split) return null;
    if (Array.isArray(run?.bars) && run.bars.length) {
      const at = index => run.bars[index]?.timestamp ?? null;
      return {
        trainStartTs: at(split.trainStart), trainEndTs: at(split.trainEnd),
        validStartTs: at(split.validStart), validEndTs: at(split.validEnd),
        testStartTs: at(split.testStart), testEndTs: at(split.testEnd),
      };
    }
    if (run?.bars?.columns?.timestamp) {
      const at = index => run.bars.columns.timestamp[index] ?? null;
      return {
        trainStartTs: at(split.trainStart), trainEndTs: at(split.trainEnd),
        validStartTs: at(split.validStart), validEndTs: at(split.validEnd),
        testStartTs: at(split.testStart), testEndTs: at(split.testEnd),
      };
    }
    return null;
  }

  function correlationVisibleEndFor(run, check) {
    const config = run.config || {};
    const params = state.selectedId
      ? (run.results?.find(item => item.id === state.selectedId)?.params || defaultParamsFromConfig(config))
      : defaultParamsFromConfig(config);
    const barCount = Array.isArray(run.bars)
      ? run.bars.length
      : (run.bars?.length ?? Number(run.rangeInfo?.bars ?? run.historyRecord?.dataSnapshot?.bars ?? 0));
    if (!(barCount > 0)) throw new Error(tr('factor.error.correlationBarCount'));
    const splits = computeAnalysisSplits({
      length: barCount,
      options: {
        splitStartIndex: splitStartForConfig(config),
        warmup: check.warmup ?? experimentWarmupForConfig(config),
        lookback: params.lookback ?? config.lookback ?? 60,
        threshold: params.threshold ?? config.threshold ?? 0.5,
        trainRatio: config.trainRatio,
        validRatio: config.validRatio,
      },
    });
    const visible = resolveVisibleRange({ splits, frozen: false, barCount });
    if (!visible) throw new Error(tr('factor.error.correlationVisibleRange'));
    return visible.visibleEndIndex;
  }

  async function runAnalysis(candidate, type) {
    const run = state.run;
    if (!run || !candidate) return;
    if (state.analysis) {
      setAnalysisStatus(tr('factor.analysis.busy'), 'error');
      return;
    }
    const labels = { ic: 'IC / Rank IC', crossSymbol: tr('factor.action.cross'), correlation: tr('factor.action.correlation'), robustness: tr('factor.action.robustness') };
    const label = labels[type] || tr('factor.analysis.defaultLabel');
    const runToken = run.id;
    const isActive = () => state.run === run && state.run.id === runToken;
    try {
      const check = validateTokens(candidate.tokens, { features: run.config?.features?.length ? run.config.features : undefined });
      if (!check.ok) throw new Error(check.error);
      const frozen = !!frozenEntry(candidate.id) || !!frozenTestFor(candidate) || candidate.metrics?.test != null;
      if (type === 'crossSymbol' && !frozen) {
        throw new Error(tr('factor.error.freezeBeforeCross'));
      }
      setAnalysisStatus(tr('factor.analysis.preparing', { label }));
      if (run.longRange) {
        await ensureLongRangeReady(run);
      } else {
        await ensureRunBars(run);
      }
      if (!isActive()) return;
      assertExperimentVersionReady(run);
      const config = run.config || {};
      const params = candidate.params || defaultParamsFromConfig(config);
      const snap = run.rangeInfo || run.historyRecord?.dataSnapshot || null;
      const baseOptions = scoreOptions(config, check.warmup, candidate.params);
      let payload = null;
      if (type === 'ic') {
        payload = {
          analysisType: 'ic', candidate, tokens: candidate.tokens, params: candidate.params || null,
          config, dataSnapshot: snap, frozen,
          options: {
            ...baseOptions,
            frozen, evaluateTest: frozen,
            horizons: [1, 3, 5, 10, 20], fdrAlpha: 0.05,
          },
          ...(run.longRange ? {} : { bars: run.bars }),
        };
      } else if (type === 'crossSymbol') {
        const frozenAnalysis = state.frozen.get(candidate.id)?.analysis ||
          state.detailCache.get(candidate.id) ||
          (await detailFor(candidate));
        const times = splitTimesForCandidate(run, candidate, frozenAnalysis);
        const testStartTs = Number(times?.testStartTs);
        const testEndTs = Number(times?.testEndTs);
        if (!(Number.isFinite(testStartTs) && Number.isFinite(testEndTs) && testEndTs >= testStartTs)) {
          throw new Error(tr('factor.error.crossTestRangeMissing'));
        }
        const profilesSnapshot = state.profiles.map(profile => marketDataSnapshot(profile));
        const split = frozenAnalysis?.metrics?.split || frozenEntry(candidate.id)?.snapshot?.metrics?.split || null;
        const expectedBars = split && Number.isFinite(Number(split.testStart)) && Number.isFinite(Number(split.testEnd))
          ? Math.max(0, Math.floor(Number(split.testEnd)) - Math.floor(Number(split.testStart)) + 1) : null;
        payload = {
          analysisType: 'crossSymbol', candidate, params: candidate.params || null,
          frozen: true, config, dataSnapshot: snap,
          profileId: config.profileId, primarySymbol: config.symbol,
          profilesSnapshot,
          testRange: { startTs: testStartTs, endTs: testEndTs },
          expectedBars,
          minTrades: candidate.params?.minTrades ?? config.minTrades, minNet: 0,
        };
      } else if (type === 'correlation') {
        if (!Array.isArray(run.results) || run.results.length < 2) {
          throw new Error(tr('factor.error.correlationTooFew'));
        }
        const visibleEndIndex = correlationVisibleEndFor(run, check);
        payload = {
          analysisType: 'correlation',
          candidates: run.results,
          config, dataSnapshot: snap, visibleEndIndex,
          options: {
            maxCandidates: 30, maxSamples: 20_000,
            usedRanges: ['train', 'valid'],
            thresholds: { factor: 0.9, signal: 0.85, returns: 0.9 },
          },
          ...(run.longRange ? {} : { bars: run.bars }),
        };
      } else if (type === 'robustness') {
        payload = {
          analysisType: 'robustness', candidate, params: candidate.params || null,
          config, dataSnapshot: snap, frozen,
          options: {
            baseOptions,
            warmup: check.warmup,
            splitStartIndex: splitStartForConfig(config),
            seed: config.seed ?? 42,
            bootstrap: { iterations: 1000, seed: config.seed ?? 42, mode: 'stationary' },
            costGrid: { feeMultipliers: [0.5, 1, 1.5, 2], slippageMultipliers: [0.5, 1, 1.5, 2] },
            perturbation: { percentages: [-0.2, -0.1, 0.1, 0.2], maxCombos: 30 },
          },
          ...(run.longRange ? {} : { bars: run.bars }),
        };
      } else {
        throw new Error(tr('factor.error.unknownAnalysis', { type }));
      }
      state.analysis = { id: null, type, candidateId: candidate.id, label, runId: run.id };
      const cancelBtn = $('factorAnalysisCancel');
      if (cancelBtn) cancelBtn.hidden = false;
      const result = await requestAnalysisWorker(run, payload, {
        onRequestId: requestId => { if (state.analysis) state.analysis.id = requestId; },
        onProgress: msg => {
          if (!isActive()) return;
          const extra = msg.phase === 'fetch' && msg.got != null ? tr('factor.analysis.progressRead', { n: Number(msg.got).toLocaleString() }) : '';
          const phase = String(msg.phase || '') === 'fetch' ? tr('factor.analysis.phase.fetch') : tr('factor.analysis.phase.processing');
          setAnalysisStatus(tr('factor.analysis.running', { label, phase, extra }));
        },
      });
      if (!isActive()) return;
      const mergeSpec = { type, candidateId: candidate.id, result };
      run.analyses = mergeAnalysisEntry(run.analyses, mergeSpec);
      const recordId = run.historyRecordId || run.historyRecord?.id;
      if (recordId) {
        try {
          const updated = await updateFactorExperiment(recordId, old => ({
            ...old,
            analyses: mergeAnalysisEntry(old.analyses, mergeSpec),
          }));
          state.history = updated;
          const savedRecord = updated.find(item => item.id === recordId);
          if (savedRecord?.analyses) run.analyses = savedRecord.analyses;
          if (!run.historyRecordId) run.historyRecord = savedRecord || run.historyRecord;
          renderHistory();
        } catch (error) {
          setAnalysisStatus(tr('factor.analysis.savedFailed', { error: error?.message || error }), 'error');
          return;
        }
      }
      if (!isActive()) return;
      renderResults();
      const currentAnalysis = state.frozen.get(candidate.id)?.analysis ||
        state.detailCache.get(candidate.id) || await detailFor(candidate);
      if (!isActive()) return;
      if (state.selectedId === candidate.id) renderDetailBody(candidate, currentAnalysis);
      const warningText = Array.isArray(result?.warnings) && result.warnings.length ? ` · ${result.warnings[0]}` : '';
      setAnalysisStatus(tr('factor.analysis.done', { label, status: result?.status || 'ok', warning: warningText }), result?.status === 'error' || result?.status === 'blocked' ? 'error' : 'ok');
    } catch (error) {
      if (!isActive()) return;
      const cancelled = error?.name === 'Cancelled' || /取消|cancel/i.test(String(error?.message || error));
      setAnalysisStatus(cancelled ? tr('factor.analysis.cancelled', { label }) : tr('factor.analysis.failed', { label, error: error?.message || error }), cancelled ? '' : 'error');
    } finally {
      if (state.analysis?.runId === runToken) state.analysis = null;
      const cancelBtn = $('factorAnalysisCancel');
      if (cancelBtn) cancelBtn.hidden = true;
    }
  }

  function cancelAnalysis() {
    if (!state.analysis || !state.worker || !state.analysis.id) return;
    try {
      state.worker.postMessage({ type: 'cancel', id: state.analysis.id });
      setAnalysisStatus(tr('factor.analysis.cancelling', { label: state.analysis.label }));
    } catch {}
  }

  async function copyExpression(candidate) {
    const text = candidate.expr || candidate.expression || '';
    try {
      await navigator.clipboard.writeText(text);
      const el = $('factorDetailStatus');
      if (el) el.textContent = tr('factor.action.copied');
    } catch {
      const el = $('factorDetailStatus');
      if (el) el.textContent = tr('factor.action.copyFailed');
    }
  }

  async function saveToPineLibrary(candidate) {
    const config = state.run?.config;
    if (!config) return;
    const el = $('factorDetailStatus');
    try {
      const check = validateTokens(candidate.tokens);
      if (!check.ok) throw new Error(check.error);
      let pointValue = 1;
      try { pointValue = pfContractFor(config.symbol, config.micro).pointValue; } catch {}
      const src = buildPineSource(candidate, pineConfigForCandidate(candidate, config, pointValue));
      const { libSave } = await import('./pine.js');
      await libSave({
        id: `PF${Date.now().toString(36)}`,
        name: `Factor Lab: ${candidate.name}`,
        src,
        inputs: {},
        overlay: true,
        savedAt: Date.now(),
      });
      if (el) el.textContent = tr('factor.action.savedLib');
    } catch (error) {
      if (el) el.textContent = tr('factor.action.saveLibFailed', { error: error?.message || error });
    }
  }

  function launchPine(candidate) {
    const config = state.run?.config;
    if (!config) return;
    let src;
    try {
      const check = validateTokens(candidate.tokens);
      let pointValue = 1;
      try { pointValue = pfContractFor(config.symbol, config.micro).pointValue; } catch {}
      src = buildPineSource(candidate, pineConfigForCandidate(candidate, config, pointValue));
    } catch (error) {
      const el = $('factorDetailStatus');
      if (el) el.textContent = tr('factor.action.pineFailed', { error: error?.message || error });
      return;
    }
    const launch = {
      version: 1,
      profileId: config.profileId,
      symbol: config.symbol,
      name: `Factor Lab: ${candidate.name}`,
      src,
      periodMin: config.periodMin,
      startTs: resolveSnapshotRange(state.run?.rangeInfo, config)?.startTs ?? state.run?.rangeInfo?.actualStartTs ?? config.startTs,
      endTs: resolveSnapshotRange(state.run?.rangeInfo, config)?.endTs ?? state.run?.rangeInfo?.coverageEndTs ?? state.run?.rangeInfo?.actualEndTs ?? config.endTs,
      pf: false,
      micro: !!config.micro,
      capital: config.capital,
      magnifier: false,
      tick: false,
      at: Date.now(),
    };
    try {
      globalThis.sessionStorage.setItem(STRATEGY_LAUNCH_KEY, JSON.stringify(launch));
    } catch (error) {
      const el = $('factorDetailStatus');
      if (el) el.textContent = tr('factor.action.launchSaveFailed', { error: error?.message || error });
      return;
    }
    const url = new URL('index.html', location.href);
    const ui = new URLSearchParams(location.search).get('ui');
    if (ui) url.searchParams.set('ui', ui);
    url.searchParams.set('panel', 'strat');
    url.searchParams.set('strategyLaunch', '1');
    location.assign(url);
  }

  function renderHistory() {
    const box = $('factorHistory');
    if (!box) return;
    if (!state.history.length) {
      box.innerHTML = `<p class="factor-empty">${escapeHtml(tr('factor.history.empty'))}</p>`;
      return;
    }
    const currentVersions = factorVersions();
    box.innerHTML = state.history.map(record => {
      const config = record.config || {};
      const best = record.results?.[0];
      const when = record.at ? fmtTs(record.at).slice(0, 16) : '—';
      const isWf = !!record.walkForward;
      const modeText = isWf ? tr('factor.history.mode.wf') : (record.stats?.mode === 'genetic' ? tr('factor.history.mode.genetic') : tr('factor.history.mode.random'));
      const compatible = !!(record.versions && versionsCompatible(record.versions, currentVersions));
      const versionText = compatible ? ` · ${record.versions.engine}` : tr('factor.history.version.old');
      const dataText = record.dataSnapshot
        ? tr('factor.history.dataSnapshot', { bars: Number(record.dataSnapshot.bars || 0).toLocaleString(), fp: String(record.dataSnapshot.fingerprint || '').slice(0, 12) })
        : tr('factor.history.dataSnapshot.none');
      const resultText = isWf
        ? tr('factor.history.result.wf', { net: signed(record.walkForward?.summary?.netPct, 2, '%'), done: Number(record.walkForward?.summary?.completedWindows || 0), total: Number(record.walkForward?.summary?.windows || 0) })
        : tr('factor.history.result.single', { count: Number(record.results?.length || 0), best: best ? tr('factor.history.result.best', { score: signed(best.score), valid: signed(best.metrics?.valid?.netPct, 2, '%') }) : '—' });
      const analysisCount = record.analyses
        ? Object.values(record.analyses).reduce((sum, value) => {
          if (!value || typeof value !== 'object') return sum;
          if (value.type) return sum + 1;
          return sum + Object.keys(value).length;
        }, 0)
        : 0;
      return `<div class="factor-history-row" data-history-id="${escapeHtml(record.id)}">
        <div><strong>${escapeHtml(`${config.symbol || ''} · ${config.periodMin === 1440 ? '1D' : `${config.periodMin || '?'}m`} · ${modeText}`)}</strong>
          <small>${escapeHtml(when)} · ${escapeHtml(resultText)} · ${escapeHtml(dataText)}${escapeHtml(versionText)}${record.frozen && Object.keys(record.frozen).length ? escapeHtml(tr('factor.history.frozenSuffix', { n: Object.keys(record.frozen).length })) : ''}${analysisCount ? escapeHtml(tr('factor.history.analysisSuffix', { n: analysisCount })) : ''}</small></div>
        <div class="factor-actions" style="margin-top:0">
          <button type="button" class="factor-btn small" data-history-view>${tr('factor.history.view')}</button>
          <button type="button" class="factor-btn small" data-history-restore>${tr('factor.history.restore')}</button>
          <button type="button" class="factor-btn small" data-history-rerun>${tr('factor.history.rerun')}</button>
          <button type="button" class="factor-btn small" data-history-delete>${tr('common.delete')}</button>
        </div>
      </div>`;
    }).join('');
    box.querySelectorAll('[data-history-id]').forEach(row => {
      const id = row.dataset.historyId;
      const record = state.history.find(item => item.id === id);
      row.querySelector('[data-history-view]')?.addEventListener('click', () => { void viewHistory(record); });
      row.querySelector('[data-history-restore]')?.addEventListener('click', () => { restoreConfig(record?.config); });
      row.querySelector('[data-history-rerun]')?.addEventListener('click', () => {
        void (async () => {
          if (state.busy) return;
          const initialRun = state.run;
          if (!record?.config) {
            setStatus(tr('factor.history.rerunNoConfig'), 'error');
            return;
          }
          let persistedProfiles;
          try {
            persistedProfiles = await getProfiles();
          } catch (error) {
            if (state.busy || state.run !== initialRun) return;
            setStatus(tr('factor.error.readProfiles', { error: error?.message || error }), 'error');
            return;
          }
          if (state.busy || state.run !== initialRun) return;
          const resolved = resolveRestoreProfile(record.config, persistedProfiles);
          if (!resolved.ok) {
            setStatus(resolved.error, 'error');
            return;
          }
          const restored = restoreConfig(record.config, { forRerun: true, profiles: persistedProfiles });
          if (!restored?.ok) return;
          let nextConfig;
          try {
            nextConfig = readConfig();
          } catch (error) {
            setStatus(tr('factor.restore.validationFailed', { error: error?.message || error }), 'error');
            return;
          }
          if (!restoredConfigMatches(record.config, nextConfig) ||
              $('factorProfile').value !== record.config.profileId ||
              $('factorPeriod').value !== String(Number(record.config.periodMin)) ||
              parseUtcLocal($('factorFrom').value) !== Number(record.config.startTs) ||
              parseUtcLocal($('factorTo').value) !== Number(record.config.endTs) ||
              nextConfig.profileId !== resolved.profile.id ||
              String(nextConfig.symbol || '') !== String(resolved.profile.symbol || '')) {
            setStatus(tr('factor.restore.rerunMismatch'), 'error');
            return;
          }
          const freshProfile = persistedProfiles.find(item => item && item.id === record.config.profileId);
          if (!freshProfile || freshProfile.id !== resolved.profile.id ||
              String(freshProfile.symbol || '') !== String(record.config.symbol || '')) {
            setStatus(tr('factor.restore.profileGone'), 'error');
            return;
          }
          setStatus(tr('factor.restore.rerunning'), 'ok');
          void startSearch();
        })();
      });
      row.querySelector('[data-history-delete]')?.addEventListener('click', async () => {
        try {
          state.history = await deleteFactorExperiment(id);
          renderHistory();
          setStatus(tr('factor.history.deleted'), 'ok');
        } catch (error) {
          setStatus(tr('factor.history.deleteFailed', { error: error?.message || error }), 'error');
        }
      });
    });
  }

  async function viewHistory(record) {
    if (!record) return;
    const config = record.config || {};
    state.analysis = null;
    disposeWorker();
    state.frozen.clear();
    state.selectedId = null;
    state.compareIds = [];
    state.detailCache.clear();
    state.featureCache.clear();
    state.tickAvailability.clear();
    const currentVersions = factorVersions();
    const resolvedLongRange = record.dataSnapshot?.longRange
      ? resolveSnapshotRange(record.dataSnapshot, config)
      : null;
    state.run = {
      id: record.id,
      config,
      profile: state.profiles.find(p => p.id === config.profileId) || null,
      bars: null,
      results: record.results || [],
      stats: record.stats || null,
      walkForward: record.walkForward || null,
      rangeInfo: record.dataSnapshot || null,
      versions: record.versions || currentVersions,
      historyRecord: record,
      historyRecordId: record.id,
      analyses: record.analyses || { ic: {}, crossSymbol: {}, correlation: null, robustness: {} },
      pfRechecks: record.pfRechecks || {},
      rechecks: record.rechecks || {},
      dataMismatch: null,
      versionMismatch: record.versions && !versionsCompatible(record.versions, currentVersions)
        ? { saved: record.versions, current: currentVersions }
        : null,
      legacyRecord: !record.versions || !record.dataSnapshot,
      legacyRange: resolvedLongRange?.legacy ? resolvedLongRange : null,
      longRange: resolvedLongRange ? { startTs: resolvedLongRange.startTs, endTs: resolvedLongRange.endTs } : null,
      longRangeChecked: false,
    };
    for (const [id, snapshot] of Object.entries(record.frozen || {})) {
      if (snapshot && typeof snapshot === 'object') state.frozen.set(id, { snapshot });
    }
    renderResults();
    void renderCompare();
    if (state.run.walkForward) {
      setStatus(tr('factor.history.loadedWf', { symbol: config.symbol || '', period: config.periodMin || '' }), 'ok');
      return;
    }
    if (state.run.results.length) await selectCandidate(state.run.results[0].id);
    setStatus(tr('factor.history.loaded', {
      symbol: config.symbol || '', period: config.periodMin || '',
      snapshot: record.dataSnapshot?.fingerprint ? tr('factor.history.snapshotSuffix', { fp: String(record.dataSnapshot.fingerprint).slice(0, 12) }) : tr('factor.history.noSnapshotSuffix'),
    }), 'ok');
  }

  function restoreConfig(config, { forRerun = false, profiles = state.profiles } = {}) {
    const resolved = resolveRestoreProfile(config, profiles);
    if (!resolved.ok) {
      setStatus(resolved.error, 'error');
      return resolved;
    }
    if (![...$('factorPeriod').options].some(o => o.value === String(resolved.periodMin))) {
      const error = tr('factor.restore.periodUnavailable', { period: resolved.periodMin });
      setStatus(error, 'error');
      return { ok: false, error };
    }
    const rangeFrom = fmtLocalInput(resolved.startTs);
    const rangeTo = fmtLocalInput(resolved.endTs);
    if (parseUtcLocal(rangeFrom) !== resolved.startTs || parseUtcLocal(rangeTo) !== resolved.endTs) {
      const error = tr('factor.restore.timePrecision');
      setStatus(error, 'error');
      return { ok: false, error };
    }
    if (!(resolved.startTs >= resolved.profile.first && resolved.endTs <= resolved.profile.last)) {
      const error = tr('factor.restore.timeOutOfRange');
      setStatus(error, 'error');
      return { ok: false, error };
    }
    try {
      strategyRangeFor(resolved.profile, 'custom', rangeFrom, rangeTo);
    } catch (error) {
      const message = tr('factor.restore.timeMismatch', { error: error?.message || error });
      setStatus(message, 'error');
      return { ok: false, error: message };
    }
    const sel = restoreSelections(config);
    $('factorProfile').value = resolved.profileId;
    $('factorPeriod').value = String(resolved.periodMin);
    $('factorRange').value = 'custom';
    $('factorFrom').value = rangeFrom;
    $('factorTo').value = rangeTo;
    $('factorAccount').value = sel.account;
    $('factorContract').value = sel.contract;
    if (config.capital != null) {
      if (sel.pf) normalCapital = String(sel.capital === PF_START_EQUITY ? normalCapital : (sel.capital ?? PF_START_EQUITY));
      else {
        const capital = sel.capital ?? (Number.isFinite(Number(config.capital)) && Number(config.capital) > 0 ? Number(config.capital) : 100000);
        $('factorCapital').value = String(capital);
        normalCapital = String(capital);
      }
    }
    if (sel.fee != null) { $('factorFee').value = String(sel.fee); $('factorFee').dataset.edited = '1'; }
    if (sel.slippage != null) $('factorSlippage').value = String(sel.slippage);
    $('factorStopType').value = sel.stopType;
    $('factorStopValue').value = String(sel.stopValue);
    if (Array.isArray(config.features)) {
      root.querySelectorAll('#factorFeatures input[data-feature]').forEach(input => {
        input.checked = config.features.includes(input.dataset.feature);
        input.closest('.factor-check')?.classList.toggle('on', input.checked);
      });
    }
    if (Array.isArray(config.operators)) {
      root.querySelectorAll('#factorOperators input[data-operator]').forEach(input => {
        input.checked = config.operators.includes(input.dataset.operator);
        input.closest('.factor-check')?.classList.toggle('on', input.checked);
      });
    }
    if (config.mode) $('factorMode').value = config.mode;
    if (config.candidates != null && [...$('factorCandidates').options].some(o => o.value === String(config.candidates))) $('factorCandidates').value = String(config.candidates);
    if (config.maxLen != null && [...$('factorMaxLen').options].some(o => o.value === String(config.maxLen))) $('factorMaxLen').value = String(config.maxLen);
    if (config.seed != null) $('factorSeed').value = String(config.seed);
    if (config.minTrades != null) $('factorMinTrades').value = String(config.minTrades);
    if (sel.trainRatio != null) {
      const options = [...$('factorTrainRatio').options];
      const exact = sel.validRatio != null
        ? options.find(o => Math.abs(Number(o.value) - sel.trainRatio) < 1e-6 && Math.abs(Number(o.dataset.valid) - sel.validRatio) < 1e-6)
        : null;
      const match = exact || options.find(o => Math.abs(Number(o.value) - sel.trainRatio) < 1e-6);
      if (match) $('factorTrainRatio').value = match.value;
    }
    $('factorRunMode').value = sel.runMode;
    $('factorWfTrain').value = String(sel.wfTrainBars);
    $('factorWfTest').value = String(sel.wfTestBars);
    $('factorWfStep').value = String(sel.wfStepBars);
    $('factorWfWarmup').value = String(sel.wfWarmupBars);
    const ps = config.paramSearch && typeof config.paramSearch === 'object' ? config.paramSearch : null;
    $('factorParamMode').value = ps && ['grid', 'random'].includes(ps.mode) ? ps.mode : 'off';
    if (ps) {
      if (ps.maxCombos != null) $('factorParamMaxCombos').value = String(ps.maxCombos);
      const setRange = (prefix, spec) => {
        if (!spec || typeof spec !== 'object') return;
        if (spec.min != null) $(`factorParam${prefix}Min`).value = String(spec.min);
        if (spec.max != null) $(`factorParam${prefix}Max`).value = String(spec.max);
        if (spec.step != null) $(`factorParam${prefix}Step`).value = String(spec.step);
      };
      setRange('Lookback', ps.lookback);
      setRange('Threshold', ps.threshold);
      setRange('MinTrades', ps.minTrades);
    }
    syncRunMode();
    syncParamFields();
    syncAccount();
    syncProfile();
    const appliedProfile = $('factorProfile').value;
    const appliedPeriod = Number($('factorPeriod').value);
    const appliedStartTs = parseUtcLocal($('factorFrom').value);
    const appliedEndTs = parseUtcLocal($('factorTo').value);
    if (appliedProfile !== resolved.profileId || appliedPeriod !== resolved.periodMin ||
        appliedStartTs !== resolved.startTs || appliedEndTs !== resolved.endTs) {
      const error = tr('factor.restore.mismatch');
      setStatus(error, 'error');
      return { ok: false, error };
    }
    setStatus(tr('factor.restore.done'), 'ok');
    if (!forRerun) $('factorSettings')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    return {
      ok: true,
      profile: resolved.profile,
      config: {
        profileId: appliedProfile,
        symbol: resolved.symbol,
        periodMin: appliedPeriod,
        startTs: appliedStartTs,
        endTs: appliedEndTs,
      },
    };
  }

  function disposeWorker() {
    if (state.worker) {
      try { state.worker.terminate(); } catch {}
      state.worker = null;
    }
    state.workerRunId = null;
    for (const [key, pending] of [...pendingLongRequests]) {
      pendingLongRequests.delete(key);
      pending.reject(new Error(tr('factor.worker.reset')));
    }
  }

  function createWorkerInstance(onMessage) {
    const worker = new Worker(new URL('./factorWorker.js', import.meta.url), { type: 'module' });
    worker.onmessage = event => {
      const msg = event.data || {};
      if (msg.type === 'analysisProgress') {
        const pending = pendingLongRequests.get(msg.requestId);
        if (pending) pending.onProgress?.(msg);
        return;
      }
      if (msg.type === 'detailResult' || msg.type === 'detailError' || msg.type === 'rangeInfo' ||
          msg.type === 'analysisResult' || msg.type === 'analysisError') {
        const pending = pendingLongRequests.get(msg.requestId);
        if (pending) {
          pendingLongRequests.delete(msg.requestId);
          if (msg.type === 'detailError' || msg.type === 'analysisError') {
            pending.reject(new Error(msg.error || (msg.type === 'analysisError' ? tr('factor.worker.analysisFailed') : tr('factor.worker.longFailed'))));
          } else pending.resolve(msg);
        }
        return;
      }
      if (msg.type === 'cancelled' && msg.requestId) {
        const pending = pendingLongRequests.get(msg.requestId);
        if (pending) {
          pendingLongRequests.delete(msg.requestId);
          const error = new Error(tr('factor.worker.analysisCancelled'));
          error.name = 'Cancelled';
          pending.reject(error);
        }
        return;
      }
      onMessage?.(msg, worker);
    };
    worker.onerror = event => {
      const error = new Error(event.message || tr('factor.worker.error'));
      for (const [key, pending] of [...pendingLongRequests]) {
        pendingLongRequests.delete(key);
        pending.reject(error);
      }
      onMessage?.({ type: 'workerError', error: error.message || tr('factor.worker.error') }, worker);
    };
    return worker;
  }

  function ensureLongWorker(run) {
    if (state.worker && state.workerRunId === run.id) return state.worker;
    disposeWorker();
    if (run?.longRange) run.longRangeChecked = false;
    const worker = createWorkerInstance(null);
    state.worker = worker;
    state.workerRunId = run.id;
    return worker;
  }

  function longMessageBase(run) {
    const profile = run.profile || state.profiles.find(item => item.id === run.config?.profileId);
    if (!profile) throw new Error(tr('factor.error.profileNotFound'));
    const profileSnapshot = marketDataSnapshot(profile);
    const allProfiles = state.profiles.map(marketDataSnapshot);
    const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(item => item.id !== profileSnapshot.id)];
    const base = {
      runId: run.id,
      config: run.config,
      profileId: profile.id,
      profileSnapshot,
      profilesSnapshot,
    };
    if (run.longRange) base.longRange = { startTs: run.longRange.startTs, endTs: run.longRange.endTs };
    return base;
  }

  function requestLongWorker(run, payload) {
    const worker = ensureLongWorker(run);
    const base = longMessageBase(run);
    const requestId = `long-${++longRequestSeq}`;
    return new Promise((resolve, reject) => {
      pendingLongRequests.set(requestId, { resolve, reject });
      try {
        worker.postMessage({ ...base, ...payload, requestId });
      } catch (error) {
        pendingLongRequests.delete(requestId);
        reject(error);
      }
    });
  }

  function requestAnalysisWorker(run, payload, { onProgress = null, onRequestId = null } = {}) {
    const worker = ensureLongWorker(run);
    const base = longMessageBase(run);
    const requestId = `analysis-${++longRequestSeq}`;
    onRequestId?.(requestId);
    return new Promise((resolve, reject) => {
      pendingLongRequests.set(requestId, { resolve, reject, onProgress });
      try {
        worker.postMessage({ ...base, ...payload, type: 'analysis', id: requestId, requestId });
      } catch (error) {
        pendingLongRequests.delete(requestId);
        reject(error);
      }
    });
  }

  async function ensureLongRangeReady(run) {
    if (!run?.longRange) return;
    if (run.longRangeChecked) {
      assertExperimentVersionReady(run);
      return;
    }
    const response = await requestLongWorker(run, { type: 'rangeInfo' });
    const current = response.rangeInfo;
    if (!current) throw new Error(tr('factor.error.longSnapshotMissing'));
    const saved = run.historyRecord?.dataSnapshot || run.rangeInfo;
    if (saved && !sameDataSnapshot(saved, current)) {
      run.dataMismatch = { saved, current };
    }
    if (!run.rangeInfo) run.rangeInfo = current;
    run.longRangeChecked = true;
    assertExperimentVersionReady(run);
  }

  function cancelSearch() {
    if (!state.busy) return;
    if (!state.worker) {
      state.runId++;
      progressEl.hidden = true;
      setBusy(false);
      setStatus(tr('factor.search.cancelled'));
      return;
    }
    try { state.worker?.postMessage({ type: 'cancel', id: state.runId }); } catch {}
    setStatus(tr('factor.search.cancelling'));
  }

  async function startSearch() {
    if (state.busy) return;
    const initialRun = state.run;
    let config;
    try {
      config = readConfig();
    } catch (error) {
      setStatus(error.message || String(error), 'error');
      return;
    }
    let persistedProfiles;
    try {
      persistedProfiles = await getProfiles();
    } catch (error) {
      if (state.busy || state.run !== initialRun) return;
      setStatus(tr('factor.error.readProfiles', { error: error?.message || error }), 'error');
      return;
    }
    if (state.busy || state.run !== initialRun || currentProfile()?.id !== config.profileId) return;
    const persistedProfile = persistedProfiles.find(item => item && item.id === config.profileId) || null;
    if (!persistedProfile || String(persistedProfile.symbol || '') !== String(config.symbol || '')) {
      setStatus(tr('factor.search.profileChanged'), 'error');
      return;
    }
    if (config.startTs < persistedProfile.first || config.endTs > persistedProfile.last) {
      setStatus(tr('factor.search.rangeChanged'), 'error');
      return;
    }
    const profile = persistedProfile;
    const useLongRange = shouldUseLongRange(config, profile);
    state.analysis = null;
    disposeWorker();
    const id = ++state.runId;
    state.selectedId = null;
    state.compareIds = [];
    state.detailCache.clear();
    state.featureCache.clear();
    state.tickAvailability.clear();
    state.frozen.clear();
    state.run = {
      id, config, profile, bars: null, results: [], stats: null,
      rangeInfo: null, versions: factorVersions(), pfRechecks: {}, rechecks: {}, walkForward: null,
      analyses: { ic: {}, crossSymbol: {}, correlation: null, robustness: {} },
      historyRecordId: null, historyRecord: null, dataMismatch: null, versionMismatch: null,
      legacyRecord: false,
      longRange: useLongRange ? { startTs: config.startTs, endTs: config.endTs } : null,
      longRangeChecked: false,
    };
    setBusy(true);
    $('factorDetail').hidden = true;
    $('factorCompareCard').hidden = true;
    setStatus(tr('factor.search.loadingLocal'));
    progressEl.hidden = false;
    progressEl.value = 0;
    try {
      const persistRecord = async () => {
        const split = state.run.results[0]?.metrics?.split || null;
        const firstWindow = state.run.walkForward?.windows?.[0] || null;
        const boundaries = split ? {
          trainStart: split.trainStart, trainEnd: split.trainEnd,
          validStart: split.validStart, validEnd: split.validEnd,
          testStart: split.testStart, testEnd: split.testEnd,
        } : (firstWindow ? {
          trainStart: firstWindow.trainStart, trainEnd: firstWindow.trainEnd,
          validStart: firstWindow.validStart, validEnd: firstWindow.validEnd,
          testStart: firstWindow.testStart, testEnd: firstWindow.testEnd,
        } : null);
        const record = {
          id: `exp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          at: Date.now(),
          config: state.run.config,
          execution: experimentExecutionMeta(state.run.config),
          boundaries,
          stats: state.run.stats,
          versions: state.run.versions,
          dataSnapshot: state.run.rangeInfo,
          results: state.run.results.slice(0, 20),
          frozen: {},
          analyses: state.run.analyses || { ic: {}, crossSymbol: {}, correlation: null, robustness: {} },
          walkForward: state.run.walkForward ? {
            summary: state.run.walkForward.summary,
            windows: state.run.walkForward.windows,
            stats: state.run.walkForward.stats,
            trades: (state.run.walkForward.trades || []).slice(-200),
          } : null,
        };
        state.run.historyRecordId = record.id;
        try {
          state.history = await saveFactorExperiment(record);
          renderHistory();
        } catch (error) {
          setStatus(tr('factor.search.savedFailed', { error: error?.message || error }), 'error');
        }
      };
      const handleSearchMessage = async (msg, workerRef) => {
        const clearWorker = () => {
          try { workerRef.terminate(); } catch {}
          if (state.worker === workerRef) {
            state.worker = null;
            state.workerRunId = null;
          }
        };
        if (msg.type === 'workerError') {
          clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          setStatus(tr('factor.search.workerFailed', { error: msg.error || tr('factor.common.unknownError') }), 'error');
          return;
        }
        if (msg.id !== state.runId) return;
        if (msg.type === 'progress') {
          if (msg.phase === 'fetch') {
            setStatus(tr('factor.search.readingLong', { n: Number(msg.got || 0).toLocaleString() }));
            return;
          }
          if (msg.phase === 'features') { setStatus(tr('factor.search.computingFeatures')); return; }
          if (msg.phase === 'walkforward') {
            const percent = msg.total ? Math.min(100, Math.round((msg.evaluated / msg.total) * 100)) : 0;
            progressEl.value = percent;
            const best = msg.best ? tr('factor.search.bestSuffix', { score: signed(msg.best.score) }) : '';
            setStatus(tr('factor.search.wfProgress', {
              window: msg.window, count: msg.windowCount,
              stage: msg.stage === 'tested' ? tr('factor.search.wfTested') : tr('factor.search.wfSearching'),
              evaluated: Number(msg.evaluated || 0), total: Number(msg.total || 0), percent, best,
            }));
            return;
          }
          const percent = msg.total ? Math.min(100, Math.round((msg.evaluated / msg.total) * 100)) : 0;
          progressEl.value = percent;
          const best = msg.best ? tr('factor.search.bestSuffix', { score: signed(msg.best.score) }) : '';
          setStatus(tr('factor.search.progress', { evaluated: msg.evaluated, total: msg.total, percent, best }));
        } else if (msg.type === 'result') {
          const longRange = !!state.run.longRange;
          if (!longRange) clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          state.compareIds = [];
          state.run.featureWarmup = msg.featureWarmup;
          if (msg.rangeInfo) {
            state.run.rangeInfo = msg.rangeInfo;
            if (longRange) state.run.longRangeChecked = true;
          }
          if (msg.walkForward) {
            state.run.walkForward = msg.walkForward;
            state.run.results = [];
            state.run.stats = msg.stats || msg.walkForward.stats || null;
            renderWalkForward();
            void renderCompare();
            const summary = msg.walkForward.summary || {};
            setStatus(tr('factor.search.wfDone', {
              done: summary.completedWindows || 0, total: summary.windows || 0,
              net: signed(summary.netPct, 2, '%'), trades: Number(summary.trades || 0),
            }), summary.netPct > 0 ? 'ok' : '');
            await persistRecord();
            return;
          }
          state.run.results = msg.candidates || [];
          state.run.stats = msg.stats || null;
          renderResults();
          void renderCompare();
          const passed = state.run.results.filter(candidatePassed).length;
          setStatus(tr('factor.search.done', {
            found: state.run.results.length, passed,
            longRange: longRange ? tr('factor.search.longRangeSuffix', { n: Number(state.run.rangeInfo?.bars || 0).toLocaleString() }) : '',
          }), passed ? 'ok' : '');
          if (state.run.results.length) {
            await persistRecord();
            await selectCandidate(state.run.results[0].id);
          }
        } else if (msg.type === 'cancelled') {
          clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          setStatus(tr('factor.search.cancelled'));
        } else if (msg.type === 'error') {
          clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          setStatus(tr('factor.search.failed', { error: msg.error || tr('factor.common.unknownError') }), 'error');
        }
      };
      const worker = createWorkerInstance(handleSearchMessage);
      state.worker = worker;
      state.workerRunId = id;
      if (useLongRange) {
        if (!profile) throw new Error(tr('factor.error.profileNotFound'));
        const profileSnapshot = marketDataSnapshot(profile);
        const allProfiles = persistedProfiles.map(marketDataSnapshot);
        const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(item => item.id !== profileSnapshot.id)];
        setStatus(tr('factor.search.longEstimate', { n: estimateRangeBars(config).toLocaleString() }));
        worker.postMessage({
          type: 'search', id,
          longRange: { startTs: config.startTs, endTs: config.endTs },
          profileId: profile.id, profileSnapshot, profilesSnapshot, config,
        });
        return;
      }
      const fetched = await fetchBarsFor(config, {
        profile,
        onProgress: progress => setStatus(tr('factor.search.readingBars', { n: Number(progress.got || 0).toLocaleString() })),
      });
      if (id !== state.runId) return;
      if (fetched.truncated) {
        disposeWorker();
        progressEl.hidden = true;
        setBusy(false);
        setStatus(tr('factor.search.capacityExceeded', { max: BT_MAX_BARS.toLocaleString(), read: fetched.bars.length.toLocaleString() }), 'error');
        return;
      }
      if (!profile || profile.id !== config.profileId) throw new Error(tr('factor.error.profileChangedDuringRead'));
      const activeProfile = persistedProfiles.find(item => item && item.id === profile.id && item.symbol === profile.symbol) || null;
      if (!activeProfile) throw new Error(tr('factor.error.profileUnavailableDuringRead'));
      let minuteSnapshot = null;
      if (config.pf && Number(config.periodMin) > 1) {
        setStatus(tr('factor.search.recordingPfFingerprint'));
        minuteSnapshot = await captureMinuteSnapshot({ profile: activeProfile, bars: fetched.bars, config });
        if (id !== state.runId) return;
      }
      const latestProfile = persistedProfiles.find(item => item && item.id === config.profileId && item.symbol === profile.symbol) || null;
      if (!latestProfile) throw new Error(tr('factor.error.profileUnavailableDuringRead'));
      state.run.profile = latestProfile;
      state.run.bars = fetched.bars;
      state.run.rangeInfo = buildDataSnapshot({ profile: latestProfile, config, fetched, barCount: fetched.bars.length, minuteSnapshot });
      state.run.longRangeChecked = true;
      const slowNote = fetched.bars.length > 200_000 ? tr('factor.search.slowNote') : '';
      setStatus(tr('factor.search.ready', {
        bars: fetched.bars.length.toLocaleString(),
        mode: config.runMode === 'walkforward' ? tr('factor.settings.runMode.walkforward') : tr('factor.settings.runMode.single'),
        slow: slowNote,
      }));
      worker.postMessage({ type: 'search', id, bars: fetched.bars, config });
    } catch (error) {
      if (id !== state.runId) return;
      disposeWorker();
      progressEl.hidden = true;
      setBusy(false);
      setStatus(tr('factor.search.readOrSearchFailed', { error: error?.message || error }), 'error');
    }
  }

  async function loadProfiles() {
    try {
      const saved = await getProfiles();
      state.profiles = saved
        .filter(profile => pfSymbolSupported(profile?.symbol) && Number.isFinite(profile.first) && Number.isFinite(profile.last) && profile.last > profile.first)
        .sort((a, b) => a.symbol.localeCompare(b.symbol) || String(a.id).localeCompare(String(b.id)));
      const select = $('factorProfile');
      select.replaceChildren(...state.profiles.map(profile => {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = `${profile.symbol} · ${fmtDay(profile.first)} – ${fmtDay(profile.last)}`;
        return option;
      }));
      if (!state.profiles.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = tr('factor.profile.noneAvailable');
        select.append(option);
        select.disabled = true;
        $('factorNoData').hidden = false;
        $('factorStart').disabled = true;
        setStatus(tr('factor.profile.importHint'), 'error');
        return;
      }
      $('factorNoData').hidden = true;
      $('factorStart').disabled = false;
      syncAccount();
      syncProfile();
    } catch (error) {
      setStatus(tr('factor.profile.readFailed', { error: error?.message || error }), 'error');
    }
  }

  $('factorProfile').addEventListener('change', () => { syncProfile(); setStatus(''); });
  $('factorPeriod').addEventListener('change', () => { syncRangeHint(); });
  $('factorRange').addEventListener('change', () => {
    if ($('factorRange').value === 'custom') syncCustomDefaults();
    syncRangeHint();
  });
  $('factorAccount').addEventListener('change', () => { syncAccount(); });
  $('factorContract').addEventListener('change', () => { syncContract(); });
  $('factorRunMode').addEventListener('change', () => { syncRunMode(); });
  $('factorParamMode').addEventListener('change', () => { syncParamFields(); });
  $('factorFee').addEventListener('input', () => { $('factorFee').dataset.edited = '1'; });
  root.querySelectorAll('.factor-check input').forEach(input => {
    input.addEventListener('change', () => input.closest('.factor-check')?.classList.toggle('on', input.checked));
  });
  $('factorStart').addEventListener('click', () => { void startSearch(); });
  $('factorCancel').addEventListener('click', cancelSearch);
  $('factorSort').addEventListener('change', () => { state.sort = $('factorSort').value; renderResults(); });
  $('factorFilter').addEventListener('change', () => { state.filter = $('factorFilter').value; renderResults(); });

  setBusy(false);
  syncRunMode();
  syncParamFields();
  syncAccount();
  void (async () => {
    await loadProfiles();
    state.history = await loadFactorHistory();
    renderHistory();
  })();

  window.__TT_FACTOR_LAB__ = {
    state,
    start: () => startSearch(),
    cancel: cancelSearch,
    select: id => selectCandidate(id),
    config: () => { try { return readConfig(); } catch { return null; } },
  };
}
