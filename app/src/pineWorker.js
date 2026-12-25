import { t as tr } from './i18n.js';
// Pine 执行 Worker：PineTS 在主线程外跑，重脚本不再卡住界面
// 协议：{ id, src, bars, inputs, symbol } → { id, ok, names, overlay, series, title, plots, strategy }
import { runInThread, pineDataSymbol, unpackPineBars } from './pineCore.js';
import { fetchStrategyRange, analyze, barsInExecutionRange, BT_MAX_BARS } from './backtest.js';
import { BarSource } from './source.js';
import { fetchLongMinuteRange } from './longBacktest.js';
import { createTickReader } from './tickStore.js';

export function localMarketData(profileId, profilesSnapshot) {
  const profiles = Array.isArray(profilesSnapshot) ? profilesSnapshot : [];
  const sources = new Map();
  const used = new Map();
  const remember = p => {
    if (!p) return;
    used.set(p.id, { id: p.id, symbol: p.symbol, first: p.first ?? null, last: p.last ?? null,
      priceScale: p.priceScale ?? null, zeroVolume: p.zeroVolume ?? null,
      chunks: p.chunks || [], live: p.live || null });
  };
  const load = async ({ symbol, spanMs, timeframe, limit, startTs, endTs }) => {
    const dataSymbol = pineDataSymbol(symbol);
    const profile = profiles.find(p => p.id === profileId && p.symbol === dataSymbol) ||
      profiles.find(p => p.symbol === dataSymbol);
    if (!profile) throw new Error(tr('pineWorker.err.noProfile', { symbol: dataSymbol }));
    remember(profile);
    if (!sources.has(profile.id)) sources.set(profile.id, new BarSource(profile));
    if (Number.isFinite(limit) && limit > BT_MAX_BARS) throw new Error(tr('pineWorker.err.limit'));
    if (spanMs === 60_000 && !limit && (endTs - (startTs ?? profile.first)) / spanMs > BT_MAX_BARS) {
      return (await fetchLongMinuteRange({ ...profile, __btSource: sources.get(profile.id) }, {
        startTs: startTs ?? profile.first, endTs: endTs - spanMs
      })).bars;
    }
    const result = await fetchStrategyRange({ ...profile, __btSource: sources.get(profile.id) }, {
      startTs: startTs ?? profile.first,
      endTs: endTs - 60_000,
      spanMs,
      timeframe,
      maxBars: limit || BT_MAX_BARS
    });
    if (result.truncated && !limit) throw new Error(tr('pineWorker.err.truncated', { symbol: dataSymbol }));
    return result.bars;
  };
  load.profilesUsed = () => {
    const primary = profiles.find(p => p.id === profileId);
    if (primary) remember(primary);
    return [...used.values()];
  };
  return load;
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') self.onmessage = async (e) => {
  const { id, src, bars, packed, longRange, inputs, symbol, spanMs, timeframe, mode, profileId, pf, magnifier, tick,
    profileSnapshot, profilesSnapshot, tickSnapshot, capital } = e.data || {};
  const t0 = performance.now();
  const backtest = mode === 'backtest';
  try {
    const loadMarketData = backtest && profileId ? localMarketData(profileId, profilesSnapshot) : undefined;
    let fetched = null;
    if (backtest && longRange) {
      const profile = profileSnapshot || (Array.isArray(profilesSnapshot)
        ? profilesSnapshot.find(p => p.id === profileId) : null);
      if (!profile) throw new Error(tr('pineWorker.err.noRawProfile'));
      fetched = await fetchLongMinuteRange(profile, { ...longRange,
        onProgress: p => self.postMessage({ id, phase: 'fetch', ...p }) });
      if (!fetched.total) throw new Error(tr('pineWorker.err.noData'));
    }
    if (backtest) { try { self.postMessage({ id, phase: 'start', bars: fetched?.total }); } catch {} }
    const contentFingerprint = fetched?.bars?.fingerprint ? fetched.bars.fingerprint() : null;
    const computeStarted = performance.now();
    const engine = backtest ? await import('../vendor/pinets.backtest.bundle.js') : await import('../vendor/pinets.min.browser.es.js');
    const ticks = backtest && tick ? await createTickReader(pineDataSymbol(symbol), tickSnapshot ?? []) : null;
    if (ticks && !ticks.archives.length) throw new Error(tr('pineWorker.err.noTicks'));
    const out = await runInThread(engine.PineTS, src, fetched?.bars || (packed ? unpackPineBars(packed) : bars), inputs, symbol, spanMs, {
      loadMarketData, timeframe, loadTicks: ticks?.read,
      Indicator: backtest ? engine.Indicator : undefined, backtest, pf, magnifier, capital, strategyOnly: backtest
    });
    if (backtest) {
      // 回测只回 strategy（series/plots 用不上）—— 但 alert() 要给（体积小、面板要显示）
      const { journalReconcileStrategy } = await import('./report.js');
      const journal = journalReconcileStrategy(out.strategy, symbol);
      const sum = fetched ? analyze({ bars: barsInExecutionRange(fetched.bars, out.exam?.execution), strategy: out.strategy, spanMs, src,
        symbol: pineDataSymbol(symbol), includePerBar: false }) : null;
      self.postMessage({
        id, ok: true,
        strategy: out.strategy || null,
        exam: out.exam || null,
        journal,
        sum,
        range: fetched && {
          from: fetched.from, to: fetched.to, total: fetched.total, ms: fetched.ms, truncated: false,
          fingerprint: contentFingerprint,
        },
        dataFingerprint: contentFingerprint,
        minuteVerification: out.minuteVerification || null,
        longRange: !!longRange,
        marketData: await loadMarketData?.profilesUsed() || [],
        tickData: ticks?.archives || null,
        alerts: out.alerts || [],
        pineVersion: out.pineVersion ?? null,
        engineRevision: engine.TRADERTRAIN_BACKTEST_REVISION ?? null,
        ms: Math.round(performance.now() - computeStarted)
      });
      return;
    }
    const payload = {
      id, ok: true,
      names: out.names, overlay: out.overlay, series: out.series, title: out.title,
      plots: out.plots,
      strategy: out.strategy || null,
      pineVersion: out.pineVersion ?? null,
      alerts: out.alerts || [],
      ms: Math.round(performance.now() - t0)
    };
    try { self.postMessage(payload); }
    catch {
      // 绘图对象里混进了不可克隆的东西：降级成纯 JSON
      try { self.postMessage(JSON.parse(JSON.stringify(payload))); }
      catch (err) { self.postMessage({ id, ok: false, error: tr('pineWorker.err.postFailed', { error: err?.message || err }) }); }
    }
  } catch (err) {
    const msg = String(err && err.message || err);
    const m = msg.match(/line[^\d]*(\d+)/i) || msg.match(/at\s+(\d+):(\d+)/);
    self.postMessage({ id, ok: false, longRange: !!longRange, error: msg.slice(0, 400), line: m ? Number(m[1]) : null });
  }
};
