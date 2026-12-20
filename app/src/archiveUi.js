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
    sel.innerHTML = `<option value="all">全部品种</option>` + syms.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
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
  $('arSummary').textContent = `${rows.length} 份档案 · ${nTrades} 笔 · 净盈亏合计 ${netAll >= 0 ? '+' : ''}${netAll.toFixed(2)}`;

  const box = $('arList');
  if (!rows.length) {
    box.innerHTML = '<div class="ar-empty">还没有档案。在场次面板里「新建场次」做一轮，结束后就会出现在这里。</div>';
    return;
  }

  box.innerHTML = rows.map(a => `
    <div class="ar-row" data-id="${escapeHtml(a.id)}">
      <div class="ar-line">
        <span class="ar-name">${escapeHtml(a.name)}${(a.tags || []).length ? `<em>${a.tags.map(t => `#${escapeHtml(t)}`).join(' ')}</em>` : ''}</span>
        <span class="ar-meta">${escapeHtml(a.symbol || '-')} · ${escapeHtml(a.period || '-')} · ${fmtDay(a.createdAt)}${a.endedAt ? '' : ' · 进行中'}</span>
        <span class="ar-count">${escapeHtml(a.count || 0)} 笔</span>
        <span class="ar-pnl ${pnlCls(a.netProfit)}">${a.netProfit > 0 ? '+' : ''}${(a.netProfit || 0).toFixed(2)}</span>
        <span class="ar-rate" title="评分">${stars(a.rating)}</span>
        <span class="ar-act">
          <button class="btn ghost" data-open>打开</button>
          <button class="btn ghost" data-exp>导出</button>
          <button class="btn ghost" data-pdf>报告</button>
          <button class="btn ghost" data-del>删除</button>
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
        armed = true; del.textContent = '再点一次';
        timer = setTimeout(() => { armed = false; del.textContent = '删除'; }, 3000);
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
      updateStatus('档案已删除');
    };
  });
}

async function detailHtml(full) {
  const st = computeStats(full.trades || [], sessionInitialCapital(full));
  const sym = full.symbol || state.profile?.symbol;
  const rows = (full.trades || []).slice(-6).reverse().map((t, i) => {
    const pnl = Number(t.pnl) || 0;
    return `
    <div class="t"><span>${t.side === 'long' ? '多' : '空'} ${escapeHtml(t.qty)} @ ${fmtPrice(t.entry, sym)} → ${fmtPrice(t.exit, sym)}
      <span class="muted">${escapeHtml(t.why)} · ${fmtTs(t.closeTs)}</span></span>
      <span class="${pnl >= 0 ? 'pos' : 'neg'}">${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</span></div>`;
  }).join('');
  return `
    <div class="ar-stats">
      <span><b class="${pnlCls(st.netProfit)}">${st.netProfit >= 0 ? '+' : ''}${st.netProfit}</b><i>净盈亏</i></span>
      <span><b>${st.winRate}%</b><i>胜率</i></span>
      <span><b>${Number.isFinite(st.profitFactor) ? st.profitFactor : '∞'}</b><i>盈亏比</i></span>
      <span><b>${st.expectancy}</b><i>期望</i></span>
      <span><b>${st.maxDrawdown}</b><i>最大回撤</i></span>
      <span><b>${st.finalEquity}</b><i>收官权益</i></span>
    </div>
    ${rows ? `<div class="ar-trades">${rows}</div>` : '<div class="muted">没有已平仓交易</div>'}
    <div class="ar-edit">
      <div class="row">
        <input id="arTags" class="grow" value="${escapeHtml((full.tags || []).join(', '))}" placeholder="标签，逗号分隔（如：假突破, 追单）">
        <span class="ar-stars" id="arStars">${[1, 2, 3, 4, 5].map(n => `<button data-star="${n}" class="${(full.rating || 0) >= n ? 'on' : ''}">★</button>`).join('')}</span>
      </div>
      <textarea id="arConclusion" rows="2" placeholder="结论：这轮做对了什么 / 下次改什么">${escapeHtml(full.conclusion || '')}</textarea>
      <div class="row"><span class="spacer"></span><button class="btn" id="arSaveMeta">保存到档案</button></div>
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
    updateStatus('档案已更新');
  };
}

/** 打开档案：还原周期 + 起点 + 该场次交易 */
async function openArchive(brief) {
  state.replay?.pause?.();
  await state.replay?._currentStep;
  await state._tradeSave;
  const full = await store.get(brief.id);
  if (!full) { updateStatus('档案读不出来'); return false; }
  if (goHome && (state._dayWindow || sessionReplayDay(full))) {
    await goHome(full.endedAt == null ? sessionChartUrl(full.id) : sessionReportUrl(full.id));
    return true;
  }
  if ((full.symbol && state.profile?.symbol && full.symbol !== state.profile.symbol) ||
      (full.profileId && state.profile?.id && full.profileId !== state.profile.id)) {
    updateStatus(`档案品种/行情（${full.symbol || full.profileId}）与当前图表不一致，请先切换到对应品种再打开`, true);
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
  updateStatus(`已打开档案 ${full.name}`);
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
    updateStatus(`已导出 ${full.length} 份档案`);
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('archivePanel').hidden) closeArchive();
  });
}
/* ---- 对外接口：main.js 需要的三个 ---- */
export { renderArchive, openArchive, closeArchive, wireArchive };
