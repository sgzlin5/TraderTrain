// 控制台（默认首页）：读本地档案与挑战历史，渲染卡片，不做任何网络请求。
// 外壳由 vela-ui 组件渲染（?ui=legacy 回到自建样式）。
import { getProfiles, kvGet } from './db.js';
import { HISTORY_KEY } from './challenge.js';
import { instrumentRows, dailyCard, subtitle, fmtDay, fmtR } from './dashboardModel.js';
import { uiEnabled, initUiKit, createCard, createButton, createBadge, createEmpty, createKbd } from './uiKit.js';
import { loadTheme, saveTheme, applyThemeMode } from './theme.js';
import { createBacktestDialog } from './newBacktestUi.js';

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

/* ---------------- 内容 ---------------- */

const startMarkup = () => `
  <div class="db-start-head">
    <div class="db-start-copy">
      <p class="db-kicker">你的第一段回测</p>
      <h2>从一段行情开始。</h2>
      <p class="db-lead">选好合约与起点，在历史行情中练习下单。每一笔成交、每一条绘图，都留在自己的会话里。</p>
      <div class="db-cta-holder" id="dbCta"></div>
      <p class="db-warn" id="dbNoData" hidden>还没有导入行情：先用「数据」页导入本地 CSV / ZIP / bin。</p>
    </div>
    <ol class="db-steps">
      <li><b>01</b><div><strong>选合约与起点</strong><p>从数据覆盖范围内的任意时刻开始，绘图和账户都归这一局。</p></div></li>
      <li><b>02</b><div><strong>推进行情、下单</strong><p>逐根推进，在图上直接挂限价、止损、止盈，成交按真实规则撮合。</p></div></li>
      <li><b>03</b><div><strong>回来看看统计</strong><p>权益曲线、交易日历、逐笔明细，看清每一笔亏在哪里。</p></div></li>
    </ol>
  </div>
  <div class="db-instruments">
    <h3>可回放的历史行情</h3>
    <ul id="dbInstruments"><li class="db-empty">正在读取本地行情…</li></ul>
  </div>`;

const dailyMarkup = () => `
  <div class="db-daily-head"><span>🎯 每日一题</span><span id="dbDailyTagSlot"></span></div>
  <div id="dbDailyBody" class="db-daily-body"><p class="db-empty">今天还没有开始挑战。</p></div>
  <div class="db-scaleline" id="dbScale">
    <span>09:30</span><div class="db-scale"><i></i></div><span>16:00</span>
  </div>
  <div class="db-daily-foot" id="dbDailyFoot"></div>`;

function buildStartCard(onNew) {
  const holder = document.createElement('div');
  holder.className = 'db-start';
  holder.innerHTML = startMarkup();
  const card = createCard({ variant: 'default', content: holder });
  $('dbStartCard').replaceChildren(card.el);
  const cta = createButton({
    text: '＋ 新建回测 →', variant: 'default', size: 'lg',
    onClick: onNew
  });
  cta.el.id = 'dbNewRun';
  holder.querySelector('#dbCta').appendChild(cta.el);
  return card;
}

function buildDailyCard() {
  const holder = document.createElement('div');
  holder.className = 'db-daily';
  holder.innerHTML = dailyMarkup();
  const card = createCard({ variant: 'default', content: holder });
  $('dbDailyCard').replaceChildren(card.el);
  const go = createButton({
    text: '查看挑战 ›', variant: 'outline',
    onClick: () => { location.href = 'index.html?panel=challenge'; }
  });
  go.el.id = 'dbGoChallenge';
  holder.querySelector('#dbDailyFoot').appendChild(go.el);
  return card;
}

/* ---------------- 渲染 ---------------- */

function paintInstruments(profiles) {
  const rows = instrumentRows(profiles);
  const box = $('dbInstruments');
  if (!rows.length) {
    if (uiEnabled) {
      const empty = createEmpty({ title: '还没有本地行情', description: '到「数据」页导入 CSV / ZIP / bin 后再回来。' });
      const li = document.createElement('li');
      li.className = 'db-empty-block';
      li.appendChild(empty.el);
      box.replaceChildren(li);
    } else {
      box.innerHTML = '<li class="db-empty">还没有本地行情。到「数据」页导入 CSV / ZIP / bin。</li>';
    }
    if ($('dbNoData')) $('dbNoData').hidden = false;
    return;
  }
  box.innerHTML = rows.map(r => `<li>
      <span class="sym">${r.symbol}</span>
      <span class="span">${fmtDay(r.first)} 至 ${fmtDay(r.last)}</span>
    </li>`).join('');
  if ($('dbNoData')) $('dbNoData').hidden = true;
}

function paintDaily(history) {
  const card = dailyCard(history, todayKey());
  const slot = $('dbDailyTagSlot') || $('dbDailyTag');
  const body = $('dbDailyBody');
  const setTag = (text, done) => {
    if (!slot) return;
    if (uiEnabled) {
      slot.replaceChildren(createBadge({ text, variant: done ? 'up' : 'outline' }).el);
    } else {
      slot.textContent = text;
      slot.classList.toggle('done', !!done);
    }
  };
  if (card.today) {
    setTag('已结算', true);
    body.innerHTML = `<p class="db-daily-r" style="color:${card.today.net >= 0 ? 'var(--up)' : 'var(--down)'}">
        今天这局 ${fmtR(card.today.r)}</p>
      <p class="db-daily-meta">${card.today.symbol || '—'} · ${card.today.day} · 成交 ${card.today.count ?? 0} 笔 · ${money(card.today.net)}</p>`;
    $('dbScale').style.opacity = '1';
  } else {
    setTag('未开始', false);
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

function paintMeta(build) {
  const box = $('dbMeta');
  if (!box) return;
  const toggleTheme = async button => {
    const next = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
    applyThemeMode(next);
    button.textContent = next === 'light' ? '☀' : '☾';
    await saveTheme(next);
  };
  if (!uiEnabled) {
    box.innerHTML = `<span class="db-badge">本地模式</span>
      <button class="db-icon" id="dbTheme" title="切换明暗">☾</button>
      <span class="db-build" id="dbBuild">${build}</span>`;
    $('dbTheme')?.addEventListener('click', () => {
      toggleTheme($('dbTheme'));
    });
    return;
  }
  const mode = createBadge({ text: '本地模式', variant: 'outline' });
  const themeBtn = createButton({ text: document.documentElement.dataset.mode === 'light' ? '☀' : '☾', size: 'icon-sm', variant: 'ghost', label: '切换明暗' });
  const kbd = build ? createKbd({ text: build }) : null;
  box.replaceChildren(mode.el, themeBtn.el, ...(kbd ? [kbd.el] : []));
  themeBtn.el.addEventListener('click', () => {
    toggleTheme(themeBtn.el);
  });
}

async function boot() {
  applyThemeMode(await loadTheme());
  let profiles = [];
  let history = [];
  try { profiles = await getProfiles(); } catch { profiles = []; }
  try {
    const h = await kvGet(HISTORY_KEY);
    history = Array.isArray(h) ? h : [];
  } catch { history = []; }

  let build = '';
  try {
    const res = await fetch('BUILD', { cache: 'no-store' });
    if (res.ok) build = (await res.text()).trim().split('+')[1] || '';
  } catch { /* BUILD 只是装饰 */ }

  if (uiEnabled) {
    initUiKit(document.body);
    const newRun = createBacktestDialog(profiles);
    buildStartCard(() => newRun.show());
    buildDailyCard();
  } else {
    // 旧界面：同样的容器，换回自建卡片与普通链接
    const start = document.createElement('section');
    start.className = 'db-card db-start';
    start.innerHTML = startMarkup();
    $('dbStartCard').replaceChildren(start);
    const newRun = createBacktestDialog(profiles);
    $('dbCta').innerHTML = '<button type="button" class="db-cta" id="dbNewRun">＋ 新建回测 <span aria-hidden="true">→</span></button>';
    $('dbNewRun').onclick = () => newRun.show();
    const daily = document.createElement('aside');
    daily.className = 'db-card db-daily';
    daily.innerHTML = dailyMarkup().replace('id="dbDailyTagSlot"', 'id="dbDailyTag"');
    $('dbDailyCard').replaceChildren(daily);
    const foot = daily.querySelector('#dbDailyFoot');
    foot.outerHTML = '<a class="db-cta ghost" href="index.html?panel=challenge" id="dbGoChallenge">查看挑战 <span aria-hidden="true">›</span></a>';
  }
  paintMeta(build);
  paintInstruments(profiles);
  paintDaily(history);
  $('dbSub').textContent = subtitle(history);
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
}

boot();
