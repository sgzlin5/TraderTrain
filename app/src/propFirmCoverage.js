import { t as tr } from './i18n.js';
// Inventory long intervals without bars; these include weekends and holidays.
// This does not attempt to infer whether the exchange was open.
export async function scanPfCoverage(source, startTs, endTs, { thresholdMs = 7200000, sampleLimit = 5 } = {}) {
  if (!source?.chunks || !Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs <= startTs || thresholdMs <= 0) {
    throw new RangeError(tr('pfCoverage.err.invalidRange'));
  }
  let previous = startTs, count = 0, bars = 0, examined = 0;
  const largest = [];
  function gap(from, to) {
    const durationMs = to - from;
    if (durationMs <= thresholdMs) return;
    count++;
    largest.push({ from, to, durationMs });
    largest.sort((a, b) => b.durationMs - a.durationMs);
    if (largest.length > sampleLimit) largest.pop();
  }
  for (const chunk of source.chunks) {
    if (chunk.last != null && chunk.last < startTs) continue;
    if (chunk.first != null && chunk.first >= endTs) continue;
    const dec = await source.decoder(chunk.year);
    for (let i = dec.lowerBound(startTs); i < dec.total; i++) {
      const ts = dec.tsAt(i);
      if (ts >= endTs) break;
      if (ts < previous) throw new Error(tr('pfCoverage.err.badOrder'));
      gap(previous, ts);
      previous = ts; bars++;
      if (++examined % 100000 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  gap(previous, endTs);
  return { thresholdMs, count, bars, largest };
}
