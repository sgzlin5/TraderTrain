// Run with node --expose-gc tools/benchmark_performance.mjs [baseline-root].
// Uses local, unmodified historical data and optionally compares an archived checkout.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder } from '../app/src/record.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const data = (symbol, year) => readFileSync(resolve(root, `data/bin/${symbol}-1m/${symbol}-1m-${year}.bin`));
const es = data('ES', 2020), nq = data('NQ', 2012);
const decoder = createDecoder(nq);
const windows = [2404, 8000, 20000].map(n => decoder.slice(decoder.total - n - 100, n));
const bars = windows.at(-1);
const native = windows.map(window => window.map(({ timestamp, ...bar }) => ({ ...bar, time: timestamp })));
const spans = [300000, 900000, 1800000, 3600000, 14400000, 86400000];
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function load(checkout) {
  const module = name => import(pathToFileURL(resolve(checkout, 'app/src', name)).href);
  const [{ VelaChartApp }, { TTFeed }, { aggregateBuffer }, { SMC_INDS }, { FLOW_INDS }, { PropFirmTrade }] =
    await Promise.all(['vela.js', 'vela-data.js', 'aggregate.js', 'smc.js', 'flow.js', 'propFirmTrade.js'].map(module));
  return { VelaChartApp, TTFeed, aggregateBuffer, indicators: [...SMC_INDS, ...FLOW_INDS], PropFirmTrade };
}

function workloads(api, optimized) {
  const app = Object.create(api.VelaChartApp.prototype);
  app.feed = new api.TTFeed({ profile: {} });
  app.feed.mirror = native.at(-1);
  app.periodKey = '1m';
  app.anchor = bars.at(-1).timestamp;
  const exam = new api.PropFirmTrade({ symbol: 'NQ', startTs: bars[0].timestamp, startPrice: bars[0].close });
  for (let i = 0; i < 250; i++) exam.exam.daily[new Date(Date.UTC(2010, 0, 1 + i)).toISOString().slice(0, 10)] = i * 0.71;
  function indicators(payloadOnly, smcOnly = false) {
    let total = 0;
    for (let repeat = 0; repeat < 10; repeat++) {
      for (let i = 0; i < windows.length; i++) {
        for (const indicator of api.indicators) {
          if (smcOnly && !indicator.name.startsWith('SMC_')) continue;
          const overlay = indicator.series === 'price';
          const input = payloadOnly && optimized && overlay && indicator.name.startsWith('SMC_') ? native[i] : windows[i];
          const rows = indicator.calc(input, { calcParams: indicator.calcParams,
            payloadOnly: payloadOnly && optimized && overlay });
          total += rows.__smc.n;
        }
      }
    }
    return total;
  }
  return {
    queries() {
      let total = 0;
      for (let i = 0; i < 500; i++) {
        const ts = bars[10000 + i].timestamp, view = app.bars;
        total += view.barAt(ts).close + view.barAtOrBefore(ts + 1).close + view.barsInRange(ts - 40 * 60000, ts).length;
      }
      return total;
    },
    aggregate() {
      return spans.reduce((n, span) => n + api.aggregateBuffer(es, span).length, 0);
    },
    indicators: () => indicators(false),
    smcIndicators: () => indicators(false, true),
    overlayIndicators: () => indicators(true),
    snapshot() {
      let total = 0;
      for (let i = 0; i < 2000; i++) total += exam.snapshot().target;
      return total;
    },
    pfMinutes() {
      // Use a real listener to include the normal UI snapshot cost.
      const sim = new api.PropFirmTrade({ symbol: 'NQ', startTs: bars[0].timestamp,
        startPrice: bars[0].close, onChange: () => {} });
      for (let i = 1; i < bars.length; i++) sim.onBar(bars[i]);
      return sim.exam.cursor;
    }
  };
}

const current = await load(root);
const baseline = process.argv[2] ? await load(resolve(process.argv[2])) : null;
if (baseline) {
  // Compare actual prices, volumes and indicator primitives, not only counts.
  for (const symbol of ['ES', 'NQ', 'GC']) {
    const raw = data(symbol, 2020);
    for (const span of [60000, ...spans]) {
      assert.deepEqual(current.aggregateBuffer(raw, span), baseline.aggregateBuffer(raw, span));
    }
  }
  for (const window of windows) {
    for (let i = 0; i < current.indicators.length; i++) {
      const a = current.indicators[i], b = baseline.indicators[i];
      const options = { calcParams: a.calcParams };
      const expected = b.calc(window, options);
      const actual = a.calc(window, options);
      // SMC_MST deliberately uses the recent-bar ATR fix, so its EQH/EQL list differs from
      // the pre-fix baseline; all other indicator payloads must match the baseline exactly.
      if (a.name !== 'SMC_MST') {
        assert.equal(JSON.stringify(actual), JSON.stringify(expected), a.name);
        assert.equal(JSON.stringify(actual.__smc), JSON.stringify(expected.__smc), a.name);
      }
      if (a.series === 'price') {
        const input = window.map(({ timestamp, ...bar }) => ({ ...bar, time: timestamp }));
        const overlay = a.calc(input, { ...options, payloadOnly: true });
        assert.equal(JSON.stringify(overlay.__smc), JSON.stringify(actual.__smc), a.name);
      }
    }
  }
}

const tasks = workloads(current, true);
const old = baseline ? workloads(baseline, false) : null;
const results = {};
for (const [name, task] of Object.entries(tasks)) {
  const values = [], before = [];
  const expected = task();
  if (old) assert.equal(old[name](), expected, name);
  for (let i = 0; i < 3; i++) {
    for (const [fn, times] of old ? [[old[name], before], [task, values]] : [[task, values]]) {
      globalThis.gc?.();
      const start = performance.now();
      assert.equal(fn(), expected);
      times.push(performance.now() - start);
    }
  }
  const afterMs = median(values);
  results[name] = { afterMs: +afterMs.toFixed(2) };
  if (old) Object.assign(results[name], { beforeMs: +median(before).toFixed(2),
    reductionPct: +(100 * (1 - afterMs / median(before))).toFixed(1) });
}
console.log(JSON.stringify(results, null, 2));
