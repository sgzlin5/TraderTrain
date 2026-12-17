import { computeStats } from './session.js';
import { sessionCapital } from './dashboardModel.js';
import { fmtPrice } from './instruments.js';
import { fmtTs } from './fmt.js';

// Stored/user-supplied strings are text even when surrounding UI uses HTML templates.
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);

export async function printSessionReport(session, store) {
  const host = document.getElementById('reportRoot');
  if (!host) throw new Error('缺少报告容器');
  const st = computeStats(session.trades || [], sessionCapital(session));
  const money = (v) => (v >= 0 ? '+' : '') + Number(v || 0).toFixed(2);
  const pctNum = (v) => (Number.isFinite(v) ? v.toFixed(1) + '%' : '—');   // computeStats 的 winRate 已是百分数
  const shots = [];
  for (const k of (session.shots || []).slice(0, 8)) {
    try { const url = await store.shotUrl(k.key); if (url) shots.push(url); } catch {}
  }
  const rows = (session.trades || []).map((t, i) => `<tr>
      <td>${i + 1}</td><td>${t.side === 'long' ? '多' : '空'}</td><td class="n">${escapeHtml(t.qty)}</td>
      <td class="n">${fmtPrice(t.entry, session.symbol)}</td><td class="n">${fmtPrice(t.exit, session.symbol)}</td>
      <td class="n ${t.pnl >= 0 ? 'pos' : 'neg'}">${money(t.pnl)}</td><td>${escapeHtml(t.why || '')}</td>
      <td class="t">${t.closeTs ? fmtTs(t.closeTs) : '—'}</td></tr>`).join('');

  const html = `<div class="rp">
<h1>复盘报告 · ${escapeHtml(session.name || '未命名')}</h1>
<div class="sub">${escapeHtml(session.symbol || '')} · ${escapeHtml(session.period || '')} · 创建 ${fmtTs(session.createdAt)}${session.endedAt ? ` · 结束 ${fmtTs(session.endedAt)}` : ' · 进行中'}</div>
<div class="grid">
  <div class="cell"><span>交易笔数</span><b>${st.count || 0}</b></div>
  <div class="cell"><span>净盈亏</span><b class="${(st.netProfit || 0) >= 0 ? 'pos' : 'neg'}">${money(st.netProfit)}</b></div>
  <div class="cell"><span>胜率</span><b>${pctNum(st.winRate)}</b></div>
  <div class="cell"><span>盈亏比</span><b>${Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '—'}</b></div>
  <div class="cell"><span>期望/笔</span><b>${money(st.expectancy)}</b></div>
  <div class="cell"><span>最大回撤</span><b>${money(-(st.maxDrawdown || 0))}</b></div>
  <div class="cell"><span>连胜 / 连亏</span><b>${st.maxConsecWins || 0} / ${st.maxConsecLosses || 0}</b></div>
  <div class="cell"><span>收官权益</span><b>${money(st.finalEquity)}</b></div>
</div>
<table><thead><tr><th>#</th><th>方向</th><th>数量</th><th>开仓</th><th>平仓</th><th>盈亏</th><th>平仓原因</th><th>平仓时间</th></tr></thead>
<tbody>${rows || '<tr><td colspan="8">没有成交</td></tr>'}</tbody></table>
${shots.length ? `<div class="shots">${shots.filter(u => /^(?:blob:|data:image\/(?:png|jpeg|webp);base64,)/i.test(u)).map(u => `<img src="${escapeHtml(u)}">`).join('')}</div>` : ''}
${session.note ? `<div class="note">${escapeHtml(session.note)}</div>` : ''}
<footer>由 TraderTrain 生成 · ${fmtTs(Date.now())}</footer>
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
