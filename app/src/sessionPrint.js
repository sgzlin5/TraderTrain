import { computeStats } from './session.js';
import { sessionCapital } from './dashboardModel.js';
import { fmtPrice } from './instruments.js';
import { fmtTs } from './fmt.js';
import { t as tr } from './i18n.js';

// Stored/user-supplied strings are text even when surrounding UI uses HTML templates.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);

export async function printSessionReport(session, store) {
  const host = document.getElementById('reportRoot');
  if (!host) throw new Error(tr('print.missingHost'));
  const st = computeStats(session.trades || [], sessionCapital(session));
  const money = (v) => (v >= 0 ? '+' : '') + Number(v || 0).toFixed(2);
  const pctNum = (v) => (Number.isFinite(v) ? v.toFixed(1) + '%' : '—');   // computeStats 的 winRate 已是百分数
  const shots = [];
  for (const k of (session.shots || []).slice(0, 8)) {
    try { const url = await store.shotUrl(k.key); if (url) shots.push(url); } catch {}
  }
  const rows = (session.trades || []).map((t, i) => `<tr>
      <td>${i + 1}</td><td>${t.side === 'long' ? tr('trade.side.long') : tr('trade.side.short')}</td><td class="n">${escapeHtml(t.qty)}</td>
      <td class="n">${fmtPrice(t.entry, session.symbol)}</td><td class="n">${fmtPrice(t.exit, session.symbol)}</td>
      <td class="n ${t.pnl >= 0 ? 'pos' : 'neg'}">${money(t.pnl)}</td><td>${escapeHtml(t.why || '')}</td>
      <td class="t">${t.closeTs ? fmtTs(t.closeTs) : '—'}</td></tr>`).join('');

  const html = `<div class="rp">
<h1>${escapeHtml(tr('print.title', { name: session.name || tr('print.untitled') }))}</h1>
<div class="sub">${escapeHtml(session.symbol || '')} · ${escapeHtml(session.period || '')} · ${escapeHtml(tr('print.created', { time: fmtTs(session.createdAt) }))}${session.endedAt ? ` · ${escapeHtml(tr('print.ended', { time: fmtTs(session.endedAt) }))}` : ` · ${escapeHtml(tr('session.ui.active'))}`}</div>
<div class="grid">
  <div class="cell"><span>${escapeHtml(tr('print.trades'))}</span><b>${st.count || 0}</b></div>
  <div class="cell"><span>${escapeHtml(tr('session.ui.net'))}</span><b class="${(st.netProfit || 0) >= 0 ? 'pos' : 'neg'}">${money(st.netProfit)}</b></div>
  <div class="cell"><span>${escapeHtml(tr('session.ui.winRate'))}</span><b>${pctNum(st.winRate)}</b></div>
  <div class="cell"><span>${escapeHtml(tr('session.ui.pf'))}</span><b>${Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '—'}</b></div>
  <div class="cell"><span>${escapeHtml(tr('session.ui.expectancy'))}</span><b>${money(st.expectancy)}</b></div>
  <div class="cell"><span>${escapeHtml(tr('session.ui.maxDD'))}</span><b>${money(-(st.maxDrawdown || 0))}</b></div>
  <div class="cell"><span>${escapeHtml(tr('print.streaks'))}</span><b>${st.maxConsecWins || 0} / ${st.maxConsecLosses || 0}</b></div>
  <div class="cell"><span>${escapeHtml(tr('print.finalEquity'))}</span><b>${money(st.finalEquity)}</b></div>
</div>
<table><thead><tr><th>#</th><th>${escapeHtml(tr('report.col.side'))}</th><th>${escapeHtml(tr('report.col.qty'))}</th><th>${escapeHtml(tr('print.col.entry'))}</th><th>${escapeHtml(tr('print.col.exit'))}</th><th>${escapeHtml(tr('report.col.pnl'))}</th><th>${escapeHtml(tr('print.col.closeWhy'))}</th><th>${escapeHtml(tr('print.col.closeTime'))}</th></tr></thead>
<tbody>${rows || `<tr><td colspan="8">${escapeHtml(tr('print.noTrades'))}</td></tr>`}</tbody></table>
${shots.length ? `<div class="shots">${shots.filter(u => /^(?:blob:|data:image\/(?:png|jpeg|webp);base64,)/i.test(u)).map(u => `<img src="${escapeHtml(u)}">`).join('')}</div>` : ''}
${session.note ? `<div class="note">${escapeHtml(session.note)}</div>` : ''}
<footer>${escapeHtml(tr('print.footer', { time: fmtTs(Date.now()) }))}</footer>
</div>`;

  host.innerHTML = html;
  await Promise.all([...host.querySelectorAll('.shots img')].map(img => img.decode().catch(() => {})));
  const finish = () => {
    document.body.classList.remove('printing-session-report');
    for (const url of shots) URL.revokeObjectURL(url);
  };
  window.addEventListener('afterprint', finish, { once: true });
  document.body.classList.add('printing-session-report');
  try { window.print(); }
  catch (error) { window.removeEventListener('afterprint', finish); finish(); throw error; }
  return host;
}
