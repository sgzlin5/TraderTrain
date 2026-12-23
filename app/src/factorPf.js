// 因子实验室：真实 PF 精确复核摘要。
// 与策略回测面板保持同一口径：用 PF 执行终止区间生成 analyze() 摘要，
// 并用最终余额 + PF 账本计算 profit / target / floor / 一致性统计。
import { analyze as analyzeBacktest, barsInExecutionRange } from './backtest.js';
import { pfExamResult, PF_START_EQUITY } from './propFirm.js';

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sanitizeDaily(daily) {
  const out = {};
  if (!daily || typeof daily !== 'object') return out;
  for (const [day, value] of Object.entries(daily)) {
    if (typeof day !== 'string' || day.length > 32) continue;
    const number = finiteOrNull(value);
    if (number != null) out[day] = number;
  }
  return out;
}

export function summarizePfExact({
  bars = [], strategy = null, exam = null, src = '', symbol = 'ES', contractSymbol = null, spanMs = 60_000,
  precomputedSum = null, precomputedRange = null,
} = {}) {
  const executionRaw = exam?.execution && Number.isFinite(Number(exam.execution.from)) ? exam.execution : null;
  const execution = executionRaw ? {
    from: finiteOrNull(executionRaw.from),
    to: finiteOrNull(executionRaw.to),
    bars: finiteOrNull(executionRaw.bars),
    endedAt: finiteOrNull(executionRaw.endedAt),
    endReason: executionRaw.endReason || null,
    finalPrice: finiteOrNull(executionRaw.finalPrice),
  } : null;
  const scopedBars = execution && Array.isArray(bars) && bars.length ? barsInExecutionRange(bars, execution) : bars;
  const sumRaw = precomputedSum || analyzeBacktest({
    bars: scopedBars, strategy, spanMs, src, symbol, includePerBar: false,
  });
  const rangeInfo = precomputedRange || null;
  const rangeFrom = execution?.from ?? finiteOrNull(rangeInfo?.from) ?? finiteOrNull(bars?.[0]?.timestamp);
  const rangeTo = execution?.to ?? finiteOrNull(rangeInfo?.to) ?? finiteOrNull(bars?.[bars.length - 1]?.timestamp);
  const rangeTotal = execution?.bars ?? finiteOrNull(rangeInfo?.total) ?? (bars?.length || 0);
  const dataFrom = finiteOrNull(rangeInfo?.from) ?? finiteOrNull(bars?.[0]?.timestamp) ?? rangeFrom;
  const dataTo = finiteOrNull(rangeInfo?.to) ?? finiteOrNull(bars?.[bars.length - 1]?.timestamp) ?? rangeTo;
  const dataBars = finiteOrNull(rangeInfo?.total) ?? (bars?.length || 0);
  const initialCapital = Number.isFinite(Number(strategy?.initial_capital))
    ? Number(strategy.initial_capital)
    : (Number.isFinite(Number(sumRaw?.initialCapital)) ? Number(sumRaw.initialCapital) : PF_START_EQUITY);
  const netprofit = Number.isFinite(Number(strategy?.netprofit)) ? Number(strategy.netprofit) : 0;
  const balance = initialCapital + netprofit;
  const pfRaw = exam ? pfExamResult(exam, balance) : null;
  const daily = sanitizeDaily(exam?.daily);
  const dailyValues = Object.values(daily);
  const dayKeys = new Set(Object.keys(daily));
  if (exam?.day) dayKeys.add(String(exam.day));
  const tradingDays = dayKeys.size;
  const currentDayProfit = exam?.day
    ? Math.max(0, balance - (Number.isFinite(Number(exam.dayStartBalance)) ? Number(exam.dayStartBalance) : balance))
    : 0;
  const maxDailyProfit = Math.max(0, ...dailyValues, currentDayProfit);
  const status = exam?.status && exam.status !== 'active'
    ? exam.status
    : (pfRaw?.status ?? exam?.status ?? null);
  const closed = Array.isArray(strategy?.closed) ? strategy.closed.length : 0;
  const open = Array.isArray(strategy?.open) ? strategy.open.length : 0;
  const sum = sumRaw ? {
    initialCapital: finiteOrNull(sumRaw.initialCapital),
    equity: finiteOrNull(sumRaw.equity),
    net: finiteOrNull(sumRaw.net),
    fees: finiteOrNull(sumRaw.fees),
    bars: finiteOrNull(sumRaw.bars),
    trades: finiteOrNull(sumRaw.trades),
    openTrades: finiteOrNull(sumRaw.openTrades),
    maxDD: finiteOrNull(sumRaw.maxDD),
    maxDDPct: finiteOrNull(sumRaw.maxDDPct),
    winRate: finiteOrNull(sumRaw.winRate),
    pf: finiteOrNull(sumRaw.pf),
    expectancy: finiteOrNull(sumRaw.expectancy),
    avgWin: finiteOrNull(sumRaw.avgWin),
    avgLoss: finiteOrNull(sumRaw.avgLoss),
    sharpe: finiteOrNull(sumRaw.sharpe),
    spanDays: finiteOrNull(sumRaw.spanDays),
  } : null;
  return {
    contractSymbol: contractSymbol || symbol || null,
    exam: exam ? {
      status,
      reason: exam.reason || null,
      profit: pfRaw?.profit ?? null,
      target: pfRaw?.target ?? null,
      floor: pfRaw?.floor ?? finiteOrNull(exam.floor),
      rejected: finiteOrNull(exam.rejected) ?? 0,
      day: exam.day || null,
      tradingDays,
      maxDailyProfit,
      daily,
      finishedAt: finiteOrNull(exam.finishedAt),
      execution,
    } : null,
    sum,
    balance,
    closed,
    open,
    trades: closed + open,
    range: {
      from: rangeFrom,
      to: rangeTo,
      total: rangeTotal,
      dataFrom,
      dataTo,
      dataBars,
      truncated: !!rangeInfo?.truncated,
    },
  };
}
