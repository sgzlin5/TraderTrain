import { getProfiles, kvGet } from './db.js';
import { pineDataSymbol } from './pineCore.js';
import { PF_START_EQUITY, pfContractFor, pfContractLabel, pfSymbolSupported } from './propFirm.js';
import { fmtDay, fmtLocalInput, fmtTs } from './fmt.js';
import { STRATEGY_LAUNCH_ERROR, STRATEGY_LAUNCH_KEY, hasStrategyDeclaration, parseUtcLocal, strategyRangeFor } from './strategyLaunch.js';
import { createStrategyEditor } from './strategyEditor.js';
import { confirmWithKit } from './confirmKit.js';

const PERIODS = [
  ['1', '1m'], ['5', '5m'], ['15', '15m'], ['30', '30m'], ['60', '1h'],
  ['240', '4h'], ['1440', '1D'], ['10080', '1W'], ['43200', '1M'],
];

export function mountStrategySetup(root) {
  root.innerHTML = `<form id="dbStrategyForm" class="db-new-fields db-strategy-form db-section" novalidate>
    <header class="db-strategy-head">
      <div>
        <span class="db-pf-eyebrow">STRATEGY BACKTEST</span>
        <h2>回测设置</h2>
        <p>选择要回测的品种、时间范围和账户规模，点击「开始回测」后载入图表并自动运行。</p>
      </div>
      <div class="db-strategy-head-actions">
        <a class="db-strategy-link" href="factor.html">从因子实验室生成策略</a>
      </div>
    </header>
    <div class="db-new-grid">
      <label>品种 / 行情<select id="dbStrategyProfile" required></select><small id="dbStrategyCoverage"></small></label>
      <label>策略名称<input id="dbStrategyName" maxlength="80" placeholder="例如：SMA Cross"></label>
    </div>
    <div class="db-strategy-source">
      <div class="db-strategy-source-head">
        <div><strong>策略源码</strong><small>需包含 strategy()，支持 v5/v6</small></div>
        <div class="db-strategy-source-actions">
          <button id="dbStrategyEdit" class="db-strategy-link primary" type="button">编辑代码</button>
        </div>
      </div>
      <div class="db-strategy-summary">
        <strong id="dbStrategyCardName">尚未填写策略源码</strong>
        <span id="dbStrategyCardMeta">点击「编辑代码」粘贴 Pine 策略源码</span>
      </div>
      <textarea id="dbStrategySrc" hidden></textarea>
    </div>
    <div class="db-new-grid">
      <label>回测周期<select id="dbStrategyPeriod">${PERIODS.map(([value, text]) => `<option value="${value}"${value === '1' ? ' selected' : ''}>${text}</option>`).join('')}</select></label>
      <label>回测时间<select id="dbStrategyRange">
        <option value="7">近 1 周</option>
        <option value="30">近 1 月</option>
        <option value="90" selected>近 3 月</option>
        <option value="180">近 6 月</option>
        <option value="365">近 1 年</option>
        <option value="all">全部历史</option>
        <option value="custom">自定义…</option>
      </select></label>
    </div>
    <div class="db-new-grid" id="dbStrategyCustom" hidden>
      <label>开始时间（UTC）<input id="dbStrategyFrom" type="datetime-local" step="60"></label>
      <label>结束时间（UTC）<input id="dbStrategyTo" type="datetime-local" step="60"></label>
    </div>
    <p class="db-strategy-hint" id="dbStrategyRangeHint"></p>
    <div class="db-new-grid">
      <label>账户类型<select id="dbStrategyAccount">
        <option value="normal">普通策略账户</option>
        <option value="pf">PF 50K 模拟</option>
      </select></label>
      <label>初始资金（USD）<input id="dbStrategyCapital" type="number" min="1" step="1000" value="100000" required></label>
    </div>
    <div class="db-new-grid">
      <label>合约规格<select id="dbStrategyContract">
        <option value="standard">标准合约</option>
        <option value="micro">Micro 微型</option>
      </select><small id="dbStrategyContractInfo"></small></label>
      <div class="db-strategy-checks">
        <span class="db-strategy-checks-label">撮合</span>
        <div class="db-strategy-check-list">
          <label class="db-strategy-check"><input id="dbStrategyMagnifier" type="checkbox"><span><strong>1m 精细撮合</strong><small>大于 1m 周期使用原始 1m K 线撮合</small></span></label>
          <label class="db-strategy-check"><input id="dbStrategyTick" type="checkbox"><span><strong>Tick 撮合</strong><small>需导入同源逐笔 Tick，支持 1h 及以下周期</small></span></label>
        </div>
      </div>
    </div>
    <p id="dbStrategyStatus" class="db-strategy-status" role="status"></p>
    <footer class="db-new-actions db-strategy-actions">
      <a href="dashboard.html" id="dbStrategyCancel">返回控制台</a>
      <button type="submit" id="dbStrategySubmit" disabled>开始回测</button>
    </footer>
  </form>
  <p id="dbStrategyNoData" class="db-setup-no-data" hidden>请先到<a href="dashboard.html#data">数据页</a>导入回测使用的行情。</p>`;

  const $ = id => root.querySelector(`#${id}`);
  const form = $('dbStrategyForm');
  const profileEl = $('dbStrategyProfile');
  const nameEl = $('dbStrategyName');
  const srcEl = $('dbStrategySrc');
  const periodEl = $('dbStrategyPeriod');
  const rangeEl = $('dbStrategyRange');
  const fromEl = $('dbStrategyFrom');
  const toEl = $('dbStrategyTo');
  const accountEl = $('dbStrategyAccount');
  const capitalEl = $('dbStrategyCapital');
  const contractEl = $('dbStrategyContract');
  const magnifierEl = $('dbStrategyMagnifier');
  const tickEl = $('dbStrategyTick');
  const statusEl = $('dbStrategyStatus');
  const submitEl = $('dbStrategySubmit');
  const customEl = $('dbStrategyCustom');
  const cardName = $('dbStrategyCardName');
  const cardMeta = $('dbStrategyCardMeta');
  let profiles = [];
  let normalCapital = capitalEl.value || '100000';
  let tickAvailable = false;
  let tickCheckSeq = 0;
  const TICK_HINT_ON = '已检测到本地 Tick 数据，支持 1h 及以下周期';
  const TICK_HINT_OFF = '本地暂无 Tick 数据，请先到数据页导入';
  const TICK_TITLE_ON = '需在数据页导入同源的逐笔 Tick 行情，支持 1h 及以下周期';
  const TICK_TITLE_OFF = '本地暂无该品种 Tick 数据，无法启用 Tick 撮合';
  tickEl.disabled = true;

  const current = () => profiles.find(profile => profile.id === profileEl.value) || null;

  async function syncTickAvailability() {
    const seq = ++tickCheckSeq;
    const profile = current();
    const label = tickEl.closest('.db-strategy-check');
    const hint = label?.querySelector('small');
    tickAvailable = false;
    tickEl.disabled = true;
    label?.classList.add('unavailable');
    label?.setAttribute('aria-disabled', 'true');
    if (!profile) {
      tickEl.checked = false;
      if (hint) hint.textContent = '请先选择可用行情';
      if (label) label.title = '请先选择可用的本地行情';
      return;
    }
    let hasTick = false;
    try {
      const ticks = await kvGet(`ticks:${pineDataSymbol(profile.symbol)}`);
      hasTick = Array.isArray(ticks) && ticks.length > 0;
    } catch {
      hasTick = false;
    }
    if (seq !== tickCheckSeq) return;
    tickAvailable = hasTick;
    if (!hasTick) {
      tickEl.checked = false;
      tickEl.disabled = true;
      label?.classList.add('unavailable');
      label?.setAttribute('aria-disabled', 'true');
      if (hint) hint.textContent = TICK_HINT_OFF;
      if (label) label.title = TICK_TITLE_OFF;
      return;
    }
    tickEl.disabled = false;
    label?.classList.remove('unavailable');
    label?.removeAttribute('aria-disabled');
    if (hint) hint.textContent = TICK_HINT_ON;
    if (label) label.title = TICK_TITLE_ON;
  }
  const say = (message = '', error = false) => {
    statusEl.textContent = message;
    statusEl.hidden = !message;
    statusEl.classList.toggle('db-new-error', error);
  };
  const rangeLabel = profile => `${fmtDay(profile.first)} → ${fmtDay(profile.last)}（UTC）`;

  function renderStrategyCard() {
    const src = srcEl.value || '';
    const name = nameEl.value.trim();
    const hasSrc = !!src.trim();
    const ok = hasStrategyDeclaration(src);
    const ver = /@version\s*=?\s*(\d+)/i.exec(src);
    if (cardName) cardName.textContent = hasSrc ? (name || '策略') : (name || '尚未填写策略源码');
    if (cardMeta) {
      cardMeta.textContent = hasSrc
        ? [ver ? `Pine v${ver[1]}` : 'Pine', ok ? '含 strategy()' : '缺少 strategy()', `${src.length} 字符`].join(' · ')
        : '点击「编辑代码」粘贴 Pine 策略源码';
    }
  }

  const confirmEditorClose = async opts => {
    const result = confirmWithKit({ ...opts, destructive: true });
    if (result) return result;
    return globalThis.confirm(`${opts.title}${opts.desc ? `\n${opts.desc}` : ''}`);
  };
  const editor = createStrategyEditor({
    $: id => document.getElementById(id),
    confirmDialog: confirmEditorClose,
    isBusy: () => false,
    onSave: ({ name, src }) => {
      srcEl.value = src;
      nameEl.value = name;
      renderStrategyCard();
      say(`已保存策略：${name}`);
    },
  });

  function syncContract() {
    const profile = current();
    const info = $('dbStrategyContractInfo');
    if (!profile || !pfSymbolSupported(profile.symbol)) { info.textContent = ''; return; }
    const micro = contractEl.value === 'micro';
    const contract = pfContractFor(profile.symbol, micro);
    info.textContent = `${pfContractLabel(profile.symbol, micro)} · 每点 $${contract.pointValue} / 手 · 单边 $${contract.fee} / 手`;
  }

  function syncAccount() {
    const pf = accountEl.value === 'pf';
    if (pf) {
      if (capitalEl.value && capitalEl.value !== String(PF_START_EQUITY)) normalCapital = capitalEl.value;
      capitalEl.value = String(PF_START_EQUITY);
      capitalEl.disabled = true;
    } else {
      capitalEl.disabled = false;
      if (capitalEl.value === String(PF_START_EQUITY) && normalCapital) capitalEl.value = normalCapital;
    }
  }

  function syncRangeHint() {
    const profile = current();
    customEl.hidden = rangeEl.value !== 'custom';
    if (!profile) {
      $('dbStrategyRangeHint').textContent = '';
      return;
    }
    if (rangeEl.value === 'custom') {
      $('dbStrategyRangeHint').textContent = `请选择 UTC 时间范围，可用行情：${fmtTs(profile.first)} → ${fmtTs(profile.last)}`;
      return;
    }
    try {
      const range = strategyRangeFor(profile, rangeEl.value);
      $('dbStrategyRangeHint').textContent = `预计回测区间：${fmtTs(range.startTs)} → ${fmtTs(range.endTs)}（UTC）`;
    } catch (error) {
      $('dbStrategyRangeHint').textContent = error.message;
    }
  }

  function syncCustomDefaults() {
    const profile = current();
    if (!profile) return;
    const min = fmtLocalInput(profile.first);
    const max = fmtLocalInput(profile.last);
    for (const el of [fromEl, toEl]) { el.min = min; el.max = max; }
    const from = parseUtcLocal(fromEl.value);
    const to = parseUtcLocal(toEl.value);
    if (!Number.isFinite(from) || from < profile.first || from > profile.last) {
      fromEl.value = fmtLocalInput(Math.max(profile.first, profile.last - 90 * 86_400_000));
    }
    if (!Number.isFinite(to) || to < profile.first || to > profile.last) toEl.value = max;
  }

  function syncProfile() {
    const profile = current();
    $('dbStrategyCoverage').textContent = profile ? `可用范围：${rangeLabel(profile)}` : '';
    if (profile) syncCustomDefaults();
    syncContract();
    syncRangeHint();
    void syncTickAvailability();
  }

  function applyDraft(draft) {
    if (!draft || typeof draft !== 'object') return;
    if (profiles.some(profile => profile.id === draft.profileId)) profileEl.value = draft.profileId;
    if (typeof draft.name === 'string') nameEl.value = draft.name;
    if (typeof draft.src === 'string') srcEl.value = draft.src;
    if (draft.periodMin != null && [...periodEl.options].some(o => o.value === String(draft.periodMin))) periodEl.value = String(draft.periodMin);
    if (draft.pf) accountEl.value = 'pf';
    if (draft.capital != null) {
      if (draft.pf) normalCapital = String(draft.capital === PF_START_EQUITY ? normalCapital : draft.capital);
      else { capitalEl.value = String(draft.capital); normalCapital = String(draft.capital); }
    }
    if (draft.micro) contractEl.value = 'micro';
    if (typeof draft.magnifier === 'boolean') magnifierEl.checked = draft.magnifier;
    if (typeof draft.tick === 'boolean') tickEl.checked = draft.tick;
    if (Number.isFinite(draft.startTs) && Number.isFinite(draft.endTs)) {
      rangeEl.value = 'custom';
      fromEl.value = fmtLocalInput(draft.startTs);
      toEl.value = fmtLocalInput(draft.endTs);
    }
    syncAccount();
    syncProfile();
  }

  async function load() {
    say('正在读取本地行情…');
    try {
      const saved = await getProfiles();
      profiles = saved.filter(profile => pfSymbolSupported(profile?.symbol) &&
        Number.isFinite(profile.first) && Number.isFinite(profile.last) && profile.last > profile.first)
        .sort((a, b) => a.symbol.localeCompare(b.symbol) || String(a.id).localeCompare(String(b.id)));
      profileEl.replaceChildren(...profiles.map(profile => {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = `${profile.symbol} · ${fmtDay(profile.first)} → ${fmtDay(profile.last)}`;
        return option;
      }));
      if (!profiles.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '暂无可用行情';
        profileEl.append(option);
        profileEl.disabled = true;
        submitEl.disabled = true;
        $('dbStrategyNoData').hidden = false;
        say('');
        return;
      }
      submitEl.disabled = false;
      let draft = null;
      try { draft = JSON.parse(globalThis.sessionStorage.getItem(STRATEGY_LAUNCH_KEY) || 'null'); } catch { draft = null; }
      const error = globalThis.sessionStorage.getItem(STRATEGY_LAUNCH_ERROR);
      globalThis.sessionStorage.removeItem(STRATEGY_LAUNCH_ERROR);
      if (draft) applyDraft(draft);
      else syncProfile();
      renderStrategyCard();
      say(error || '', !!error);
    } catch (error) {
      submitEl.disabled = true;
      say(`读取本地行情失败：${error?.message || error}`, true);
    }
  }

  profileEl.addEventListener('change', () => {
    syncProfile();
    say('');
  });
  rangeEl.addEventListener('change', () => {
    if (rangeEl.value === 'custom') syncCustomDefaults();
    syncRangeHint();
  });
  accountEl.addEventListener('change', syncAccount);
  contractEl.addEventListener('change', syncContract);
  nameEl.addEventListener('input', renderStrategyCard);
  $('dbStrategyEdit').addEventListener('click', () => {
    editor?.open({ name: nameEl.value.trim(), src: srcEl.value });
  });

  form.addEventListener('submit', event => {
    event.preventDefault();
    const profile = current();
    if (!profile) { say('请先导入可用的本地行情', true); return; }
    const src = srcEl.value;
    if (!src.trim()) { say('请点击「编辑代码」填写 Pine 策略源码', true); editor?.open({ name: nameEl.value.trim(), src }); return; }
    if (!hasStrategyDeclaration(src)) { say('策略源码需要包含 strategy() 声明', true); editor?.open({ name: nameEl.value.trim(), src }); return; }
    let range;
    try {
      range = strategyRangeFor(profile, rangeEl.value, fromEl.value, toEl.value);
    } catch (error) {
      say(error.message, true);
      return;
    }
    const pf = accountEl.value === 'pf';
    const capital = pf ? PF_START_EQUITY : Number(capitalEl.value);
    if (!pf && (!Number.isFinite(capital) || capital <= 0)) { say('请输入有效的初始资金', true); return; }
    if (tickEl.checked && (tickEl.disabled || !tickAvailable)) {
      say('当前品种没有本地 Tick 数据，无法启用 Tick 撮合；请先在数据页导入或关闭该选项', true);
      return;
    }
    const periodMin = Math.max(1, Number(periodEl.value) || 1);
    const launch = {
      version: 1,
      profileId: profile.id,
      symbol: profile.symbol,
      name: nameEl.value.trim() || '策略',
      src,
      periodMin,
      startTs: range.startTs,
      endTs: range.endTs,
      pf,
      micro: contractEl.value === 'micro',
      capital,
      magnifier: magnifierEl.checked,
      tick: tickEl.checked && tickAvailable && !tickEl.disabled,
      at: Date.now(),
    };
    try {
      globalThis.sessionStorage.setItem(STRATEGY_LAUNCH_KEY, JSON.stringify(launch));
    } catch (error) {
      say(`无法保存回测设置：${error?.message || error}`, true);
      return;
    }
    globalThis.sessionStorage.removeItem(STRATEGY_LAUNCH_ERROR);
    const url = new URL('index.html', location.href);
    const ui = new URLSearchParams(location.search).get('ui');
    if (ui) url.searchParams.set('ui', ui);
    url.searchParams.set('panel', 'strat');
    url.searchParams.set('strategyLaunch', '1');
    location.assign(url);
  });

  void load();
}
