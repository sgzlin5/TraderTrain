/**
 * 会话报告（复刻 Charts Replay 的成绩页）：权益曲线、交易日历、MAE/MFE、逐笔。
 *
 * 纯计算 + 一块 canvas 绘制，不碰 DOM 结构，方便单测和复用。
 * 交易记录里由 TradeSim 写入：pnl / risk / mae / mfe / maeR / mfeR / rMultiple。
 */
import { pfEasternTime, pfContractFor } from './propFirm.js';
// 浏览器侧不能解析裸包名：journalAdapter（含 @luxalgo/journal-core）走 esbuild 预打包（npm run build:journal）
import { analyzeExecutions } from '../vendor/journal/journal-adapter.bundle.js';

/** The simulator's equity is its starting capital; realized P&L is separate. */
export function reportInitialCapital(sim) {
  return Number.isFinite(sim?.equity) && sim.equity > 0 ? sim.equity : 100000;
}

/** 权益曲线采样：按平仓时间排序，每一步记一个点（首点是初始资金） */
export function equityPoints(trades, initial = 100000) {
  const list = (trades || [])
    .filter(t => Number.isFinite(t.pnl))
    .map(t => ({ pnl: t.pnl, ts: t.closeTs ?? t.openTs ?? null }))
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  let eq = initial;
  const out = [{ ts: list.length ? list[0].ts : null, equity: +initial.toFixed(2), idx: 0 }];
  list.forEach((t, i) => {
    eq += t.pnl;
    out.push({ ts: t.ts, equity: +eq.toFixed(2), idx: i + 1, pnl: t.pnl });
  });
  return out;
}

/** 按交易（ET）日聚合：{day, pnl, count, wins} */
export function calendarByDay(trades) {
  const map = new Map();
  for (const t of trades || []) {
    const ts = t.closeTs ?? t.openTs;
    if (!Number.isFinite(ts)) continue;
    const day = pfEasternTime(ts).day;
    const cell = map.get(day) || { day, pnl: 0, count: 0, wins: 0 };
    cell.pnl += t.pnl || 0;
    cell.count += 1;
    if ((t.pnl || 0) > 0) cell.wins += 1;
    map.set(day, cell);
  }
  return [...map.values()]
    .map(c => ({ ...c, pnl: +c.pnl.toFixed(2) }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * 三向对账用的第二方：把本地平仓记录拆成成交事实，交给 Journal Core 0.1.0 独立复算。
 * 本地口径（reportSummary.net）应与 Journal 的 netPnl 一致；差额即手续费/乘数/配对口径的偏差。
 * R 不用 Journal 的：0.1.0 期货 realizedR 不含合约乘数（已知 100R 偏差），R 仍取本地初损。
 */
export function journalReportSpec(sim, profile) {
  const symbol = sim?.exam?.symbol || sim?.symbol || profile?.symbol || 'LOCAL';
  const contract = sim?.exam ? pfContractFor(symbol, sim.micro) : sim?.futures ? sim.contract : null;
  return { symbol, pointValue: contract?.pointValue ?? 1, feePerSide: sim?.futures ? sim.fee : contract?.fee ?? 0 };
}

export function journalReconcile(trades, opts = {}) {
  const { accountId = 'local-account', instrumentId = 'local-instrument', symbol = 'LOCAL',
    pointValue = 1, feePerSide = 0, initialBalance = 100000, timeZone = 'America/New_York' } = opts;
  const list = trades || [];
  let incomplete = 0, localNetRaw = 0;
  for (const t of list) {
    if (!t || !Number.isFinite(t.pnl) || !Number.isFinite(t.openTs) ||
        !Number.isFinite(t.closeTs) || t.closeTs < t.openTs || !Number.isFinite(t.entry) || !Number.isFinite(t.exit) ||
        (t.side !== 'long' && t.side !== 'short') ||
        (t.qty != null && (!Number.isFinite(t.qty) || t.qty <= 0))) {
      incomplete++;
      continue;
    }
    localNetRaw += t.pnl || 0;
  }
  if (incomplete) return { ok: null, reason: 'incomplete trades', incomplete };
  if (!list.length) return { ok: null, reason: 'no trades', journalNet: 0, localNet: 0, delta: 0, closedTrades: 0 };
  const localNet = +localNetRaw.toFixed(2);
  const fills = new Array(list.length * 2);
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    const qty = t.qty ?? 1;
    const fee = +(feePerSide * qty).toFixed(2);
    const base = { accountId, instrumentId, symbol, contract: 'FUT', assetClass: 'futures', quantity: qty, pointValue };
    fills[i * 2] = { ...base, fee: t.entryFee ?? fee, id: `open-${i}`, side: t.side === 'long' ? 'buy' : 'sell', price: t.entry, timestamp: t.openTs, sequence: i * 2 };
    fills[i * 2 + 1] = { ...base, fee: t.exitFee ?? fee, id: `close-${i}`, side: t.side === 'long' ? 'sell' : 'buy', price: t.exit, timestamp: t.closeTs, sequence: i * 2 + 1 };
  }
  const { metrics, trades: rounds } = analyzeExecutions(fills, { initialBalance, timeZone });
  const journalNet = +Number(metrics.netPnl).toFixed(2);
  return { ok: Math.abs(journalNet - localNet) <= 0.01, journalNet, localNet,
    delta: +(journalNet - localNet).toFixed(2), closedTrades: rounds.length };
}

/** Strategy closed fills carry the actual fee per leg (including percent
 * and per-order fees). Journal Core independently recomputes closed P&L. */
export function journalReconcileStrategy(strategy, symbol) {
  if (!strategy) return null;
  const closed = strategy.closed || [];
  if (closed.some(t => !Number.isFinite(t.commission) || !Number.isFinite(t.entry_commission)))
    return { ok: null, reason: 'incomplete fees' };
  const trades = closed.map(t => ({
    pnl: t.profit, qty: Math.abs(t.size), side: t.size > 0 ? 'long' : 'short',
    openTs: t.entry_time, closeTs: t.exit_time, entry: t.entry_price, exit: t.exit_price,
    entryFee: t.entry_commission, exitFee: Math.max(0, t.commission - t.entry_commission)
  }));
  try {
    return journalReconcile(trades, { symbol, pointValue: strategy.pointValue,
      initialBalance: strategy.initial_capital });
  } catch (error) {
    return { ok: null, reason: String(error?.message || error) };
  }
}

/** 汇总（报告页头部用）；R 相关只统计设了止损的单 */
export function reportSummary(trades, initial = 100000, pts = equityPoints(trades, initial)) {
  const list = trades || [];
  let peak = initial, maxDD = 0, maxDDPct = 0;
  for (const p of pts) {
    if (p.equity > peak) peak = p.equity;
    const dd = peak - p.equity;
    if (dd > maxDD) maxDD = dd;
    if (peak) maxDDPct = Math.max(maxDDPct, (dd / peak) * 100);
  }
  let grossProfit = 0, grossLoss = 0, wins = 0, rCount = 0, rSum = 0, maeSum = 0, mfeSum = 0;
  for (const t of list) {
    const pnl = t.pnl || 0;
    if (pnl > 0) { grossProfit += pnl; wins++; }
    else grossLoss -= pnl;
    if (Number.isFinite(t.rMultiple)) {
      rCount++;
      rSum += t.rMultiple;
      maeSum += t.maeR ?? 0;
      mfeSum += t.mfeR ?? 0;
    }
  }
  return {
    count: list.length,
    net: +(grossProfit - grossLoss).toFixed(2),
    finalEquity: pts[pts.length - 1].equity,
    winRate: list.length ? +((wins / list.length) * 100).toFixed(1) : 0,
    profitFactor: grossLoss ? +(grossProfit / grossLoss).toFixed(2) : (grossProfit ? Infinity : 0),
    expectancy: list.length ? +((grossProfit - grossLoss) / list.length).toFixed(2) : 0,
    maxDrawdown: +maxDD.toFixed(2),
    maxDrawdownPct: +maxDDPct.toFixed(2),
    avgR: rCount ? +(rSum / rCount).toFixed(2) : null,
    rCount,
    avgMaeR: rCount ? +(maeSum / rCount).toFixed(2) : null,
    avgMfeR: rCount ? +(mfeSum / rCount).toFixed(2) : null
  };
}

/** Shared calculation for the synchronous report and the report worker. */
export function computeReportData(trades, initial, journal, mixedContracts = false) {
  const points = equityPoints(trades, initial);
  const summary = reportSummary(trades, initial, points);
  const days = calendarByDay(trades);
  let reconciliation = null, journalError = null;
  if (trades.length) {
    try {
      reconciliation = mixedContracts ? { ok: null, reason: 'mixed contracts' }
        : journalReconcile(trades, { ...journal, initialBalance: initial });
    } catch (e) { journalError = String(e?.message || e); }
  }
  return { points, summary, days, reconciliation, journalError };
}

/** 在 canvas 上画权益曲线（含基准线、最大回撤标注）；返回绘制用的坐标范围 */
export function drawEquity(canvas, points, opts = {}) {
  const { initial = 100000, compact = false, padLeft = compact ? 4 : 54, padRight = compact ? 4 : 10,
    padTop = compact ? 4 : 10, padBottom = compact ? 4 : 18 } = opts;
  if (!canvas || !points?.length) return null;
  const dpr = (typeof globalThis.devicePixelRatio === 'number' ? globalThis.devicePixelRatio : 1) || 1;
  const rect = canvas.getBoundingClientRect();
  const W = Math.max(120, rect.width || canvas.clientWidth || 320);
  const H = Math.max(compact ? 24 : 80, rect.height || canvas.clientHeight || 160);
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  let lo = initial, hi = initial;
  for (const { equity } of points) {
    lo = Math.min(lo, equity);
    hi = Math.max(hi, equity);
  }
  const pad = (hi - lo) * 0.12 || 1;
  lo -= pad; hi += pad;
  const plotW = W - padLeft - padRight, plotH = H - padTop - padBottom;
  const xOf = i => padLeft + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);
  const yOf = v => padTop + (hi - v) / (hi - lo) * plotH;

  // 基准线（初始资金）
  ctx.strokeStyle = 'rgba(140,150,165,.35)'; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(padLeft, yOf(initial)); ctx.lineTo(W - padRight, yOf(initial)); ctx.stroke();
  ctx.setLineDash([]);

  // 纵轴刻度
  ctx.font = '10px "Segoe UI",sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  for (let i = 0; !compact && i <= 2; i++) {
    const v = lo + (hi - lo) * (i / 2);
    const y = yOf(v);
    ctx.fillStyle = '#6b7480';
    ctx.fillText(v.toFixed(0), 4, y);
    ctx.strokeStyle = 'rgba(120,130,145,.12)';
    ctx.beginPath(); ctx.moveTo(padLeft, y); ctx.lineTo(W - padRight, y); ctx.stroke();
  }

  // 面积 + 折线
  const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
  grad.addColorStop(0, 'rgba(38,166,154,.28)');
  grad.addColorStop(1, 'rgba(38,166,154,0)');
  ctx.beginPath();
  points.forEach((p, i) => { const x = xOf(i), y = yOf(p.equity); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.lineTo(xOf(points.length - 1), padTop + plotH);
  ctx.lineTo(xOf(0), padTop + plotH);
  ctx.closePath(); ctx.fillStyle = grad; ctx.fill();

  ctx.beginPath();
  points.forEach((p, i) => { const x = xOf(i), y = yOf(p.equity); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.strokeStyle = '#26a69a'; ctx.lineWidth = 1.6; ctx.stroke();

  // 末点
  const last = points[points.length - 1];
  ctx.fillStyle = last.equity >= initial ? '#26a69a' : '#ef5350';
  ctx.beginPath(); ctx.arc(xOf(points.length - 1), yOf(last.equity), 2.6, 0, Math.PI * 2); ctx.fill();

  // 首末时间
  ctx.fillStyle = '#6b7480'; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  const fmt = ts => (Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '');
  if (!compact) ctx.fillText(fmt(points[0].ts), padLeft, H - 4);
  if (!compact && points.length > 1) {
    ctx.textAlign = 'right';
    ctx.fillText(fmt(last.ts), W - padRight, H - 4);
  }
  return { lo, hi };
}
