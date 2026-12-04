import test from 'node:test';
import assert from 'node:assert/strict';
import { SMC_INDS } from '../app/src/smc.js';
import { FLOW_INDS } from '../app/src/flow.js';

const smc = name => SMC_INDS.find(x => x.name === name);
const flow = name => FLOW_INDS.find(x => x.name === name);
const bars = Array.from({ length: 10000 }, (_, i) => {
  const p = 100 + i * 0.08 + Math.sin(i * 0.03) * 3;
  return { timestamp: i * 60000, open: p, close: p + 0.12, low: p - 0.3, high: p + 0.4, volume: 10 };
});
function referenceZones(list) {
  const zones = [];
  for (let i = 2; i < list.length; i++) {
    const a = list[i - 2], c = list[i];
    if (c.low > a.high) zones.push({ dir: 1, top: c.low, bottom: a.high, from: i - 2, to: i });
    else if (c.high < a.low) zones.push({ dir: -1, top: a.low, bottom: c.high, from: i - 2, to: i });
  }
  for (const z of zones) for (let i = z.to + 1; i < list.length; i++) {
    const b = list[i];
    const touched = z.dir === 1 ? b.low <= z.bottom : b.high >= z.top;
    if (!touched) continue;
    if (!z.touched) z.touched = i;
    const eaten = z.dir === 1 ? b.close < z.bottom : b.close > z.top;
    if (eaten && !z.filled) { z.filled = i; z.inverse = true; z.flip = i; }
    if (z.inverse) {
      const back = z.dir === 1 ? b.close > z.top : b.close < z.bottom;
      if (back) { z.closed = i; break; }
    }
  }
  return zones;
}
test('bounded SMC FVG and ICT retain full-history reference outputs', () => {
  const full = referenceZones(bars);
  const fvg = smc('SMC_FVG').calc(bars, { calcParams: [20] }).__smc.zones;
  const ict = smc('SMC_ICT').calc(bars, { calcParams: [1] }).__smc.fvgs;
  assert.deepEqual(fvg, full.filter(z => z.to >= bars.length - 600).slice(-20));
  assert.deepEqual(ict, full.filter(z => z.to >= bars.length - 300 && !z.closed).slice(-4));
});
test('SMC FVG scan effort stays bounded as history grows', () => {
  let reads = 0;
  const rising = bars.map((b, i) => ({ ...b, open: i * 4, close: i * 4 + 1, high: i * 4 + 2, low: i * 4 - 1 }));
  const observed = rising.map(b => ({ ...b, get low() { reads++; return b.low; }, get high() { reads++; return b.high; } }));
  smc('SMC_FVG').calc(observed, { calcParams: [8] });
  assert.ok(reads < 100000, `unbounded FVG history scan: ${reads} price reads`);
});
test('FLOW VP preserves reference on conventional range and caps extreme candle buckets', () => {
  const ordinary = Array.from({ length: 80 }, (_, i) => ({ timestamp: i, open: 50 + i, close: 51 + i, low: 49 + i, high: 52 + i, volume: 3 }));
  const a = flow('FLOW_VP').calc(ordinary, { calcParams: [80] }).__smc.prof;
  const extreme = ordinary.map((b, i) => i === 0 ? { ...b, high: 1000000 } : b);
  const b = flow('FLOW_VP').calc(extreme, { calcParams: [80] }).__smc.prof;
  assert.ok(a.rows.length > 10);
  assert.ok(b.rows.length < 200, `oversized profile: ${b.rows.length} buckets`);
  assert.ok(b.rows.some(r => r.price > 100000));
});
