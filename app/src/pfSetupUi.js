import { BarSource } from './source.js';
import { getProfiles } from './db.js';
import { PropFirmController } from './propFirmController.js';
import { getActiveExam, getActiveExamSummary, listExamSummaries } from './propFirmStore.js';
import { pfRange, preparePfStart } from './propFirmDates.js';
import { PF_TRADABLE, pfContractFor, pfContractLabel, pfDailyProfits, pfEasternTime, pfMaxQty, pfSymbolSupported, pfTarget } from './propFirm.js';
import { pfAccountCode, pfTradeDays } from './propFirmStats.js';
import { mountPfHonors } from './pfHonorsUi.js';
import { PF_LAUNCH_ERROR } from './sessionLaunch.js';

const fmtDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const profileLabel = p => p.symbol;
const modeLabel = mode => mode === 'range' ? '区间模式' : '随机模式';
const sizeLabel = micro => micro ? 'Micro 微型合约' : '标准合约';

export function mountPfSetup(root) {
  root.innerHTML = `
    <div class="db-pf-body" id="dbPfSetup">
      <section class="db-pf-rules" aria-labelledby="dbPfRulesTitle">
        <h2 id="dbPfRulesTitle">CR FLEX 50K</h2>
        <strong class="db-pf-balance">$50,000</strong>
        <p>初始资金</p>
        <dl><div><dt>基础盈利目标</dt><dd>$3,000</dd></div><div><dt>日终移动回撤</dt><dd>$2,000</dd></div>
          <div><dt>盈利一致性</dt><dd>40%</dd></div><div><dt>最大仓位</dt><dd id="dbPfSize">4 手</dd></div></dl>
      </section>
      <form class="db-new-fields db-pf-form db-section" id="dbPfForm" aria-labelledby="dbPfSetupTitle">
        <header class="db-pf-form-head">
          <div>
            <span class="db-pf-eyebrow">EVALUATION SETUP</span>
            <h2 id="dbPfSetupTitle">考试设置</h2>
            <p>选择考核方式与起点参考行情，领取后立即生效。</p>
          </div>
        </header>
        <fieldset class="db-pf-fields" id="dbPfSettings" disabled>
          <fieldset class="db-pf-modes"><legend>考核方式</legend>
            <div class="db-pf-mode-grid">
              <label class="db-pf-option"><input type="radio" name="pfMode" value="random" checked><span class="db-pf-option-body"><span class="db-pf-option-head"><strong>随机模式</strong><em>推荐</em></span><small>随机选择一个有行情的交易日，从当天第一根可用 K 线起连续回放。</small></span></label>
              <label class="db-pf-option"><input type="radio" name="pfMode" value="range"><span class="db-pf-option-body"><span class="db-pf-option-head"><strong>区间模式</strong></span><small>自行指定起止日期，区间至少一年。</small></span></label>
            </div>
          </fieldset>
          <div class="db-pf-field">
            <div class="db-pf-field-head">
              <label for="dbPfSymbol">起点参考行情</label>
              <small class="db-pf-coverage" id="dbPfCoverage"></small>
            </div>
            <select id="dbPfSymbol" required></select>
          </div>
          <div class="db-new-grid db-pf-range" id="dbPfRange" hidden>
            <label>开始日期（纽约时间 ET）<input id="dbPfStart" type="date"></label>
            <label>结束日期（纽约时间 ET）<input id="dbPfEnd" type="date"></label>
          </div>
          <label class="db-new-micro"><input id="dbPfMicro" type="checkbox"><span><strong>Micro 微型合约</strong><small id="dbPfContract"></small></span></label>
          <label class="db-pf-tag-field"><span>策略标签 <em>选填</em></span><input id="dbPfTag" maxlength="80" placeholder="例如：开盘突破"></label>
        </fieldset>
        <footer class="db-new-actions">
          <p class="db-pf-footnote">领取后账户不可重置，请确认规则后继续。</p>
          <button type="submit" id="dbPfSubmit" disabled>领取考试号</button>
        </footer>
      </form>
    </div>
    <section id="dbPfActive" class="db-pf-account db-section" aria-labelledby="dbPfAccountCode" hidden>
      <header class="db-pf-account-head"><div><h2 id="dbPfAccountCode"></h2><p id="dbPfAccountMeta"></p></div>
        <span class="db-pf-live">进行中</span></header>
      <section class="db-pf-choose" aria-labelledby="dbPfChooseTitle">
        <h3 id="dbPfChooseTitle" tabindex="-1">选择品种进入图表</h3>
        <p id="dbPfChooseHint"></p><div id="dbPfContracts" class="db-pf-contracts"></div>
      </section>
      <section class="db-pf-equity" aria-label="账户余额与达标进度">
        <div><span class="db-pf-meta">账户余额</span><strong class="db-pf-balance" id="dbPfBalance"></strong></div>
        <div class="db-pf-equity-scale">
          <div><span>回撤底线 <b id="dbPfFloor"></b></span><span>通过目标 <b id="dbPfTarget"></b></span></div>
          <progress id="dbPfEquityProgress" max="1" value="0" aria-label="账户余额在回撤底线与通过目标之间的位置"></progress>
        </div>
      </section>
      <dl class="db-pf-metrics">
        <div><dt>今日已实现</dt><dd id="dbPfToday"></dd></div><div><dt>最大单日盈利</dt><dd id="dbPfBest"></dd></div>
        <div><dt>交易天数</dt><dd id="dbPfDays"></dd></div><div><dt>当前仓位</dt><dd id="dbPfPosition"></dd></div>
      </dl>
    </section>
    <p id="dbPfNoData" class="db-setup-no-data" hidden>请先到<a href="dashboard.html#data">数据页</a>导入考试使用的行情。</p>
    <p id="dbPfStatus" class="db-pf-page-status" role="status">正在读取本地考试记录…</p>
    <section id="dbPfHonors" class="db-pf-honors" aria-labelledby="dbPfHonorsTitle" hidden></section>
    <section class="db-section db-setup-results" id="dbPfHistory" aria-labelledby="dbPfHistoryTitle">
      <header class="db-challenge-history-head"><h2 id="dbPfHistoryTitle">最近考试成绩</h2>
        <a href="dashboard.html" id="dbPfCancel">返回控制台</a></header>
      <p id="dbPfHistoryEmpty" class="db-empty">正在读取成绩…</p>
      <ul id="dbPfHistoryList" class="db-setup-history"></ul>
    </section>
    <dialog class="db-new-dialog db-pf-dialog" id="dbPfRulesDialog" aria-labelledby="dbPfRulesDialogTitle">
      <form id="dbPfRulesForm">
        <header class="db-new-head"><div><h2 id="dbPfRulesDialogTitle">领号前，请确认考试规则</h2><p>领取后，所选考核方式和合约规格立即生效。</p></div>
          <button class="db-new-close" id="dbPfRulesClose" type="button" aria-label="关闭">×</button></header>
        <div class="db-pf-dialog-body">
          <div class="db-pf-rule-selection"><strong id="dbPfRuleMode"></strong><p id="dbPfRuleTiming"></p><p id="dbPfRuleContracts"></p></div>
          <dl class="db-pf-rule-grid">
            <div><dt>基础盈利目标 $3,000</dt><dd>平仓后净盈利达到目标，并满足盈利一致性，即可通过。</dd></div>
            <div><dt>日终移动回撤 $2,000</dt><dd>盘中权益触及底线即失败，底线按最高日终余额上移。</dd></div>
            <div><dt>底线锁定</dt><dd>日终余额达到 $52,100 后，底线锁定在 $50,100。</dd></div>
            <div><dt>盈利一致性 40%</dt><dd>最大单日盈利不得超过总盈利的 40%。超出时需要继续达到更高的盈利目标。</dd></div>
            <div><dt id="dbPfRuleSize"></dt><dd>所有持仓和同向挂单合计计算手数。</dd></div>
            <div><dt>16:45 ET 强平</dt><dd>强平后撤下未成交挂单，18:00 ET 重新开放交易。</dd></div>
          </dl>
          <p class="db-pf-rule-notice">每笔开仓必须设置止损。考试账户领取后无法重置。</p>
          <label class="db-pf-ack"><input id="dbPfRulesAck" type="checkbox" required>我已阅读并接受本次考试规则</label>
          <p id="dbPfClaimStatus" role="status" hidden></p>
        </div>
        <footer class="db-new-actions"><button type="button" id="dbPfRulesCancel">取消</button>
          <button type="submit" id="dbPfRulesConfirm" disabled>确认领取</button></footer>
      </form>
    </dialog>
    <dialog class="db-new-dialog db-pf-dialog db-pf-success" id="dbPfSuccessDialog" aria-labelledby="dbPfSuccessTitle">
      <header class="db-new-head"><div><h2 id="dbPfSuccessTitle">账号已开通</h2><p>选择要交易的品种，即可打开考试图表。</p></div>
        <button class="db-new-close" id="dbPfSuccessClose" type="button" aria-label="关闭">×</button></header>
      <div class="db-pf-dialog-body">
        <div class="db-pf-issued-card"><div class="db-pf-account-head"><span id="dbPfIssuedMode"></span><span class="db-pf-live">已开通</span></div>
          <span class="db-pf-meta">评估账户</span><strong class="db-pf-balance" id="dbPfIssuedBalance"></strong><b id="dbPfIssuedCode"></b>
          <dl><div><dt>基础盈利目标</dt><dd>$3,000</dd></div><div><dt>最大回撤</dt><dd>$2,000</dd></div><div><dt>最大仓位</dt><dd id="dbPfIssuedSize"></dd></div></dl>
        </div>
      </div>
      <footer class="db-new-actions"><button type="button" class="db-pf-primary" id="dbPfChoose">去选品种</button></footer>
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
    $('dbPfSize').textContent = `${pfMaxQty(micro.checked)} 手`;
    if (!profile) { $('dbPfContract').textContent = ''; return; }
    const contract = pfContractFor(profile.symbol, micro.checked);
    $('dbPfContract').textContent = `${pfContractLabel(profile.symbol, micro.checked)} 每点 $${contract.pointValue} / 手，领取后合约规格固定。`;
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
      $('dbPfCoverage').textContent = `${from} 至 ${through}（纽约时间）`;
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
    $('dbPfDays').textContent = `${pfTradeDays(trades, pos)} 天`;
    $('dbPfPosition').textContent = `${pos?.qty ?? 0} / ${pfMaxQty(isMicro)} 手`;
    const locked = !!pos || orders.some(order => !order.done);
    $('dbPfChooseHint').textContent = locked ? '有持仓或挂单，请继续当前品种。' : '所有品种共用这个账户和已保存的回放时间。';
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
      detail.textContent = blocked ? (profile ? '持仓或挂单期间不可切换' : '暂无覆盖当前进度的行情') :
        `${pfContractLabel(symbol, isMicro)} · ${fmtDollars.format(contract.pointValue)} / 点 / 手 · ${fmtDollars.format(contract.fee)} / 手 / 单边`;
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
    say('正在读取本地考试记录…');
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
      if (!profiles.length) select.add(option('暂无可用行情', ''));
      syncProfile();
      syncRange();
      renderAccount();
      honors.render(history);
      const labels = { active: '进行中', passed: '通过', failed: '失败' };
      const historyEmpty = $('dbPfHistoryEmpty');
      historyEmpty.textContent = '暂无考试成绩';
      historyEmpty.hidden = !!history.length;
      $('dbPfHistoryList').replaceChildren(...history.slice(0, 10).map(record => {
        const item = document.createElement('li');
        const { exam, micro: isMicro, realized } = record.account;
        const status = exam.reason === 'symbol_retired' ? '品种下架 · 已归档' : labels[exam.status];
        item.textContent = `${status} · ${pfContractLabel(exam.symbol, isMicro)} · 考试已实现盈亏 ${fmtDollars.format(realized)}`;
        return item;
      }));
      const error = globalThis.sessionStorage.getItem(PF_LAUNCH_ERROR);
      globalThis.sessionStorage.removeItem(PF_LAUNCH_ERROR);
      say(message || error || '', !!(message || error));
      setBusy(false);
    } catch (error) {
      if (sequence !== readSequence || version !== pageVersion) return;
      say(message || `读取考试记录失败：${error.message}`, true);
      $('dbPfHistoryEmpty').textContent = '成绩暂时无法读取';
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
    $('dbPfRuleTiming').textContent = options.mode === 'range' ? `${options.startDay} 至 ${options.endDay}（纽约时间）` :
      '从本地行情抽取一日，从当天首根可用的分钟 K 线开始回放。';
    $('dbPfRuleSize').textContent = `最多 ${pfMaxQty(claim.micro)} 手`;
    $('dbPfRuleContracts').textContent = PF_TRADABLE.map(symbol => {
      const contract = pfContractFor(symbol, claim.micro);
      return `${pfContractLabel(symbol, claim.micro)} ${fmtDollars.format(contract.pointValue)} / 点 / 手，单边 ${fmtDollars.format(contract.fee)} / 手`;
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
    showClaimStatus('正在检查本地行情…');
    const controller = new PropFirmController();
    try {
      const { bar, endTs, coverage } = await preparePfStart(new BarSource(profile), profile, {
        ...options, onScan: () => showClaimStatus('正在扫描区间行情…')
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
      $('dbPfIssuedSize').textContent = `${pfMaxQty(useMicro)} 手`;
      success.showModal();
    } catch (error) {
      await controller.close().catch(() => {});
      if (version !== pageVersion) return;
      const existing = await getActiveExamSummary().catch(() => null);
      if (version !== pageVersion) return;
      if (existing) {
        rules.close();
        await load(`领取失败：${error.message}`);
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
    say(`正在定位 ${profile.symbol} 的考试行情…`);
    const controller = new PropFirmController();
    try {
      const { sim, record } = await controller.resume(active);
      if (record.id !== expected.id || record.revision !== expected.revision) throw new Error('考试已在其他窗口更新，请重新选择品种');
      const cursor = sim.exam.cursor;
      const bar = await new BarSource(profile).prevBar(cursor + 1);
      if (bar?.timestamp !== cursor) throw new Error(`${profile.symbol} 缺少考试游标对应的分钟行情，请选择其他品种`);
      if (version !== pageVersion) { await controller.close(); return; }
      if (profile.id !== record.profileId) {
        controller.noteProfile(profile.id);
        const switched = sim.setSymbol(profile.symbol, bar);
        if (!switched.ok) throw new Error(switched.reason);
      } else if (sim.symbol !== profile.symbol) throw new Error('考试记录与本地行情品种不一致');
      await controller.close();
      if (version === pageVersion) openChart(record.id, profile.id);
    } catch (error) {
      await controller.close().catch(() => {});
      if (version === pageVersion) await load(`进入考试失败：${error.message}`);
    }
  }
  window.addEventListener('pagehide', () => { pageVersion++; });
  window.addEventListener('pageshow', event => { if (event.persisted) load(); });
  load();
}
