/**
 * 复盘档案面板 —— 第 7 批 7e
 *
 * 场次档案：列表查询、详情、导出报告、归档面板接线。整段 222 行从 main.js 搬出来，
 * 正文一行没改；宿主依赖走模块级注入（store 就是 main.js 那个 SessionStore 单例）。
 */

import { fmtTs, fmtDay, fmtLocalInput } from './fmt.js';
import { fmtPrice } from './instruments.js';
import { computeStats, download, sessionInitialCapital, sessionToJson } from './session.js';
import { activateAccount } from './sessionUi.js';
import { sessionChartUrl, sessionReportUrl } from './sessionLaunch.js';
import { sessionReplayDay } from './replayModes.js';
import { t as tr } from './i18n.js';
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);

/* ---- 宿主注入（名字与 main.js 一致，正文因此零改动） ---- */
let state = null;
let $ = (id) => document.getElementById(id);
let updateStatus = () => {};
let store = null;
let renderPeriods = () => {};
let renderTrade = () => {};
let renderSession = async () => {};
let exportSessionReport = async () => {};
let goHome = null;
let ensureSession = null;

export function initArchiveUi(deps) {
  state = deps.state;
  if (deps.$) $ = deps.$;
  if (deps.updateStatus) updateStatus = deps.updateStatus;
  if (deps.store) store = deps.store;
  if (deps.renderPeriods) renderPeriods = deps.renderPeriods;
  if (deps.renderTrade) renderTrade = deps.renderTrade;
  if (deps.renderSession) renderSession = deps.renderSession;
  if (deps.exportSessionReport) exportSessionReport = deps.exportSessionReport;
  if (deps.goHome) goHome = deps.goHome;
  if (deps.ensureSession) ensureSession = deps.ensureSession;
}

/* ---------------- 复盘档案 ---------------- */

const AR_SORT = {
  'time-desc': (a, b) => b.createdAt - a.createdAt,
  'time-asc': (a, b) => a.createdAt - b.createdAt,
  'pnl-desc': (a, b) => (b.netProfit || 0) - (a.netProfit || 0),
  'pnl-asc': (a, b) => (a.netProfit || 0) - (b.netProfit || 0),
  'count-desc': (a, b) => (b.count || 0) - (a.count || 0),
  'rating-desc': (a, b) => (b.rating || 0) - (a.rating || 0)
};

function arQuery() {
  if (!state.arq) state.arq = { symbol: 'all', st: 'all', sort: 'time-desc', q: '' };
  return state.arq;
}

const stars = (n) => '★'.repeat(Math.max(0, Math.min(5, n || 0))) + '☆'.repeat(5 - Math.max(0, Math.min(5, n || 0)));
const pnlCls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : 'muted');

async function renderArchive() {
  const q = arQuery();
  const all = await store.list();
  state.sessions = all;

  const syms = [...new Set(all.map(a => a.symbol).filter(Boolean))];
  const sel = $('arSymbol');
  const sig = syms.join('|');
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.innerHTML = `<option value="all">${escapeHtml(tr('archive.allSymbols'))}</option>` + syms.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    sel.value = q.symbol;
  }

  let rows = all.filter(a => {
    if (q.symbol !== 'all' && a.symbol !== q.symbol) return false;
    if (q.st === 'open' && a.endedAt) return false;
    if (q.st === 'closed' && !a.endedAt) return false;
    if (q.q) {
      const hay = `${a.name} ${(a.tags || []).join(' ')} ${a.conclusion || ''} ${a.note || ''}`.toLowerCase();
      if (!hay.includes(q.q)) return false;
    }
    return true;
  }).sort(AR_SORT[q.sort] || AR_SORT['time-desc']);

  const netAll = rows.reduce((s, a) => s + (a.netProfit || 0), 0);
  const nTrades = rows.reduce((s, a) => s + (a.count || 0), 0);
  $('arSummary').textContent = tr('archive.summary', {
    count: rows.length, trades: nTrades, net: `${netAll >= 0 ? '+' : ''}${netAll.toFixed(2)}`,
  });

  const box = $('arList');
  if (!rows.length) {
    box.innerHTML = `<div class="ar-empty">${escapeHtml(tr('archive.empty'))}</div>`;
    return;
  }

  box.innerHTML = rows.map(a => `
    <div class="ar-row" data-id="${escapeHtml(a.id)}">
      <div class="ar-line">
        <span class="ar-name">${escapeHtml(a.name)}${(a.tags || []).length ? `<em>${a.tags.map(t => `#${escapeHtml(t)}`).join(' ')}</em>` : ''}</span>
        <span class="ar-meta">${escapeHtml(a.symbol || '-')} · ${escapeHtml(a.period || '-')} · ${fmtDay(a.createdAt)}${a.endedAt ? '' : ` · ${escapeHtml(tr('archive.inProgress'))}`}</span>
        <span class="ar-count">${escapeHtml(tr('archive.tradesCount', { n: a.count || 0 }))}</span>
        <span class="ar-pnl ${pnlCls(a.netProfit)}">${a.netProfit > 0 ? '+' : ''}${(a.netProfit || 0).toFixed(2)}</span>
        <span class="ar-rate" title="${escapeHtml(tr('archive.rating'))}">${stars(a.rating)}</span>
        <span class="ar-act">
          <button class="btn ghost" data-open>${escapeHtml(tr('archive.open'))}</button>
          <button class="btn ghost" data-exp>${escapeHtml(tr('archive.export'))}</button>
          <button class="btn ghost" data-pdf>${escapeHtml(tr('archive.report'))}</button>
          <button class="btn ghost" data-del>${escapeHtml(tr('archive.delete'))}</button>
        </span>
      </div>
      <div class="ar-detail" hidden></div>
    </div>`).join('');

  box.querySelectorAll('.ar-row').forEach(row => {
    const id = row.dataset.id;
    const brief = rows.find(a => a.id === id);
    const detail = row.querySelector('.ar-detail');

    row.querySelector('.ar-line').onclick = async (e) => {
      if (e.target.closest('button')) return;
      if (!detail.hidden) { detail.hidden = true; return; }
      const full = await store.get(id);
      if (!full) return;
      detail.innerHTML = await detailHtml(full);
      detail.hidden = false;
      wireDetail(detail, full);
    };

    row.querySelector('[data-open]').onclick = async () => { await openArchive(brief); };
    row.querySelector('[data-exp]').onclick = async () => {
      const full = await store.get(id);
      if (!full) return;
      download(`${full.symbol}-${full.id}.json`, sessionToJson(full));
    };
    row.querySelector('[data-pdf]').onclick = async (e) => {
      e.stopPropagation();
      const full = await store.get(id);
      if (full) await exportSessionReport(full);
    };
    const del = row.querySelector('[data-del]');
    let armed = false, timer = null;
    del.onclick = async () => {
      if (!armed) {
        armed = true; del.textContent = tr('archive.confirmDelete');
        timer = setTimeout(() => { armed = false; del.textContent = tr('archive.delete'); }, 3000);
        return;
      }
      clearTimeout(timer);
      await store.remove(id);
      if (state.session?.id === id) {
        const symbol = state.profile?.symbol || state.session.symbol;
        if (ensureSession && symbol) {
          try { await ensureSession(symbol); } catch { state.session = null; }
        } else state.session = null;
        if (!state.session && state.trade) state.trade.readOnly = true;
      }
      await renderArchive();
      updateStatus(tr('archive.deleted'));
    };
  });
}

async function detailHtml(full) {
  const st = computeStats(full.trades || [], sessionInitialCapital(full));
  const sym = full.symbol || state.profile?.symbol;
  const rows = (full.trades || []).slice(-6).reverse().map((t, i) => {
    const pnl = Number(t.pnl) || 0;
    return `
    <div class="t"><span>${t.side === 'long' ? tr('trade.side.long') : tr('trade.side.short')} ${escapeHtml(t.qty)} @ ${fmtPrice(t.entry, sym)} → ${fmtPrice(t.exit, sym)}
      <span class="muted">${escapeHtml(t.why)} · ${fmtTs(t.closeTs)}</span></span>
      <span class="${pnl >= 0 ? 'pos' : 'neg'}">${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</span></div>`;
  }).join('');
  return `
    <div class="ar-stats">
      <span><b class="${pnlCls(st.netProfit)}">${st.netProfit >= 0 ? '+' : ''}${st.netProfit}</b><i>${escapeHtml(tr('archive.stat.net'))}</i></span>
      <span><b>${st.winRate}%</b><i>${escapeHtml(tr('archive.stat.winRate'))}</i></span>
      <span><b>${Number.isFinite(st.profitFactor) ? st.profitFactor : '∞'}</b><i>${escapeHtml(tr('archive.stat.profitFactor'))}</i></span>
      <span><b>${st.expectancy}</b><i>${escapeHtml(tr('archive.stat.expectancy'))}</i></span>
      <span><b>${st.maxDrawdown}</b><i>${escapeHtml(tr('archive.stat.maxDrawdown'))}</i></span>
      <span><b>${st.finalEquity}</b><i>${escapeHtml(tr('archive.stat.finalEquity'))}</i></span>
    </div>
    ${rows ? `<div class="ar-trades">${rows}</div>` : `<div class="muted">${escapeHtml(tr('archive.noClosedTrades'))}</div>`}
    <div class="ar-edit">
      <div class="row">
        <input id="arTags" class="grow" value="${escapeHtml((full.tags || []).join(', '))}" placeholder="${escapeHtml(tr('archive.tagsPlaceholder'))}">
        <span class="ar-stars" id="arStars">${[1, 2, 3, 4, 5].map(n => `<button data-star="${n}" class="${(full.rating || 0) >= n ? 'on' : ''}">★</button>`).join('')}</span>
      </div>
      <textarea id="arConclusion" rows="2" placeholder="${escapeHtml(tr('archive.conclusionPlaceholder'))}">${escapeHtml(full.conclusion || '')}</textarea>
      <div class="row"><span class="spacer"></span><button class="btn" id="arSaveMeta">${escapeHtml(tr('archive.saveMeta'))}</button></div>
    </div>`;
}

function wireDetail(detail, full) {
  let rating = full.rating || 0;
  detail.querySelectorAll('[data-star]').forEach(b => {
    b.onclick = () => {
      rating = Number(b.dataset.star);
      detail.querySelectorAll('[data-star]').forEach(x => x.classList.toggle('on', Number(x.dataset.star) <= rating));
    };
  });
  detail.querySelector('#arSaveMeta').onclick = async () => {
    const tags = detail.querySelector('#arTags').value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean).slice(0, 12);
    const conclusion = detail.querySelector('#arConclusion').value.trim();
    const patch = { tags, rating, conclusion };
    if (state.session?.id === full.id) Object.assign(state.session, patch);
    await store.updateMeta(full.id, patch);
    await renderArchive();
    updateStatus(tr('archive.updated'));
  };
}

/** 打开档案：还原周期 + 起点 + 该场次交易 */
async function openArchive(brief) {
  state.replay?.pause?.();
  await state.replay?._currentStep;
  await state._tradeSave;
  const full = await store.get(brief.id);
  if (!full) { updateStatus(tr('archive.readFailed')); return false; }
  if (goHome && (state._dayWindow || sessionReplayDay(full))) {
    await goHome(full.endedAt == null ? sessionChartUrl(full.id) : sessionReportUrl(full.id));
    return true;
  }
  if ((full.symbol && state.profile?.symbol && full.symbol !== state.profile.symbol) ||
      (full.profileId && state.profile?.id && full.profileId !== state.profile.id)) {
    updateStatus(tr('archive.wrongSymbol', { symbol: full.symbol || full.profileId }), true);
    return false;
  }
  if (full.period && state.app && full.period !== state.app.periodKey) {
    await state.app.switchPeriod(full.period);
    if (state.replay) state.replay.bucket = null;
    if (state.draw) { state.draw.periodKey = full.period; await state.draw.load(); }
    renderPeriods();
  }
  state.session = full;
  await store.setActive(full.id);
  $('sessName').value = full.name;
  $('sessNote').value = full.note || '';
  if (state.trade) {
    await activateAccount(full);
    renderTrade(state.trade.snapshot());
  }
  if (full.startTs && state.replay) {
    $('startAt').value = fmtLocalInput(full.startTs);
    await state.replay.setStart(full.startTs, { enter: !!state.replayMode, skipAccountNavigation: true });
    if (state.draw) await state.draw.load();
  }
  await renderSession();
  closeArchive();
  updateStatus(tr('archive.opened', { name: full.name }));
  return true;
}

function closeArchive() {
  $('archivePanel').hidden = true;
  $('btnArchive').classList.remove('on');
}

function wireArchive() {
  $('btnArchive').onclick = async () => {
    const el = $('archivePanel');
    if (!el.hidden) { closeArchive(); return; }
    el.hidden = false;
    $('btnArchive').classList.add('on');
    await renderArchive();
  };
  $('closeArchive').onclick = closeArchive;
  $('arSymbol').onchange = (e) => { arQuery().symbol = e.target.value; renderArchive(); };
  $('arState').onchange = (e) => { arQuery().st = e.target.value; renderArchive(); };
  $('arSort').onchange = (e) => { arQuery().sort = e.target.value; renderArchive(); };
  $('arSearch').oninput = (e) => { arQuery().q = e.target.value.trim().toLowerCase(); renderArchive(); };
  $('arExportAll').onclick = async () => {
    const all = await store.list();
    const full = [];
    for (const b of all) { const s = await store.get(b.id); if (s) full.push(s); }
    download(`archives-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ exportedAt: Date.now(), sessions: full }, null, 2));
    updateStatus(tr('archive.exportedAll', { n: full.length }));
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('archivePanel').hidden) closeArchive();
  });
}
/* ---- 对外接口：main.js 需要的三个 ---- */
export { renderArchive, openArchive, closeArchive, wireArchive };
