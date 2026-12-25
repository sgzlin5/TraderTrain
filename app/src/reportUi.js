/**
 * 会话报告 UI：把 report.js 的纯计算画到抽屉里（权益曲线 / 日历 / 逐笔 MAE-MFE）。
 */
import { computeReportData, drawEquity, reportInitialCapital, journalReportSpec } from './report.js';
import { pfContractFor } from './propFirm.js';
import { uiEnabled, createFigure, createDataTable } from './uiKit.js';
import { escapeHtml } from './html.js';
import { t } from './i18n.js';

let ctx = null;
const views = new WeakMap();
const WORKER_THRESHOLD = 500;
const TRADE_PAGE_SIZE = 100;
const CALENDAR_PAGE_SIZE = 90;
const tradeFields = ['pnl', 'openTs', 'closeTs', 'entry', 'exit', 'qty', 'side', 'rMultiple', 'maeR', 'mfeR'];
const numberFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function initReport(deps) {
  ctx = deps;
  const { $, openPfPreview } = deps;
  $('wsReport')?.addEventListener('click', () => openReport());
  $('reportPfAccount')?.addEventListener('click', () => {
    $('reportPanel').hidden = true;
    openPfPreview();
  });
  $('closeReport')?.addEventListener('click', () => { $('reportPanel').hidden = true; });
  window.addEventListener('resize', () => {
    if (!$('reportPanel')?.hidden) redrawReport($);
  });
}

export function openReport() {
  const { $ } = ctx;
  const panel = $('reportPanel');
  if (!panel) return;
  panel.hidden = false;
  paint();
}

function money(v) {
  const n = Number(v) || 0;
  const s = numberFormat.format(Math.abs(n));
  return `${n < 0 ? '-' : ''}$${s}`;
}

function paint() {
  const { state, $ } = ctx;
  const trade = state.pfController?.sim || state.trade;
  $('reportPfAccount').hidden = !state.pfController;
  let hint = t('report.hint.default');
  if (trade?.exam) {
    const sym = trade.exam.symbol;
    const c = pfContractFor(sym, trade.micro);
    const p = state.profile;
    const span = p && Number.isFinite(p.first) && Number.isFinite(p.last)
      ? `${new Date(p.first).toISOString().slice(0, 10)} → ${new Date(p.last).toISOString().slice(0, 10)}` : '—';
    hint = t('report.hint.pf', {
      symbol: sym, size: trade.micro ? 'Micro' : t('report.size.standard'),
      point: c.pointValue, fee: c.fee.toFixed(2), policy: trade.exam.riskPolicy || 'v1', span,
    });
  } else if (state.challenge && trade === state.challenge.account) {
    hint = t('report.hint.challenge', { symbol: state.challenge.symbol, day: state.challenge.day });
  } else if (trade?.futures) {
    hint = t('report.hint.backtest', {
      symbol: trade.symbol, size: trade.micro ? 'Micro' : t('report.size.standard'),
      point: trade.contract.pointValue, fee: trade.fee.toFixed(2),
    });
  }
  renderSessionReport($, { trades: trade?.trades || [], initial: reportInitialCapital(trade),
    journal: journalReportSpec(trade, state.profile), mixedContracts: !!trade?.exam?.switches?.length, hint });
}

function sameTrades(snapshot, trades) {
  return snapshot.length === trades.length && snapshot.every((t, i) =>
    tradeFields.every(key => Object.is(t[key], trades[i][key])));
}

export function redrawReport($) {
  const view = views.get($('reportStats'));
  if (view?.data) drawEquity($('reportEquity'), view.data.points, { initial: view.initial });
}

export function cancelReport($) {
  const stats = $('reportStats');
  const view = views.get(stats);
  if (!view) return;
  view.worker?.terminate();
  view.table?.destroy();
  view.tradePager?.remove();
  view.calendarPager?.remove();
  views.delete(stats);
}

export function renderSessionReport($, { trades, initial, journal, mixedContracts = false, hint }) {
  const stats = $('reportStats');
  const key = JSON.stringify([initial, journal, mixedContracts]);
  const previous = views.get(stats);
  if ($('reportHint')) $('reportHint').textContent = hint || t('report.hint.default');
  if (previous?.key === key && !previous.failed && sameTrades(previous.trades, trades)) {
    redrawReport($);
    return;
  }
  cancelReport($);
  const snapshot = trades.map(({ pnl, openTs, closeTs, entry, exit, qty, side, rMultiple, maeR, mfeR }) =>
    ({ pnl, openTs, closeTs, entry, exit, qty, side, rMultiple, maeR, mfeR }));
  const view = { key, initial, trades: snapshot };
  views.set(stats, view);
  renderTrades($, view);
  const input = { trades: snapshot, initial, journal, mixedContracts };
  const current = () => views.get(stats) === view;
  const done = data => {
    if (!current()) return;
    view.worker?.terminate();
    view.worker = null;
    view.data = data;
    paintMetrics($, view);
  };
  const compute = () => {
    if (!current()) return;
    try { done(computeReportData(snapshot, initial, journal, mixedContracts)); }
    catch (e) {
      view.failed = true;
      stats.textContent = t('report.error.stats', { error: e?.message || e });
      $('reportCal').textContent = t('report.error.unavailable');
    }
  };
  if (trades.length < WORKER_THRESHOLD) { compute(); return; }
  stats.textContent = t('report.loading.stats');
  $('reportCal').textContent = t('report.loading.calendar');
  const canvas = $('reportEquity');
  if (canvas) canvas.width = canvas.width;
  let fallbackStarted = false;
  const fallback = () => {
    if (!current() || fallbackStarted) return;
    fallbackStarted = true;
    view.worker?.terminate();
    view.worker = null;
    setTimeout(compute, 0);
  };
  try {
    const worker = new Worker(new URL('./reportWorker.js', import.meta.url), { type: 'module' });
    view.worker = worker;
    worker.onmessage = ({ data }) => {
      if (data.error) fallback();
      else done(data.result);
    };
    worker.onerror = fallback;
    worker.onmessageerror = fallback;
    worker.postMessage(input);
  } catch { fallback(); }
}

function paintMetrics($, view) {
  const { initial, data: { summary: s, reconciliation: rec, journalError, days } } = view;
  const cell = (k, v, cls = '') => `<div class="cell"><div class="k">${k}</div><div class="v ${cls}">${v}</div></div>`;
  if (uiEnabled) {
    const stats = $('reportStats');
    stats.classList.add('rep-figs');
    const tone = cls => (cls === 'up' ? 'profit' : cls === 'down' ? 'loss' : undefined);
    stats.replaceChildren(...[
      [t('report.metric.net'), money(s.net), s.net >= 0 ? 'up' : 'down'],
      [t('report.metric.finalEquity'), money(s.finalEquity), ''],
      [t('report.metric.winRate'), t('report.metric.winRateValue', { rate: s.winRate, count: s.count }), ''],
      [t('report.metric.profitFactor'), Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞', ''],
      [t('report.metric.expectancy'), money(s.expectancy), s.expectancy >= 0 ? 'up' : 'down'],
      [t('report.metric.maxDrawdown'), t('report.metric.maxDrawdownValue', { amount: money(s.maxDrawdown), pct: s.maxDrawdownPct }), 'down'],
      [t('report.metric.avgR'), s.avgR == null ? '—' : t('report.metric.avgRValue', { r: s.avgR, count: s.rCount }), ''],
      [t('report.metric.maeMfe'), s.avgMaeR == null ? '—' : `${s.avgMaeR}R / ${s.avgMfeR}R`, '']
    ].map(([label, value, cls]) => createFigure({ label, value: String(value), tone: tone(cls) }).el));
  } else $('reportStats').innerHTML = [
    cell(t('report.metric.net'), money(s.net), s.net >= 0 ? 'up' : 'down'),
    cell(t('report.metric.finalEquity'), money(s.finalEquity)),
    cell(t('report.metric.winRate'), t('report.metric.winRateValue', { rate: s.winRate, count: s.count })),
    cell(t('report.metric.profitFactor'), Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞'),
    cell(t('report.metric.expectancy'), money(s.expectancy), s.expectancy >= 0 ? 'up' : 'down'),
    cell(t('report.metric.maxDrawdown'), t('report.metric.maxDrawdownValue', { amount: money(s.maxDrawdown), pct: s.maxDrawdownPct }), 'down'),
    cell(t('report.metric.avgR'), s.avgR == null ? '—' : t('report.metric.avgRValue', { r: s.avgR, count: s.rCount })),
    cell(t('report.metric.maeMfe'), s.avgMaeR == null ? '—' : `${s.avgMaeR}R / ${s.avgMfeR}R`)
  ].join('');

  // 第二方复算：Journal Core 对照本地账本（考试账户带合约乘数与单边手续费）
  let journalText = null, journalCls = '';
  if (journalError) {
    journalText = t('report.journal.unavailable');
    console.warn('[report:journal]', journalError);
  } else if (rec) {
    journalText = rec.reason === 'incomplete trades' ? t('report.journal.incomplete', { n: rec.incomplete })
      : rec.reason === 'mixed contracts' ? t('report.journal.mixed')
      : rec.ok == null ? '—'
      : rec.ok ? t('report.journal.match', { net: money(rec.journalNet) })
      : t('report.journal.diff', { delta: money(rec.delta), journal: money(rec.journalNet), local: money(rec.localNet) });
    journalCls = rec.ok == null ? '' : rec.ok ? 'up' : 'down';
  }
  if (journalText != null) {
    if (uiEnabled) {
      $('reportStats').appendChild(createFigure({
        label: t('report.journal.label'), value: journalText,
        tone: journalCls === 'down' ? 'loss' : journalCls === 'up' ? 'profit' : undefined
      }).el);
    } else {
      $('reportStats').innerHTML += cell(t('report.journal.label'), journalText, journalCls);
    }
  }

  drawEquity($('reportEquity'), view.data.points, { initial });
  const cal = $('reportCal');
  if (days.length > CALENDAR_PAGE_SIZE) {
    view.calendarPager = paged(cal, days, CALENDAR_PAGE_SIZE, page => paintCalendar($, page));
  } else paintCalendar($, days);
}

function paintCalendar($, days) {
  if (uiEnabled && days.length) {
    // 交易日历走 kit 的 figure：label=日期、value=当日盈亏、sub=胜/总
    const cal = $('reportCal');
    cal.classList.add('rep-cal-kit');
    cal.replaceChildren(...days.map(d => createFigure({
      label: d.day.slice(5),
      value: `${d.pnl >= 0 ? '+' : ''}${d.pnl.toFixed(0)}`,
      sub: `${d.wins}/${d.count}`,
      tone: d.pnl > 0 ? 'profit' : d.pnl < 0 ? 'loss' : undefined
    }).el));
  } else {
    $('reportCal').innerHTML = days.length
      ? days.map(d => `<div class="d ${d.pnl > 0 ? 'win' : d.pnl < 0 ? 'loss' : ''}">
        <span class="day">${d.day.slice(5)}</span><span class="pnl">${d.pnl >= 0 ? '+' : ''}${d.pnl.toFixed(0)}</span>
        <span class="day">${d.wins}/${d.count}</span></div>`).join('')
      : `<p class="muted">${escapeHtml(t('report.trades.empty'))}</p>`;
  }

}

// Render a bounded number of rows. Sorting applies to the full trade history.
function paged(mount, items, pageSize, render, columns = []) {
  const controls = document.createElement('div');
  controls.className = 'report-pager';
  const previous = document.createElement('button');
  previous.type = 'button'; previous.textContent = t('report.pager.prev');
  const next = document.createElement('button');
  next.type = 'button'; next.textContent = t('report.pager.next');
  const status = document.createElement('span');
  status.setAttribute('aria-live', 'polite');
  let page = 0;
  const update = () => {
    const total = Math.max(1, Math.ceil(items.length / pageSize));
    status.textContent = `${page + 1} / ${total}`;
    previous.disabled = page === 0; next.disabled = page === total - 1;
    render(items.slice(page * pageSize, (page + 1) * pageSize));
  };
  if (columns.length) {
    const sort = document.createElement('select');
    sort.setAttribute('aria-label', t('report.trades.sortAria'));
    for (const column of columns) {
      const option = document.createElement('option');
      option.value = column.id; option.textContent = column.header;
      sort.append(option);
    }
    const direction = document.createElement('button');
    direction.type = 'button'; direction.textContent = t('report.sort.desc');
    let desc = true;
    const reorder = () => {
      const value = columns.find(c => c.id === sort.value).sort;
      const sign = desc ? -1 : 1;
      items.sort((a, b) => {
        const x = value(a), y = value(b);
        return sign * (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y)));
      });
      page = 0; update();
    };
    sort.addEventListener('change', reorder);
    direction.addEventListener('click', () => { desc = !desc; direction.textContent = desc ? t('report.sort.desc') : t('report.sort.asc'); reorder(); });
    controls.append(sort, direction);
    items.sort((a, b) => (b.closeTs ?? 0) - (a.closeTs ?? 0));
  }
  previous.addEventListener('click', () => { if (page > 0) { page--; update(); } });
  next.addEventListener('click', () => { if ((page + 1) * pageSize < items.length) { page++; update(); } });
  controls.append(previous, status, next);
  mount.before(controls);
  update();
  return controls;
}

function renderTrades($, view) {
  const { trades } = view;
  $('reportCount').textContent = trades.length ? t('report.trades.count', { n: trades.length }) : '';
  const when = t => (t.closeTs ? new Date(t.closeTs).toISOString().slice(5, 16).replace('T', ' ') : '—');
  const rowsData = trades.slice().reverse();
  const paginate = rowsData.length > TRADE_PAGE_SIZE;
  const rowSide = side => (side === 'long' ? t('report.side.long') : t('report.side.short'));
  const columns = [
    { id: 'when', header: t('report.col.time'), cell: when, sort: t => t.closeTs ?? 0 },
    { id: 'side', header: t('report.col.side'), cell: t => rowSide(t.side) },
    { id: 'qty', header: t('report.col.qty'), align: 'end', cell: t => String(t.qty), sort: t => t.qty },
    { id: 'entry', header: t('report.col.entry'), align: 'end', cell: t => String(t.entry), sort: t => t.entry },
    { id: 'exit', header: t('report.col.exit'), align: 'end', cell: t => String(t.exit), sort: t => t.exit },
    { id: 'pnl', header: t('report.col.pnl'), align: 'end', cell: t => money(t.pnl), tone: t => ((t.pnl || 0) >= 0 ? 'profit' : 'loss'), sort: t => t.pnl },
    { id: 'r', header: 'R', align: 'end', title: t('report.col.rTitle'), cell: t => (t.rMultiple == null ? '—' : `${t.rMultiple}R`), sort: t => t.rMultiple ?? 0 },
    { id: 'mae', header: 'MAE', align: 'end', title: t('report.col.maeTitle'), cell: t => (t.maeR == null ? '—' : `${t.maeR}R`) },
    { id: 'mfe', header: 'MFE', align: 'end', title: t('report.col.mfeTitle'), cell: t => (t.mfeR == null ? '—' : `${t.mfeR}R`) }
  ];
  const mount = $('reportTrades');
  if (uiEnabled) {
    view.table = createDataTable({
      columns: paginate ? columns.map(({ sort: _sort, ...column }) => column) : columns,
      rowKey: t => `${t.openTs ?? 0}-${t.closeTs ?? 0}-${t.side}-${t.entry}`,
      ...(paginate ? {} : { sort: { column: 'when', dir: 'desc' } }),
      empty: () => { const p = document.createElement('p'); p.className = 'muted'; p.textContent = t('report.trades.empty'); return p; }
    });
    mount.replaceChildren(view.table.el);
  }
  const render = rows => {
    if (view.table) view.table.setRows(rows);
    else renderLegacyRows(mount, rows, when);
  };
  if (paginate) view.tradePager = paged(mount, rowsData, TRADE_PAGE_SIZE, render, columns.filter(c => c.sort));
  else render(rowsData);
}

function renderLegacyRows(mount, rowsData, when) {
  const head = `<div class="row head"><span>${escapeHtml(t('report.col.time'))}</span><span>${escapeHtml(t('report.col.side'))}</span><span>${escapeHtml(t('report.col.qty'))}</span><span>${escapeHtml(t('report.col.entry'))}</span><span>${escapeHtml(t('report.col.exit'))}</span><span>${escapeHtml(t('report.col.pnl'))}</span><span>R</span><span>MAE</span><span>MFE</span></div>`;
  const rows = rowsData.map(row => {
    const cls = (row.pnl || 0) >= 0 ? 'up' : 'down';
    return `<div class="row">
      <span>${escapeHtml(when(row))}</span><span>${escapeHtml(row.side === 'long' ? t('report.side.long') : t('report.side.short'))}</span><span>${escapeHtml(row.qty)}</span>
      <span>${escapeHtml(row.entry)}</span><span>${escapeHtml(row.exit)}</span>
      <span class="${cls}">${escapeHtml(money(row.pnl))}</span>
      <span>${row.rMultiple == null ? '—' : `${escapeHtml(row.rMultiple)}R`}</span>
      <span>${row.maeR == null ? '—' : `${escapeHtml(row.maeR)}R`}</span>
      <span>${row.mfeR == null ? '—' : `${escapeHtml(row.mfeR)}R`}</span>
    </div>`;
  }).join('');
  mount.innerHTML = head + rows;
}
