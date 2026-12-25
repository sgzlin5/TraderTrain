import { pfEasternTime } from './propFirm.js';
import { drawEquity } from './report.js';
import { createButton, uiEnabled } from './uiKit.js';
import { t, getLocale } from './i18n.js';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const number = new Intl.NumberFormat(getLocale() === 'en-US' ? 'en-US' : 'zh-CN');
const relativeTime = new Intl.RelativeTimeFormat(getLocale() === 'en-US' ? 'en-US' : 'zh-CN', { numeric: 'auto' });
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
  if (!Number.isFinite(ts)) return t('sessions.cursorUnset');
  const { day, minutes } = pfEasternTime(ts);
  return t('sessions.cursorAt', { day, time: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}` });
}

function activityLabel(ts) {
  if (!Number.isFinite(ts)) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (minutes === 0) return t('sessions.justNow');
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
    const resume = button(t('sessions.resume'), () => onResume(session.id), recent);
    resume.dataset.resume = session.id;
    if (recent) resume.id = 'dbResume';
    actions.append(resume);
  }
  const report = button(t('sessions.viewReport'), () => onReport(session.id));
  report.dataset.report = session.id;
  if (recent) report.id = 'dbViewReport';
  actions.append(report);
  return actions;
}

function sessionTags(session) {
  const tags = element('div', 'db-session-tags');
  for (const label of [session.symbol, session.period, session.modeLabel, session.endedAt != null ? t('sessions.archived') : '', ...(session.tags ?? [])]) {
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
    canvas.setAttribute('aria-label', t('sessions.equityAria', {
      label, count: number.format(points.length - 1), value: money(points.at(-1).equity),
    }));
    area.append(canvas);
    charts.set(area, () => drawEquity(canvas, points, { initial, compact }));
  } else {
    area.classList.add('empty');
    area.append(element('p', '', compact ? t('sessions.noClosed') : t('sessions.curveHint')));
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
  metrics.append(metric(t('sessions.netPnl'), stats.count ? signedMoney(stats.net) : '—', tone(stats.net)),
    metric(t('sessions.closedTrades'), number.format(stats.count)), metric(t('sessions.winRate'), stats.count ? pct(stats.winRate) : '—'));
  copy.append(element('p', 'db-session-caption', session.canResume ? t('sessions.continueLast') : t('sessions.recentBacktest')),
    element('h2', '', session.name), sessionTags(session), metrics, sessionActions(session, actions, true));
  frame.append(copy, equityFrame({ label: t('sessions.sessionEquity'), points: session.points, initial: session.initialCapital,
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
  copy.append(element('h2', 'db-session-caption', t('sessions.portfolioNet')), profit,
    element('p', 'db-session-muted', stats.count ? t('sessions.closedCount', { count: number.format(stats.count) }) : t('sessions.firstStats')));

  const tally = element('ul', 'db-session-tally');
  const meter = element('div', 'db-session-meter');
  meter.setAttribute('aria-hidden', 'true');
  for (const [name, count, className] of [[t('sessions.win'), stats.wins, 'gain'], [t('sessions.loss'), stats.losses, 'loss'], [t('sessions.flat'), stats.flat, 'flat']]) {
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
  body.append(copy, equityFrame({ label: t('sessions.cumulativeEquity'), points, initial: 0 }, charts));

  const kpis = element('dl', 'db-session-kpis');
  for (const [label, value] of [[t('sessions.winRate'), pct(stats.winRate)], [t('sessions.payoffRatio'), ratio(stats.payoffRatio)],
    [t('sessions.profitFactor'), ratio(stats.profitFactor)], [t('sessions.expectancy'), signedMoney(stats.expectancy)],
    [t('sessions.maxDrawdown'), money(stats.maxDrawdown)], [t('sessions.bestTrade'), signedMoney(stats.best)]]) {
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
    element('p', 'db-session-muted', stats.count ? t('sessions.tradeSummary', { count: number.format(stats.count), winRate: pct(stats.winRate) }) : t('sessions.noClosedTrades')));
  const footer = element('footer', 'db-session-small-footer');
  const time = element('div', 'db-session-small-time');
  time.append(element('span', '', cursorLabel(session.cursor)), element('span', '', activityLabel(session.activityAt)));
  footer.append(time, sessionActions(session, actions));
  card.append(copy, equityFrame({ label: t('sessions.sessionEquity'), points: session.points, initial: session.initialCapital, compact: true }, charts), footer);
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
  const title = element('h2', '', t('sessions.sessionsTitle'));
  title.append(element('span', 'db-session-list-count', number.format(sessions.length)));
  const clear = button(t('sessions.clear'), () => actions.onClear(sessions.map(session => session.id), clear));
  clear.id = 'dbClearSessions';
  clear.classList.add('db-sessions-clear');
  clear.setAttribute('aria-label', t('sessions.clearAria'));
  clear.disabled = !sessions.length;
  header.append(title, clear);
  const grid = element('div', 'db-sessions-grid');
  if (sessions.length) for (const session of sessions) grid.append(sessionCard(session, actions, charts));
  else grid.append(element('p', 'db-session-muted', t('dashboard.sessions.none')));
  const newRun = button(`＋ ${t('dashboard.newBacktest')}`, actions.onNew);
  newRun.id = 'dbNewRunBottom';
  newRun.classList.add('db-sessions-new');
  document.getElementById('dbSessions').replaceChildren(header, grid, newRun);

  chartObserver = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) if (contentRect.width > 0) charts.get(target)();
  });
  for (const target of charts.keys()) chartObserver.observe(target);
}
