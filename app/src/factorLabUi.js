// 因子实验室页面：配置实验、读取本地行情、调用 Worker 搜索、展示排行榜/详情/权益曲线，并导出 Pine 策略。
import { getProfiles } from './db.js';
import { escapeHtml } from './html.js';
import { PF_START_EQUITY, pfContractFor, pfContractLabel, pfSymbolSupported } from './propFirm.js';
import { fmtDay, fmtLocalInput, fmtTs } from './fmt.js';
import { STRATEGY_LAUNCH_KEY, parseUtcLocal, strategyRangeFor } from './strategyLaunch.js';
import { BT_MAX_BARS, fetchStrategyRange, periodTimeframe } from './backtest.js';
import { FEATURES, OPERATORS, DEFAULT_FEATURES, validateTokens } from './factorVocab.js';
import { computeFeatureMatrix } from './factorFeatures.js';
import { executeTokens } from './factorVm.js';
import { analyzeFactor } from './factorScore.js';
import { buildPineSource } from './factorPine.js';
import { loadFactorHistory, saveFactorExperiment, deleteFactorExperiment } from './factorStore.js';
import { drawCurve } from './pineStrategy.js';

const PERIODS = [
  ['1', '1m'], ['5', '5m'], ['15', '15m'], ['30', '30m'], ['60', '1h'], ['240', '4h'], ['1440', '1D'],
];

const DEFAULTS = {
  range: '90', period: '15', candidates: '300', maxLen: '8', seed: '42', minTrades: '10', trainRatio: '0.7',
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
          <label class="factor-field"><span>账户类型</span><select id="factorAccount"><option value="normal">普通策略账户</option><option value="pf">PF 50K 资金近似（不执行 PF 规则）</option></select><small>PF 选项仅按 50K 初始资金近似评分，不校验 PF 规则</small></label>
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
          <label class="factor-field"><span>训练 / 验证比例</span><select id="factorTrainRatio"><option value="0.7" selected>70% / 30%</option><option value="0.8">80% / 20%</option><option value="0.6">60% / 40%</option></select></label>
        </div>
        <p class="factor-status">信号按所选周期收盘计算，下一根开盘成交；1m 精细 / Tick 撮合暂未接入因子评分。评分用原始价格，Pine 回测按 tick 取整，结果可能有小幅差异。</p>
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
              <option value="score">综合分数</option>
              <option value="net">净收益</option>
              <option value="drawdown">最大回撤</option>
              <option value="trades">交易次数</option>
              <option value="valid">验证集收益</option>
            </select></label>
            <label>筛选 <select id="factorFilter"><option value="all">全部候选</option><option value="pass">仅已通过</option></select></label>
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
    compareIds: [],
    detailCache: new Map(),
    featureCache: new Map(),
  };
  let normalCapital = '100000';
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
    } else {
      if (!$('factorCapital').disabled) return;
      $('factorCapital').disabled = false;
      if ($('factorCapital').value === String(PF_START_EQUITY) && normalCapital) $('factorCapital').value = normalCapital;
    }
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
    const trainRatio = Number($('factorTrainRatio').value) || 0.7;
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
      features,
      operators,
      mode: $('factorMode').value === 'genetic' ? 'genetic' : 'random',
      candidates,
      maxLen,
      seed,
      minTrades,
      trainRatio,
      lookback: 60,
      threshold: 0.5,
      maxDDPct: 0.5,
    };
  }

  function scoreOptions(config, warmup = 0) {
    return {
      symbol: config.symbol,
      micro: !!config.micro,
      capital: config.capital,
      periodMin: config.periodMin,
      fee: config.fee,
      slippage: config.slippage,
      minTrades: config.minTrades,
      trainRatio: config.trainRatio,
      lookback: config.lookback ?? 60,
      threshold: config.threshold ?? 0.5,
      maxDDPct: config.maxDDPct ?? 0.5,
      pf: !!config.pf,
      warmup,
    };
  }

  async function fetchBarsFor(config, { onProgress } = {}) {
    const profile = state.profiles.find(item => item.id === config.profileId);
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
    if (!result.bars.length) throw new Error('所选区间没有可用的 K 线数据');
    return result;
  }

  function sortedResults() {
    const run = state.run;
    let list = (run?.results || []).slice();
    if (state.filter === 'pass') list = list.filter(item => item.passed);
    const num = (item, getter) => {
      const value = Number(getter(item));
      return Number.isFinite(value) ? value : 0;
    };
    const key = state.sort;
    list.sort((a, b) => {
      let diff = 0;
      if (key === 'net') diff = num(b, x => x.metrics?.full?.netPct) - num(a, x => x.metrics?.full?.netPct);
      else if (key === 'drawdown') diff = num(a, x => x.metrics?.full?.maxDDPct) - num(b, x => x.metrics?.full?.maxDDPct);
      else if (key === 'trades') diff = num(b, x => x.metrics?.full?.trades) - num(a, x => x.metrics?.full?.trades);
      else if (key === 'valid') diff = num(b, x => x.metrics?.valid?.netPct) - num(a, x => x.metrics?.valid?.netPct);
      else diff = num(b, x => x.score) - num(a, x => x.score);
      if (diff) return diff;
      if (!!b.passed !== !!a.passed) return (b.passed ? 1 : 0) - (a.passed ? 1 : 0);
      return num(b, x => x.score) - num(a, x => x.score);
    });
    return list;
  }

  function renderResults() {
    const run = state.run;
    const box = $('factorResults');
    const summary = $('factorSummary');
    if (!run || !run.results?.length) {
      box.innerHTML = '<p class="factor-empty">还没有搜索结果。</p>';
      summary.textContent = '设置完成后点击「开始搜索」。';
      $('factorDetail').hidden = true;
      return;
    }
    const passed = run.results.filter(item => item.passed).length;
    const list = sortedResults();
    summary.textContent = `找到 ${run.results.length} 个候选，${passed} 个通过验证${run.stats?.evaluated ? ` · 实际评估 ${run.stats.evaluated} 个公式` : ''}${run.config?.periodMin ? ` · ${run.config.symbol} ${run.config.periodMin === 1440 ? '1D' : `${run.config.periodMin}m`}` : ''}`;
    if (!list.length) {
      box.innerHTML = '<p class="factor-empty">当前筛选条件下没有公式。</p>';
      return;
    }
    const rows = list.map((item, index) => {
      const full = item.metrics?.full || {};
      const valid = item.metrics?.valid || {};
      const selected = item.id === state.selectedId;
      const compared = state.compareIds.includes(item.id);
      const reasons = (item.reasons || []).join('；');
      return `<tr data-factor-id="${escapeHtml(item.id)}" class="${selected ? 'on' : ''}" title="${escapeHtml(reasons)}">
        <td class="num muted">#${index + 1}</td>
        <td class="compare-cell"><input type="checkbox" data-compare="${escapeHtml(item.id)}"${compared ? ' checked' : ''} aria-label="加入对比"></td>
        <td class="expr">${escapeHtml(item.expr || item.expression || '')}</td>
        <td class="num ${metricClass(item.score)}">${signed(item.score)}</td>
        <td class="num ${metricClass(full.netPct)}">${signed(full.netPct, 2, '%')}</td>
        <td class="num">${(Number(full.maxDDPct || 0) * 100).toFixed(1)}%</td>
        <td class="num">${Number(full.trades || 0)}</td>
        <td class="num ${metricClass(valid.netPct)}">${signed(valid.netPct, 2, '%')}</td>
        <td><span class="status-chip${item.passed ? ' pass' : ''}">${item.passed ? '已通过' : '未通过'}</span></td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="factor-table-wrap"><table class="factor-table"><thead><tr>
      <th>排名</th><th>对比</th><th>公式</th><th style="text-align:right">分数</th><th style="text-align:right">净收益</th><th style="text-align:right">最大回撤</th><th style="text-align:right">交易</th><th style="text-align:right">验证集</th><th>状态</th>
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
        return `<div class="factor-detail-block">
          <h3>${escapeHtml(label)} · ${escapeHtml(item.passed ? '已通过' : '未通过')}</h3>
          <p class="factor-detail-expr">${escapeHtml(item.expr || item.expression || '')}</p>
          <div class="factor-metrics" style="margin-top:10px">
            ${metricCell('全区间收益', signed(full.netPct, 2, '%'), true)}
            ${metricCell('最大回撤', `${(Number(full.maxDDPct || 0) * 100).toFixed(1)}%`)}
            ${metricCell('夏普', Number(full.sharpe || 0).toFixed(2))}
            ${metricCell('盈亏比', Number(full.profitFactor || 0).toFixed(2))}
            ${metricCell('交易次数', String(Number(full.trades || 0)))}
            ${metricCell('训练集', signed(train.netPct, 2, '%'), true)}
            ${metricCell('验证集', signed(valid.netPct, 2, '%'), true)}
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

  function detailOptions(config, warmup) {
    return scoreOptions(config, warmup);
  }

  async function detailFor(candidate) {
    const run = state.run;
    if (!run) return null;
    const cacheKey = candidate.id;
    if (state.detailCache.has(cacheKey)) return state.detailCache.get(cacheKey);
    if (!run.bars) {
      setStatus('正在读取该实验的行情以计算权益曲线…');
      const fetched = await fetchBarsFor(run.config);
      run.bars = fetched.bars;
      if (fetched.truncated) setStatus('行情超过单次上限，已截取最近区间的 K 线。');
    }
    const check = validateTokens(candidate.tokens);
    if (!check.ok) throw new Error(check.error);
    const featureKey = [...candidate.features].sort().join(',');
    let matrix = state.featureCache.get(featureKey);
    if (matrix) {
      state.featureCache.delete(featureKey);
      state.featureCache.set(featureKey, matrix);
    } else {
      matrix = computeFeatureMatrix(run.bars, candidate.features);
      cacheSet(state.featureCache, featureKey, matrix, 4);
    }
    const values = executeTokens(candidate.tokens, matrix.series, matrix.length);
    const analysis = analyzeFactor(run.bars, values, detailOptions(run.config, check.warmup));
    const detail = analysis.ok ? { ...analysis, values, warmup: check.warmup } : analysis;
    cacheSet(state.detailCache, cacheKey, detail, 8);
    return detail;
  }

  function metricCell(label, value, arrow = false) {
    const cls = arrow ? metricClass(value) : '';
    return `<div class="factor-metric"><span>${escapeHtml(label)}</span><b class="${cls}">${value}</b></div>`;
  }

  function renderDetailBody(candidate, analysis) {
    const run = state.run;
    const full = analysis?.metrics?.full || candidate.metrics?.full || {};
    const train = analysis?.metrics?.train || candidate.metrics?.train || {};
    const valid = analysis?.metrics?.valid || candidate.metrics?.valid || {};
    const wf = analysis?.metrics?.walkForward || candidate.metrics?.walkForward || {};
    const body = $('factorDetailBody');
    $('factorDetail').hidden = false;
    $('factorDetailSub').textContent = candidate.passed ? '已通过验证，可继续检查权益曲线或转成 Pine 策略。' : `未通过：${(candidate.reasons || []).join('；') || '未满足筛选条件'}`;
    const tokens = (candidate.tokens || []).map(token => `<span class="factor-token">${escapeHtml(token)}</span>`).join('');
    const trades = (analysis?.trades || []).slice(-30).reverse();
    const tradeHtml = trades.length ? `<div class="factor-trades">${trades.map(trade => `<div class="factor-trade-row">
      <span>${trade.side === 'long' ? '多' : '空'}</span>
      <span>${escapeHtml(fmtTs(trade.entryTime).slice(0, 16))}</span>
      <span>${escapeHtml(fmtTs(trade.exitTime).slice(0, 16))}</span>
      <b class="${metricClass(trade.pnl)}">${signed(trade.pnl)}</b>
    </div>`).join('')}</div>` : '<p class="factor-empty">没有成交记录。</p>';
    const previewRows = [];
    if (analysis?.values && analysis?.signals && run?.bars?.length) {
      const bars = run.bars;
      for (let i = Math.max(0, bars.length - 20); i < bars.length; i++) {
        previewRows.push({
          time: bars[i].timestamp,
          value: Number(analysis.values[i]) || 0,
          signal: analysis.signals[i] || 0,
          pos: analysis.positions?.[i] || 0,
        });
      }
    }
    const previewHtml = previewRows.length ? `<div class="factor-trades" style="margin-top:8px">${previewRows.reverse().map(row => `<div class="factor-trade-row">
      <span>${escapeHtml(fmtTs(row.time).slice(5, 16))}</span>
      <span>值 ${row.value.toFixed(4)}</span>
      <span>信号 ${row.signal > 0 ? '多' : row.signal < 0 ? '空' : '空仓'}</span>
      <b class="${metricClass(row.pos)}">${row.pos > 0 ? '持多' : row.pos < 0 ? '持空' : '空仓'}</b>
    </div>`).join('')}</div>` : '<p class="factor-empty">暂无最近信号预览。</p>';
    body.innerHTML = `<div class="factor-detail-grid">
      <div class="factor-detail-block">
        <h3>公式</h3>
        <p class="factor-detail-expr">${escapeHtml(candidate.expr || candidate.expression || '')}</p>
        <div class="factor-tokens">${tokens}</div>
        <div class="factor-actions">
          <button type="button" class="factor-btn primary small" id="factorToPine">转成 Pine 策略</button>
          <button type="button" class="factor-btn small" id="factorCopyExpr">复制公式</button>
          <button type="button" class="factor-btn small" id="factorSaveLib">保存到 Pine 指标库</button>
        </div>
        <p class="factor-status" id="factorDetailStatus"></p>
      </div>
      <div class="factor-detail-block">
        <h3>评分概览</h3>
        <div class="factor-metrics">
          ${metricCell('全区间收益', signed(full.netPct, 2, '%'), true)}
          ${metricCell('最大回撤', `${(Number(full.maxDDPct || 0) * 100).toFixed(1)}%`)}
          ${metricCell('夏普', Number(full.sharpe || 0).toFixed(2))}
          ${metricCell('盈亏比', Number(full.profitFactor || 0).toFixed(2))}
          ${metricCell('交易次数', String(Number(full.trades || 0)))}
          ${metricCell('胜率', `${(Number(full.winRate || 0) * 100).toFixed(1)}%`)}
          ${metricCell('训练集', signed(train.netPct, 2, '%'), true)}
          ${metricCell('验证集', signed(valid.netPct, 2, '%'), true)}
          ${metricCell('验证稳定性', wf.foldCount ? `${wf.positiveFolds || 0}/${wf.foldCount} 折盈利` : '—')}
          ${metricCell('验证折均值', signed(wf.avgNetPct ?? valid.netPct, 2, '%'), true)}
        </div>
        <p class="factor-status">区间 ${escapeHtml(fmtTs(run?.config?.startTs || 0))} – ${escapeHtml(fmtTs(run?.config?.endTs || 0))} · 手续费 $${Number(full.fees ?? 0).toFixed(2)}${run?.config?.pf ? ' · PF 50K 资金近似（不执行 PF 规则；转 Pine 按普通账户执行）' : ''}</p>
      </div>
    </div>
    <div class="factor-detail-block" style="margin-top:12px">
      <h3>权益曲线</h3>
      <canvas id="factorCurve" class="factor-curve" aria-label="因子权益曲线"></canvas>
      <h3 style="margin-top:12px">最近 20 根信号</h3>
      ${previewHtml}
      <h3 style="margin-top:12px">最近成交</h3>
      ${tradeHtml}
    </div>`;
    $('factorToPine').addEventListener('click', () => launchPine(candidate));
    $('factorCopyExpr').addEventListener('click', () => copyExpression(candidate));
    $('factorSaveLib').addEventListener('click', () => { void saveToPineLibrary(candidate); });
    if (analysis?.curve?.length) {
      requestAnimationFrame(() => {
        try { drawCurve($('factorCurve'), analysis.curve); } catch {}
      });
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
      const src = buildPineSource(candidate, {
        name: candidate.name,
        capital: config.capital,
        fee: config.fee,
        slippage: config.slippage,
        pointValue,
        warmup: check.warmup,
        lookback: config.lookback ?? 60,
        threshold: config.threshold ?? 0.5,
      });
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
      src = buildPineSource(candidate, {
        name: candidate.name,
        capital: config.capital,
        fee: config.fee,
        slippage: config.slippage,
        pointValue,
        warmup: check.ok ? check.warmup : 0,
        lookback: config.lookback ?? 60,
        threshold: config.threshold ?? 0.5,
      });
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
      startTs: config.startTs,
      endTs: config.endTs,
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
    box.innerHTML = state.history.map(record => {
      const config = record.config || {};
      const best = record.results?.[0];
      const when = record.at ? fmtTs(record.at).slice(0, 16) : '—';
      return `<div class="factor-history-row" data-history-id="${escapeHtml(record.id)}">
        <div><strong>${escapeHtml(`${config.symbol || ''} · ${config.periodMin === 1440 ? '1D' : `${config.periodMin || '?'}m`} · ${record.stats?.mode === 'genetic' ? '遗传搜索' : '随机搜索'}`)}</strong>
          <small>${escapeHtml(when)} · 候选 ${Number(record.results?.length || 0)} · 最佳 ${best ? `${signed(best.score)}（${signed(best.metrics?.valid?.netPct, 2, '%')} 验证）` : '—'}</small></div>
        <div class="factor-actions" style="margin-top:0">
          <button type="button" class="factor-btn small" data-history-view>查看结果</button>
          <button type="button" class="factor-btn small" data-history-restore>恢复配置</button>
          <button type="button" class="factor-btn small" data-history-delete>删除</button>
        </div>
      </div>`;
    }).join('');
    box.querySelectorAll('[data-history-id]').forEach(row => {
      const id = row.dataset.historyId;
      const record = state.history.find(item => item.id === id);
      row.querySelector('[data-history-view]')?.addEventListener('click', () => viewHistory(record));
      row.querySelector('[data-history-restore]')?.addEventListener('click', () => restoreConfig(record?.config));
      row.querySelector('[data-history-delete]')?.addEventListener('click', async () => {
        state.history = await deleteFactorExperiment(id);
        renderHistory();
      });
    });
  }

  async function viewHistory(record) {
    if (!record) return;
    const config = record.config || {};
    state.run = { id: record.id, config, profile: state.profiles.find(p => p.id === config.profileId), bars: null,
      results: record.results || [], stats: record.stats || null };
    state.selectedId = null;
    state.compareIds = [];
    state.detailCache.clear();
    state.featureCache.clear();
    renderResults();
    void renderCompare();
    if (state.run.results.length) await selectCandidate(state.run.results[0].id);
    setStatus(`已载入历史实验：${config.symbol || ''} ${config.periodMin || ''}m`, 'ok');
  }

  function restoreConfig(config) {
    if (!config || typeof config !== 'object') return;
    if (state.profiles.some(item => item.id === config.profileId)) $('factorProfile').value = config.profileId;
    if ([...$('factorPeriod').options].some(o => o.value === String(config.periodMin))) $('factorPeriod').value = String(config.periodMin);
    if (Number.isFinite(config.startTs) && Number.isFinite(config.endTs)) {
      $('factorRange').value = 'custom';
      $('factorFrom').value = fmtLocalInput(config.startTs);
      $('factorTo').value = fmtLocalInput(config.endTs);
    }
    if (config.pf) $('factorAccount').value = 'pf';
    if (config.capital != null) {
      if (config.pf) normalCapital = String(config.capital === PF_START_EQUITY ? normalCapital : config.capital);
      else { $('factorCapital').value = String(config.capital); normalCapital = String(config.capital); }
    }
    if (config.micro) $('factorContract').value = 'micro';
    if (config.fee != null) { $('factorFee').value = String(config.fee); $('factorFee').dataset.edited = '1'; }
    if (config.slippage != null) $('factorSlippage').value = String(config.slippage);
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
    if (config.trainRatio != null && [...$('factorTrainRatio').options].some(o => o.value === String(config.trainRatio))) $('factorTrainRatio').value = String(config.trainRatio);
    syncAccount();
    syncProfile();
    setStatus('已恢复配置，点击「开始搜索」重新运行。', 'ok');
    $('factorSettings')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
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
    let config;
    try {
      config = readConfig();
    } catch (error) {
      setStatus(error.message || String(error), 'error');
      return;
    }
    const id = ++state.runId;
    state.selectedId = null;
    state.compareIds = [];
    state.detailCache.clear();
    state.featureCache.clear();
    state.run = { id, config, profile: currentProfile(), bars: null, results: [], stats: null };
    setBusy(true);
    $('factorDetail').hidden = true;
    $('factorCompareCard').hidden = true;
    setStatus('正在读取本地行情…');
    progressEl.hidden = false;
    progressEl.value = 0;
    try {
      const fetched = await fetchBarsFor(config, {
        onProgress: progress => setStatus(`正在读取行情：${Number(progress.got || 0).toLocaleString()} 根…`),
      });
      if (id !== state.runId) return;
      state.run.bars = fetched.bars;
      const truncatedNote = fetched.truncated ? '（超过单次上限，已截取最近区间）' : '';
      const slowNote = fetched.bars.length > 200_000 ? '；K 线较多，搜索可能较慢，建议缩短区间或提高周期' : '';
      setStatus(`已读取 ${fetched.bars.length.toLocaleString()} 根 K 线，正在计算特征并搜索…${truncatedNote}${slowNote}`);
      const worker = new Worker(new URL('./factorWorker.js', import.meta.url), { type: 'module' });
      state.worker = worker;
      worker.onmessage = async (event) => {
        const msg = event.data || {};
        if (msg.id !== state.runId) return;
        if (msg.type === 'progress') {
          if (msg.phase === 'features') { setStatus('正在计算特征矩阵…'); return; }
          const percent = msg.total ? Math.min(100, Math.round((msg.evaluated / msg.total) * 100)) : 0;
          progressEl.value = percent;
          const best = msg.best ? ` · 最佳 ${signed(msg.best.score)}` : '';
          setStatus(`搜索中 ${msg.evaluated}/${msg.total} · ${percent}%${best}`);
        } else if (msg.type === 'result') {
          worker.terminate();
          state.worker = null;
          state.run.results = msg.candidates || [];
          state.run.stats = msg.stats || null;
          state.run.featureWarmup = msg.featureWarmup;
          progressEl.hidden = true;
          setBusy(false);
          state.compareIds = [];
          renderResults();
          void renderCompare();
          const passed = state.run.results.filter(item => item.passed).length;
          setStatus(`搜索完成：找到 ${state.run.results.length} 个候选，${passed} 个通过验证。`, passed ? 'ok' : '');
          if (state.run.results.length) {
            await selectCandidate(state.run.results[0].id);
            const record = {
              id: `exp-${Date.now().toString(36)}`,
              at: Date.now(),
              config: state.run.config,
              stats: state.run.stats,
              results: state.run.results.slice(0, 20),
            };
            state.history = await saveFactorExperiment(record);
            renderHistory();
          }
        } else if (msg.type === 'cancelled') {
          worker.terminate();
          state.worker = null;
          progressEl.hidden = true;
          setBusy(false);
          setStatus('搜索已取消。');
        } else if (msg.type === 'error') {
          worker.terminate();
          state.worker = null;
          progressEl.hidden = true;
          setBusy(false);
          setStatus(`搜索失败：${msg.error || '未知错误'}`, 'error');
        }
      };
      worker.onerror = (event) => {
        worker.terminate();
        state.worker = null;
        progressEl.hidden = true;
        setBusy(false);
        setStatus(`Worker 出错：${event.message || '未知错误'}`, 'error');
      };
      worker.postMessage({ type: 'search', id, bars: fetched.bars, config });
    } catch (error) {
      if (id !== state.runId) return;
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
  $('factorFee').addEventListener('input', () => { $('factorFee').dataset.edited = '1'; });
  root.querySelectorAll('.factor-check input').forEach(input => {
    input.addEventListener('change', () => input.closest('.factor-check')?.classList.toggle('on', input.checked));
  });
  $('factorStart').addEventListener('click', () => { void startSearch(); });
  $('factorCancel').addEventListener('click', cancelSearch);
  $('factorSort').addEventListener('change', () => { state.sort = $('factorSort').value; renderResults(); });
  $('factorFilter').addEventListener('change', () => { state.filter = $('factorFilter').value; renderResults(); });

  setBusy(false);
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
