import { SessionStore } from './session.js';
import { kvSet } from './db.js';
import { BarSource } from './source.js';
import { FuturesTrade } from './futuresTrade.js';
import { PF_START_EQUITY, PF_TRADABLE, pfContractFor, pfEasternTime, pfMaxQty, pfSymbolSupported } from './propFirm.js';
import { etAt, normalizeReplayCfg, randomReplayDay } from './replayModes.js';
import { t as tr } from './i18n.js';

const wallTime = ts => {
  const p = pfEasternTime(ts);
  return `${p.day}T${String(Math.floor(p.minutes / 60)).padStart(2, '0')}:${String(p.minutes % 60).padStart(2, '0')}`;
};
const byId = (root, id) => root.querySelector(`#${id}`);

export function createBacktestDialog(profiles) {
  const dialog = document.createElement('dialog');
  dialog.className = 'db-new-dialog';
  dialog.setAttribute('aria-labelledby', 'newRunTitle');
  dialog.innerHTML = `<form id="newRunForm">
    <header class="db-new-head"><div><h2 id="newRunTitle">${tr('nb.title')}</h2><p>${tr('nb.sub')}</p></div><button type="button" id="newRunClose" class="db-new-close" aria-label="${tr('common.close')}">×</button></header>
    <div class="db-new-fields">
      <label>名称<input id="newRunName" maxlength="80" placeholder="${tr('nb.untitled')}"></label>
      <label><span>${tr('nb.tag')}</span><input id="newRunTag" maxlength="80" placeholder="${tr('nb.tagPlaceholder')}"></label>
      <div class="db-new-grid"><label>${tr('nb.mode')}<select id="newRunMode"><option value="continuous">${tr('ws.replay.mode.continuous')}</option><option value="session">${tr('ws.replay.mode.session')}</option><option value="random">${tr('ws.replay.mode.random')}</option></select></label>
      <label>${tr('nb.symbol')}<select id="newRunSymbol"></select></label></div>
      <div class="db-new-grid" id="newRunHours" hidden><label>${tr('nb.hourStart')}<input id="newRunHourStart" type="time" value="09:30"></label><label>${tr('nb.hourEnd')}<input id="newRunHourEnd" type="time" value="16:00"></label></div>
      <label class="db-new-micro"><input id="newRunMicro" type="checkbox"><span><strong>${tr('ws.pf.micro')}</strong><small id="newRunContractInfo"></small></span></label>
      <p class="db-sub">${tr('nb.accountNote')}</p>
      <label id="newRunStartField">${tr('nb.start')}<input id="newRunStart" type="datetime-local" required><small id="newRunRange"></small></label>
      <p id="newRunDayHint" class="db-sub" hidden>${tr('nb.dayHint')}</p>
      <div class="db-new-grid"><label>${tr('nb.capital')}<input id="newRunCapital" type="number" value="50000" readonly required></label>
      <label>${tr('nb.fee')}<input id="newRunFee" type="number" min="0" step="0.01" value="0" required></label></div>
      <p id="newRunError" class="db-new-error" role="alert" hidden></p>
    </div><footer class="db-new-actions"><button type="button" id="newRunCancel">${tr('common.cancel')}</button><button type="submit" id="newRunSubmit">${tr('nb.create')}</button></footer>
  </form>`;
  document.body.append(dialog);
  const get = id => byId(dialog, id), form = get('newRunForm'), select = get('newRunSymbol');
  const available = profiles.filter(p => Number.isFinite(p.first) && Number.isFinite(p.last) && p.last > p.first &&
    PF_TRADABLE.includes(p.symbol));
  for (const p of available) {
    const opt = document.createElement('option'); opt.value = p.id;
    opt.textContent = p.symbol;
    select.append(opt);
  }
  if (!available.length) { const opt = document.createElement('option'); opt.textContent = tr('factor.profile.noneAvailable'); select.append(opt); select.disabled = true; get('newRunSubmit').disabled = true; }
  const current = () => available.find(p => p.id === select.value);
  const sync = async () => {
    const p = current(), supported = p && pfSymbolSupported(p.symbol);
    get('newRunMicro').disabled = !supported;
    if (!supported) get('newRunMicro').checked = false;
    get('newRunFee').disabled = !supported;
    const c = supported ? pfContractFor(p.symbol, get('newRunMicro').checked) : null;
    get('newRunFee').value = String(c?.fee ?? 0);
    get('newRunContractInfo').textContent = c ? tr('nb.contractInfo', { point: c.pointValue, max: pfMaxQty(get('newRunMicro').checked) }) : '';
    get('newRunRange').textContent = p ? tr('nb.range', { first: wallTime(p.first).replace('T', ' '), last: wallTime(p.last).replace('T', ' ') }) : tr('nb.importFirstShort');
    if (p) get('newRunStart').value = wallTime(p.first);
  };
  select.addEventListener('change', sync);
  get('newRunMicro').addEventListener('change', () => {
    const p = current(), c = p && pfSymbolSupported(p.symbol) ? pfContractFor(p.symbol, get('newRunMicro').checked) : null;
    if (c) { get('newRunFee').value = String(c.fee); get('newRunContractInfo').textContent = tr('nb.contractInfo', { point: c.pointValue, max: pfMaxQty(get('newRunMicro').checked) }); }
  });
  const syncMode = () => {
    const continuous = get('newRunMode').value === 'continuous';
    get('newRunHours').hidden = get('newRunMode').value !== 'session';
    get('newRunStartField').hidden = !continuous;
    get('newRunStart').required = continuous;
    get('newRunDayHint').hidden = continuous;
    get('newRunDayHint').textContent = continuous ? '' : get('newRunMode').value === 'session'
      ? tr('nb.dayHintSession') : tr('nb.dayHintRandom');
  };
  get('newRunMode').addEventListener('change', syncMode);
  for (const id of ['newRunClose', 'newRunCancel']) get(id).onclick = () => dialog.close();
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const p = current(), error = get('newRunError'), submit = get('newRunSubmit');
    error.hidden = true; submit.disabled = true;
    try {
      if (!p) throw new Error(tr('nb.importFirst'));
      const equity = PF_START_EQUITY, fee = Number(get('newRunFee').value);
      if (!Number.isFinite(fee) || fee < 0) throw new Error(tr('nb.feeInvalid'));
      const kind = get('newRunMode').value;
      const replayCfg = normalizeReplayCfg(kind === 'session'
        ? { kind, start: get('newRunHourStart').value, end: get('newRunHourEnd').value } : { kind });
      if (replayCfg.kind === 'session' && replayCfg.start >= replayCfg.end) throw new Error(tr('nb.sessionOrder'));
      const source = new BarSource(p);
      let ts, replayWindow;
      if (kind !== 'continuous') {
        replayWindow = await randomReplayDay(p, replayCfg, source);
        if (!replayWindow) throw new Error(tr('nb.noCoveringDay'));
        ts = replayWindow.startTs;
      } else {
        const parts = get('newRunStart').value.split('T'), hm = parts[1]?.split(':').map(Number);
        ts = parts[0] && hm?.length === 2 ? etAt(parts[0], hm[0] * 60 + hm[1]) : null;
        if (!Number.isFinite(ts) || ts < p.first || ts > p.last) throw new Error(tr('nb.startOutOfRange'));
        const [bar] = await source.nextBars(ts - 1, 1);
        if (!bar || bar.timestamp !== ts) throw new Error(tr('nb.noMinuteBar'));
      }
      if (!Number.isFinite(ts)) throw new Error(tr('nb.noStart'));
      if (!(await source.nextBars(ts, 1))?.length) throw new Error(tr('nb.noDataAfterStart'));
      const sim = new FuturesTrade({ symbol: p.symbol, micro: get('newRunMicro').checked, fee, equity });
      const store = new SessionStore(), name = get('newRunName').value.trim() || tr('nb.untitled');
      const session = await store.create({ symbol: p.symbol, name, period: '1m', startTs: ts });
      session.profileId = p.id; session.initialCapital = equity; session.replayCfg = replayCfg; session.isolatedDrawings = true; session.cursor = ts;
      if (replayWindow) session.replayWindow = replayWindow;
      session.tags = get('newRunTag').value.trim() ? [get('newRunTag').value.trim()] : [];
      session.account = sim.accountSnapshot();
      session.accountTimeline = { [ts]: sim.accountSnapshot() };
      await store.save(session);
      await kvSet('ui:replay', true);
      globalThis.sessionStorage.setItem('tt:new-backtest', session.id);
      location.assign('index.html');
    } catch (err) { error.textContent = err?.message || String(err); error.hidden = false; submit.disabled = false; }
  });
  sync();
  return { show({ kind, profileId } = {}) {
    if (available.some(profile => profile.id === profileId)) { select.value = profileId; sync(); }
    if (kind) { get('newRunMode').value = normalizeReplayCfg({ kind }).kind; syncMode(); }
    dialog.showModal(); get('newRunName').focus();
  }, dialog };
}
