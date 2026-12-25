// FL-10 跨品种验证：同一冻结公式/参数在 ES / NQ / GC 上按 UTC 测试区间独立评估。
// 每个品种使用自己的合约点值、手续费和 tickSize；只统计测试区间内已平仓交易，测试前只作预热。
import { createBarAccess } from './factorBars.js';
import { computeFeatureMatrix } from './factorFeatures.js';
import { executeTokens } from './factorVm.js';
import { validateTokens } from './factorVocab.js';
import { analyzeFactor } from './factorScore.js';
import { defaultParamsFromConfig } from './factorParams.js';
import {
  pfContractFor, pfContractLabel, pfEasternTime, pfTradingDayFromEastern, pfTradingAllowedFromEastern,
} from './propFirm.js';
import { fingerprintBars, profileSignature, buildDataSnapshot } from './factorVersion.js';
import { t as tr } from './i18n.js';
import { buildAnalysisEnvelope, computeAnalysisSplits, resolveVisibleRange } from './factorAnalysis.js';

export const CROSS_SYMBOLS = Object.freeze(['ES', 'NQ', 'GC']);
const CANONICAL = Object.freeze({
  ES: 'ES', MES: 'ES', NQ: 'NQ', MNQ: 'NQ', GC: 'GC', MGC: 'GC', XAUUSD: 'GC',
});
const MIN = 60_000;

export function canonicalSymbol(symbol) {
  const raw = String(symbol || '').trim().toUpperCase();
  return CANONICAL[raw] || raw;
}

function profileBounds(profile) {
  const first = Number(profile?.first);
  const last = Number(profile?.last);
  return {
    first: Number.isFinite(first) ? first : null,
    last: Number.isFinite(last) ? last : null,
  };
}

/** 档案是否完整覆盖请求的 UTC 测试区间；元数据缺失视为未知，不优于明确覆盖的档案。 */
function profileCoversRange(profile, testRange) {
  if (!testRange) return false;
  const startTs = Number(testRange.startTs);
  const endTs = Number(testRange.endTs);
  if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs < startTs) return false;
  const { first, last } = profileBounds(profile);
  if (first == null || last == null) return false;
  return first <= startTs && last >= endTs;
}

/** 按规范品种映射目标档案：主品种优先使用当前档案，其余优先选覆盖测试区间的档案，再取最晚/最长。 */
export function resolveCrossSymbols(profiles = [], primarySymbol, {
  targets = CROSS_SYMBOLS,
  primaryProfileId = null,
  testRange = null,
} = {}) {
  const list = Array.isArray(profiles) ? profiles.filter(item => item && item.id && item.symbol) : [];
  const wanted = [...new Set((Array.isArray(targets) ? targets : CROSS_SYMBOLS).map(canonicalSymbol).filter(Boolean))];
  const primaryCanonical = canonicalSymbol(primarySymbol);
  const resolved = [];
  const missing = [];
  for (const target of wanted) {
    const matches = list.filter(profile => canonicalSymbol(profile.symbol) === target);
    if (!matches.length) { missing.push(target); continue; }
    const primary = primaryProfileId ? matches.find(profile => profile.id === primaryProfileId) : null;
    const sorted = matches.slice().sort((a, b) => {
      const coverDiff = Number(profileCoversRange(b, testRange)) - Number(profileCoversRange(a, testRange));
      if (coverDiff) return coverDiff;
      const boundsA = profileBounds(a);
      const boundsB = profileBounds(b);
      const lastA = boundsA.last ?? -Infinity;
      const lastB = boundsB.last ?? -Infinity;
      const spanA = (boundsA.last ?? 0) - (boundsA.first ?? 0);
      const spanB = (boundsB.last ?? 0) - (boundsB.first ?? 0);
      return (lastB - lastA) || (spanB - spanA) || String(a.id).localeCompare(String(b.id));
    });
    // 主档案固定不替换；其余品种保留所有同品种候选档案，供取数后发现内部缺口时按顺序回退。
    const ordered = primary ? [primary] : sorted;
    const chosen = ordered[0];
    resolved.push({
      symbol: target, profile: chosen, profiles: ordered, isPrimary: target === primaryCanonical,
    });
  }
  return { symbols: resolved, missing };
}

function profileTimeRange(profile) {
  return profileBounds(profile);
}

function findFirstAtOrAfter(access, ts) {
  let lo = 0;
  let hi = access.length - 1;
  let ans = access.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const current = access.timestamp(mid);
    if (Number.isFinite(current) && current >= ts) { ans = mid; hi = mid - 1; }
    else lo = mid + 1;
  }
  return ans;
}

function findLastAtOrBefore(access, ts) {
  let lo = 0;
  let hi = access.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const current = access.timestamp(mid);
    if (Number.isFinite(current) && current <= ts) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function isSessionTimestamp(timestamp) {
  try {
    const et = pfEasternTime(timestamp);
    const tradingDay = pfTradingDayFromEastern(et);
    const dow = new Date(`${tradingDay}T00:00:00Z`).getUTCDay();
    return dow !== 0 && dow !== 6 && pfTradingAllowedFromEastern(et);
  } catch {
    return false;
  }
}

function countSessionBarsBetween(fromExclusive, toExclusive, spanMs) {
  if (!(spanMs > 0) || !(toExclusive > fromExclusive + spanMs)) return 0;
  let count = 0;
  for (let t = fromExclusive + spanMs; t < toExclusive; t += spanMs) {
    if (isSessionTimestamp(t)) count++;
  }
  return count;
}

function auditCrossSymbolCoverage({
  access, testStartIndex, testEndIndex, requestedStartTs, requestedEndTs, spanMs, expectedBars = null,
}) {
  const actualStartTs = access.timestamp(testStartIndex);
  const actualEndTs = access.timestamp(testEndIndex);
  const actualBars = testEndIndex - testStartIndex + 1;
  let missingHeadBars = 0;
  for (let t = requestedStartTs; t < actualStartTs; t += spanMs) {
    if (isSessionTimestamp(t)) missingHeadBars++;
  }
  let missingTailBars = 0;
  for (let t = actualEndTs + spanMs; t <= requestedEndTs; t += spanMs) {
    if (isSessionTimestamp(t)) missingTailBars++;
  }
  let internalGapBars = 0;
  const gaps = [];
  // 只审计测试区间内部相邻 K 线之间的缺口；testStartIndex-1 属于预热段，不能算进独立测试段。
  for (let i = testStartIndex + 1; i <= testEndIndex; i++) {
    const prev = access.timestamp(i - 1);
    const next = access.timestamp(i);
    const gap = next - prev;
    if (!(gap > spanMs * 1.5)) continue;
    const missing = countSessionBarsBetween(prev, next, spanMs);
    if (missing > 0) {
      internalGapBars += missing;
      gaps.push({ fromTs: prev, toTs: next, missingBars: missing });
    }
  }
  const explicitExpected = expectedBars != null && Number.isFinite(Number(expectedBars)) && Number(expectedBars) > 0
    ? Math.floor(Number(expectedBars)) : null;
  const expected = explicitExpected ?? (actualBars + missingHeadBars + missingTailBars + internalGapBars);
  const missingBars = Math.max(0, expected - actualBars);
  const complete = missingBars === 0 && missingHeadBars === 0 && missingTailBars === 0 && internalGapBars === 0;
  return {
    expectedBars: expected,
    actualBars,
    missingBars,
    missingHeadBars,
    missingTailBars,
    internalGapBars,
    complete,
    requestedStartTs,
    requestedEndTs,
    actualStartTs,
    actualEndTs,
    gaps: gaps.slice(0, 20),
  };
}

/** UTC 时间映射：找到目标品种中落在主实验测试区间内的实际 K 线范围，并审计覆盖完整性。 */
export function alignCrossSymbolRange({
  bars, testStartTs, testEndTs, requiredWarmupBars = 0, periodMin = 15, expectedBars = null,
}) {
  const access = createBarAccess(bars);
  const requestedStartTs = Number(testStartTs);
  const requestedEndTs = Number(testEndTs);
  if (!(access.length > 0) || !Number.isFinite(requestedStartTs) || !Number.isFinite(requestedEndTs) || requestedEndTs < requestedStartTs) {
    return {
      ok: false, reason: tr('factorCross.err.invalidRange'), testStartIndex: -1, testEndIndex: -1,
      requestedStartTs, requestedEndTs, actualStartTs: null, actualEndTs: null,
      prefixBars: 0, enoughWarmup: false, alignment: 'utc',
    };
  }
  const testStartIndex = findFirstAtOrAfter(access, requestedStartTs);
  const testEndIndex = findLastAtOrBefore(access, requestedEndTs);
  if (testStartIndex >= access.length || testEndIndex < testStartIndex) {
    return {
      ok: false, reason: tr('factorCross.err.noBarsInRange'), testStartIndex, testEndIndex,
      requestedStartTs, requestedEndTs, actualStartTs: null, actualEndTs: null,
      prefixBars: testStartIndex, enoughWarmup: false, alignment: 'utc',
    };
  }
  const periodMs = Math.max(MIN, (Number(periodMin) || 15) * MIN);
  const actualStartTs = access.timestamp(testStartIndex);
  const actualEndTs = access.timestamp(testEndIndex);
  const prefixBars = testStartIndex;
  const enoughWarmup = prefixBars >= Math.max(0, Math.floor(Number(requiredWarmupBars) || 0));
  const coverage = auditCrossSymbolCoverage({
    access, testStartIndex, testEndIndex, requestedStartTs, requestedEndTs,
    spanMs: periodMs, expectedBars,
  });
  const warnings = [];
  if (!enoughWarmup) warnings.push(tr('factorCross.warn.warmupShort', { required: requiredWarmupBars, actual: prefixBars }));
  if (!coverage.complete) {
    warnings.push(tr('factorCross.warn.coverageIncomplete', { expected: coverage.expectedBars, actual: coverage.actualBars, missing: coverage.missingBars, head: coverage.missingHeadBars, tail: coverage.missingTailBars, internal: coverage.internalGapBars }));
  }
  if (actualStartTs > requestedStartTs + periodMs * 2) {
    warnings.push(tr('factorCross.warn.lateStart'));
  }
  if (actualEndTs < requestedEndTs - periodMs * 2) {
    warnings.push(tr('factorCross.warn.earlyEnd'));
  }
  let maxGap = 0;
  let gapWarning = false;
  for (let i = testStartIndex + 1; i <= testEndIndex; i++) {
    const gap = access.timestamp(i) - access.timestamp(i - 1);
    if (Number.isFinite(gap) && gap > maxGap) maxGap = gap;
    if (gap > 3 * 24 * 60 * MIN) gapWarning = true;
  }
  if (gapWarning) warnings.push(tr('factorCross.warn.gap'));
  return {
    ok: true,
    reason: null,
    requestedStartTs,
    requestedEndTs,
    actualStartTs,
    actualEndTs,
    testStartIndex,
    testEndIndex,
    prefixBars,
    enoughWarmup,
    alignment: 'utc',
    warnings,
    maxGapMs: maxGap,
    coverage,
    calendar: {
      mode: 'utc',
      note: tr('factorCross.note'),
    },
  };
}

function emptyMetrics() {
  return {
    trades: 0, net: null, netPct: null, avgTrade: null, maxDD: null, maxDDPct: null,
    sharpe: null, profitFactor: null, winRate: null, fees: null,
  };
}

function metricsFromAnalysis(analysis) {
  const full = analysis?.metrics?.full || {};
  return {
    trades: Number(full.trades) || 0,
    net: Number.isFinite(Number(full.net)) ? +Number(full.net).toFixed(2) : null,
    netPct: Number.isFinite(Number(full.netPct)) ? +Number(full.netPct).toFixed(2) : null,
    avgTrade: Number.isFinite(Number(full.avgTrade)) ? +Number(full.avgTrade).toFixed(2) : null,
    maxDD: Number.isFinite(Number(full.maxDD)) ? +Number(full.maxDD).toFixed(2) : null,
    maxDDPct: Number.isFinite(Number(full.maxDDPct)) ? +Number(full.maxDDPct).toFixed(4) : null,
    sharpe: Number.isFinite(Number(full.sharpe)) ? +Number(full.sharpe).toFixed(2) : null,
    profitFactor: Number.isFinite(Number(full.profitFactor)) ? +Number(full.profitFactor).toFixed(2) : null,
    winRate: Number.isFinite(Number(full.winRate)) ? +Number(full.winRate).toFixed(3) : null,
    fees: Number.isFinite(Number(full.fees)) ? +Number(full.fees).toFixed(2) : null,
    openPosition: full.openPositionAtEnd || null,
  };
}

export function summarizeCrossSymbolStability(results = []) {
  const list = Array.isArray(results) ? results : [];
  const evaluated = list.filter(item => item.status === 'ok' && item.metrics);
  const positive = evaluated.filter(item => (Number(item.metrics.net) || 0) > 0);
  const passed = evaluated.filter(item => item.passed === true);
  const netPcts = evaluated.map(item => Number(item.metrics.netPct)).filter(Number.isFinite);
  const meanNetPct = netPcts.length ? +(netPcts.reduce((a, b) => a + b, 0) / netPcts.length).toFixed(2) : null;
  const worstNetPct = netPcts.length ? +Math.min(...netPcts).toFixed(2) : null;
  const bestNetPct = netPcts.length ? +Math.max(...netPcts).toFixed(2) : null;
  const positiveRatio = evaluated.length ? +(positive.length / evaluated.length).toFixed(4) : null;
  const passRatio = evaluated.length ? +(passed.length / evaluated.length).toFixed(4) : null;
  let consistency = null;
  if (netPcts.length > 1) {
    const span = Math.max(...netPcts) - Math.min(...netPcts);
    consistency = +Math.max(0, 1 - span / 100).toFixed(4);
  } else if (netPcts.length === 1) consistency = 1;
  const stabilityScore = evaluated.length
    ? Math.round(100 * ((positiveRatio || 0) * 0.45 + (passRatio || 0) * 0.35 + (consistency || 0) * 0.20))
    : null;
  return {
    requested: list.length,
    evaluated: evaluated.length,
    partialSymbols: list.filter(item => item.status === 'partial').length,
    passed: passed.length,
    positiveSymbols: positive.length,
    positiveRatio,
    passRatio,
    meanNetPct,
    worstNetPct,
    bestNetPct,
    consistency,
    stabilityScore,
    stabilityLabel: stabilityScore == null ? tr('factorCross.stability.na')
      : (stabilityScore >= 75 ? tr('factorCross.stability.stable') : (stabilityScore >= 50 ? tr('factorCross.stability.neutral') : tr('factorCross.stability.unstable'))),
  };
}

function resolvedTestRange({ testRange, primaryBars, primaryOptions, options }) {
  if (testRange && Number.isFinite(Number(testRange.startTs)) && Number.isFinite(Number(testRange.endTs))) {
    return { startTs: Number(testRange.startTs), endTs: Number(testRange.endTs) };
  }
  if (!primaryBars) return null;
  const access = createBarAccess(primaryBars);
  const splits = options?.splits || computeAnalysisSplits({ length: access.length, options: primaryOptions || {} });
  const visible = splits ? resolveVisibleRange({ splits, frozen: true, barCount: access.length }) : null;
  const test = visible?.test;
  if (!test) return null;
  return { startTs: access.timestamp(test.start), endTs: access.timestamp(test.end) };
}

/**
 * 运行跨品种验证。未冻结时直接 blocked，且不会调用 loadBars 读取任何目标品种行情。
 * loadBars 可注入以便单测复用合成数据。
 */
export async function runCrossSymbolValidation({
  candidate,
  config = {},
  profiles = [],
  primaryProfileId = null,
  primarySymbol = null,
  frozen = false,
  testRange = null,
  primaryBars = null,
  primaryOptions = null,
  primarySnapshot = null,
  loadBars = null,
  barsByProfileId = null,
  barsBySymbol = null,
  targets = CROSS_SYMBOLS,
  minTrades = null,
  minNet = 0,
  params = null,
  expectedBars = null,
  options = {},
  isCancelled = null,
  onProgress = null,
} = {}) {
  const checkCancelled = () => {
    if (typeof isCancelled === 'function' && isCancelled()) {
      const error = new Error(tr('factorCross.cancelled'));
      error.name = 'Cancelled';
      throw error;
    }
  };
  const frozenParams = params || candidate?.params || defaultParamsFromConfig(config);
  const configForEnvelope = { ...config, symbol: primarySymbol || config.symbol || candidate?.symbol || null };
  const envelopeBase = {
    type: 'crossSymbol', config: configForEnvelope, candidate,
    params: frozenParams, dataSnapshot: primarySnapshot, frozen: !!frozen,
    usedRanges: frozen ? ['test'] : [],
    summary: null, status: 'blocked', warnings: [], seed: null, extra: {},
  };
  if (!frozen) {
    const blocked = buildAnalysisEnvelope({
      ...envelopeBase,
      status: 'blocked',
      summary: { symbols: [], missing: [], stability: summarizeCrossSymbolStability([]), testRange: null },
      warnings: [tr('factorCross.warn.freezeFirst')],
    });
    return blocked;
  }
  if (!candidate?.tokens?.length) {
    return buildAnalysisEnvelope({ ...envelopeBase, status: 'error', warnings: [tr('factorCross.warn.missingTokens')] });
  }
  const range = resolvedTestRange({ testRange, primaryBars, primaryOptions, options });
  if (!range) {
    return buildAnalysisEnvelope({
      ...envelopeBase, status: 'insufficient_data', warnings: [tr('factorCross.warn.missingTestRange')],
      summary: { symbols: [], missing: [], stability: summarizeCrossSymbolStability([]), testRange: null },
    });
  }
  const resolved = resolveCrossSymbols(profiles, primarySymbol || config.symbol, {
    targets, primaryProfileId, testRange: range,
  });
  const warnings = [];
  if (resolved.missing.length) warnings.push(tr('factorCross.warn.missingSymbols', { list: resolved.missing.join(' / ') }));
  if (!resolved.symbols.length) {
    return buildAnalysisEnvelope({
      ...envelopeBase, status: 'insufficient_data',
      warnings: [...warnings, tr('factorCross.warn.noProfiles')],
      summary: { symbols: [], missing: resolved.missing, stability: summarizeCrossSymbolStability([]), testRange: range },
    });
  }
  const check = validateTokens(candidate.tokens, { features: config.features?.length ? config.features : candidate.features });
  if (!check.ok) {
    return buildAnalysisEnvelope({ ...envelopeBase, status: 'error', warnings: [check.error] });
  }
  const periodMin = Math.max(1, Number(config.periodMin) || 15);
  const spanMs = periodMin * MIN;
  const micro = !!config.micro;
  const lookback = Math.max(5, Number(frozenParams.lookback) || Number(config.lookback) || 60);
  const threshold = Number.isFinite(Number(frozenParams.threshold)) ? Number(frozenParams.threshold) : (Number(config.threshold) || 0.5);
  const warmupBars = check.warmup + lookback;
  const requestedWarmupBars = warmupBars + 4;
  const explicitExpected = expectedBars ?? testRange?.expectedBars ?? testRange?.bars ?? options?.expectedBars;
  let expectedTestBars = explicitExpected != null && Number.isFinite(Number(explicitExpected)) && Number(explicitExpected) > 0
    ? Math.floor(Number(explicitExpected)) : null;
  if (expectedTestBars == null && primaryBars) {
    const primaryAccess = createBarAccess(primaryBars);
    let count = 0;
    for (let i = 0; i < primaryAccess.length; i++) {
      const ts = primaryAccess.timestamp(i);
      if (Number.isFinite(ts) && ts >= range.startTs && ts <= range.endTs) count++;
    }
    if (count > 0) expectedTestBars = count;
  }
  // 主实验 testRange.endTs 是最后一根测试 K 线的开盘时间戳；取数必须覆盖到该 K 线收盘边界。
  const fetchEndTs = Number.isFinite(Number(testRange?.endCloseTs))
    ? Number(testRange.endCloseTs)
    : range.endTs + spanMs - MIN;
  range.endCloseTs = fetchEndTs;
  const minimumTrades = minTrades != null && Number.isFinite(Number(minTrades))
    ? Math.max(1, Math.floor(Number(minTrades)))
    : Math.max(1, Math.floor(Number(frozenParams.minTrades ?? config.minTrades) || 10));
  const minimumNet = minNet != null && Number.isFinite(Number(minNet)) ? Number(minNet) : 0;
  const results = [];
  const statusRank = status => ({ ok: 4, partial: 3, insufficient_data: 2, error: 1, skipped: 0 }[status] ?? 0);

  const baseFor = (target, profile) => ({
    symbol: target.symbol,
    canonicalSymbol: target.symbol,
    profileId: profile.id,
    isPrimary: !!target.isPrimary,
    contract: null,
    status: 'insufficient_data',
    passed: false,
    reason: null,
    warnings: [],
    requestedRange: { ...range },
    actualRange: null,
    alignment: 'utc',
    metrics: emptyMetrics(),
    dataSnapshot: null,
  });

  async function evaluateProfile(target, profile, contract, contractLabel) {
    const rangeInfo = profileTimeRange(profile);
    const base = baseFor(target, profile);
    base.contract = {
      symbol: contractLabel, pointValue: contract.pointValue, fee: contract.fee,
      tickSize: contract.tickSize, slippage: Number(config.slippage) || 0,
      micro, feeSource: 'target-contract-default',
    };
    if (rangeInfo.first != null && rangeInfo.last != null &&
        (range.endTs < rangeInfo.first || range.startTs > rangeInfo.last)) {
      return {
        result: { ...base, status: 'skipped', reason: tr('factorCross.err.profileNoCoverage') },
        retryable: true,
      };
    }
    let bars = null;
    let snapshot = null;
    let truncated = false;
    let fetchMetadata = null;
    let aligned = null;
    let access = null;
    let loadError = null;
    const profileFirst = Number.isFinite(Number(profile.first)) ? Number(profile.first) : -Infinity;
    let fetchStartTs = Math.max(profileFirst, range.startTs - requestedWarmupBars * spanMs);
    const seed = barsByProfileId?.[profile.id] || barsBySymbol?.[target.symbol] || null;
    // 预热取数按“需要的 K 线根数”迭代向前扩展，避免固定时长跨过休市/周末后只取到少量 K 线。
    for (let attempt = 0; attempt < 5; attempt++) {
      bars = null;
      snapshot = null;
      truncated = false;
      fetchMetadata = null;
      aligned = null;
      access = null;
      try {
        if (seed && typeof seed === 'object' && (Array.isArray(seed) || seed.columns)) {
          bars = seed;
          truncated = false;
        } else if (typeof loadBars === 'function') {
          const loaded = await loadBars({
            profile, target, config, requestedStartTs: fetchStartTs, requestedEndTs: fetchEndTs,
            testRange: range, spanMs, periodMin, warmupBars: requestedWarmupBars,
          });
          bars = loaded?.bars || (Array.isArray(loaded) ? loaded : null);
          snapshot = loaded?.snapshot || null;
          truncated = !!loaded?.truncated || !!loaded?.fetched?.truncated;
          fetchMetadata = loaded?.fetched || null;
        } else {
          const [{ fetchStrategyRange, periodTimeframe }, { BarSource }] = await Promise.all([
            import('./backtest.js'), import('./source.js'),
          ]);
          const sourceProfile = profile.__btSource ? profile : { ...profile, __btSource: new BarSource(profile) };
          const fetched = await fetchStrategyRange(sourceProfile, {
            startTs: fetchStartTs,
            endTs: fetchEndTs,
            spanMs,
            timeframe: periodTimeframe(periodMin),
            maxBars: 750_000,
          });
          bars = fetched.bars;
          truncated = !!fetched.truncated;
          fetchMetadata = fetched;
        }
      } catch (error) {
        if (error?.name === 'Cancelled') throw error;
        loadError = error;
        break;
      }
      checkCancelled();
      if (!bars || !bars.length || truncated) break;
      access = createBarAccess(bars);
      aligned = alignCrossSymbolRange({
        bars, testStartTs: range.startTs, testEndTs: range.endTs,
        requiredWarmupBars: warmupBars, periodMin, expectedBars: expectedTestBars,
      });
      if (!aligned.ok || aligned.prefixBars >= warmupBars) break;
      if (seed) break;
      if (!(fetchStartTs > profileFirst)) break;
      const expandStep = Math.max(requestedWarmupBars * spanMs * 4, 2 * 24 * 60 * MIN);
      const nextStart = Math.max(profileFirst, fetchStartTs - expandStep);
      if (!(nextStart < fetchStartTs)) break;
      fetchStartTs = nextStart;
    }
    if (loadError) {
      return {
        result: { ...base, status: 'error', reason: tr('factorCross.err.loadFailed', { error: String(loadError?.message || loadError).slice(0, 300) }) },
        retryable: true,
      };
    }
    if (!bars || !bars.length) {
      return {
        result: { ...base, status: 'skipped', reason: tr('factorCross.err.noWarmupTestData') },
        retryable: true,
      };
    }
    if (truncated) {
      return {
        result: { ...base, status: 'insufficient_data', reason: tr('factorCross.err.truncated') },
        retryable: true,
      };
    }
    if (!access) access = createBarAccess(bars);
    if (!aligned) {
      aligned = alignCrossSymbolRange({
        bars, testStartTs: range.startTs, testEndTs: range.endTs,
        requiredWarmupBars: warmupBars, periodMin, expectedBars: expectedTestBars,
      });
    }
    base.alignmentInfo = aligned;
    base.warnings = [...aligned.warnings || []];
    if (!aligned.ok) {
      return {
        result: { ...base, status: 'insufficient_data', reason: aligned.reason },
        retryable: true,
      };
    }
    if (!aligned.enoughWarmup) {
      return {
        result: { ...base, status: 'insufficient_data', reason: tr('factorCross.err.warmupShort', { required: warmupBars, actual: aligned.prefixBars }) },
        retryable: true,
      };
    }
    let values;
    try {
      const featureMatrix = computeFeatureMatrix(bars, config.features?.length ? config.features : candidate.features);
      const tokenCheck = validateTokens(candidate.tokens, { features: featureMatrix.names, maxLen: config.maxLen });
      if (!tokenCheck.ok) throw new Error(tokenCheck.error);
      values = executeTokens(tokenCheck.tokens, featureMatrix.series, featureMatrix.length);
    } catch (error) {
      return {
        result: { ...base, status: 'error', reason: tr('factorCross.err.executeFailed', { error: String(error?.message || error).slice(0, 300) }) },
        retryable: false,
      };
    }
    const analysis = analyzeFactor(bars, values, {
      symbol: target.symbol,
      micro,
      capital: Number.isFinite(Number(config.capital)) ? Number(config.capital) : 100000,
      periodMin,
      fee: contract.fee,
      slippage: Number(config.slippage) || 0,
      pointValue: contract.pointValue,
      tickSize: contract.tickSize,
      lookback,
      threshold,
      warmup: check.warmup,
      minTrades: minimumTrades,
      includeDetails: true,
      flat: true,
      loopStart: aligned.testStartIndex,
      loopEnd: aligned.testEndIndex,
      closeAtEnd: true,
      evaluateTest: true,
    });
    if (!analysis?.ok) {
      return {
        result: { ...base, status: 'error', reason: analysis?.error || tr('factorCross.err.backtestFailed') },
        retryable: false,
      };
    }
    const metrics = metricsFromAnalysis(analysis);
    const coverage = aligned.coverage || null;
    const coverageComplete = coverage?.complete !== false;
    const passed = coverageComplete && metrics.trades >= minimumTrades && (Number(metrics.net) || 0) > minimumNet;
    const coverageReason = coverageComplete ? null
      : tr('factorCross.coverageIncomplete', { expected: coverage.expectedBars, actual: coverage.actualBars, missing: coverage.missingBars, head: coverage.missingHeadBars, tail: coverage.missingTailBars, internal: coverage.internalGapBars });
    const actualRange = {
      startTs: aligned.actualStartTs,
      endTs: aligned.actualEndTs,
      bars: aligned.testEndIndex - aligned.testStartIndex + 1,
      warmupBars: aligned.prefixBars,
      requestedStartTs: range.startTs,
      requestedEndTs: range.endTs,
      requestedEndCloseTs: fetchEndTs,
      coverage,
    };
    const targetSnapshot = snapshot || (fetchMetadata ? buildDataSnapshot({
      profile,
      config: { periodMin, startTs: fetchStartTs, endTs: fetchEndTs },
      fetched: fetchMetadata,
      barCount: access.length,
    }) : {
      profileId: profile.id,
      symbol: profile.symbol,
      periodMin,
      requestedStartTs: fetchStartTs,
      requestedEndTs: fetchEndTs,
      actualStartTs: fetchMetadata?.from ?? access.timestamp(0),
      actualEndTs: fetchMetadata?.to ?? access.timestamp(access.length - 1),
      bars: access.length,
      truncated,
      fingerprint: fingerprintBars(bars),
      profileSignature: profileSignature(profile),
      profileFirst: profile.first ?? null,
      profileLast: profile.last ?? null,
    });
    const result = {
      ...base,
      status: coverageComplete ? 'ok' : 'partial',
      passed,
      reason: coverageReason || (passed ? null : tr('factorCross.err.threshold', { trades: metrics.trades, minTrades: minimumTrades, net: metrics.net, minNet: minimumNet })),
      actualRange,
      coverage,
      metrics,
      dataSnapshot: targetSnapshot,
      fingerprint: targetSnapshot.fingerprint || fingerprintBars(bars),
    };
    return { result, retryable: !coverageComplete };
  }

  for (let targetIndex = 0; targetIndex < resolved.symbols.length; targetIndex++) {
    const target = resolved.symbols[targetIndex];
    checkCancelled();
    try {
      onProgress?.({ phase: 'crossSymbol', symbol: target.symbol, current: targetIndex + 1, total: resolved.symbols.length });
    } catch {}
    const targetProfiles = Array.isArray(target.profiles) && target.profiles.length ? target.profiles : [target.profile];
    const firstProfile = targetProfiles[0];
    const base = baseFor(target, firstProfile);
    if (!['ES', 'NQ', 'GC'].includes(target.symbol)) {
      results.push({ ...base, status: 'skipped', reason: tr('factorCross.err.symbolOutOfScope', { symbol: target.symbol }) });
      continue;
    }
    let contract;
    try {
      contract = pfContractFor(target.symbol, micro);
    } catch (error) {
      results.push({ ...base, status: 'skipped', reason: String(error?.message || error) });
      continue;
    }
    const contractLabel = pfContractLabel(target.symbol, micro);
    let selected = null;
    let selectedProfile = null;
    const attempted = [];
    for (const profile of targetProfiles) {
      checkCancelled();
      const evaluation = await evaluateProfile(target, profile, contract, contractLabel);
      attempted.push({
        profileId: profile.id,
        status: evaluation.result.status,
        retryable: evaluation.retryable,
      });
      if (!selected || statusRank(evaluation.result.status) > statusRank(selected.result.status)) {
        selected = evaluation;
        selectedProfile = profile;
      }
      if (evaluation.result.status === 'ok' || !evaluation.retryable) break;
    }
    let result = selected.result;
    if (selectedProfile && selectedProfile.id !== firstProfile.id) {
      result = {
        ...result,
        warnings: [
          ...(result.warnings || []),
          tr('factorCross.warn.fallbackProfile', { first: firstProfile.id, selected: selectedProfile.id }),
        ],
        fallbackFromProfileId: firstProfile.id,
        attemptedProfiles: attempted,
      };
    }
    results.push(result);
  }

  const stability = summarizeCrossSymbolStability(results);
  const okCount = results.filter(item => item.status === 'ok').length;
  const partialCount = results.filter(item => item.status === 'partial').length;
  const skippedCount = results.filter(item => item.status !== 'ok').length;
  const evaluatedWarnings = results.flatMap(item => (item.warnings || []).map(text => `${item.symbol}: ${text}`));
  const allWarnings = [...warnings, ...evaluatedWarnings];
  let status = 'ok';
  if (okCount === 0 && partialCount === 0) status = 'insufficient_data';
  else if (okCount === 0 || skippedCount > 0 || partialCount > 0 || resolved.missing.length > 0 || results.some(item => item.status === 'error')) status = 'partial';
  const summary = {
    targets: resolved.symbols.map(item => item.symbol),
    missing: resolved.missing,
    testRange: range,
    symbols: results,
    stability,
    alignment: 'utc',
    contractMode: 'target-contract-default-fee',
    minTrades: minimumTrades,
    minNet: minimumNet,
    warmupBars,
    crossSymbolDoesNotAffectSearch: true,
    multipleTesting: {
      method: 'descriptive-cross-symbol',
      note: tr('factorCross.noteSummary'),
    },
  };
  return buildAnalysisEnvelope({
    ...envelopeBase,
    status,
    summary,
    warnings: allWarnings,
    dataSnapshot: primarySnapshot || results.find(item => item.dataSnapshot)?.dataSnapshot || null,
    extra: {
      targetsMeta: resolved.symbols.map(item => {
        const actual = results.find(resultItem => resultItem.symbol === item.symbol);
        const candidates = Array.isArray(item.profiles) && item.profiles.length ? item.profiles : [item.profile];
        const actualProfile = candidates.find(profileItem => profileItem.id === actual?.profileId) || item.profile;
        return {
          symbol: item.symbol, profileId: actualProfile.id, requestedProfileId: item.profile.id,
          isPrimary: !!item.isPrimary, profileSignature: profileSignature(actualProfile),
        };
      }),
    },
  });
}
