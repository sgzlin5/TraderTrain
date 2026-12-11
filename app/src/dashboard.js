// 控制台（默认首页）：读本地档案与挑战历史，渲染卡片，不做任何网络请求。
import { getProfiles, kvGet } from './db.js';
import { HISTORY_KEY } from './challenge.js';
import { instrumentRows, dailyCard, subtitle, fmtDay, fmtR } from './dashboardModel.js';

const $ = id => document.getElementById(id);
const money = v => {
  const n = Number(v) || 0;
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : ''}$${s}`;
};

function todayKey() {
  // 与挑战同一个口径：美东日期
  const et = new Date(Date.now() - 4 * 3600e3);   // 东岸在 UTC-4/-5 之间，取日粒度足够
  return et.toISOString().slice(0, 10);
}

function paintInstruments(profiles) {
  const rows = instrumentRows(profiles);
  const box = $('dbInstruments');
  if (!rows.length) {
    box.innerHTML = '<li class="db-empty">还没有本地行情。到「数据」页导入 CSV / ZIP / bin。</li>';
    $('dbNoData').hidden = false;
    return;
  }
  box.innerHTML = rows.map(r => `<li>
      <span class="sym">${r.symbol}</span>
      <span class="span">${fmtDay(r.first)} 至 ${fmtDay(r.last)}</span>
    </li>`).join('');
  $('dbNoData').hidden = true;
}

function paintDaily(history) {
  const card = dailyCard(history, todayKey());
  const tag = $('dbDailyTag');
  const body = $('dbDailyBody');
  if (card.today) {
    tag.textContent = '已结算';
    tag.classList.add('done');
    body.innerHTML = `<p class="db-daily-r" style="color:${card.today.net >= 0 ? 'var(--up)' : 'var(--down)'}">
        今天这局 ${fmtR(card.today.r)}</p>
      <p class="db-daily-meta">${card.today.symbol || '—'} · ${card.today.day} · 成交 ${card.today.count ?? 0} 笔 · ${money(card.today.net)}</p>`;
    $('dbScale').style.opacity = '1';
  } else {
    tag.textContent = '未开始';
    tag.classList.remove('done');
    body.innerHTML = '<p class="db-empty">今天还没有开始挑战：09:30 开盘出题，16:00 结算。</p>';
    $('dbScale').style.opacity = '.55';
  }
  const stats = document.createElement('div');
  stats.className = 'db-daily-stats';
  stats.innerHTML = `
    <div><b>${fmtR(card.cumulativeR)}</b><span>累计 R</span></div>
    <div><b>${card.avgR == null ? '—' : fmtR(card.avgR)}</b><span>场均</span></div>
    <div><b>${card.record.wins} / ${card.record.total}</b><span>战绩</span></div>`;
  body.appendChild(stats);
}

async function boot() {
  let profiles = [];
  let history = [];
  try { profiles = await getProfiles(); } catch { profiles = []; }
  try {
    const h = await kvGet(HISTORY_KEY);
    history = Array.isArray(h) ? h : [];
  } catch { history = []; }

  paintInstruments(profiles);
  paintDaily(history);
  $('dbSub').textContent = subtitle(history);
  try {
    const res = await fetch('BUILD', { cache: 'no-store' });
    if (res.ok) $('dbBuild').textContent = (await res.text()).trim().split('+')[1] || '';
  } catch { /* BUILD 只是装饰 */ }

  $('dbTheme').addEventListener('click', () => {
    document.body.classList.toggle('light');
    $('dbTheme').textContent = document.body.classList.contains('light') ? '☀' : '☾';
  });
}

boot();
