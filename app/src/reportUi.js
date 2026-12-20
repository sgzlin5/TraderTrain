/**
 * 会话报告 UI：把 report.js 的纯计算画到抽屉里（权益曲线 / 日历 / 逐笔 MAE-MFE）。
 */
import { equityPoints, calendarByDay, reportSummary, drawEquity, reportInitialCapital, journalReconcile, journalReportSpec } from './report.js';
import { pfContractFor } from './propFirm.js';
import { uiEnabled, createFigure, createDataTable } from './uiKit.js';
import { escapeHtml } from './html.js';

let ctx = null;
let reportTable = null;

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
    if (!$('reportPanel')?.hidden) paint();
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
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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

export function renderSessionReport($, { trades, initial, journal, mixedContracts = false, hint }) {
  const s = reportSummary(trades, initial);
  const pts = equityPoints(trades, initial);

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
  if (trades.length) {
    try {
      const rec = mixedContracts ? { ok: null, reason: 'mixed contracts' } : journalReconcile(trades, {
        ...journal,
        initialBalance: initial
      });
      journalText = rec.reason === 'incomplete trades' ? `不可对账（${rec.incomplete} 笔资料不完整）`
        : rec.reason === 'mixed contracts' ? '不可对账（涉及品种切换）'
        : rec.ok == null ? '—'
        : rec.ok ? `一致（${money(rec.journalNet)}）`
        : `差 ${money(rec.delta)}（Journal ${money(rec.journalNet)} / 账本 ${money(rec.localNet)}）`;
      journalCls = rec.ok == null ? '' : rec.ok ? 'up' : 'down';
    } catch (e) {
      journalText = '不可用（见控制台）';
      console.warn('[report:journal]', e?.message || e);
    }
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

  if ($('reportHint')) $('reportHint').textContent = hint || '曲线按平仓时间排序；基准线是初始资金。';

  const canvas = $('reportEquity');
  if (canvas) drawEquity(canvas, pts, { initial });

  const days = calendarByDay(trades);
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

  $('reportCount').textContent = trades.length ? `${trades.length} 笔` : '';
  const when = t => (t.closeTs ? new Date(t.closeTs).toISOString().slice(5, 16).replace('T', ' ') : '—');
  const rowsData = trades.slice().reverse();

  if (uiEnabled) {
    // 逐笔明细走 kit 的 data-table：可排序、带 tone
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
    if (!reportTable) {
      reportTable = createDataTable({
        columns,
        rowKey: t => `${t.openTs ?? 0}-${t.closeTs ?? 0}-${t.side}-${t.entry}`,
        sort: { column: 'when', dir: 'desc' },
        empty: () => { const p = document.createElement('p'); p.className = 'muted'; p.textContent = '还没有成交。'; return p; }
      });
      $('reportTrades').replaceChildren(reportTable.el);
    }
    reportTable.setRows(rowsData);
    return;
  }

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
  $('reportTrades').innerHTML = head + rows;
}
