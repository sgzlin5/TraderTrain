// 普通候选 1m / Tick 精确复核摘要与快速评分差异比较。
import { analyze as analyzeBacktest } from './backtest.js';
import { fingerprintBars, factorVersions } from './factorVersion.js';

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function summarizeStrategyRecheck({
  mode = '1m', bars = [], strategy = null, src = '', symbol = 'ES', contractSymbol = null,
  spanMs = 60_000, capital = 100000, precomputedSum = null, precomputedRange = null, fingerprint = null,
} = {}) {
  const sumRaw = precomputedSum || analyzeBacktest({
    bars, strategy, spanMs, src, symbol, includePerBar: false,
  });
  const closed = Array.isArray(strategy?.closed) ? strategy.closed.length : 0;
  const open = Array.isArray(strategy?.open) ? strategy.open.length : 0;
  const firstTs = Array.isArray(bars) && bars.length ? finiteOrNull(bars[0]?.timestamp) : finiteOrNull(precomputedRange?.from);
  const lastTs = Array.isArray(bars) && bars.length ? finiteOrNull(bars[bars.length - 1]?.timestamp) : finiteOrNull(precomputedRange?.to);
  const actualFingerprint = fingerprint || (Array.isArray(bars) && bars.length ? fingerprintBars(bars) : null);
  return {
    mode,
    at: Date.now(),
    contractSymbol: contractSymbol || symbol || null,
    sum: sumRaw ? {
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
      sharpe: finiteOrNull(sumRaw.sharpe),
    } : null,
    closed,
    open,
    trades: closed + open,
    dataFingerprint: actualFingerprint,
    range: {
      from: finiteOrNull(precomputedRange?.from) ?? firstTs,
      to: finiteOrNull(precomputedRange?.to) ?? lastTs,
      total: finiteOrNull(precomputedRange?.total) ?? (Array.isArray(bars) ? bars.length : null),
      dataBars: Array.isArray(bars) ? bars.length : finiteOrNull(precomputedRange?.total),
      truncated: !!precomputedRange?.truncated,
    },
    versions: factorVersions(),
  };
}

export function diffRecheckSummary(quick = {}, exact = {}) {
  const quickNet = Number(quick.net);
  const exactNet = Number(exact.sum?.net ?? exact.net);
  const quickTrades = Number(quick.trades);
  const exactTrades = Number(exact.sum?.trades ?? exact.trades);
  const netDiff = Number.isFinite(exactNet) && Number.isFinite(quickNet)
    ? +(exactNet - quickNet).toFixed(2) : null;
  const tradeDiff = Number.isFinite(exactTrades) && Number.isFinite(quickTrades)
    ? exactTrades - quickTrades : null;
  const matched = tradeDiff === 0 && netDiff != null && Math.abs(netDiff) < 0.01;
  return {
    status: matched ? 'matched' : 'different',
    quick: {
      net: Number.isFinite(quickNet) ? +quickNet.toFixed(2) : null,
      trades: Number.isFinite(quickTrades) ? quickTrades : null,
      open: Number.isFinite(Number(quick.open)) ? Number(quick.open) : null,
      maxDD: finiteOrNull(quick.maxDD),
      maxDDPct: finiteOrNull(quick.maxDDPct),
    },
    exact: {
      net: Number.isFinite(exactNet) ? +exactNet.toFixed(2) : null,
      trades: Number.isFinite(exactTrades) ? exactTrades : null,
      open: Number.isFinite(Number(exact.open)) ? Number(exact.open) : null,
      maxDD: finiteOrNull(exact.sum?.maxDD ?? exact.maxDD),
      maxDDPct: finiteOrNull(exact.sum?.maxDDPct ?? exact.maxDDPct),
    },
    diff: { net: netDiff, trades: tradeDiff },
  };
}
