/**
 * 会话报告 UI：把 report.js 的纯计算画到抽屉里（权益曲线 / 日历 / 逐笔 MAE-MFE）。
 */
import { computeReportData, drawEquity, reportInitialCapital, journalReportSpec } from './report.js';
import { pfContractFor } from './propFirm.js';
import { uiEnabled, createFigure, createDataTable } from './uiKit.js';
import { escapeHtml } from './html.js';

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
  let hint = '曲线按平仓时间排序；基准线是初始资金。';
  if (trade?.exam) {
    const sym = trade.exam.symbol;
    const c = pfContractFor(sym, trade.micro);
    const p = state.profile;
    const span = p && Number.isFinite(p.first) && Number.isFinite(p.last)
      ? `${new Date(p.first).toISOString().slice(0, 10)} → ${new Date(p.last).toISOString().slice(0, 10)}` : '—';
    hint = `考试账户 · ${sym} · ${trade.micro ? 'Micro' : '标准'} $${c.pointValue}/点 · 单边 $${c.fee.toFixed(2)} · ` +
      `规则 ${trade.exam.riskPolicy || 'v1'} · 数据 ${span}`;
  } else if (state.challenge && trade === state.challenge.account) {
    hint = `挑战账户 · ${state.challenge.symbol} · ${state.challenge.day} · 统计本局平仓成交`;
  } else if (trade?.futures) {
    hint = `回测账户 · ${trade.symbol} · ${trade.micro ? 'Micro' : '标准'} $${trade.contract.pointValue}/点 · 单边 $${trade.fee.toFixed(2)}`;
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
  if ($('reportHint')) $('reportHint').textContent = hint || '曲线按平仓时间排序；基准线是初始资金。';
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
      stats.textContent = `读取统计失败：${e?.message || e}`;
      $('reportCal').textContent = '统计暂不可用';
    }
  };
  if (trades.length < WORKER_THRESHOLD) { compute(); return; }
  stats.textContent = '正在计算统计与 Journal 对账…';
  $('reportCal').textContent = '正在计算交易日历…';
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
      ['净盈亏', money(s.net), s.net >= 0 ? 'up' : 'down'],
      ['最终权益', money(s.finalEquity), ''],
      ['胜率', `${s.winRate}%（${s.count} 笔）`, ''],
      ['盈利因子', Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞', ''],
      ['期望', money(s.expectancy), s.expectancy >= 0 ? 'up' : 'down'],
      ['最大回撤', `${money(s.maxDrawdown)}（${s.maxDrawdownPct}%）`, 'down'],
      ['平均 R', s.avgR == null ? '—' : `${s.avgR}R（${s.rCount} 笔）`, ''],
      ['MAE / MFE 均值', s.avgMaeR == null ? '—' : `${s.avgMaeR}R / ${s.avgMfeR}R`, '']
    ].map(([label, value, cls]) => createFigure({ label, value: String(value), tone: tone(cls) }).el));
  } else $('reportStats').innerHTML = [
    cell('净盈亏', money(s.net), s.net >= 0 ? 'up' : 'down'),
    cell('最终权益', money(s.finalEquity)),
    cell('胜率', `${s.winRate}%（${s.count} 笔）`),
    cell('盈利因子', Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞'),
    cell('期望', money(s.expectancy), s.expectancy >= 0 ? 'up' : 'down'),
    cell('最大回撤', `${money(s.maxDrawdown)}（${s.maxDrawdownPct}%）`, 'down'),
    cell('平均 R', s.avgR == null ? '—' : `${s.avgR}R（${s.rCount} 笔）`),
    cell('MAE / MFE 均值', s.avgMaeR == null ? '—' : `${s.avgMaeR}R / ${s.avgMfeR}R`)
  ].join('');

  // 第二方复算：Journal Core 对照本地账本（考试账户带合约乘数与单边手续费）
  let journalText = null, journalCls = '';
  if (journalError) {
    journalText = '不可用（见控制台）';
    console.warn('[report:journal]', journalError);
  } else if (rec) {
    journalText = rec.reason === 'incomplete trades' ? `不可对账（${rec.incomplete} 笔资料不完整）`
      : rec.reason === 'mixed contracts' ? '不可对账（涉及品种切换）'
      : rec.ok == null ? '—'
      : rec.ok ? `一致（${money(rec.journalNet)}）`
      : `差 ${money(rec.delta)}（Journal ${money(rec.journalNet)} / 账本 ${money(rec.localNet)}）`;
    journalCls = rec.ok == null ? '' : rec.ok ? 'up' : 'down';
  }
  if (journalText != null) {
    if (uiEnabled) {
      $('reportStats').appendChild(createFigure({
        label: 'Journal 对账', value: journalText,
        tone: journalCls === 'down' ? 'loss' : journalCls === 'up' ? 'profit' : undefined
      }).el);
    } else {
      $('reportStats').innerHTML += cell('Journal 对账', journalText, journalCls);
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
      : '<p class="muted">还没有成交。</p>';
  }

}

// Render a bounded number of rows. Sorting applies to the full trade history.
function paged(mount, items, pageSize, render, columns = []) {
  const controls = document.createElement('div');
  controls.className = 'report-pager';
  const previous = document.createElement('button');
  previous.type = 'button'; previous.textContent = '上一页';
  const next = document.createElement('button');
  next.type = 'button'; next.textContent = '下一页';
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
    sort.setAttribute('aria-label', '逐笔成交排序');
    for (const column of columns) {
      const option = document.createElement('option');
      option.value = column.id; option.textContent = column.header;
      sort.append(option);
    }
    const direction = document.createElement('button');
    direction.type = 'button'; direction.textContent = '降序';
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
    direction.addEventListener('click', () => { desc = !desc; direction.textContent = desc ? '降序' : '升序'; reorder(); });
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
  $('reportCount').textContent = trades.length ? `${trades.length} 笔` : '';
  const when = t => (t.closeTs ? new Date(t.closeTs).toISOString().slice(5, 16).replace('T', ' ') : '—');
  const rowsData = trades.slice().reverse();
  const paginate = rowsData.length > TRADE_PAGE_SIZE;
  const columns = [
    { id: 'when', header: '时间', cell: when, sort: t => t.closeTs ?? 0 },
    { id: 'side', header: '方向', cell: t => (t.side === 'long' ? '多' : '空') },
    { id: 'qty', header: '数量', align: 'end', cell: t => String(t.qty), sort: t => t.qty },
    { id: 'entry', header: '入场', align: 'end', cell: t => String(t.entry), sort: t => t.entry },
    { id: 'exit', header: '出场', align: 'end', cell: t => String(t.exit), sort: t => t.exit },
    { id: 'pnl', header: '盈亏', align: 'end', cell: t => money(t.pnl), tone: t => ((t.pnl || 0) >= 0 ? 'profit' : 'loss'), sort: t => t.pnl },
    { id: 'r', header: 'R', align: 'end', title: 'R 倍数（按入场初损）', cell: t => (t.rMultiple == null ? '—' : `${t.rMultiple}R`), sort: t => t.rMultiple ?? 0 },
    { id: 'mae', header: 'MAE', align: 'end', title: '最大不利偏移', cell: t => (t.maeR == null ? '—' : `${t.maeR}R`) },
    { id: 'mfe', header: 'MFE', align: 'end', title: '最大有利偏移', cell: t => (t.mfeR == null ? '—' : `${t.mfeR}R`) }
  ];
  const mount = $('reportTrades');
  if (uiEnabled) {
    view.table = createDataTable({
      columns: paginate ? columns.map(({ sort: _sort, ...column }) => column) : columns,
      rowKey: t => `${t.openTs ?? 0}-${t.closeTs ?? 0}-${t.side}-${t.entry}`,
      ...(paginate ? {} : { sort: { column: 'when', dir: 'desc' } }),
      empty: () => { const p = document.createElement('p'); p.className = 'muted'; p.textContent = '还没有成交。'; return p; }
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
  const head = `<div class="row head"><span>时间</span><span>方向</span><span>数量</span><span>入场</span><span>出场</span><span>盈亏</span><span>R</span><span>MAE</span><span>MFE</span></div>`;
  const rows = rowsData.map(t => {
    const cls = (t.pnl || 0) >= 0 ? 'up' : 'down';
    return `<div class="row">
      <span>${escapeHtml(when(t))}</span><span>${t.side === 'long' ? '多' : '空'}</span><span>${escapeHtml(t.qty)}</span>
      <span>${escapeHtml(t.entry)}</span><span>${escapeHtml(t.exit)}</span>
      <span class="${cls}">${escapeHtml(money(t.pnl))}</span>
      <span>${t.rMultiple == null ? '—' : `${escapeHtml(t.rMultiple)}R`}</span>
      <span>${t.maeR == null ? '—' : `${escapeHtml(t.maeR)}R`}</span>
      <span>${t.mfeR == null ? '—' : `${escapeHtml(t.mfeR)}R`}</span>
    </div>`;
  }).join('');
  mount.innerHTML = head + rows;
}
