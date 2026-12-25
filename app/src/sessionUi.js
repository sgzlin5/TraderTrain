/**
 * 场次面板 —— 第 7 批 7f
 *
 * 场次统计、场次列表、截图列表、导出、指针/修饰键微调。整段 181 行从 main.js 搬出来，
 * 正文一行没改；宿主依赖走模块级注入（store 是 main.js 那个 SessionStore 单例）。
 */

import { computeStats, download, sessionInitialCapital, sessionToJson, tradesToCsv } from './session.js';
import { fmtTs, fmtDay } from './fmt.js';
import { fmtPrice } from './instruments.js';
import { TradeSim } from './trade.js';
import { PropFirmTrade } from './propFirmTrade.js';
import { FuturesTrade } from './futuresTrade.js';
import { PF_START_EQUITY, PF_TRADABLE, pfContractFor } from './propFirm.js';
import { backtestSetupUrl, sessionChartUrl, sessionReportUrl } from './sessionLaunch.js';
import { sessionReplayDay } from './replayModes.js';
import { cancelOrderConfirmation } from './trade-ui.js';
import { t as tr } from './i18n.js';

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let store = null;
let enableReplay = null;
let goHome = null;
let finishDayBacktest = null;
let MB = (n) => +(n / 1048576).toFixed(1);

export function initSessionUi(deps) {
  state = deps.state;
  if (deps.$) $ = deps.$;
  if (deps.store) store = deps.store;
  if (deps.applyReplayMode) enableReplay = deps.applyReplayMode;
  if (deps.goHome) goHome = deps.goHome;
  if (deps.finishDayBacktest) finishDayBacktest = deps.finishDayBacktest;
  if (deps.MB) MB = deps.MB;
}

/* ---- 对外接口：main.js 留同名薄壳 ---- */
export {
  ensureSession, renderStats, renderSession, renderShotList, renderSessionList,
  wireSession, endSession, watchPointer, nudgeDrawingPreview, wireModifierNudge, branchSession, activateAccount,
};
/* ---------------- 场次 ---------------- */

async function activateAccount(ses, { price = null } = {}) {
  await state._tradeSave;
  cancelOrderConfirmation();
  let trade = state.trade;
  if (!trade) return;
  state._restoringTrade = true;
  try {
    const exam = ses.account?.exam;
    const sesSymbol = ses.symbol || state.profile?.symbol || '';
    if (exam) {
      if (!(trade instanceof PropFirmTrade)) {
        trade = new PropFirmTrade({ startTs: exam.startTs, micro: !!ses.account.micro, onChange: trade.onChange });
        state.trade = trade;
        state.onTradeInstanceChanged?.(trade);
      }
    } else if (ses.account?.kind === 'futures') {
      if (!(trade instanceof FuturesTrade && trade.symbol === ses.account.symbol && !!trade.micro === !!ses.account.micro &&
            trade.fee === ses.account.fee)) {
        const symbol = PF_TRADABLE.includes(ses.account.symbol) ? ses.account.symbol : 'GC';
        trade = new FuturesTrade({ symbol, micro: ses.account.micro, fee: ses.account.fee,
          equity: ses.account.equity, onChange: trade.onChange });
        state.trade = trade;
        state.onTradeInstanceChanged?.(trade);
      }
    } else if (!ses.account && PF_TRADABLE.includes(sesSymbol)) {
      // 普通回放与每日挑战统一使用 CR FLEX 50K 账户（本金 $50,000、标准 4 手 / Micro 40 手）
      if (!(trade instanceof FuturesTrade && trade.symbol === sesSymbol && !trade.micro)) {
        const contract = pfContractFor(sesSymbol, false);
        trade = new FuturesTrade({ symbol: sesSymbol, micro: false, fee: contract.fee,
          equity: PF_START_EQUITY, onChange: trade.onChange });
        state.trade = trade;
        state.onTradeInstanceChanged?.(trade);
      }
    } else if ((!ses.account || ses.account.kind !== 'futures') && (trade instanceof PropFirmTrade || trade instanceof FuturesTrade)) {
      trade = new TradeSim({ onChange: trade.onChange });
      state.trade = trade;
      state.onTradeInstanceChanged?.(trade);
    }
    trade.readOnly = false;
    if (ses.account) trade.restoreAccount(ses.account);
    else {
      trade.resetAccount();
      trade.trades = (ses.trades || []).map(t => ({ ...t }));
      trade.realized = trade.trades.reduce((sum, t) => sum + t.pnl, 0);
      trade.emit();
    }
    trade.readOnly = ses.endedAt != null;
    if (price != null) trade.markPrice(price);
    state.tradeUI?.sync?.();
    state._tradeSeen = trade.trades.length;
    state._tradeSessionId = ses.id;
    state.prevPos = trade.pos;
    for (const tab of state.tabs || []) {
      for (const cell of tab.ws?.cells || []) {
        if (!cell.draw) continue;
        const nextSessionId = ses.isolatedDrawings ? ses.id : null;
        if (cell.draw.sessionId === nextSessionId) continue;
        clearTimeout(cell.draw._persistTimer);
        await cell.draw.persist();
        cell.draw.sessionId = nextSessionId;
        cell.app.chart?.drawings?.fromJSON({ version: 1, drawings: [] });
        await cell.draw.load();
      }
    }
  } finally { state._restoringTrade = false; }
}

/** Restore the latest event-time account at or before the target; quiet bars do not change orders. */
async function branchSession(from, to) {
  const ses = state?.session;
  if (!(to < from) || !ses || !state.trade || ses.endedAt != null || state.trade.readOnly) return;
  await state._tradeSave;
  if (state.session !== ses || ses.endedAt != null || state.trade?.readOnly) return;
  const timeline = ses.accountTimeline || {};
  const at = Object.keys(timeline).map(Number).filter(ts => Number.isFinite(ts) && ts <= to)
    .sort((a, b) => b - a)[0];
  // A trimmed history cannot safely reconstruct an account before its eviction watermark.
  const saved = (ses.accountTimelineFloor == null || to > ses.accountTimelineFloor) && at != null
    ? timeline[at] : null;
  if (saved) {
    ses.account = saved;
    ses.trades = saved.trades.map(t => ({ ...t }));
    ses.accountTimeline = Object.fromEntries(Object.entries(timeline).filter(([ts]) => Number(ts) <= to));
    // The event checkpoint contains account state; the target bar supplies exact floating P/L.
    // prevBar is strictly before its argument, so +1 includes an exact target minute.
    let targetBar = null;
    try { targetBar = await state.app?.source?.prevBar(to + 1); } catch { /* keep checkpoint price */ }
    await activateAccount(ses, { price: targetBar?.close });
    ses.account = state.trade.accountSnapshot();
    await store.save(ses, { preserveMetadata: true });
  } else {
    state.session = await store.create({
      symbol: state.profile.symbol, period: state.app?.periodKey || null, startTs: to
    });
    await activateAccount(state.session);
  }
  $('sessName').value = state.session.name;
  $('sessNote').value = state.session.note || '';
  await renderSession();
}

async function ensureSession(symbol, selected = null) {
  const id = selected ? null : await store.activeId();
  let ses = selected ?? (id ? await store.get(id) : null);
  if (!ses || ses.symbol !== symbol) ses = await store.create({ symbol });
  state.session = ses;
  await activateAccount(ses);
  state.sessions = await store.list();
  $('sessName').value = ses.name;
  $('sessNote').value = ses.note || '';
  await renderSession();
  return ses;
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[ch]);

function renderStats(session) {
  const st = computeStats(session.trades || [], sessionInitialCapital(session));
  const cell = (v, label) => `<div class="s"><b>${v}</b><span>${label}</span></div>`;
  $('statBox').innerHTML = [
    cell(st.count, tr('session.ui.trades')),
    cell(st.winRate + '%', tr('session.ui.winRate')),
    cell(st.netProfit.toFixed(2), tr('session.ui.net')),
    cell(st.profitFactor === Infinity ? '∞' : st.profitFactor, tr('session.ui.pf')),
    cell(st.expectancy.toFixed(2), tr('session.ui.expectancy')),
    cell(st.maxDrawdown.toFixed(2), tr('session.ui.maxDD')),
    cell(st.wins + '/' + st.losses, tr('session.ui.winsLosses')),
    cell(st.maxConsecWins, tr('session.ui.maxWins')),
    cell(st.maxConsecLosses, tr('session.ui.maxLosses'))
  ].join('');
  return st;
}

async function renderSession() {
  const ses = state.session;
  if (!ses) return;
  const st = renderStats(ses);
  $('sessInfo').textContent = tr('session.ui.info', { name: ses.name, symbol: ses.symbol, created: fmtTs(ses.createdAt), ended: ses.endedAt ? tr('session.ui.endedAt', { time: fmtTs(ses.endedAt) }) : tr('session.ui.active'), equity: st.finalEquity.toFixed(2) });
  $('sessTrades').innerHTML = ses.trades.length
    ? ses.trades.slice().reverse().map((t, i) => `
      <div class="t"><span>${ses.trades.length - i}. ${t.side === 'long' ? tr('trade.side.long') : tr('trade.side.short')} ${escapeHtml(t.qty)} @ ${fmtPrice(t.entry, ses.symbol || state.profile?.symbol)} → ${fmtPrice(t.exit, ses.symbol || state.profile?.symbol)}
        <span class="muted">${escapeHtml(t.why)} · ${fmtTs(t.closeTs)}</span></span>
        <span class="${t.pnl >= 0 ? 'pos' : 'neg'}">${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}</span></div>`).join('')
    : `<div class="muted">${escapeHtml(tr('archive.noClosedTrades'))}</div>`;
  await renderShotList();
  await renderSessionList();
}

async function renderShotList() {
  const ses = state.session;
  if (!ses) return;
  const box = $('shotList');
  box.innerHTML = '';
  let bytes = 0;
  for (const s of (ses.shots || []).slice(-12).reverse()) {
    const url = await store.shotUrl(s.key);
    bytes += s.bytes || 0;
    if (!url) continue;
    const img = document.createElement('img');
    img.src = url;
    img.title = tr(s.phase === 'open' ? 'session.ui.shotOpen' : 'session.ui.shotClose', { time: fmtTs(s.ts) });
    img.onclick = () => window.open(url, '_blank');
    box.appendChild(img);
  }
  $('shotInfo').textContent = ses.shots?.length ? tr('session.ui.shotsCount', { n: ses.shots.length, mb: MB(bytes) }) : tr('session.ui.shotsNone');
}

async function renderSessionList() {
  const list = await store.list();
  state.sessions = list;
  const ul = $('sessList');
  ul.innerHTML = '';
  if (!list.length) {
    ul.innerHTML = `<li class="empty-card"><b>${escapeHtml(tr('session.ui.empty'))}</b>
      <p>${escapeHtml(tr('session.ui.emptyHint'))}</p></li>`;
  }
  for (const s of list.slice().reverse().slice(0, 20)) {
    const li = document.createElement('li');
    li.innerHTML = `<span>${escapeHtml(s.name)}<div class="meta">${escapeHtml(s.symbol)} · ${escapeHtml(tr('session.ui.listMeta', { n: s.count, day: fmtDay(s.createdAt) }))}</div></span>`;
    const box = document.createElement('span');
    const open = document.createElement('button');
    open.textContent = state.session?.id === s.id ? tr('session.ui.current') : tr('session.ui.view');
    open.onclick = async () => {
      state.replay?.pause?.();
      await state.replay?._currentStep;
      await state._tradeSave;
      const full = await store.get(s.id);
      if (!full) return;
      if (goHome && (state._dayWindow || sessionReplayDay(full))) {
        if (full.endedAt != null) await goHome(sessionReportUrl(full.id));
        else if (full.id !== state.session?.id) await goHome(sessionChartUrl(full.id));
        return;
      }
      if ((full.profileId && full.profileId !== state.profile?.id) ||
          (full.symbol && state.profile?.symbol && full.symbol !== state.profile.symbol)) {
        const el = $('stMsg'); if (el) el.textContent = tr('session.ui.wrongSymbol'); return;
      }
      state._backtestReady = false;
      if (full.isolatedDrawings) $('chart').style.visibility = 'hidden';
      state.session = full;
      await store.setActive(full.id);
      await activateAccount(full);
      if (full.isolatedDrawings) {
        try {
          if (state.app.periodKey !== '1m') await state.app.switchPeriod('1m');
          if (!state.replayMode) await enableReplay?.(true, { silent: true });
          const cursor = full.cursor ?? full.startTs;
          if (await state.replay.setStart(cursor, { enter: true, skipAccountNavigation: true }) === false || state.app.lastBar()?.timestamp !== cursor) throw new Error(tr('main.launch.cursorRestoreFailed'));
          state.replayCfg = full.replayCfg || state.replayCfg;
          if ($('rpMode')) { $('rpMode').value = state.replayCfg.kind; $('rpMode').dispatchEvent(new Event('change')); }
          state._backtestReady = true;
          $('chart').style.visibility = '';
        } catch (error) { if ($('stMsg')) $('stMsg').textContent = tr('main.launch.restoreBacktestFailed', { error: error.message }); return; }
      }
      $('sessName').value = full.name;
      $('sessNote').value = full.note || '';
      await renderSession();
    };
    const del = document.createElement('button');
    del.className = 'ghost'; del.textContent = tr('common.delete');
    let armed = false, timer = null;
    del.onclick = async () => {
      if (!armed) {
        armed = true; del.textContent = tr('archive.confirmDelete');
        timer = setTimeout(() => { armed = false; del.textContent = tr('common.delete'); }, 3000);
        return;
      }
      clearTimeout(timer);
      await store.remove(s.id);
      if (state.session?.id === s.id) { state.session = null; await ensureSession(state.profile.symbol); }
      await renderSession();
    };
    box.append(open, del);
    li.appendChild(box);
    ul.appendChild(li);
  }
}

async function endSession() {
  const session = state.session, trade = state.trade;
  if (!session || session.endedAt != null || state._endingSession || state._homeNavigation ||
      state.pfController || state._pfTransition || state._standalone || state.challenge?.active) return;
  if (state._dayWindow && finishDayBacktest) {
    state.replay?.pause?.();
    await state.replay?._currentStep;
    return finishDayBacktest();
  }
  state._endingSession = true;
  cancelOrderConfirmation();
  state.replay?.pause?.();
  if (trade) trade.readOnly = true;
  const status = $('stMsg');
  try {
    await state.replay?._currentStep;
    await state._tradeSave;
    await store.end(session);
    if (session.endedAt == null) throw new Error(tr('session.ui.missing'));
    if (state.session === session) {
      state.tradeUI?.sync?.();
      await renderSession();
      if (status) status.textContent = tr('session.ui.archived');
    }
  } catch (error) {
    if (trade && trade === state.trade && state.session === session) trade.readOnly = session.endedAt != null;
    if (status) status.textContent = tr('session.ui.archiveFailed', { error: error.message });
  } finally { state._endingSession = false; }
}

function wireSession() {
  $('btnSession').onclick = async () => {
    $('sessionPanel').hidden = !$('sessionPanel').hidden;
    $('btnSession').classList.toggle('active', !$('sessionPanel').hidden);
    if (!$('sessionPanel').hidden) { await renderSession(); }
  };
  $('closeSession').onclick = () => { $('sessionPanel').hidden = true; $('btnSession').classList.remove('active'); };

  $('sessSaveName').onclick = async () => {
    const session = state.session;
    if (!session) return;
    session.name = $('sessName').value.trim() || session.name;
    session.note = $('sessNote').value;
    await store.updateMeta(session.id, { name: session.name, note: session.note });
    await renderSession();
  };
  $('sessNote').onblur = $('sessSaveName').onclick;

  $('sessNew').onclick = async () => {
    if (!state.profile) return;
    if (state._dayWindow && goHome) return goHome(backtestSetupUrl(state.replayCfg.kind, state.profile.id));
    state.replay?.pause?.();
    await state.replay?._currentStep;
    await state._tradeSave;
    const name = ($('sessName').value || '').trim() || tr('session.ui.defaultName', { time: new Date().toISOString().slice(5, 16).replace('T', ' ') });
    state.session = await store.create({ symbol: state.profile.symbol, name, period: state.app?.periodKey || null, startTs: state.replay?.cursor || null });
    await activateAccount(state.session);
    $('sessName').value = state.session.name;
    $('sessNote').value = '';
    await renderSession();
  };

  $('sessEnd').onclick = endSession;

  $('sessExportJson').onclick = () => {
    if (!state.session) return;
    const ses = state.session;
    download(`${ses.symbol}-${ses.id}.json`, sessionToJson(ses));
  };
  $('sessExportCsv').onclick = () => {
    if (!state.session) return;
    const ses = state.session;
    const unit = ses.account?.kind === 'futures' ? tr('trade.unit.contracts') : 'oz';
    download(`${ses.symbol}-${ses.id}.csv`, '\ufeff' + tradesToCsv(ses.trades, unit), 'text/csv');
  };
}


/** 按住/松开修饰键时，重算一次绘制预览（不用等鼠标再动一下） */
let _lastPointer = null;
function watchPointer() {
  document.addEventListener('mousemove', (e) => { _lastPointer = { x: e.clientX, y: e.clientY }; }, true);
}
function nudgeDrawingPreview() {
  const d = state.draw;
  if (!d || !d.pending || !_lastPointer) return;
  const cvs = [...document.querySelectorAll('#chart canvas')];
  const big = cvs.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
  if (!big) return;
  try {
    big.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true, cancelable: true, view: window,
      clientX: _lastPointer.x, clientY: _lastPointer.y, buttons: 0, detail: 1
    }));
  } catch {}
}
function wireModifierNudge() {
  watchPointer();
  const keys = new Set(['Shift', 'Control']);
  window.addEventListener('keydown', (e) => { if (keys.has(e.key)) nudgeDrawingPreview(); }, true);
  window.addEventListener('keyup', (e) => { if (keys.has(e.key)) nudgeDrawingPreview(); }, true);
}
