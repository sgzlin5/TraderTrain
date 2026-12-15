import { pfEasternTime } from './propFirm.js';
import { drawEquity } from './report.js';
import { createButton, uiEnabled } from './uiKit.js';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const number = new Intl.NumberFormat('zh-CN');
const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
let chartObserver;

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value != null) node.textContent = value;
  return node;
}

const money = n => Number.isFinite(n) ? dollars.format(n) : '—';
const signedMoney = n => (n > 0 ? '+' : '') + money(n);
const ratio = n => n === Infinity ? '∞' : Number.isFinite(n) ? n.toFixed(2) : '—';
const pct = n => Number.isFinite(n) ? `${n}%` : '—';
const tone = n => n > 0 ? ' gain' : n < 0 ? ' loss' : '';
const pad = n => String(n).padStart(2, '0');

function cursorLabel(ts) {
  if (!Number.isFinite(ts)) return '未设置回放位置';
  const { day, minutes } = pfEasternTime(ts);
  return `回放至 ${day} ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)} ET`;
}

function activityLabel(ts) {
  if (!Number.isFinite(ts)) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (minutes === 0) return '刚刚';
  if (minutes < 60) return relativeTime.format(-minutes, 'minute');
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), 'hour');
  return relativeTime.format(-Math.floor(minutes / 1440), 'day');
}

function button(label, action, primary = false) {
  if (uiEnabled) return createButton({ text: label, size: 'sm', variant: primary ? 'default' : 'outline', onClick: action }).el;
  const node = element('button', `db-session-button${primary ? ' primary' : ''}`, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function sessionActions(session, { onResume, onReport }, recent = false) {
  const actions = element('div', 'db-session-actions');
  if (session.canResume) {
    const resume = button('继续复盘', () => onResume(session.id), recent);
    resume.dataset.resume = session.id;
    if (recent) resume.id = 'dbResume';
    actions.append(resume);
  }
  const report = button('查看报告', () => onReport(session.id));
  report.dataset.report = session.id;
  if (recent) report.id = 'dbViewReport';
  actions.append(report);
  return actions;
}

function sessionTags(session) {
  const tags = element('div', 'db-session-tags');
  for (const label of [session.symbol, session.period, session.modeLabel, session.endedAt != null ? '已归档' : '', ...(session.tags ?? [])]) {
    if (label) tags.append(element('span', 'db-session-tag', label));
  }
  return tags;
}

function metric(label, value, className = '') {
  const bin = element('div', 'db-session-metric');
  bin.append(element('dt', '', label), element('dd', className, value));
  return bin;
}

function equityFrame({ label, points, initial, caption, compact = false }, charts) {
  const frame = element('figure', `db-session-equity${compact ? ' compact' : ''}`);
  if (!compact) {
    const header = element('figcaption', 'db-session-equity-head');
    header.append(element('span', '', label));
    if (caption) header.append(element('span', 'db-session-cursor', caption));
    frame.append(header);
  }
  const area = element('div', 'db-session-plot');
  if (points.length > 1) {
    const canvas = element('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${label}，${number.format(points.length - 1)} 笔平仓，最新值 ${money(points.at(-1).equity)}`);
    area.append(canvas);
    charts.set(area, () => drawEquity(canvas, points, { initial, compact }));
  } else {
    area.classList.add('empty');
    area.append(element('p', '', compact ? '暂无平仓' : '首笔平仓后显示曲线'));
  }
  frame.append(area);
  return frame;
}

function recentCard(session, actions, charts) {
  const frame = element('div', 'db-card db-session-recent');
  frame.dataset.recentSession = session.id;
  const copy = element('div', 'db-session-recent-info');
  const { stats } = session;
  const metrics = element('dl', 'db-session-recent-metrics');
  metrics.append(metric('净盈亏', stats.count ? signedMoney(stats.net) : '—', tone(stats.net)),
    metric('平仓笔数', number.format(stats.count)), metric('胜率', stats.count ? pct(stats.winRate) : '—'));
  copy.append(element('p', 'db-session-caption', session.canResume ? '继续上次回测' : '最近回测'),
    element('h2', '', session.name), sessionTags(session), metrics, sessionActions(session, actions, true));
  frame.append(copy, equityFrame({ label: '本会话权益', points: session.points, initial: session.initialCapital,
    caption: cursorLabel(session.cursor) }, charts));
  return frame;
}

function portfolioCard(totals, charts) {
  const { stats, points } = totals;
  const frame = element('div', 'db-card db-session-portfolio');
  const body = element('div', 'db-session-portfolio-body');
  const copy = element('div', 'db-session-portfolio-info');
  const profit = element('strong', `db-session-net${tone(stats.net)}`, stats.count ? signedMoney(stats.net) : '—');
  profit.id = 'dbPortfolioNet';
  copy.append(element('h2', 'db-session-caption', '累计净盈亏'), profit,
    element('p', 'db-session-muted', stats.count ? `共 ${number.format(stats.count)} 笔平仓` : '首笔平仓后开始统计'));

  const tally = element('ul', 'db-session-tally');
  const meter = element('div', 'db-session-meter');
  meter.setAttribute('aria-hidden', 'true');
  for (const [name, count, className] of [['盈利', stats.wins, 'gain'], ['亏损', stats.losses, 'loss'], ['平推', stats.flat, 'flat']]) {
    const item = element('li', className);
    item.append(element('span', '', name), element('b', '', number.format(count)));
    tally.append(item);
    if (count > 0) {
      const bar = element('span', className);
      bar.style.flexGrow = String(count);
      meter.append(bar);
    }
  }
  const outcomes = element('div', 'db-session-outcomes');
  outcomes.append(meter, tally);
  copy.append(outcomes);
  body.append(copy, equityFrame({ label: '跨会话累计盈亏', points, initial: 0 }, charts));

  const kpis = element('dl', 'db-session-kpis');
  for (const [label, value] of [['胜率', pct(stats.winRate)], ['盈亏比', ratio(stats.payoffRatio)],
    ['盈利因子', ratio(stats.profitFactor)], ['期望值', signedMoney(stats.expectancy)],
    ['最大回撤', money(stats.maxDrawdown)], ['最佳单笔', signedMoney(stats.best)]]) {
    kpis.append(metric(label, stats.count ? value : '—'));
  }
  frame.append(body, kpis);
  return frame;
}

function sessionCard(session, actions, charts) {
  const card = element('article', 'db-card db-session-small');
  card.dataset.sessionId = session.id;
  const copy = element('div', 'db-session-small-info');
  const { stats } = session;
  copy.append(sessionTags(session), element('h3', '', session.name),
    element('strong', `db-session-small-net${tone(stats.net)}`, stats.count ? signedMoney(stats.net) : '—'),
    element('p', 'db-session-muted', stats.count ? `${number.format(stats.count)} 笔平仓 · 胜率 ${pct(stats.winRate)}` : '尚无平仓记录'));
  const footer = element('footer', 'db-session-small-footer');
  const time = element('div', 'db-session-small-time');
  time.append(element('span', '', cursorLabel(session.cursor)), element('span', '', activityLabel(session.activityAt)));
  footer.append(time, sessionActions(session, actions));
  card.append(copy, equityFrame({ label: '会话权益', points: session.points, initial: session.initialCapital, compact: true }, charts), footer);
  return card;
}

export function renderDashboardSessions({ recent, sessions, totals }, actions) {
  chartObserver?.disconnect();
  const charts = new Map();
  const start = document.getElementById('dbStartCard');
  start.querySelector('.db-session-recent')?.remove();
  for (const child of start.children) child.hidden = !!recent;
  if (recent) start.append(recentCard(recent, actions, charts));

  document.getElementById('dbPortfolio').replaceChildren(portfolioCard(totals, charts));
  const header = element('header', 'db-sessions-header');
  const title = element('h2', '', '回测会话');
  title.append(element('span', 'db-session-list-count', number.format(sessions.length)));
  const clear = button('清空', () => actions.onClear(sessions.map(session => session.id), clear));
  clear.id = 'dbClearSessions';
  clear.classList.add('db-sessions-clear');
  clear.setAttribute('aria-label', '清空回测会话');
  clear.disabled = !sessions.length;
  header.append(title, clear);
  const grid = element('div', 'db-sessions-grid');
  if (sessions.length) for (const session of sessions) grid.append(sessionCard(session, actions, charts));
  else grid.append(element('p', 'db-session-muted', '还没有回测会话'));
  const newRun = button('＋ 新建回测', actions.onNew);
  newRun.id = 'dbNewRunBottom';
  newRun.classList.add('db-sessions-new');
  document.getElementById('dbSessions').replaceChildren(header, grid, newRun);

  chartObserver = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) if (contentRect.width > 0) charts.get(target)();
  });
  for (const target of charts.keys()) chartObserver.observe(target);
}
