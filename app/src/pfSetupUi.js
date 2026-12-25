import { BarSource } from './source.js';
import { getProfiles } from './db.js';
import { PropFirmController } from './propFirmController.js';
import { getActiveExam, getActiveExamSummary, listExamSummaries } from './propFirmStore.js';
import { pfRange, preparePfStart } from './propFirmDates.js';
import { PF_TRADABLE, pfContractFor, pfContractLabel, pfDailyProfits, pfEasternTime, pfMaxQty, pfSymbolSupported, pfTarget } from './propFirm.js';
import { pfAccountCode, pfTradeDays } from './propFirmStats.js';
import { mountPfHonors } from './pfHonorsUi.js';
import { PF_LAUNCH_ERROR } from './sessionLaunch.js';
import { t } from './i18n.js';

const fmtDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const profileLabel = p => p.symbol;
const modeLabel = mode => mode === 'range' ? t('pf.mode.range') : t('pf.mode.random');
const sizeLabel = micro => micro ? t('pf.size.micro') : t('pf.size.standard');

export function mountPfSetup(root) {
  root.innerHTML = `
    <div class="db-pf-body" id="dbPfSetup">
      <section class="db-pf-rules" aria-labelledby="dbPfRulesTitle">
        <h2 id="dbPfRulesTitle">CR FLEX 50K</h2>
        <strong class="db-pf-balance">$50,000</strong>
        <p>${t('pf.initialBalance')}</p>
        <dl><div><dt>${t('pf.profitTarget')}</dt><dd>$3,000</dd></div><div><dt>${t('pf.trailingDrawdown')}</dt><dd>$2,000</dd></div>
          <div><dt>${t('pf.consistency')}</dt><dd>40%</dd></div><div><dt>${t('pf.maxPosition')}</dt><dd id="dbPfSize">${t('pf.lots', { n: 4 })}</dd></div></dl>
      </section>
      <form class="db-new-fields db-pf-form db-section" id="dbPfForm" aria-labelledby="dbPfSetupTitle">
        <header class="db-pf-form-head">
          <div>
            <span class="db-pf-eyebrow">EVALUATION SETUP</span>
            <h2 id="dbPfSetupTitle">${t('pf.setupTitle')}</h2>
            <p>${t('pf.setupDesc')}</p>
          </div>
        </header>
        <fieldset class="db-pf-fields" id="dbPfSettings" disabled>
          <fieldset class="db-pf-modes"><legend>${t('pf.modeLegend')}</legend>
            <div class="db-pf-mode-grid">
              <label class="db-pf-option"><input type="radio" name="pfMode" value="random" checked><span class="db-pf-option-body"><span class="db-pf-option-head"><strong>${t('pf.mode.random')}</strong><em>${t('pf.recommended')}</em></span><small>${t('pf.mode.randomDesc')}</small></span></label>
              <label class="db-pf-option"><input type="radio" name="pfMode" value="range"><span class="db-pf-option-body"><span class="db-pf-option-head"><strong>${t('pf.mode.range')}</strong></span><small>${t('pf.mode.rangeDesc')}</small></span></label>
            </div>
          </fieldset>
          <div class="db-pf-field">
            <div class="db-pf-field-head">
              <label for="dbPfSymbol">${t('pf.referenceProfile')}</label>
              <small class="db-pf-coverage" id="dbPfCoverage"></small>
            </div>
            <select id="dbPfSymbol" required></select>
          </div>
          <div class="db-new-grid db-pf-range" id="dbPfRange" hidden>
            <label>${t('pf.startDate')}<input id="dbPfStart" type="date"></label>
            <label>${t('pf.endDate')}<input id="dbPfEnd" type="date"></label>
          </div>
          <label class="db-new-micro"><input id="dbPfMicro" type="checkbox"><span><strong>${t('pf.micro')}</strong><small id="dbPfContract"></small></span></label>
          <label class="db-pf-tag-field"><span>${t('pf.tag')} <em>${t('pf.optional')}</em></span><input id="dbPfTag" maxlength="80" placeholder="${t('pf.tagPlaceholder')}"></label>
        </fieldset>
        <footer class="db-new-actions">
          <p class="db-pf-footnote">${t('pf.footnote')}</p>
          <button type="submit" id="dbPfSubmit" disabled>${t('pf.claim')}</button>
        </footer>
      </form>
    </div>
    <section id="dbPfActive" class="db-pf-account db-section" aria-labelledby="dbPfAccountCode" hidden>
      <header class="db-pf-account-head"><div><h2 id="dbPfAccountCode"></h2><p id="dbPfAccountMeta"></p></div>
        <span class="db-pf-live">${t('pf.active')}</span></header>
      <section class="db-pf-choose" aria-labelledby="dbPfChooseTitle">
        <h3 id="dbPfChooseTitle" tabindex="-1">${t('pf.chooseTitle')}</h3>
        <p id="dbPfChooseHint"></p><div id="dbPfContracts" class="db-pf-contracts"></div>
      </section>
      <section class="db-pf-equity" aria-label="${t('pf.equityAria')}">
        <div><span class="db-pf-meta">${t('pf.balance')}</span><strong class="db-pf-balance" id="dbPfBalance"></strong></div>
        <div class="db-pf-equity-scale">
          <div><span>${t('pf.floor')} <b id="dbPfFloor"></b></span><span>${t('pf.target')} <b id="dbPfTarget"></b></span></div>
          <progress id="dbPfEquityProgress" max="1" value="0" aria-label="${t('pf.progressAria')}"></progress>
        </div>
      </section>
      <dl class="db-pf-metrics">
        <div><dt>${t('pf.todayRealized')}</dt><dd id="dbPfToday"></dd></div><div><dt>${t('pf.bestDay')}</dt><dd id="dbPfBest"></dd></div>
        <div><dt>${t('pf.tradingDays')}</dt><dd id="dbPfDays"></dd></div><div><dt>${t('pf.position')}</dt><dd id="dbPfPosition"></dd></div>
      </dl>
    </section>
    <p id="dbPfNoData" class="db-setup-no-data" hidden>${t('pf.noData')}</p>
    <p id="dbPfStatus" class="db-pf-page-status" role="status">${t('pf.loading')}</p>
    <section id="dbPfHonors" class="db-pf-honors" aria-labelledby="dbPfHonorsTitle" hidden></section>
    <section class="db-section db-setup-results" id="dbPfHistory" aria-labelledby="dbPfHistoryTitle">
      <header class="db-challenge-history-head"><h2 id="dbPfHistoryTitle">${t('pf.historyTitle')}</h2>
        <a href="dashboard.html" id="dbPfCancel">${t('nav.backDashboard')}</a></header>
      <p id="dbPfHistoryEmpty" class="db-empty">${t('challenge.historyLoading')}</p>
      <ul id="dbPfHistoryList" class="db-setup-history"></ul>
    </section>
    <dialog class="db-new-dialog db-pf-dialog" id="dbPfRulesDialog" aria-labelledby="dbPfRulesDialogTitle">
      <form id="dbPfRulesForm">
        <header class="db-new-head"><div><h2 id="dbPfRulesDialogTitle">${t('pf.rulesTitle')}</h2><p>${t('pf.rulesDesc')}</p></div>
          <button class="db-new-close" id="dbPfRulesClose" type="button" aria-label="${t('common.close')}">×</button></header>
        <div class="db-pf-dialog-body">
          <div class="db-pf-rule-selection"><strong id="dbPfRuleMode"></strong><p id="dbPfRuleTiming"></p><p id="dbPfRuleContracts"></p></div>
          <dl class="db-pf-rule-grid">
            <div><dt>${t('pf.rule.profitTitle')}</dt><dd>${t('pf.rule.profitDesc')}</dd></div>
            <div><dt>${t('pf.rule.drawdownTitle')}</dt><dd>${t('pf.rule.drawdownDesc')}</dd></div>
            <div><dt>${t('pf.rule.lockTitle')}</dt><dd>${t('pf.rule.lockDesc')}</dd></div>
            <div><dt>${t('pf.rule.consistencyTitle')}</dt><dd>${t('pf.rule.consistencyDesc')}</dd></div>
            <div><dt id="dbPfRuleSize"></dt><dd>${t('pf.rule.sizeDesc')}</dd></div>
            <div><dt>${t('pf.rule.closeTitle')}</dt><dd>${t('pf.rule.closeDesc')}</dd></div>
          </dl>
          <p class="db-pf-rule-notice">${t('pf.rule.notice')}</p>
          <label class="db-pf-ack"><input id="dbPfRulesAck" type="checkbox" required>${t('pf.rule.ack')}</label>
          <p id="dbPfClaimStatus" role="status" hidden></p>
        </div>
        <footer class="db-new-actions"><button type="button" id="dbPfRulesCancel">${t('common.cancel')}</button>
          <button type="submit" id="dbPfRulesConfirm" disabled>${t('pf.rule.confirmClaim')}</button></footer>
      </form>
    </dialog>
    <dialog class="db-new-dialog db-pf-dialog db-pf-success" id="dbPfSuccessDialog" aria-labelledby="dbPfSuccessTitle">
      <header class="db-new-head"><div><h2 id="dbPfSuccessTitle">${t('pf.successTitle')}</h2><p>${t('pf.successDesc')}</p></div>
        <button class="db-new-close" id="dbPfSuccessClose" type="button" aria-label="${t('common.close')}">×</button></header>
      <div class="db-pf-dialog-body">
        <div class="db-pf-issued-card"><div class="db-pf-account-head"><span id="dbPfIssuedMode"></span><span class="db-pf-live">${t('pf.issued')}</span></div>
          <span class="db-pf-meta">${t('pf.evalAccount')}</span><strong class="db-pf-balance" id="dbPfIssuedBalance"></strong><b id="dbPfIssuedCode"></b>
          <dl><div><dt>${t('pf.profitTarget')}</dt><dd>$3,000</dd></div><div><dt>${t('pf.maxDrawdown')}</dt><dd>$2,000</dd></div><div><dt>${t('pf.maxPosition')}</dt><dd id="dbPfIssuedSize"></dd></div></dl>
        </div>
      </div>
      <footer class="db-new-actions"><button type="button" class="db-pf-primary" id="dbPfChoose">${t('pf.choose')}</button></footer>
    </dialog>`;
  const $ = id => root.querySelector(`#${id}`);
  const form = $('dbPfForm'), select = $('dbPfSymbol'), settings = $('dbPfSettings');
  const start = $('dbPfStart'), end = $('dbPfEnd'), micro = $('dbPfMicro');
  const submit = $('dbPfSubmit'), status = $('dbPfStatus'), contracts = $('dbPfContracts');
  const rules = $('dbPfRulesDialog'), ack = $('dbPfRulesAck'), confirm = $('dbPfRulesConfirm');
  const success = $('dbPfSuccessDialog');
  const honors = mountPfHonors($('dbPfHonors'));
  let profiles = [], active = null, busy = false, pageVersion = 0, readSequence = 0, claim = null;
  const current = () => profiles.find(profile => profile.id === select.value);
  const mode = () => form.elements.pfMode.value;
  const say = (text, error = false) => { status.textContent = text; status.classList.toggle('db-new-error', error); };

  function syncContract() {
    const profile = current();
    $('dbPfSize').textContent = t('pf.lots', { n: pfMaxQty(micro.checked) });
    if (!profile) { $('dbPfContract').textContent = ''; return; }
    const contract = pfContractFor(profile.symbol, micro.checked);
    $('dbPfContract').textContent = t('pf.contractInfo', { label: pfContractLabel(profile.symbol, micro.checked), point: contract.pointValue });
  }

  function syncRange() {
    const isRange = mode() === 'range';
    $('dbPfRange').hidden = !isRange;
    start.required = end.required = isRange;
  }

  function syncProfile() {
    const profile = current();
    if (profile) {
      const from = pfEasternTime(profile.first).day, through = pfEasternTime(profile.last).day;
      for (const field of [start, end]) { field.min = from; field.max = through; }
      if (!start.value || start.value < from || start.value > through) start.value = from;
      if (!end.value || end.value < from || end.value > through) end.value = through;
      $('dbPfCoverage').textContent = t('pf.coverage', { from, to: through });
    } else $('dbPfCoverage').textContent = '';
    syncContract();
  }

  function setBusy(value) {
    busy = value;
    const unavailable = value || !profiles.length;
    settings.disabled = unavailable || !!active;
    submit.disabled = unavailable || !!active;
    confirm.disabled = value || !ack.checked;
    for (const id of ['dbPfRulesClose', 'dbPfRulesCancel', 'dbPfRulesAck']) $(id).disabled = value;
    for (const button of contracts.querySelectorAll('button')) button.disabled = value || button.dataset.blocked === 'true';
  }

  function renderAccount() {
    $('dbPfSetup').hidden = !!active;
    $('dbPfActive').hidden = !active;
    if (!active) {
      contracts.replaceChildren();
      $('dbPfNoData').hidden = !!profiles.length;
      return;
    }
    const { equity, exam, micro: isMicro, realized, pos, orders, trades } = active.account;
    const balance = equity + realized;
    const daily = pfDailyProfits(exam, balance);
    const target = equity + pfTarget(Object.values(daily));
    $('dbPfAccountCode').textContent = pfAccountCode(active.id);
    $('dbPfAccountCode').title = active.id;
    const cursor = pfEasternTime(exam.cursor);
    const hh = String(Math.floor(cursor.minutes / 60)).padStart(2, '0');
    const mm = String(cursor.minutes % 60).padStart(2, '0');
    $('dbPfAccountMeta').textContent = `${modeLabel(exam.mode)} · ${sizeLabel(isMicro)} · ${cursor.day} ${hh}:${mm} ET${active.tag ? ` · ${active.tag}` : ''}`;
    $('dbPfBalance').textContent = fmtDollars.format(balance);
    $('dbPfFloor').textContent = fmtDollars.format(exam.floor);
    $('dbPfTarget').textContent = fmtDollars.format(target);
    $('dbPfEquityProgress').value = Math.max(0, Math.min(1, (balance - exam.floor) / Math.max(1, target - exam.floor)));
    $('dbPfToday').textContent = fmtDollars.format(daily[exam.day] ?? 0);
    const best = Math.max(0, ...Object.values(daily));
    $('dbPfBest').textContent = best ? fmtDollars.format(best) : '—';
    $('dbPfDays').textContent = t('pf.days', { n: pfTradeDays(trades, pos) });
    $('dbPfPosition').textContent = t('pf.positionValue', { n: pos?.qty ?? 0, max: pfMaxQty(isMicro) });
    const locked = !!pos || orders.some(order => !order.done);
    $('dbPfChooseHint').textContent = locked ? t('pf.chooseLocked') : t('pf.chooseUnlocked');
    const symbols = PF_TRADABLE;
    let available = false;
    contracts.replaceChildren(...symbols.map(symbol => {
      const covering = profiles.filter(profile => profile.symbol === symbol && profile.first <= exam.cursor && profile.last >= exam.cursor);
      const profile = covering.find(p => p.id === active.profileId) ?? covering[0];
      const blocked = !profile || (locked && profile.id !== active.profileId);
      if (!blocked) available = true;
      const contract = pfContractFor(symbol, isMicro);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'db-pf-contract';
      button.dataset.symbol = symbol;
      button.dataset.blocked = String(blocked);
      const title = document.createElement('strong');
      title.textContent = profileLabel({ symbol });
      const detail = document.createElement('span');
      detail.textContent = blocked ? (profile ? t('pf.switchBlocked') : t('pf.noCoverage')) :
        t('pf.contractDetail', { label: pfContractLabel(symbol, isMicro), point: fmtDollars.format(contract.pointValue), fee: fmtDollars.format(contract.fee) });
      button.append(title, detail);
      if (profile) button.addEventListener('click', () => enterChart(profile));
      return button;
    }));
    $('dbPfNoData').hidden = available;
  }

  async function load(message = '') {
    const sequence = ++readSequence;
    const version = pageVersion;
    setBusy(true);
    say(t('pf.loading'));
    try {
      const [saved, existing, history] = await Promise.all([getProfiles(), getActiveExam(), listExamSummaries()]);
      if (sequence !== readSequence || version !== pageVersion) return;
      profiles = saved.filter(p => PF_TRADABLE.includes(p.symbol) && Number.isFinite(p.first) && Number.isFinite(p.last) && p.last >= p.first);
      active = existing;
      const selected = select.value;
      const option = (text, value) => {
        const entry = document.createElement('option');
        entry.value = value;
        entry.textContent = text;
        return entry;
      };
      select.replaceChildren(...profiles.map(p => option(profileLabel(p), p.id)));
      if (profiles.some(profile => profile.id === selected)) select.value = selected;
      if (!profiles.length) select.add(option(t('strategy.noProfile'), ''));
      syncProfile();
      syncRange();
      renderAccount();
      honors.render(history);
      const labels = { active: t('pf.status.active'), passed: t('pf.status.passed'), failed: t('pf.status.failed') };
      const historyEmpty = $('dbPfHistoryEmpty');
      historyEmpty.textContent = t('pf.historyEmpty');
      historyEmpty.hidden = !!history.length;
      $('dbPfHistoryList').replaceChildren(...history.slice(0, 10).map(record => {
        const item = document.createElement('li');
        const { exam, micro: isMicro, realized } = record.account;
        const status = exam.reason === 'symbol_retired' ? t('pf.status.retired') : labels[exam.status];
        item.textContent = t('pf.historyRow', { status, label: pfContractLabel(exam.symbol, isMicro), pnl: fmtDollars.format(realized) });
        return item;
      }));
      const error = globalThis.sessionStorage.getItem(PF_LAUNCH_ERROR);
      globalThis.sessionStorage.removeItem(PF_LAUNCH_ERROR);
      say(message || error || '', !!(message || error));
      setBusy(false);
    } catch (error) {
      if (sequence !== readSequence || version !== pageVersion) return;
      say(message || t('pf.loadFailed', { error: error.message }), true);
      $('dbPfHistoryEmpty').textContent = t('challenge.historyUnavailable');
      setBusy(false);
    }
  }

  function openChart(id, profileId) {
    const url = new URL('index.html', location.href);
    const themeMode = new URLSearchParams(location.search).get('ui');
    if (themeMode) url.searchParams.set('ui', themeMode);
    url.searchParams.set('exam', id);
    url.searchParams.set('pfProfile', profileId);
    location.assign(url);
  }

  form.addEventListener('change', event => {
    if (event.target.name === 'pfMode') syncRange();
    else if (event.target === select) syncProfile();
    else if (event.target === micro) syncContract();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const profile = current();
    if (busy || active || !profile || submit.disabled || rules.open) return;
    const options = { mode: mode(), startDay: start.value, endDay: end.value };
    try {
      if (options.mode === 'range') pfRange(options.startDay, options.endDay);
    } catch (error) {
      say(error.message, true);
      return;
    }
    say('');
    claim = { profile, options, micro: micro.checked, tag: $('dbPfTag').value.trim() };
    $('dbPfRuleMode').textContent = `${modeLabel(options.mode)} · ${sizeLabel(claim.micro)}`;
    $('dbPfRuleTiming').textContent = options.mode === 'range' ? t('pf.ruleTimingRange', { start: options.startDay, end: options.endDay }) :
      t('pf.ruleTimingRandom');
    $('dbPfRuleSize').textContent = t('pf.maxLots', { n: pfMaxQty(claim.micro) });
    $('dbPfRuleContracts').textContent = PF_TRADABLE.map(symbol => {
      const contract = pfContractFor(symbol, claim.micro);
      return t('pfSetup.contractLine', { label: pfContractLabel(symbol, claim.micro), point: fmtDollars.format(contract.pointValue), fee: fmtDollars.format(contract.fee) });
    }).join(' · ');
    ack.checked = false;
    confirm.disabled = true;
    $('dbPfClaimStatus').hidden = true;
    rules.showModal();
  });

  for (const id of ['dbPfRulesClose', 'dbPfRulesCancel']) $(id).addEventListener('click', () => rules.close());
  rules.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  rules.addEventListener('close', () => { if (!rules.open) claim = null; });
  ack.addEventListener('change', () => { confirm.disabled = busy || !ack.checked; });
  $('dbPfRulesForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || active || !claim || !ack.checked || !rules.open) return;
    const { profile, options, micro: useMicro, tag } = claim;
    const version = pageVersion;
    const output = $('dbPfClaimStatus');
    const showClaimStatus = (message, error = false) => {
      output.hidden = false;
      output.textContent = message;
      output.classList.toggle('db-new-error', error);
    };
    setBusy(true);
    showClaimStatus(t('pf.checkingData'));
    const controller = new PropFirmController();
    try {
      const { bar, endTs, coverage } = await preparePfStart(new BarSource(profile), profile, {
        ...options, onScan: () => showClaimStatus(t('pf.scanningRange'))
      });
      if (version !== pageVersion) return;
      const id = `PF-${crypto.randomUUID()}`;
      await controller.start({ id, symbol: profile.symbol, profileId: profile.id, startTs: bar.timestamp, startPrice: bar.close,
        mode: options.mode, endTs, coverage, micro: useMicro, tag });
      await controller.close();
      if (version !== pageVersion) return;
      rules.close();
      await load();
      if (version !== pageVersion || active?.id !== id) return;
      $('dbPfIssuedMode').textContent = `${modeLabel(options.mode)} · ${sizeLabel(useMicro)}`;
      $('dbPfIssuedCode').textContent = pfAccountCode(id);
      $('dbPfIssuedBalance').textContent = fmtDollars.format(active.account.equity);
      $('dbPfIssuedSize').textContent = t('pf.lots', { n: pfMaxQty(useMicro) });
      success.showModal();
    } catch (error) {
      await controller.close().catch(() => {});
      if (version !== pageVersion) return;
      const existing = await getActiveExamSummary().catch(() => null);
      if (version !== pageVersion) return;
      if (existing) {
        rules.close();
        await load(t('pf.claimFailed', { error: error.message }));
      } else {
        showClaimStatus(error.message, true);
        setBusy(false);
      }
    }
  });

  for (const id of ['dbPfSuccessClose', 'dbPfChoose']) $(id).addEventListener('click', () => success.close());
  success.addEventListener('close', () => {
    $('dbPfChooseTitle').scrollIntoView({ block: 'nearest' });
    (contracts.querySelector('button:not(:disabled)') || $('dbPfChooseTitle')).focus();
  });

  async function enterChart(profile) {
    if (busy || !active || success.open) return;
    const version = pageVersion, expected = active;
    setBusy(true);
    say(t('pf.locating', { symbol: profile.symbol }));
    const controller = new PropFirmController();
    try {
      const { sim, record } = await controller.resume(active);
      if (record.id !== expected.id || record.revision !== expected.revision) throw new Error(t('pfSetup.err.examUpdated'));
      const cursor = sim.exam.cursor;
      const bar = await new BarSource(profile).prevBar(cursor + 1);
      if (bar?.timestamp !== cursor) throw new Error(t('pfSetup.err.missingCursorBar', { symbol: profile.symbol }));
      if (version !== pageVersion) { await controller.close(); return; }
      if (profile.id !== record.profileId) {
        controller.noteProfile(profile.id);
        const switched = sim.setSymbol(profile.symbol, bar);
        if (!switched.ok) throw new Error(switched.reason);
      } else if (sim.symbol !== profile.symbol) throw new Error(t('pfSetup.err.symbolMismatch'));
      await controller.close();
      if (version === pageVersion) openChart(record.id, profile.id);
    } catch (error) {
      await controller.close().catch(() => {});
      if (version === pageVersion) await load(t('pf.enterFailed', { error: error.message }));
    }
  }
  window.addEventListener('pagehide', () => { pageVersion++; });
  window.addEventListener('pageshow', event => { if (event.persisted) load(); });
  load();
}
