import { getProfiles, kvGet } from './db.js';
import { pineDataSymbol } from './pineCore.js';
import { PF_START_EQUITY, pfContractFor, pfContractLabel, pfSymbolSupported } from './propFirm.js';
import { fmtDay, fmtLocalInput, fmtTs } from './fmt.js';
import { STRATEGY_LAUNCH_ERROR, STRATEGY_LAUNCH_KEY, hasStrategyDeclaration, parseUtcLocal, strategyRangeFor } from './strategyLaunch.js';
import { createStrategyEditor } from './strategyEditor.js';
import { confirmWithKit } from './confirmKit.js';
import { t } from './i18n.js';

const PERIODS = [
  ['1', '1m'], ['5', '5m'], ['15', '15m'], ['30', '30m'], ['60', '1h'],
  ['240', '4h'], ['1440', '1D'], ['10080', '1W'], ['43200', '1M'],
];

export function mountStrategySetup(root) {
  root.innerHTML = `<form id="dbStrategyForm" class="db-new-fields db-strategy-form db-section" novalidate>
    <header class="db-strategy-head">
      <div>
        <span class="db-pf-eyebrow">STRATEGY BACKTEST</span>
        <h2>${t('strategy.title')}</h2>
        <p>${t('strategy.desc')}</p>
      </div>
      <div class="db-strategy-head-actions">
        <a class="db-strategy-link" href="factor.html">${t('strategy.fromFactor')}</a>
      </div>
    </header>
    <div class="db-new-grid">
      <label>${t('strategy.profile')}<select id="dbStrategyProfile" required></select><small id="dbStrategyCoverage"></small></label>
      <label>${t('strategy.name')}<input id="dbStrategyName" maxlength="80" placeholder="${t('strategy.namePlaceholder')}"></label>
    </div>
    <div class="db-strategy-source">
      <div class="db-strategy-source-head">
        <div><strong>${t('strategy.sourceTitle')}</strong><small>${t('strategy.sourceHint')}</small></div>
        <div class="db-strategy-source-actions">
          <button id="dbStrategyEdit" class="db-strategy-link primary" type="button">${t('strategy.editCode')}</button>
        </div>
      </div>
      <div class="db-strategy-summary">
        <strong id="dbStrategyCardName">${t('strategy.emptySource')}</strong>
        <span id="dbStrategyCardMeta">${t('strategy.emptySourceHint')}</span>
      </div>
      <textarea id="dbStrategySrc" hidden></textarea>
    </div>
    <div class="db-new-grid">
      <label>${t('strategy.period')}<select id="dbStrategyPeriod">${PERIODS.map(([value, text]) => `<option value="${value}"${value === '1' ? ' selected' : ''}>${text}</option>`).join('')}</select></label>
      <label>${t('strategy.range')}<select id="dbStrategyRange">
        <option value="7">${t('strategy.range7')}</option>
        <option value="30">${t('strategy.range30')}</option>
        <option value="90" selected>${t('strategy.range90')}</option>
        <option value="180">${t('strategy.range180')}</option>
        <option value="365">${t('strategy.range365')}</option>
        <option value="all">${t('strategy.rangeAll')}</option>
        <option value="custom">${t('strategy.rangeCustom')}</option>
      </select></label>
    </div>
    <div class="db-new-grid" id="dbStrategyCustom" hidden>
      <label>${t('strategy.fromUtc')}<input id="dbStrategyFrom" type="datetime-local" step="60"></label>
      <label>${t('strategy.toUtc')}<input id="dbStrategyTo" type="datetime-local" step="60"></label>
    </div>
    <p class="db-strategy-hint" id="dbStrategyRangeHint"></p>
    <div class="db-new-grid">
      <label>${t('strategy.accountType')}<select id="dbStrategyAccount">
        <option value="normal">${t('strategy.normalAccount')}</option>
        <option value="pf">${t('strategy.pfAccount')}</option>
      </select></label>
      <label>${t('strategy.capital')}<input id="dbStrategyCapital" type="number" min="1" step="1000" value="100000" required></label>
    </div>
    <div class="db-new-grid">
      <label>${t('strategy.contract')}<select id="dbStrategyContract">
        <option value="standard">${t('strategy.standard')}</option>
        <option value="micro">${t('strategy.micro')}</option>
      </select><small id="dbStrategyContractInfo"></small></label>
      <div class="db-strategy-checks">
        <span class="db-strategy-checks-label">${t('strategy.matching')}</span>
        <div class="db-strategy-check-list">
          <label class="db-strategy-check"><input id="dbStrategyMagnifier" type="checkbox"><span><strong>${t('strategy.magnifierTitle')}</strong><small>${t('strategy.magnifierHint')}</small></span></label>
          <label class="db-strategy-check"><input id="dbStrategyTick" type="checkbox"><span><strong>${t('strategy.tickTitle')}</strong><small>${t('strategy.tickHint')}</small></span></label>
        </div>
      </div>
    </div>
    <p id="dbStrategyStatus" class="db-strategy-status" role="status"></p>
    <footer class="db-new-actions db-strategy-actions">
      <a href="dashboard.html" id="dbStrategyCancel">${t('nav.backDashboard')}</a>
      <button type="submit" id="dbStrategySubmit" disabled>${t('strategy.start')}</button>
    </footer>
  </form>
  <p id="dbStrategyNoData" class="db-setup-no-data" hidden>${t('strategy.noData')}</p>`;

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
  const TICK_HINT_ON = t('strategy.tickOn');
  const TICK_HINT_OFF = t('strategy.tickOff');
  const TICK_TITLE_ON = t('strategy.tickTitleOn');
  const TICK_TITLE_OFF = t('strategy.tickTitleOff');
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
      if (hint) hint.textContent = t('strategy.selectProfileFirst');
      if (label) label.title = t('strategy.selectProfileTitle');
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
    if (cardName) cardName.textContent = hasSrc ? (name || t('strategy.strategy')) : (name || t('strategy.emptySource'));
    if (cardMeta) {
      cardMeta.textContent = hasSrc
        ? [ver ? `Pine v${ver[1]}` : 'Pine', ok ? t('strategy.hasStrategy') : t('strategy.missingStrategy'), t('strategy.chars', { n: src.length })].join(' · ')
        : t('strategy.emptySourceHint');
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
      say(t('strategy.savedStrategy', { name }));
    },
  });

  function syncContract() {
    const profile = current();
    const info = $('dbStrategyContractInfo');
    if (!profile || !pfSymbolSupported(profile.symbol)) { info.textContent = ''; return; }
    const micro = contractEl.value === 'micro';
    const contract = pfContractFor(profile.symbol, micro);
    info.textContent = t('strategy.contractInfo', { label: pfContractLabel(profile.symbol, micro), point: contract.pointValue, fee: contract.fee });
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
      $('dbStrategyRangeHint').textContent = t('strategy.rangeCustomHint', { first: fmtTs(profile.first), last: fmtTs(profile.last) });
      return;
    }
    try {
      const range = strategyRangeFor(profile, rangeEl.value);
      $('dbStrategyRangeHint').textContent = t('strategy.rangeHint', { start: fmtTs(range.startTs), end: fmtTs(range.endTs) });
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
    $('dbStrategyCoverage').textContent = profile ? t('strategy.coverage', { range: rangeLabel(profile) }) : '';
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
    say(t('strategy.loadingData'));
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
        option.textContent = t('strategy.noProfile');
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
      say(t('strategy.loadFailed', { error: error?.message || error }), true);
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
    if (!profile) { say(t('strategy.needProfile'), true); return; }
    const src = srcEl.value;
    if (!src.trim()) { say(t('strategy.needSource'), true); editor?.open({ name: nameEl.value.trim(), src }); return; }
    if (!hasStrategyDeclaration(src)) { say(t('strategy.needStrategy'), true); editor?.open({ name: nameEl.value.trim(), src }); return; }
    let range;
    try {
      range = strategyRangeFor(profile, rangeEl.value, fromEl.value, toEl.value);
    } catch (error) {
      say(error.message, true);
      return;
    }
    const pf = accountEl.value === 'pf';
    const capital = pf ? PF_START_EQUITY : Number(capitalEl.value);
    if (!pf && (!Number.isFinite(capital) || capital <= 0)) { say(t('strategy.invalidCapital'), true); return; }
    if (tickEl.checked && (tickEl.disabled || !tickAvailable)) {
      say(t('strategy.tickUnavailable'), true);
      return;
    }
    const periodMin = Math.max(1, Number(periodEl.value) || 1);
    const launch = {
      version: 1,
      profileId: profile.id,
      symbol: profile.symbol,
      name: nameEl.value.trim() || t('strategy.strategy'),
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
      say(t('strategy.saveFailed', { error: error?.message || error }), true);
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
