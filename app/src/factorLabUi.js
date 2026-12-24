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
  mergeAnalysisEntry,
} from './factorAnalysis.js';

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
        <div><span class="factor-eyebrow">SETTINGS</span><h2>实验设置</h2><p>选择本地行情、特征与搜索参数；信号在收盘计算，下一根开盘执行。</p></div>
      </div>
      <div class="factor-group">
        <h3>行情与账户</h3>
        <div class="factor-grid">
          <label class="factor-field"><span>品种 / 行情</span><select id="factorProfile" required></select><small id="factorCoverage"></small></label>
          <label class="factor-field"><span>回测周期</span><select id="factorPeriod">${PERIODS.map(([value, text]) => `<option value="${value}"${value === DEFAULTS.period ? ' selected' : ''}>${text}</option>`).join('')}</select></label>
          <label class="factor-field"><span>回测时间</span><select id="factorRange">
            <option value="7">近 1 周</option>
            <option value="30">近 1 月</option>
            <option value="90" selected>近 3 月</option>
            <option value="180">近 6 月</option>
            <option value="365">近 1 年</option>
            <option value="all">全部历史</option>
            <option value="custom">自定义（UTC）</option>
          </select></label>
          <label class="factor-field"><span>账户类型</span><select id="factorAccount"><option value="normal">普通策略账户</option><option value="pf">PF 50K 资金近似（不执行 PF 规则）</option></select><small>PF 选项按 50K 初始资金近似初筛；真实 PF 规则需在详情点击「精确 PF 复核」并设置止损模板</small></label>
        </div>
        <div class="factor-grid" id="factorCustom" hidden style="margin-top:10px">
          <label class="factor-field"><span>开始时间（UTC）</span><input id="factorFrom" type="datetime-local" step="60"></label>
          <label class="factor-field"><span>结束时间（UTC）</span><input id="factorTo" type="datetime-local" step="60"></label>
        </div>
        <div class="factor-grid" style="margin-top:10px">
          <label class="factor-field"><span>初始资金（USD）</span><input id="factorCapital" type="number" min="1" step="1000" value="100000" required></label>
          <label class="factor-field"><span>合约规格</span><select id="factorContract"><option value="standard">标准合约</option><option value="micro">Micro 微型</option></select><small id="factorContractInfo"></small></label>
          <label class="factor-field"><span>手续费（/手/边）</span><input id="factorFee" type="number" min="0" step="0.01" value="${DEFAULTS.fee}"></label>
          <label class="factor-field"><span>滑点（点）</span><input id="factorSlippage" type="number" min="0" step="0.01" value="${DEFAULTS.slippage}"></label>
          <label class="factor-field"><span>止损模板</span><select id="factorStopType"><option value="none" selected>无（仅普通策略）</option><option value="atr">ATR 倍数</option><option value="points">固定点数</option></select><small>仅用于 Pine / PF 精确复核；快速评分仍按原信号初筛</small></label>
          <label class="factor-field"><span>止损参数</span><input id="factorStopValue" type="number" min="0.01" step="0.01" value="2"></label>
        </div>
        <p class="factor-status" id="factorRangeHint"></p>
        <div class="factor-no-data" id="factorNoData" hidden>请先到 <a href="dashboard.html#data">数据页</a> 导入可用行情（当前支持 ES / NQ / GC 本地档案）。</div>
      </div>
      <div class="factor-group">
        <h3>特征</h3>
        <div class="factor-checks" id="factorFeatures">${FEATURES.map(feature => `<label class="factor-check${feature.group === 'base' || DEFAULT_FEATURES.includes(feature.token) ? ' on' : ''}" title="${escapeHtml(feature.desc)}"><input type="checkbox" data-feature="${feature.token}"${feature.group === 'base' ? ' checked' : ''}><span><strong>${escapeHtml(feature.token)}</strong> <small>${escapeHtml(feature.name)}</small></span></label>`).join('')}</div>
        <details class="factor-details">
          <summary>算子（默认全部启用）</summary>
          <div class="factor-checks" id="factorOperators">${OPERATORS.map(op => `<label class="factor-check on" title="${escapeHtml(op.desc)}"><input type="checkbox" data-operator="${op.token}" checked><span><strong>${escapeHtml(op.token)}</strong> <small>${escapeHtml(op.name)}</small></span></label>`).join('')}</div>
        </details>
      </div>
      <div class="factor-group">
        <h3>搜索参数</h3>
        <div class="factor-grid">
          <label class="factor-field"><span>搜索方式</span><select id="factorMode"><option value="random">快速随机搜索</option><option value="genetic">遗传进化搜索</option></select></label>
          <label class="factor-field"><span>候选数量</span><select id="factorCandidates"><option value="100">100</option><option value="300" selected>300</option><option value="500">500</option><option value="1000">1000</option></select></label>
          <label class="factor-field"><span>最大公式长度</span><select id="factorMaxLen"><option value="6">6</option><option value="8" selected>8</option><option value="12">12</option></select></label>
          <label class="factor-field"><span>随机种子</span><input id="factorSeed" type="number" step="1" value="${DEFAULTS.seed}"></label>
          <label class="factor-field"><span>最小交易次数</span><input id="factorMinTrades" type="number" min="1" step="1" value="${DEFAULTS.minTrades}"></label>
          <label class="factor-field"><span>训练 / 验证 / 测试</span><select id="factorTrainRatio">
            <option value="0.6" data-valid="0.2" selected>60% / 20% / 20%</option>
            <option value="0.7" data-valid="0.15">70% / 15% / 15%</option>
            <option value="0.5" data-valid="0.25">50% / 25% / 25%</option>
            <option value="0.8" data-valid="0.1">80% / 10% / 10%</option>
          </select></label>
          <label class="factor-field"><span>验证方式</span><select id="factorRunMode"><option value="single" selected>单次三段切分</option><option value="walkforward">真实滚动验证</option></select></label>
          <label class="factor-field"><span>参数寻优</span><select id="factorParamMode"><option value="off" selected>关闭（默认参数）</option><option value="grid">网格搜索</option><option value="random">随机采样</option></select></label>
        </div>
        <div class="factor-grid" id="factorParamFields" hidden style="margin-top:10px">
          <label class="factor-field"><span>最大参数组合</span><input id="factorParamMaxCombos" type="number" min="1" max="500" step="1" value="12"><small>训练段选参，验证筛选后冻结</small></label>
          <label class="factor-field"><span>Lookback 最小</span><input id="factorParamLookbackMin" type="number" min="5" max="500" step="1" value="30"></label>
          <label class="factor-field"><span>Lookback 最大</span><input id="factorParamLookbackMax" type="number" min="5" max="500" step="1" value="120"></label>
          <label class="factor-field"><span>Lookback 步长</span><input id="factorParamLookbackStep" type="number" min="1" max="500" step="1" value="30"></label>
          <label class="factor-field"><span>阈值最小</span><input id="factorParamThresholdMin" type="number" min="0" max="10" step="0.01" value="0.3"></label>
          <label class="factor-field"><span>阈值最大</span><input id="factorParamThresholdMax" type="number" min="0" max="10" step="0.01" value="1.2"></label>
          <label class="factor-field"><span>阈值步长</span><input id="factorParamThresholdStep" type="number" min="0.01" max="10" step="0.01" value="0.3"></label>
          <label class="factor-field"><span>最少交易最小</span><input id="factorParamMinTradesMin" type="number" min="1" max="10000" step="1" value="5"></label>
          <label class="factor-field"><span>最少交易最大</span><input id="factorParamMinTradesMax" type="number" min="1" max="10000" step="1" value="15"></label>
          <label class="factor-field"><span>最少交易步长</span><input id="factorParamMinTradesStep" type="number" min="1" max="10000" step="1" value="5"></label>
        </div>
        <div class="factor-grid" id="factorWfFields" hidden style="margin-top:10px">
          <label class="factor-field"><span>训练窗口（根）</span><input id="factorWfTrain" type="number" min="20" step="1" value="600"></label>
          <label class="factor-field"><span>测试窗口（根）</span><input id="factorWfTest" type="number" min="5" step="1" value="150"></label>
          <label class="factor-field"><span>滚动步长（根）</span><input id="factorWfStep" type="number" min="1" step="1" value="150"><small>必须不小于测试窗口，避免样本外重叠</small></label>
          <label class="factor-field"><span>预热期（根）</span><input id="factorWfWarmup" type="number" min="0" step="1" value="0"><small>0 = 自动取特征预热 + 滚动窗口</small></label>
        </div>
        <p class="factor-status">信号按所选周期收盘计算，下一根开盘成交并按合约 tick 取整；搜索只看训练段，参数寻优只在训练段选参，独立测试段需冻结后才评估。快速评分不执行 1m/Tick 撮合，精确复核在公式详情中提供。</p>
        <div class="factor-actions">
          <button type="button" class="factor-btn primary" id="factorStart">开始搜索</button>
          <button type="button" class="factor-btn" id="factorCancel" disabled>取消</button>
        </div>
        <p class="factor-status" id="factorStatus" role="status"></p>
        <progress class="factor-progress" id="factorProgress" max="100" value="0" hidden></progress>
      </div>
    </aside>

    <section class="factor-results">
      <section class="factor-card">
        <div class="factor-card-head">
          <div><span class="factor-eyebrow">RESULTS</span><h2>候选公式排行榜</h2><p id="factorSummary">设置完成后点击「开始搜索」。</p></div>
          <div class="factor-results-tools">
            <label>排序 <select id="factorSort">
              <option value="score">训练搜索分</option>
              <option value="screen">验证筛选分</option>
              <option value="net">训练净收益</option>
              <option value="drawdown">训练最大回撤</option>
              <option value="trades">交易次数</option>
              <option value="valid">验证集收益</option>
            </select></label>
            <label>筛选 <select id="factorFilter"><option value="all">全部候选</option><option value="pass">仅训练+验证通过</option><option value="unique">隐藏冗余候选</option></select></label>
          </div>
        </div>
        <div id="factorResults"><p class="factor-empty">还没有搜索结果。</p></div>
      </section>
      <section class="factor-card" id="factorDetail" hidden>
        <div class="factor-card-head"><div><span class="factor-eyebrow">DETAIL</span><h2>公式详情</h2><p id="factorDetailSub"></p></div></div>
        <div id="factorDetailBody"></div>
      </section>
      <section class="factor-card" id="factorCompareCard" hidden>
        <div class="factor-card-head"><div><span class="factor-eyebrow">COMPARE</span><h2>公式对比</h2><p id="factorCompareSub"></p></div></div>
        <div id="factorCompareBody"></div>
      </section>
      <section class="factor-card">
        <div class="factor-card-head">
          <div><span class="factor-eyebrow">HISTORY</span><h2>历史实验</h2><p>搜索结果会保存在本机，最多保留 30 条。</p></div>
        </div>
        <div id="factorHistory" class="factor-history-list"><p class="factor-empty">正在读取历史实验…</p></div>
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
    info.textContent = `${pfContractLabel(profile.symbol, micro)} · 每点 $${contract.pointValue} · 单边 $${contract.fee}/手`;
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
      $('factorRangeHint').textContent = `可用行情：${fmtTs(profile.first)} – ${fmtTs(profile.last)}`;
      return;
    }
    try {
      const range = strategyRangeFor(profile, $('factorRange').value);
      $('factorRangeHint').textContent = `预计区间：${fmtTs(range.startTs)} – ${fmtTs(range.endTs)}`;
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
    if (!profile) throw new Error('请先导入可用的本地行情');
    const periodMin = Math.max(1, Number($('factorPeriod').value) || 15);
    const range = strategyRangeFor(profile, $('factorRange').value, $('factorFrom').value, $('factorTo').value);
    const features = selectedFeatures();
    if (!features.length) throw new Error('请至少勾选一个特征');
    const operators = selectedOperators();
    if (!operators.length) throw new Error('请至少勾选一个算子');
    const pf = $('factorAccount').value === 'pf';
    const capital = pf ? PF_START_EQUITY : Number($('factorCapital').value);
    if (!pf && (!Number.isFinite(capital) || capital <= 0)) throw new Error('请输入有效的初始资金');
    const fee = Number($('factorFee').value);
    const slippage = Number($('factorSlippage').value);
    if (!Number.isFinite(fee) || fee < 0) throw new Error('手续费必须是非负数');
    if (!Number.isFinite(slippage) || slippage < 0) throw new Error('滑点必须是非负数');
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
    if (runMode === 'walkforward' && wfStepBars < wfTestBars) throw new Error('滚动步长必须不小于测试窗口，避免样本外区间重叠');
    const stopType = ['atr', 'points', 'none'].includes($('factorStopType')?.value) ? $('factorStopType').value : 'none';
    const stopValueRaw = Number($('factorStopValue')?.value);
    if (stopType !== 'none' && (!Number.isFinite(stopValueRaw) || stopValueRaw <= 0)) throw new Error('止损参数必须是正数');
    const stopValue = Number.isFinite(stopValueRaw) && stopValueRaw > 0 ? stopValueRaw : 2;
    if (pf && stopType === 'none') throw new Error('PF 真实复核需要选择 ATR 或固定点数止损模板');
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
        throw new Error(`参数寻优配置无效：${error?.message || error}`);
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
    if (!profile) throw new Error('找不到该实验使用的行情档案，请重新导入或选择其他档案');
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
    if (!result.bars.length) throw new Error('所选区间没有可用的 K 线数据');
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
    const correlation = state.run?.analyses?.correlation;
    const map = correlation && typeof correlation === 'object' ? correlation.summary?.duplicateOf : null;
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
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
      box.innerHTML = '<p class="factor-empty">还没有有效的滚动验证窗口结果。</p>';
      summary.textContent = '设置完成后点击「开始搜索」。';
      $('factorDetail').hidden = true;
      return;
    }
    const s = wf.summary || {};
    const invalidWindows = rawWindows.length - windows.length;
    const truncated = !!(s.windowDataTruncated || wf.truncated || wf.windowDataTruncated);
    const requestedWindows = Number(s.requestedWindows ?? wf.requestedWindows ?? windows.length);
    const retained = wf.retainedSummary && typeof wf.retainedSummary === 'object' ? wf.retainedSummary : null;
    const truncatedNote = truncated
      ? ` · 窗口明细已截断（保存 ${windows.length}/${requestedWindows}）`
      : '';
    const invalidNote = invalidWindows > 0 ? ` · 跳过异常窗口 ${invalidWindows}` : '';
    const fullLabel = truncated ? '完整回测汇总' : '滚动验证';
    summary.textContent = `${fullLabel} 合格 ${s.qualifiedWindows ?? s.completedWindows ?? 0}/${s.windows ?? windows.length} 窗口 · 跳过 ${Number(s.skippedWindows || 0)} · 空仓 ${Number(s.emptyWindows || 0)} · 样本外 ${signed(s.netPct, 2, '%')} · 交易 ${Number(s.trades || 0)}${run.stats?.evaluated ? ` · 实际评估 ${run.stats.evaluated} 个公式` : ''}${truncatedNote}${invalidNote}`;
    const retainedHtml = truncated && retained ? `<div class="factor-metrics" style="margin-bottom:12px">
      ${metricCell('保留明细窗口', String(Number(retained.windows || 0)))}
      ${metricCell('保留明细合格', `${Number(retained.qualifiedWindows || 0)}/${Number(retained.windows || 0)}`)}
      ${metricCell('保留明细跳过', String(Number(retained.skippedWindows || 0)))}
      ${metricCell('保留明细空仓', String(Number(retained.emptyWindows || 0)))}
      ${metricCell('保留明细交易', String(Number(retained.trades || 0)))}
      ${metricCell('保留明细净收益', `$${Number(retained.net || 0).toFixed(2)}`, true)}
    </div>
    <p class="factor-status">完整汇总来自全部 ${Number(s.windows ?? requestedWindows)} 个窗口；窗口明细仅保存前 ${windows.length} 个，以下表格与“保留明细”统计只基于已保存窗口，未保存窗口（第 ${windows.length + 1}–${requestedWindows} 个）的收益和交易不计入保留明细。</p>` : '';
    const rows = windows.map((win, index) => {
      const m = win.metrics && typeof win.metrics === 'object' ? win.metrics : {};
      const statusText = win.status === 'no_candidate'
        ? '无合格候选（跳过）'
        : (win.status === 'error'
          ? `评估失败：${String(win.error || '未知错误')}`
          : (win.metrics ? ((Number(win.metrics.trades) || 0) === 0 ? '已测试（空仓）' : '已冻结并测试') : String(win.error || '无候选')));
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
      ${metricCell('样本外净收益', signed(s.netPct, 2, '%'), true)}
      ${metricCell('期末权益', `$${Number(s.finalEquity || 0).toFixed(2)}`)}
      ${metricCell('最大回撤', `${(Number(s.maxDDPct || 0) * 100).toFixed(1)}%`)}
      ${metricCell('样本外交易', String(Number(s.trades || 0)))}
      ${metricCell('合格/总窗口', `${Number(s.qualifiedWindows ?? s.completedWindows ?? 0)}/${Number(s.windows ?? windows.length)}`)}
      ${metricCell('跳过窗口', `${Number(s.skippedWindows || 0)}（无候选 ${Number(s.noCandidateWindows || 0)} / 失败 ${Number(s.errorWindows || 0)}）`)}
      ${metricCell('空仓窗口', String(Number(s.emptyWindows || 0)))}
      ${metricCell('盈利窗口', `${Number(s.positiveWindows || 0)}/${Number(s.completedWindows || 0)}`)}
      ${metricCell('窗口均值', signed(s.avgWindowNetPct, 2, '%'), true)}
      ${metricCell('最差窗口', signed(s.minWindowNetPct, 2, '%'), true)}
      ${metricCell('手续费', `$${Number(s.fees || 0).toFixed(2)}`)}
    </div>
    ${retainedHtml}
    <canvas id="factorWfCurve" class="factor-curve" aria-label="滚动验证样本外权益曲线"></canvas>
    <div class="factor-table-wrap" style="margin-top:12px"><table class="factor-table"><thead><tr>
      <th>窗口</th><th>区间</th><th>冻结公式</th><th style="text-align:right">测试收益</th><th style="text-align:right">最大回撤</th><th style="text-align:right">交易</th><th>状态</th>
    </tr></thead><tbody>${rows}</tbody></table></div>
    <p class="factor-status">每个窗口独立搜索训练、验证筛选并冻结公式，再在后续测试窗评估；窗口边界按最后一根收盘平仓。预热 ${Number(wf.stats?.config?.warmupStart || 0)} 根 · 训练窗 ${Number(wf.stats?.config?.trainBars || 0)} 根 · 测试窗 ${Number(wf.stats?.config?.testBars || 0)} 根 · 步长 ${Number(wf.stats?.config?.stepBars || 0)} 根。${truncatedNote ? `窗口明细：保存 ${windows.length} / 请求 ${requestedWindows}（已截断，完整汇总与保留明细已分开显示）。` : ''}</p>`;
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
      box.innerHTML = '<p class="factor-empty">还没有搜索结果。</p>';
      summary.textContent = '设置完成后点击「开始搜索」。';
      $('factorDetail').hidden = true;
      return;
    }
    const passed = run.results.filter(candidatePassed).length;
    const list = sortedResults();
    const duplicates = duplicateMap();
    const redundantCount = Object.keys(duplicates).length;
    const rangeText = run.rangeInfo ? ` · 实际 ${Number(run.rangeInfo.bars || 0).toLocaleString()} 根` : '';
    summary.textContent = `找到 ${run.results.length} 个候选，${passed} 个训练+验证通过${redundantCount ? ` · 相关性标记冗余 ${redundantCount}` : ''}${run.stats?.evaluated ? ` · 实际评估 ${run.stats.evaluated} 个公式` : ''}${run.config?.periodMin ? ` · ${run.config.symbol} ${run.config.periodMin === 1440 ? '1D' : `${run.config.periodMin}m`}` : ''}${rangeText}`;
    if (!list.length) {
      box.innerHTML = '<p class="factor-empty">当前筛选条件下没有公式。</p>';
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
      const status = duplicateOf ? `冗余→${duplicateOf}` : (!item.passed ? '训练未通过' : (!item.validPassed ? '验证未通过' : (test ? '已冻结' : '待冻结')));
      return `<tr data-factor-id="${escapeHtml(item.id)}" class="${selected ? 'on' : ''}" title="${escapeHtml(reasons)}">
        <td class="num muted">#${index + 1}</td>
        <td class="compare-cell"><input type="checkbox" data-compare="${escapeHtml(item.id)}"${compared ? ' checked' : ''} aria-label="加入对比"></td>
        <td class="expr">${escapeHtml(item.expr || item.expression || '')}</td>
        <td class="num ${metricClass(item.score)}">${signed(item.score)}</td>
        <td class="num ${metricClass(train.netPct)}">${signed(train.netPct, 2, '%')}</td>
        <td class="num">${(Number(train.maxDDPct || 0) * 100).toFixed(1)}%</td>
        <td class="num">${Number(train.trades || 0)}</td>
        <td class="num ${metricClass(valid.netPct)}">${signed(valid.netPct, 2, '%')}</td>
        <td class="num ${metricClass(test?.netPct)}">${test ? signed(test.netPct, 2, '%') : '未冻结'}</td>
        <td><span class="status-chip${ok ? ' pass' : ''}">${escapeHtml(status)}</span></td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="factor-table-wrap"><table class="factor-table"><thead><tr>
      <th>排名</th><th>对比</th><th>公式</th><th style="text-align:right">训练分</th><th style="text-align:right">训练收益</th><th style="text-align:right">训练回撤</th><th style="text-align:right">训练交易</th><th style="text-align:right">验证收益</th><th style="text-align:right">独立测试</th><th>状态</th>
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
          setStatus('最多同时对比 2 个公式。', 'error');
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
    $('factorCompareSub').textContent = 'A / B 两条公式按相同区间和费用假设对比；曲线仅显示已通过/候选结果。';
    body.innerHTML = '<p class="factor-empty">正在计算对比数据…</p>';
    try {
      const [da, db] = [await detailFor(a), await detailFor(b)];
      if (state.compareIds.length !== 2) return;
      const block = (label, item, detail) => {
        const full = detail?.metrics?.full || item.metrics?.full || {};
        const train = detail?.metrics?.train || item.metrics?.train || {};
        const valid = detail?.metrics?.valid || item.metrics?.valid || {};
        const test = detail?.metrics?.test || frozenTestFor(item);
        return `<div class="factor-detail-block">
          <h3>${escapeHtml(label)} · ${escapeHtml(candidatePassed(item) ? '训练+验证通过' : '未通过')}</h3>
          <p class="factor-detail-expr">${escapeHtml(item.expr || item.expression || '')}</p>
          <div class="factor-metrics" style="margin-top:10px">
            ${metricCell('筛选区间收益', signed(full.netPct, 2, '%'), true)}
            ${metricCell('训练集收益', signed(train.netPct, 2, '%'), true)}
            ${metricCell('验证集收益', signed(valid.netPct, 2, '%'), true)}
            ${metricCell('独立测试', test ? signed(test.netPct, 2, '%') : '未冻结', true)}
            ${metricCell('验证夏普', Number(valid.sharpe || 0).toFixed(2))}
            ${metricCell('验证盈亏比', Number(valid.profitFactor || 0).toFixed(2))}
            ${metricCell('训练/验证交易', `${Number(train.trades || 0)} / ${Number(valid.trades || 0)}`)}
            ${metricCell('手续费', `$${Number(full.fees || 0).toFixed(2)}`)}
          </div>
        </div>`;
      };
      body.innerHTML = `<div class="factor-detail-grid">${block('A', a, da)}${block('B', b, db)}</div>
        <canvas id="factorCompareCurve" class="factor-curve" style="margin-top:12px" aria-label="对比权益曲线"></canvas>`;
      requestAnimationFrame(() => {
        try {
          drawCurve($('factorCompareCurve'), [
            { curve: da?.curve || [], color: '#8adeff', label: 'A' },
            { curve: db?.curve || [], color: '#f0b90b', label: 'B' },
          ]);
        } catch {}
      });
    } catch (error) {
      body.innerHTML = `<p class="factor-empty">对比计算失败：${escapeHtml(error?.message || error)}</p>`;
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
    setStatus('正在读取该实验的行情以计算详情…');
    const fetched = await fetchBarsFor(config);
    if (fetched.truncated) {
      throw new Error(`当前行情超过单次容量 ${BT_MAX_BARS.toLocaleString()} 根，无法重算详情；已保存的排行榜与快照仍可查看`);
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
      if (!detail.metrics) throw new Error('长区间详情结果无效');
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
    if (status === 'passed') return 'PF 通过';
    if (status === 'failed') return `PF 未通过（${result.exam?.reason || '规则失败'}）`;
    if (status === 'active') return '区间结束仍活跃';
    return 'PF 结果未知';
  }

  function pfResultHtml(result) {
    if (!result) return '';
    const exam = result.exam || {};
    const sum = result.sum || {};
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>真实 PF 规则复核（独立于资金近似初筛）</h3>
      <div class="factor-metrics">
        ${metricCell('考试状态', pfResultLabel(result))}
        ${metricCell('利润', exam.profit != null ? `$${Number(exam.profit).toFixed(2)}` : '—', true)}
        ${metricCell('目标', exam.target != null ? `$${Number(exam.target).toFixed(2)}` : '—')}
        ${metricCell('动态底线', exam.floor != null ? `$${Number(exam.floor).toFixed(2)}` : '—')}
        ${metricCell('拒绝订单', String(Number(exam.rejected || 0)))}
        ${metricCell('交易天数', String(Number(exam.tradingDays || 0)))}
        ${metricCell('精确成交', `${Number(result.closed || 0)} 平 / ${Number(result.open || 0)} 持仓`)}
        ${metricCell('精确净盈亏', sum.net != null ? signed(sum.net) : '—', true)}
        ${metricCell('精确最大回撤', sum.maxDD != null ? `$${Number(sum.maxDD).toFixed(2)}` : '—')}
        ${metricCell('一致性目标', exam.target != null ? `$${Number(exam.target).toFixed(2)}` : '—')}
        ${metricCell('最大单日盈利', exam.maxDailyProfit != null ? `$${Number(exam.maxDailyProfit).toFixed(2)}` : '—')}
      </div>
      <p class="factor-status">账户 ${escapeHtml(result.contractSymbol || '')} · 初始资金 $${Number(sum.initialCapital || PF_START_EQUITY).toFixed(0)} · 止损模板 ${escapeHtml(runStopText())} · 执行区间 ${escapeHtml(fmtTs(exam.execution?.from ?? result.range?.from ?? 0).slice(0, 16))} – ${escapeHtml(fmtTs(exam.execution?.to ?? result.range?.to ?? 0).slice(0, 16))} · 终止 ${escapeHtml(exam.reason || exam.execution?.endReason || '—')} · 精确复核只执行真实 PF 规则，不替代上方快速评分。</p>
    </div>`;
  }

  function recheckHtml(rechecks) {
    if (!rechecks || typeof rechecks !== 'object') return '';
    const entries = [['1m', rechecks['1m']], ['tick', rechecks.tick]].filter(([, value]) => value && typeof value === 'object');
    if (!entries.length) return '';
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>普通候选 1m / Tick 精确复核</h3>
      ${entries.map(([mode, item]) => {
    const quick = item.quick || {};
    const exact = item.exact || {};
    const diff = item.diff || {};
    const statusText = item.status === 'matched' ? '一致' : '存在差异';
    const range = item.exact?.range || item.range || {};
    return `<div style="margin-top:8px">
        <div class="factor-metrics">
          ${metricCell(`${mode === 'tick' ? 'Tick' : '1m'} 复核状态`, statusText)}
          ${metricCell('快速净收益', quick.net != null ? `$${Number(quick.net).toFixed(2)}` : '—', true)}
          ${metricCell('精确净收益', exact.net != null ? `$${Number(exact.net).toFixed(2)}` : '—', true)}
          ${metricCell('净收益差', diff.net != null ? signed(diff.net) : '—', true)}
          ${metricCell('快速/精确交易', `${Number(quick.trades ?? 0)} / ${Number(exact.trades ?? 0)}`)}
          ${metricCell('精确最大回撤', exact.maxDD != null ? `$${Number(exact.maxDD).toFixed(2)}` : '—')}
          ${metricCell('实际行情指纹', String(item.dataFingerprint || '—'))}
        </div>
        <p class="factor-status">执行区间 ${escapeHtml(fmtTs(range.from || 0).slice(0, 16))} – ${escapeHtml(fmtTs(range.to || 0).slice(0, 16))} · ${Number(range.total ?? 0).toLocaleString()} 根 · 撮合方式：${mode === 'tick' ? '真实 Tick' : '1m 精细'} · 精确复核结果独立保存。</p>
      </div>`;
  }).join('')}
    </div>`;
  }

  function runStopText() {
    const config = state.run?.config || {};
    if (config.stopType === 'atr') return `ATR × ${config.stopValue}`;
    if (config.stopType === 'points') return `固定 ${config.stopValue} 点`;
    return '无止损';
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
      button.title = '无法确定该品种的 Tick 行情';
      return;
    }
    const available = state.tickAvailability.get(symbol);
    if (available === true) {
      button.disabled = false;
      button.title = '使用真实逐笔 Tick 行情精确复核';
    } else if (available === false) {
      button.disabled = true;
      button.title = '本地暂无该品种 Tick 数据，请先在数据页导入同源逐笔 Tick';
    } else {
      button.disabled = true;
      button.title = '正在检查本地 Tick 数据…';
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
        const label = range === 'train' ? '训练' : (range === 'valid' ? '验证' : '独立测试');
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
          <td>${escapeHtml(item.reason || ((item.pearson?.value == null && item.rankIc?.value == null) ? '样本不足' : 'ok'))}</td>
        </tr>`);
      }
    }
    const mt = sum.multipleTesting || {};
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>FL-13 IC / Rank IC 预测能力分析</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell('分析状态', entry.status || '—')}
        ${metricCell('实际使用区间', (entry.usedRanges || []).join(' / ') || '—')}
        ${metricCell('多重检验', `${mt.method || 'BH-FDR'} α=${Number(mt.alpha ?? 0.05)}`)}
        ${metricCell('有效检验数', String(Number(mt.tests || 0)))}
        ${metricCell('版本', String(entry.version || '—'))}
        ${metricCell('样本截止下标', String(Number(sum.visibleEndIndex ?? entry.visibleEndIndex ?? 0)))}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>区间</th><th style="text-align:right">Horizon</th><th style="text-align:right">样本</th><th style="text-align:right">Pearson IC</th><th style="text-align:right">Rank IC</th><th style="text-align:right">ICIR</th><th style="text-align:right">正比例</th><th style="text-align:right">t (NW)</th><th style="text-align:right">q(FDR)</th><th>状态</th>
      </tr></thead><tbody>${rows.join('') || '<tr><td colspan="10" class="muted">暂无 IC 结果</td></tr>'}</tbody></table></div>
      <p class="factor-status">时间序列 IC：因子值对 log(close[t+h]/close[t]) 的预测相关性；未冻结仅覆盖训练/验证可见段，且 t+h 不超过区间边界；不进入搜索适应度。</p>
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
        ? (item.passed ? '通过' : '未通过门槛')
        : (item.status === 'partial' ? '部分可用'
          : (item.status === 'skipped' ? '跳过' : (item.status === 'insufficient_data' ? '数据不足' : '失败')));
      return `<tr>
        <td>${escapeHtml(item.symbol || '—')}${item.isPrimary ? '（主）' : ''}</td>
        <td>${escapeHtml(status)}</td>
        <td class="num ${metricClass(m.netPct)}">${m.netPct == null ? '—' : signed(m.netPct, 2, '%')}</td>
        <td class="num">${Number(m.trades ?? 0)}</td>
        <td class="num">${m.maxDDPct == null ? '—' : `${(Number(m.maxDDPct) * 100).toFixed(1)}%`}</td>
        <td class="num">${fmtNum(m.profitFactor, 2)}</td>
        <td class="num">${fmtNum(m.avgTrade, 2)}</td>
        <td>${escapeHtml(actual.startTs ? `${fmtTs(actual.startTs).slice(0, 16)} – ${fmtTs(actual.endTs).slice(0, 16)} · ${Number(actual.bars || 0)} 根` : '—')}</td>
        <td>${escapeHtml(String(item.reason || (item.warnings || []).join('；') || ''))}</td>
      </tr>`;
    }).join('');
    const blocked = entry.status === 'blocked';
    const score = stability.stabilityScore;
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>FL-10 跨品种验证（ES / NQ / GC）</h3>
      ${freshnessHtml(freshness)}
      ${blocked ? '<p class="factor-status error">请先冻结候选，再进行跨品种独立测试区间验证；未冻结时不会读取其他品种行情。</p>' : ''}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell('稳定性分', score == null ? '—' : `${score}（${stability.stabilityLabel || '—'}）`)}
        ${metricCell('盈利品种', `${Number(stability.positiveSymbols ?? 0)} / ${Number(stability.evaluated ?? 0)}`)}
        ${metricCell('通过品种', `${Number(stability.passed ?? 0)} / ${Number(stability.evaluated ?? 0)}`)}
        ${metricCell('部分可用', String(Number(stability.partialSymbols ?? 0)))}
        ${metricCell('平均净收益%', stability.meanNetPct == null ? '—' : signed(stability.meanNetPct, 2, '%'), true)}
        ${metricCell('最差品种', stability.worstNetPct == null ? '—' : signed(stability.worstNetPct, 2, '%'), true)}
        ${metricCell('缺失品种', (sum.missing || []).join(' / ') || '无')}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>品种</th><th>状态</th><th style="text-align:right">净收益%</th><th style="text-align:right">交易</th><th style="text-align:right">回撤</th><th style="text-align:right">盈亏比</th><th style="text-align:right">均笔</th><th>实际测试区间</th><th>原因/警告</th>
      </tr></thead><tbody>${rows || '<tr><td colspan="9" class="muted">没有可比较的目标品种</td></tr>'}</tbody></table></div>
      <p class="factor-status">按 UTC 映射独立测试区间，各品种使用自己的合约点值、手续费和 tickSize；测试前只作预热；连续合约跳空与节假日缺口保留原始行情，不做补值。跨品种结果不改变原品种搜索/冻结成绩。</p>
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
      <h3>FL-12 因子相关性分析与去重（实验候选池）</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell('候选池', `${Number(sum.candidateIds?.length ?? 0)} / ${Number(sum.candidatePoolRequested ?? sum.candidateIds?.length ?? 0)}`)}
        ${metricCell('有效独立代表', String(Number(sum.uniqueCandidates ?? 0)))}
        ${metricCell('标记冗余', String(Number(sum.redundantCandidates ?? duplicates.length)))}
        ${metricCell('聚类算法', String(sum.algorithm || 'complete-link'))}
        ${metricCell('阈值 因子/信号/收益', `${Number(sum.thresholds?.factor ?? 0)} / ${Number(sum.thresholds?.signal ?? 0)} / ${Number(sum.thresholds?.returns ?? 0)}`)}
        ${metricCell('抽样样本', `${Number(sum.samples ?? 0)}${sum.sampled ? `（步长 ${Number(sum.sampleStep || 1)}）` : ''}`)}
      </div>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>冗余组</th><th style="text-align:right">成员数</th><th>代表候选</th><th>组内候选</th>
      </tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">尚无冗余分组</td></tr>'}</tbody></table></div>
      <p class="factor-status">默认只对训练/验证阶段候选池计算，不按测试成绩选池；complete-link 阈值聚类避免链式合并；冗余候选只标记 duplicateOf，不删除原始结果、不修改评分。可在筛选器选择「隐藏冗余候选」。</p>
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
      <td>${escapeHtml((row.changed || ['基准']).join(', '))}</td>
      <td class="num">${Number(row.lookback)}</td>
      <td class="num">${Number(row.threshold)}</td>
      <td class="num">${Number(row.minTrades)}</td>
      <td class="num ${metricClass(row.net)}">${row.net == null ? '—' : `$${signed(row.net)}`}</td>
      <td class="num">${Number(row.trades ?? 0)}</td>
      <td class="num">${fmtNum(row.profitFactor, 2)}</td>
      <td class="num">${row.maxDDPct == null ? '—' : `${(Number(row.maxDDPct) * 100).toFixed(1)}%`}</td>
    </tr>`).join('') : '';
    return `<div class="factor-detail-block" style="margin-top:12px">
      <h3>FL-14 蒙特卡洛与稳健性测试</h3>
      ${freshnessHtml(freshness)}
      <div class="factor-metrics" style="margin-bottom:8px">
        ${metricCell('基准净收益', baseMetrics.net == null ? '—' : `$${signed(baseMetrics.net)}`, true)}
        ${metricCell('已平仓交易', String(Number(base.trades ?? baseMetrics.trades ?? 0)))}
        ${metricCell('Bootstrap 模式', `${String(boot.mode || '—')} · ${Number(boot.completed ?? 0)}/${Number(boot.iterations ?? 0)}`)}
        ${metricCell('净收益均值/中位', netDist.mean == null ? '—' : `$${Number(netDist.mean).toFixed(2)} / $${Number(netDist.median).toFixed(2)}`, true)}
        ${metricCell('净收益 5%/95%', netDist.p05 == null ? '—' : `$${Number(netDist.p05).toFixed(2)} ~ $${Number(netDist.p95).toFixed(2)}`)}
        ${metricCell('净收益 ≤ 0 概率', boot.summary?.probabilityNetNonPositive == null ? '—' : `${(Number(boot.summary.probabilityNetNonPositive) * 100).toFixed(1)}%`)}
        ${metricCell('最大回撤 中位/95%', bootSum.maxDrawdown?.median == null ? '—' : `$${Number(bootSum.maxDrawdown.median).toFixed(2)} / $${Number(bootSum.maxDrawdown.p95).toFixed(2)}`)}
        ${metricCell('参数平台', pertSum.plateau == null ? '—' : (pertSum.plateau ? '通过（≥60% 正收益）' : '未通过/样本不足'))}
      </div>
      ${boot.status === 'insufficient_data' ? `<p class="factor-status error">${escapeHtml((boot.warnings || []).join('；') || '交易样本不足，未生成蒙特卡洛结论')}</p>` : ''}
      <h3 style="margin-top:10px">成本敏感度（手续费 × 滑点）</h3>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>手续费倍数</th><th>滑点倍数</th><th style="text-align:right">手续费</th><th style="text-align:right">滑点</th><th style="text-align:right">净收益</th><th style="text-align:right">交易</th><th style="text-align:right">盈亏比</th><th style="text-align:right">回撤</th>
      </tr></thead><tbody>${costRows || '<tr><td colspan="8" class="muted">暂无成本网格结果</td></tr>'}</tbody></table></div>
      <h3 style="margin-top:10px">参数扰动（一次扰动一个冻结参数）</h3>
      <div class="factor-table-wrap"><table class="factor-table"><thead><tr>
        <th>扰动项</th><th style="text-align:right">Lookback</th><th style="text-align:right">Threshold</th><th style="text-align:right">MinTrades</th><th style="text-align:right">净收益</th><th style="text-align:right">交易</th><th style="text-align:right">盈亏比</th><th style="text-align:right">回撤</th>
      </tr></thead><tbody>${pertRows || '<tr><td colspan="8" class="muted">暂无参数扰动结果</td></tr>'}</tbody></table></div>
      <p class="factor-status">Bootstrap 默认 stationary/block 以保留连续亏损与波动聚集；成本为固定线性近似；参数扰动不修改冻结参数；交易数不足时明确拒绝输出误导性统计。研究结论不构成真实期望为正的证明。</p>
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
      ? `训练集未通过：${(candidate.reasons || []).join('；') || '未满足筛选条件'}`
      : (!validOk
        ? `验证集未通过：${(candidate.validReasons || []).join('；') || '未满足验证筛选条件'}`
        : (frozen ? '已冻结；独立测试集结果仅供最终评估，不参与公式生成。' : '训练+验证已通过；点击「冻结并测试」查看独立测试集结果。'));
    const tokens = (candidate.tokens || []).map(token => `<span class="factor-token">${escapeHtml(token)}</span>`).join('');
    const paramText = paramLabel(candidate.params || defaultParamsFromConfig(run?.config || {}));
    const trades = (analysis?.trades || []).slice(-30).reverse();
    const tradeHtml = trades.length ? `<div class="factor-trades">${trades.map(trade => `<div class="factor-trade-row">
      <span>${trade.side === 'long' ? '多' : '空'}</span>
      <span>${escapeHtml(fmtTs(trade.entryTime).slice(0, 16))}</span>
      <span>${escapeHtml(fmtTs(trade.exitTime).slice(0, 16))}</span>
      <b class="${metricClass(trade.pnl)}">${signed(trade.pnl)}</b>
    </div>`).join('')}</div>` : '<p class="factor-empty">没有已平仓成交记录。</p>';
    const previewRows = buildPreview(analysis, run?.bars);
    const previewHtml = previewRows.length ? `<div class="factor-trades" style="margin-top:8px">${previewRows.slice().reverse().map(row => `<div class="factor-trade-row">
      <span>${escapeHtml(fmtTs(row.time).slice(5, 16))}</span>
      <span>值 ${Number(row.value || 0).toFixed(4)}</span>
      <span>信号 ${row.signal > 0 ? '多' : row.signal < 0 ? '空' : '空仓'}</span>
      <b class="${metricClass(row.pos)}">${row.pos > 0 ? '持多' : row.pos < 0 ? '持空' : '空仓'}</b>
    </div>`).join('')}</div>` : '<p class="factor-empty">暂无最近信号预览。</p>';
    const split = analysis?.metrics?.split || candidate.metrics?.split || null;
    const splitTimes = analysis?.splitTimes || null;
    let splitText = '';
    if (split && run?.bars?.length) {
      const ts = idx => (idx >= 0 && idx < run.bars.length ? fmtTs(run.bars[idx].timestamp).slice(0, 16) : '—');
      splitText = ` · 训练 ${escapeHtml(ts(split.trainStart))} – ${escapeHtml(ts(split.trainEnd))} · 验证 ${escapeHtml(ts(split.validStart))} – ${escapeHtml(ts(split.validEnd))}${test ? ` · 测试 ${escapeHtml(ts(split.testStart))} – ${escapeHtml(ts(split.testEnd))}` : ''}`;
    } else if (splitTimes) {
      const ts = value => (value != null && Number.isFinite(Number(value)) ? fmtTs(Number(value)).slice(0, 16) : '—');
      splitText = ` · 训练 ${escapeHtml(ts(splitTimes.trainStartTs))} – ${escapeHtml(ts(splitTimes.trainEndTs))} · 验证 ${escapeHtml(ts(splitTimes.validStartTs))} – ${escapeHtml(ts(splitTimes.validEndTs))}${test ? ` · 测试 ${escapeHtml(ts(splitTimes.testStartTs))} – ${escapeHtml(ts(splitTimes.testEndTs))}` : ''}`;
    }
    const rangeText = snap
      ? `实际区间 ${escapeHtml(fmtTs(snap.actualStartTs || 0))} – ${escapeHtml(fmtTs(snap.actualEndTs || 0))} · ${Number(snap.bars || 0).toLocaleString()} 根${snap.longRange ? '（1m 长区间）' : ''} · 指纹 ${escapeHtml(String(snap.fingerprint || '—'))} · 引擎 ${escapeHtml(run?.versions?.engine || '—')}`
      : `区间 ${escapeHtml(fmtTs(run?.config?.startTs || 0))} – ${escapeHtml(fmtTs(run?.config?.endTs || 0))}`;
    const mismatch = run?.dataMismatch;
    const mismatchHtml = mismatch
      ? `<p class="factor-status error">当前行情与实验保存快照不一致（保存 ${escapeHtml(String(mismatch.saved?.fingerprint || '—'))} / 当前 ${escapeHtml(String(mismatch.current?.fingerprint || '—'))}）；不能继续冻结或复核，请恢复配置后重新运行新实验。</p>`
      : '';
    const versionMismatch = run?.versionMismatch;
    const versionHtml = versionMismatch
      ? `<p class="factor-status error">实验保存的引擎/公式版本与当前版本不一致（保存 ${escapeHtml(String(versionMismatch.saved?.engine || '—'))} / 当前 ${escapeHtml(String(versionMismatch.current?.engine || '—'))}）；旧记录不可继续冻结或复核，请重新运行新实验。</p>`
      : '';
    const legacyHtml = run?.legacyRecord
      ? '<p class="factor-status error">该历史实验缺少完整的行情/引擎版本快照，只能查看已保存结果，不能继续冻结或复核；请恢复配置后重新运行新实验。</p>'
      : '';
    const legacyRangeHtml = run?.legacyRange
      ? `<p class="factor-status">旧版快照缺少收盘覆盖边界，已按原始请求/周期边界恢复（${escapeHtml(run.legacyRange.source)}）；建议恢复配置后重跑为新实验。</p>`
      : '';
    const savedHtml = analysis?.saved ? '<p class="factor-status">正在显示实验保存时的冻结快照。</p>' : '';
    const openHtml = openPos
      ? ` · 期末未平仓：${openPos.side === 'long' ? '多' : '空'} @ ${Number(openPos.entryPrice).toFixed(2)}，浮动 ${signed(openPos.unrealized)}`
      : ' · 期末已空仓';
    const afterFreezeMetrics = test ? `
          ${metricCell('独立测试收益', signed(test.netPct, 2, '%'), true)}
          ${metricCell('测试最大回撤', `${(Number(test.maxDDPct || 0) * 100).toFixed(1)}%`)}
          ${metricCell('测试交易', String(Number(test.trades || 0)))}
          ${metricCell('测试夏普', Number(test.sharpe || 0).toFixed(2))}` : '';
    body.innerHTML = `<div class="factor-detail-grid">
      <div class="factor-detail-block">
        <h3>公式</h3>
        <p class="factor-detail-expr">${escapeHtml(candidate.expr || candidate.expression || '')}</p>
        <div class="factor-tokens">${tokens}</div>
        <p class="factor-status">执行参数：${escapeHtml(paramText)}</p>
        <div class="factor-actions">
          ${frozen ? '' : '<button type="button" class="factor-btn primary small" id="factorFreeze">冻结并测试</button>'}
          ${run?.config?.pf ? '<button type="button" class="factor-btn primary small" id="factorPfRecheck">精确 PF 复核</button>' : ''}
          <button type="button" class="factor-btn small" id="factorRecheck1m">1m 精细复核</button>
          <button type="button" class="factor-btn small" id="factorRecheckTick" disabled title="正在检查本地 Tick 数据…">Tick 精确复核</button>
          <button type="button" class="factor-btn small" id="factorIcBtn">IC / Rank IC</button>
          <button type="button" class="factor-btn small" id="factorCrossBtn">跨品种验证</button>
          <button type="button" class="factor-btn small" id="factorCorrelationBtn">相关性去重</button>
          <button type="button" class="factor-btn small" id="factorRobustnessBtn">稳健性测试</button>
          <button type="button" class="factor-btn small" id="factorAnalysisCancel" hidden>取消分析</button>
          <button type="button" class="factor-btn small" id="factorToPine">转成 Pine 策略</button>
          <button type="button" class="factor-btn small" id="factorCopyExpr">复制公式</button>
          <button type="button" class="factor-btn small" id="factorSaveLib">保存到 Pine 指标库</button>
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
        <h3>评分概览（训练 / 验证 / 独立测试）</h3>
        <div class="factor-metrics">
          ${metricCell('训练集收益', signed(train.netPct, 2, '%'), true)}
          ${metricCell('验证集收益', signed(valid.netPct, 2, '%'), true)}
          ${metricCell('训练搜索分', signed(candidate.score))}
          ${metricCell('验证筛选分', signed(candidate.screenScore ?? candidate.score))}
          ${metricCell('验证最大回撤', `${(Number(valid.maxDDPct || 0) * 100).toFixed(1)}%`)}
          ${metricCell('验证夏普', Number(valid.sharpe || 0).toFixed(2))}
          ${metricCell('验证盈亏比', Number(valid.profitFactor || 0).toFixed(2))}
          ${metricCell('训练/验证交易', `${Number(train.trades || 0)} / ${Number(valid.trades || 0)}`)}
          ${metricCell('验证稳定性', wf.foldCount ? `${wf.positiveFolds || 0}/${wf.foldCount} 折盈利` : '—')}
          ${metricCell('验证折均值', signed(wf.avgNetPct ?? valid.netPct, 2, '%'), true)}
          ${metricCell('已实现盈亏', signed(full.netRealized ?? full.net), true)}
          ${metricCell('浮动盈亏', signed(full.netUnrealized ?? 0), true)}
          ${metricCell('最终权益', `$${Number(full.finalEquity ?? 0).toFixed(2)}`)}
          ${metricCell('手续费', `$${Number(full.fees ?? 0).toFixed(2)}`)}
          ${afterFreezeMetrics}
        </div>
        <p class="factor-status">${rangeText}${splitText}${openHtml}</p>
        <p class="factor-status">${run?.config?.pf ? 'PF 50K 资金近似初筛（不执行 PF 规则）；真实 PF 规则请使用「精确 PF 复核」。' : '快速评分口径：收盘计算、下根开盘成交、按 tick 取整；期末不强制平仓。'}</p>
        <p class="factor-status">测试集结果：${test ? `${signed(test.netPct, 2, '%')} · ${Number(test.trades || 0)} 笔` : '未冻结（冻结后读取独立测试段）'}</p>
      </div>
    </div>
    ${pfResultHtml(pfResult)}
    ${recheckHtml(recheckResult)}
    ${icAnalysisHtml(icEntry, icFresh)}
    ${crossSymbolAnalysisHtml(crossEntry, crossFresh)}
    ${correlationAnalysisHtml(correlationEntry, correlationFresh)}
    ${robustnessAnalysisHtml(robustnessEntry, robustnessFresh)}
    <div class="factor-detail-block" style="margin-top:12px">
      <h3>权益曲线</h3>
      <canvas id="factorCurve" class="factor-curve" aria-label="因子权益曲线"></canvas>
      <h3 style="margin-top:12px">最近 20 根信号</h3>
      ${previewHtml}
      <h3 style="margin-top:12px">最近成交</h3>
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
      if (statusEl()) statusEl().textContent = '正在冻结公式并评估独立测试集…';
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
      if (!analysis?.ok) throw new Error(analysis?.error || '冻结评估失败');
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
          if (statusEl()) statusEl().textContent = `已冻结，但保存实验失败：${error?.message || error}`;
          return;
        }
      }
      if (statusEl()) statusEl().textContent = '独立测试集评估完成并已冻结。';
    } catch (error) {
      if (statusEl()) statusEl().textContent = `冻结失败：${error?.message || error}`;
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
        throw new Error('PF 真实复核需要选择 ATR 或固定点数止损模板');
      }
      if (statusEl()) statusEl().textContent = '正在按真实 PF 规则执行精确复核…';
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
      if (!result.ok) throw new Error(result.error || 'PF 精确复核失败');
      let actualFingerprint = actualInputFingerprint;
      if (run.longRange) {
        const range = result.range || null;
        const contentFingerprint = result.dataFingerprint ?? range?.fingerprint ?? null;
        if (!contentFingerprint) {
          throw new Error('PF 复核未返回实际行情内容指纹，无法校验数据版本，已中止；请重试或重跑新实验。');
        }
        actualFingerprint = contentFingerprint;
        if (savedSnapshot?.fingerprint && !contentFingerprintMatches(savedSnapshot, actualFingerprint)) {
          throw new Error(`PF 复核实际读取的行情内容与实验快照不一致（保存 ${savedSnapshot.fingerprint} / 实际 ${actualFingerprint}），已中止；请重跑新实验。`);
        }
        const info = run.rangeInfo || run.historyRecord?.dataSnapshot;
        const rangeMismatch = info && range && (
          (range.total != null && info.bars != null && Number(range.total) !== Number(info.bars)) ||
          (range.from != null && info.actualStartTs != null && Number(range.from) !== Number(info.actualStartTs)) ||
          (range.to != null && info.actualEndTs != null && Number(range.to) !== Number(info.actualEndTs))
        );
        if (rangeMismatch) {
          throw new Error('PF 复核读取的行情范围与实验快照不一致，已中止；请重新运行新实验。');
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
          if (statusEl()) statusEl().textContent = `复核完成，但保存实验失败：${error?.message || error}`;
          return;
        }
      }
      if (!isActive()) return;
      const analysis = state.frozen.get(candidate.id)?.analysis || state.detailCache.get(candidate.id) || analysisFromSnapshot(state.frozen.get(candidate.id)?.snapshot || { metrics: candidate.metrics, curve: [], trades: [] });
      renderDetailBody(candidate, analysis);
      if (statusEl()) statusEl().textContent = 'PF 真实规则复核完成。';
    } catch (error) {
      if (statusEl()) statusEl().textContent = `PF 精确复核失败：${error?.message || error}`;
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
      if (!['1m', 'tick'].includes(mode)) throw new Error('不支持的精确复核方式');
      const frozenNow = state.frozen.get(candidate.id);
      const frozenAnalysis = frozenNow?.analysis || (frozenNow?.snapshot ? analysisFromSnapshot(frozenNow.snapshot) : null);
      if (!frozenAnalysis?.metrics) throw new Error('请先「冻结并测试」后再执行 1m / Tick 精确复核。');
      const modeLabel = mode === 'tick' ? 'Tick 精确' : '1m 精细';
      if (statusEl()) statusEl().textContent = `正在执行 ${modeLabel}复核…`;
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
          throw new Error(`该品种（${tickSymbol}）没有导入真实 Tick 行情，无法执行 Tick 精确复核。`);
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
      if (!result.ok) throw new Error(result.error || '精确复核失败');
      let actualFingerprint = actualInputFingerprint;
      if (run.longRange) {
        const range = result.range || null;
        const contentFingerprint = result.dataFingerprint ?? range?.fingerprint ?? null;
        if (!contentFingerprint) {
          throw new Error('精确复核未返回实际行情内容指纹，无法校验数据版本，已中止；请重试或重跑新实验。');
        }
        actualFingerprint = contentFingerprint;
        if (savedSnapshot?.fingerprint && !contentFingerprintMatches(savedSnapshot, actualFingerprint)) {
          throw new Error(`精确复核实际读取的行情内容与实验快照不一致（保存 ${savedSnapshot.fingerprint} / 实际 ${actualFingerprint}），已中止；请重跑新实验。`);
        }
        const info = run.rangeInfo || run.historyRecord?.dataSnapshot;
        const rangeMismatch = info && range && (
          (range.total != null && info.bars != null && Number(range.total) !== Number(info.bars)) ||
          (range.from != null && info.actualStartTs != null && Number(range.from) !== Number(info.actualStartTs)) ||
          (range.to != null && info.actualEndTs != null && Number(range.to) !== Number(info.actualEndTs))
        );
        if (rangeMismatch) throw new Error('精确复核读取的行情范围与实验快照不一致，已中止；请重新运行新实验。');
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
          if (statusEl()) statusEl().textContent = `复核完成，但保存实验失败：${error?.message || error}`;
          return;
        }
      }
      if (!isActive()) return;
      const analysis = state.frozen.get(candidate.id)?.analysis ||
        state.detailCache.get(candidate.id) || frozenAnalysis;
      renderDetailBody(candidate, analysis);
      if (statusEl()) statusEl().textContent = `${modeLabel}复核完成。`;
    } catch (error) {
      if (statusEl()) statusEl().textContent = `精确复核失败：${error?.message || error}`;
    }
  }

  async function selectCandidate(id) {
    const run = state.run;
    const candidate = run?.results?.find(item => item.id === id);
    if (!candidate) return;
    state.selectedId = id;
    renderResults();
    $('factorDetail').hidden = false;
    $('factorDetailSub').textContent = '正在计算详情…';
    $('factorDetailBody').innerHTML = '<p class="factor-empty">正在计算权益曲线与成交明细…</p>';
    try {
      const analysis = await detailFor(candidate);
      if (state.selectedId !== id) return;
      if (!analysis?.ok) {
        renderDetailBody(candidate, null);
        $('factorDetailStatus').textContent = analysis?.error || '无法计算详情';
        return;
      }
      renderDetailBody(candidate, analysis);
    } catch (error) {
      if (state.selectedId !== id) return;
      renderDetailBody(candidate, null);
      const detailStatus = $('factorDetailStatus');
      if (detailStatus) detailStatus.textContent = `详情计算失败：${error?.message || error}`;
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
    if (!(barCount > 0)) throw new Error('缺少行情根数，无法确定相关性分析可见边界');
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
    if (!visible) throw new Error('无法确定相关性分析的训练/验证可见边界');
    return visible.visibleEndIndex;
  }

  async function runAnalysis(candidate, type) {
    const run = state.run;
    if (!run || !candidate) return;
    if (state.analysis) {
      setAnalysisStatus('已有分析任务正在运行，请等待完成或先取消。', 'error');
      return;
    }
    const labels = { ic: 'IC / Rank IC', crossSymbol: '跨品种验证', correlation: '相关性分析', robustness: '稳健性分析' };
    const label = labels[type] || '分析';
    const runToken = run.id;
    const isActive = () => state.run === run && state.run.id === runToken;
    try {
      const check = validateTokens(candidate.tokens, { features: run.config?.features?.length ? run.config.features : undefined });
      if (!check.ok) throw new Error(check.error);
      const frozen = !!frozenEntry(candidate.id) || !!frozenTestFor(candidate) || candidate.metrics?.test != null;
      if (type === 'crossSymbol' && !frozen) {
        throw new Error('请先「冻结并测试」候选，再执行跨品种独立测试区间验证。');
      }
      setAnalysisStatus(`正在准备 ${label}…`);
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
          throw new Error('缺少冻结后的独立测试时间范围，无法对齐跨品种测试区间。');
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
          throw new Error('候选不足 2 个，无法计算候选池相关性。');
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
        throw new Error(`未知分析类型：${type}`);
      }
      state.analysis = { id: null, type, candidateId: candidate.id, label, runId: run.id };
      const cancelBtn = $('factorAnalysisCancel');
      if (cancelBtn) cancelBtn.hidden = false;
      const result = await requestAnalysisWorker(run, payload, {
        onRequestId: requestId => { if (state.analysis) state.analysis.id = requestId; },
        onProgress: msg => {
          if (!isActive()) return;
          const extra = msg.phase === 'fetch' && msg.got != null ? ` 已读 ${Number(msg.got).toLocaleString()} 根` : '';
          setAnalysisStatus(`正在执行 ${label}…（${String(msg.phase || '处理中')}${extra}）`);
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
          setAnalysisStatus(`分析完成，但保存实验失败：${error?.message || error}`, 'error');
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
      setAnalysisStatus(`${label}完成（${result?.status || 'ok'}）${warningText}`, result?.status === 'error' || result?.status === 'blocked' ? 'error' : 'ok');
    } catch (error) {
      if (!isActive()) return;
      const cancelled = error?.name === 'Cancelled' || /取消/.test(String(error?.message || error));
      setAnalysisStatus(cancelled ? `${label}已取消。` : `${label}失败：${error?.message || error}`, cancelled ? '' : 'error');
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
      setAnalysisStatus(`正在取消 ${state.analysis.label}…`);
    } catch {}
  }

  async function copyExpression(candidate) {
    const text = candidate.expr || candidate.expression || '';
    try {
      await navigator.clipboard.writeText(text);
      const el = $('factorDetailStatus');
      if (el) el.textContent = '已复制公式';
    } catch {
      const el = $('factorDetailStatus');
      if (el) el.textContent = '复制失败，请手动选择表达式文本';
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
      if (el) el.textContent = '已保存到 Pine 指标库';
    } catch (error) {
      if (el) el.textContent = `保存到策略库失败：${error?.message || error}`;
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
      if (el) el.textContent = `生成 Pine 失败：${error?.message || error}`;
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
      if (el) el.textContent = `保存策略启动配置失败：${error?.message || error}`;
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
      box.innerHTML = '<p class="factor-empty">还没有历史实验。</p>';
      return;
    }
    const currentVersions = factorVersions();
    box.innerHTML = state.history.map(record => {
      const config = record.config || {};
      const best = record.results?.[0];
      const when = record.at ? fmtTs(record.at).slice(0, 16) : '—';
      const isWf = !!record.walkForward;
      const modeText = isWf ? '滚动验证' : (record.stats?.mode === 'genetic' ? '遗传搜索' : '随机搜索');
      const compatible = !!(record.versions && versionsCompatible(record.versions, currentVersions));
      const versionText = compatible ? ` · ${record.versions.engine}` : ' · 旧版本/需重跑';
      const dataText = record.dataSnapshot
        ? `${Number(record.dataSnapshot.bars || 0).toLocaleString()} 根 · ${String(record.dataSnapshot.fingerprint || '').slice(0, 12)}`
        : '旧记录无数据快照';
      const resultText = isWf
        ? `样本外 ${signed(record.walkForward?.summary?.netPct, 2, '%')} · 窗口 ${Number(record.walkForward?.summary?.completedWindows || 0)}/${Number(record.walkForward?.summary?.windows || 0)}`
        : `候选 ${Number(record.results?.length || 0)} · 最佳 ${best ? `${signed(best.score)}（${signed(best.metrics?.valid?.netPct, 2, '%')} 验证）` : '—'}`;
      const analysisCount = record.analyses
        ? Object.values(record.analyses).reduce((sum, value) => {
          if (!value || typeof value !== 'object') return sum;
          if (value.type) return sum + 1;
          return sum + Object.keys(value).length;
        }, 0)
        : 0;
      return `<div class="factor-history-row" data-history-id="${escapeHtml(record.id)}">
        <div><strong>${escapeHtml(`${config.symbol || ''} · ${config.periodMin === 1440 ? '1D' : `${config.periodMin || '?'}m`} · ${modeText}`)}</strong>
          <small>${escapeHtml(when)} · ${escapeHtml(resultText)} · ${escapeHtml(dataText)}${escapeHtml(versionText)}${record.frozen && Object.keys(record.frozen).length ? ` · 已冻结 ${Object.keys(record.frozen).length}` : ''}${analysisCount ? ` · 研究分析 ${analysisCount}` : ''}</small></div>
        <div class="factor-actions" style="margin-top:0">
          <button type="button" class="factor-btn small" data-history-view>查看结果</button>
          <button type="button" class="factor-btn small" data-history-restore>恢复配置</button>
          <button type="button" class="factor-btn small" data-history-rerun>重跑新实验</button>
          <button type="button" class="factor-btn small" data-history-delete>删除</button>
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
            setStatus('历史实验缺少可恢复配置，无法重跑；历史记录已保留，请手动新建实验。', 'error');
            return;
          }
          let persistedProfiles;
          try {
            persistedProfiles = await getProfiles();
          } catch (error) {
            if (state.busy || state.run !== initialRun) return;
            setStatus(`读取当前行情档案失败：${error?.message || error}`, 'error');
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
            setStatus(`恢复配置校验失败：${error?.message || error}`, 'error');
            return;
          }
          if (!restoredConfigMatches(record.config, nextConfig) ||
              $('factorProfile').value !== record.config.profileId ||
              $('factorPeriod').value !== String(Number(record.config.periodMin)) ||
              parseUtcLocal($('factorFrom').value) !== Number(record.config.startTs) ||
              parseUtcLocal($('factorTo').value) !== Number(record.config.endTs) ||
              nextConfig.profileId !== resolved.profile.id ||
              String(nextConfig.symbol || '') !== String(resolved.profile.symbol || '')) {
            setStatus('恢复后的配置与历史实验的档案、品种、周期或时间边界不一致，已中止重跑；历史记录已保留，请手动新建实验。', 'error');
            return;
          }
          const freshProfile = persistedProfiles.find(item => item && item.id === record.config.profileId);
          if (!freshProfile || freshProfile.id !== resolved.profile.id ||
              String(freshProfile.symbol || '') !== String(record.config.symbol || '')) {
            setStatus('历史实验使用的行情档案已删除或替换，无法重跑；历史记录已保留，请手动选择可用档案新建实验。', 'error');
            return;
          }
          setStatus('已恢复配置，正在用当前版本重跑为新实验…', 'ok');
          void startSearch();
        })();
      });
      row.querySelector('[data-history-delete]')?.addEventListener('click', async () => {
        try {
          state.history = await deleteFactorExperiment(id);
          renderHistory();
          setStatus('历史实验已删除。', 'ok');
        } catch (error) {
          setStatus(`删除失败：${error?.message || error}`, 'error');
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
      setStatus(`已载入历史滚动验证实验：${config.symbol || ''} ${config.periodMin || ''}m · 仅显示保存结果`, 'ok');
      return;
    }
    if (state.run.results.length) await selectCandidate(state.run.results[0].id);
    setStatus(`已载入历史实验：${config.symbol || ''} ${config.periodMin || ''}m${record.dataSnapshot?.fingerprint ? ` · 快照 ${String(record.dataSnapshot.fingerprint).slice(0, 12)}` : ' · 旧记录无数据快照'}`, 'ok');
  }

  function restoreConfig(config, { forRerun = false, profiles = state.profiles } = {}) {
    const resolved = resolveRestoreProfile(config, profiles);
    if (!resolved.ok) {
      setStatus(resolved.error, 'error');
      return resolved;
    }
    if (![...$('factorPeriod').options].some(o => o.value === String(resolved.periodMin))) {
      const error = `历史实验周期（${resolved.periodMin}m）不可用，无法恢复或重跑；历史记录已保留，请手动选择可用周期新建实验。`;
      setStatus(error, 'error');
      return { ok: false, error };
    }
    const rangeFrom = fmtLocalInput(resolved.startTs);
    const rangeTo = fmtLocalInput(resolved.endTs);
    if (parseUtcLocal(rangeFrom) !== resolved.startTs || parseUtcLocal(rangeTo) !== resolved.endTs) {
      const error = '历史实验时间边界无法按分钟精度完整恢复，已中止；历史记录已保留，请手动选择时间范围新建实验。';
      setStatus(error, 'error');
      return { ok: false, error };
    }
    if (!(resolved.startTs >= resolved.profile.first && resolved.endTs <= resolved.profile.last)) {
      const error = '历史实验时间边界已超出当前行情档案范围，无法按原区间恢复或重跑；历史记录已保留，请手动选择时间范围新建实验。';
      setStatus(error, 'error');
      return { ok: false, error };
    }
    try {
      strategyRangeFor(resolved.profile, 'custom', rangeFrom, rangeTo);
    } catch (error) {
      const message = `历史实验时间边界与当前行情不匹配：${error?.message || error}；历史记录已保留，请手动选择时间范围新建实验。`;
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
      const error = '恢复后的配置未能匹配历史实验的档案、周期或时间边界，已中止；历史记录已保留，请手动新建实验。';
      setStatus(error, 'error');
      return { ok: false, error };
    }
    setStatus('已恢复配置，点击「开始搜索」重新运行。', 'ok');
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
      pending.reject(new Error('Worker 已重置'));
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
            pending.reject(new Error(msg.error || (msg.type === 'analysisError' ? '分析计算失败' : '长区间计算失败')));
          } else pending.resolve(msg);
        }
        return;
      }
      if (msg.type === 'cancelled' && msg.requestId) {
        const pending = pendingLongRequests.get(msg.requestId);
        if (pending) {
          pendingLongRequests.delete(msg.requestId);
          const error = new Error('分析已取消');
          error.name = 'Cancelled';
          pending.reject(error);
        }
        return;
      }
      onMessage?.(msg, worker);
    };
    worker.onerror = event => {
      const error = new Error(event.message || 'Worker 出错');
      for (const [key, pending] of [...pendingLongRequests]) {
        pendingLongRequests.delete(key);
        pending.reject(error);
      }
      onMessage?.({ type: 'workerError', error: error.message || 'Worker 出错' }, worker);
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
    if (!profile) throw new Error('找不到该实验使用的行情档案');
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
    if (!current) throw new Error('长区间行情快照缺失');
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
      setStatus('搜索已取消。');
      return;
    }
    try { state.worker?.postMessage({ type: 'cancel', id: state.runId }); } catch {}
    setStatus('正在取消搜索…');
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
      setStatus(`读取当前行情档案失败：${error?.message || error}`, 'error');
      return;
    }
    if (state.busy || state.run !== initialRun || currentProfile()?.id !== config.profileId) return;
    const persistedProfile = persistedProfiles.find(item => item && item.id === config.profileId) || null;
    if (!persistedProfile || String(persistedProfile.symbol || '') !== String(config.symbol || '')) {
      setStatus('当前行情档案已删除、替换或与所选品种不一致，无法开始搜索；请重新选择可用档案。', 'error');
      return;
    }
    if (config.startTs < persistedProfile.first || config.endTs > persistedProfile.last) {
      setStatus('当前行情档案的覆盖区间已变化，请重新选择时间范围后再开始搜索。', 'error');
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
    setStatus('正在读取本地行情…');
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
          setStatus(`计算完成，但保存实验失败：${error?.message || error}`, 'error');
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
          setStatus(`Worker 出错：${msg.error || '未知错误'}`, 'error');
          return;
        }
        if (msg.id !== state.runId) return;
        if (msg.type === 'progress') {
          if (msg.phase === 'fetch') {
            setStatus(`长区间读取 1m 行情：已读 ${Number(msg.got || 0).toLocaleString()} 根…`);
            return;
          }
          if (msg.phase === 'features') { setStatus('正在计算特征矩阵…'); return; }
          if (msg.phase === 'walkforward') {
            const percent = msg.total ? Math.min(100, Math.round((msg.evaluated / msg.total) * 100)) : 0;
            progressEl.value = percent;
            const best = msg.best ? ` · 最佳 ${signed(msg.best.score)}` : '';
            setStatus(`滚动验证 窗口 ${msg.window}/${msg.windowCount}${msg.stage === 'tested' ? ' 测试完成' : ' 搜索中'} · ${Number(msg.evaluated || 0)}/${Number(msg.total || 0)} · ${percent}%${best}`);
            return;
          }
          const percent = msg.total ? Math.min(100, Math.round((msg.evaluated / msg.total) * 100)) : 0;
          progressEl.value = percent;
          const best = msg.best ? ` · 最佳 ${signed(msg.best.score)}` : '';
          setStatus(`搜索中 ${msg.evaluated}/${msg.total} · ${percent}%${best}`);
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
            setStatus(`滚动验证完成：${summary.completedWindows || 0}/${summary.windows || 0} 窗口，样本外 ${signed(summary.netPct, 2, '%')}，交易 ${Number(summary.trades || 0)} 笔。`, summary.netPct > 0 ? 'ok' : '');
            await persistRecord();
            return;
          }
          state.run.results = msg.candidates || [];
          state.run.stats = msg.stats || null;
          renderResults();
          void renderCompare();
          const passed = state.run.results.filter(candidatePassed).length;
          setStatus(`搜索完成：找到 ${state.run.results.length} 个候选，${passed} 个训练+验证通过${longRange ? ` · 1m 长区间 ${Number(state.run.rangeInfo?.bars || 0).toLocaleString()} 根` : ''}。`, passed ? 'ok' : '');
          if (state.run.results.length) {
            await persistRecord();
            await selectCandidate(state.run.results[0].id);
          }
        } else if (msg.type === 'cancelled') {
          clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          setStatus('搜索已取消。');
        } else if (msg.type === 'error') {
          clearWorker();
          progressEl.hidden = true;
          setBusy(false);
          setStatus(`搜索失败：${msg.error || '未知错误'}`, 'error');
        }
      };
      const worker = createWorkerInstance(handleSearchMessage);
      state.worker = worker;
      state.workerRunId = id;
      if (useLongRange) {
        if (!profile) throw new Error('找不到该实验使用的行情档案');
        const profileSnapshot = marketDataSnapshot(profile);
        const allProfiles = persistedProfiles.map(marketDataSnapshot);
        const profilesSnapshot = [profileSnapshot, ...allProfiles.filter(item => item.id !== profileSnapshot.id)];
        setStatus(`所选区间预计约 ${estimateRangeBars(config).toLocaleString()} 根 1m K 线，正在 Worker 中读取长区间并计算特征…`);
        worker.postMessage({
          type: 'search', id,
          longRange: { startTs: config.startTs, endTs: config.endTs },
          profileId: profile.id, profileSnapshot, profilesSnapshot, config,
        });
        return;
      }
      const fetched = await fetchBarsFor(config, {
        profile,
        onProgress: progress => setStatus(`正在读取行情：${Number(progress.got || 0).toLocaleString()} 根…`),
      });
      if (id !== state.runId) return;
      if (fetched.truncated) {
        disposeWorker();
        progressEl.hidden = true;
        setBusy(false);
        setStatus(`所选区间超过单次容量 ${BT_MAX_BARS.toLocaleString()} 根（已读取 ${fetched.bars.length.toLocaleString()} 根）；为避免静默截断，请缩短区间或提高周期后重试。`, 'error');
        return;
      }
      if (!profile || profile.id !== config.profileId) throw new Error('行情档案在读取期间发生变化，请重新选择后重试');
      const activeProfile = persistedProfiles.find(item => item && item.id === profile.id && item.symbol === profile.symbol) || null;
      if (!activeProfile) throw new Error('行情档案在读取期间已不可用，请重新选择后重试');
      let minuteSnapshot = null;
      if (config.pf && Number(config.periodMin) > 1) {
        setStatus('正在记录高周期 PF 实验的 1m 执行行情指纹…');
        minuteSnapshot = await captureMinuteSnapshot({ profile: activeProfile, bars: fetched.bars, config });
        if (id !== state.runId) return;
      }
      const latestProfile = persistedProfiles.find(item => item && item.id === config.profileId && item.symbol === profile.symbol) || null;
      if (!latestProfile) throw new Error('行情档案在读取期间已不可用，请重新选择后重试');
      state.run.profile = latestProfile;
      state.run.bars = fetched.bars;
      state.run.rangeInfo = buildDataSnapshot({ profile: latestProfile, config, fetched, barCount: fetched.bars.length, minuteSnapshot });
      state.run.longRangeChecked = true;
      const slowNote = fetched.bars.length > 200_000 ? '；K 线较多，搜索可能较慢，建议缩短区间或提高周期' : '';
      setStatus(`已读取 ${fetched.bars.length.toLocaleString()} 根 K 线（${config.runMode === 'walkforward' ? '滚动验证' : '三段切分'}），正在计算特征并搜索…${slowNote}`);
      worker.postMessage({ type: 'search', id, bars: fetched.bars, config });
    } catch (error) {
      if (id !== state.runId) return;
      disposeWorker();
      progressEl.hidden = true;
      setBusy(false);
      setStatus(`读取或搜索失败：${error?.message || error}`, 'error');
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
        option.textContent = '暂无可用行情';
        select.append(option);
        select.disabled = true;
        $('factorNoData').hidden = false;
        $('factorStart').disabled = true;
        setStatus('请先在数据页导入 ES / NQ / GC 本地行情。', 'error');
        return;
      }
      $('factorNoData').hidden = true;
      $('factorStart').disabled = false;
      syncAccount();
      syncProfile();
    } catch (error) {
      setStatus(`读取本地行情失败：${error?.message || error}`, 'error');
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
