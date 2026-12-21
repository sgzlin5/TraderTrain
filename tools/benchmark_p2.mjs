// node --expose-gc tools/benchmark_p2.mjs .cache/p2-baseline-fc36719
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDecoder } from '../app/src/record.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const baseline = resolve(process.argv[2] || '.cache/p2-baseline-fc36719');
const load = (checkout, name) => import(pathToFileURL(resolve(checkout, 'app/src', name)).href);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = n => +n.toFixed(2);
const minute = 60000;
const decode = (symbol, y) => createDecoder(readFileSync(resolve(root, `data/bin/${symbol}-1m/${symbol}-1m-${y}.bin`)));
const oldClock = await load(baseline, 'propFirm.js'), clock = await load(root, 'propFirm.js');
const oldSmc = await load(baseline, 'smc.js'), smc = await load(root, 'smc.js');
const decoder = decode('NQ', 2012);
const nq = decoder.slice(decoder.total - 22000, 20050);

const days = [1974, 1975, 2006, 2007, 2012, 2024, 2026, 2100];
let dstMinutes = 0;
for (const year of days) {
  for (let day = Date.UTC(year, 0, 1); day < Date.UTC(year + 1, 0, 1); day += 86400000) {
    const at = oldClock.pfEasternTime(day), end = oldClock.pfEasternTime(day + 1439 * minute);
    if (at.minutes - 1440 === end.minutes - 1439) continue;
    for (let i = 0; i < 1440; i++) {
      const ts = day + i * minute + 59999;
      assert.deepEqual(clock.pfEasternTime(ts), oldClock.pfEasternTime(ts));
      assert.equal(clock.pfTradingDay(ts), oldClock.pfTradingDay(ts));
      assert.equal(clock.pfTradingAllowed(ts), oldClock.pfTradingAllowed(ts));
      dstMinutes++;
    }
  }
}

function clockTask(api) {
  let checksum = 0;
  for (let rep = 0; rep < 5; rep++) for (const bar of nq.slice(0, 20000)) {
    const ts = bar.timestamp;
    const et = api.pfEasternTime(ts);
    checksum += et.minutes + api.pfTradingDayFromEastern(et).length + Number(api.pfTradingAllowedFromEastern(et));
  }
  return checksum;
}

function measure(before, after) {
  const expected = before();
  assert.equal(after(), expected);
  const a = [], b = [];
  for (let i = 0; i < 3; i++) {
    for (const [fn, values] of [[before, a], [after, b]]) {
      globalThis.gc?.();
      const start = performance.now();
      assert.equal(fn(), expected);
      values.push(performance.now() - start);
    }
  }
  return { beforeMs: round(median(a)), afterMs: round(median(b)) };
}

const windows = [];
for (const symbol of ['ES', 'NQ', 'GC']) {
  const dec = decode(symbol, 2020);
  for (const n of [2404, 8000, 20000]) windows.push(dec.slice(dec.total - n - 100, n));
}
for (const bars of windows) for (let j = 0; j < smc.SMC_INDS.length; j++) {
  const current = smc.SMC_INDS[j], previous = oldSmc.SMC_INDS[j];
  for (const p0 of new Set([current.calcParams[0], 2, 8, 20])) {
    const opts = { calcParams: [p0], payloadOnly: true };
    assert.deepEqual(current.calc(bars, opts).__smc, previous.calc(bars, opts).__smc, current.name);
  }
}

function ictTask(api) {
  const indicator = api.SMC_INDS.find(t => t.name === 'SMC_ICT');
  let count = 0;
  for (let i = 0; i < 30; i++) for (const bars of windows) {
    const result = indicator.calc(bars, { calcParams: [1], payloadOnly: true }).__smc;
    count += result.fvgs.length + result.zones.length;
  }
  return count;
}

async function nativeDefinitions(checkout) {
  const definitions = new Map();
  globalThis.window = { VelaSDK: { registerNativeIndicator: def => definitions.set(def.type, def) } };
  const { registerSmcVelaIndicators } = await load(checkout, 'vela-ind.js');
  registerSmcVelaIndicators();
  return definitions;
}
const beforeDefs = await nativeDefinitions(baseline), afterDefs = await nativeDefinitions(root);
const types = ['TT_SMC_MST', 'TT_SMC_HTF', 'TT_SMC_ICT', 'TT_SMC_FVG'];
const native = nq.map(({ timestamp, ...bar }) => ({ ...bar, time: timestamp }));
function setup(defs, size) {
  const market = native.slice(0, size).map(b => ({ ...b }));
  const scope = {};
  const entries = types.map(type => {
    const def = defs.get(type);
    const entry = { instance: def.create(), result: null };
    entry.instance.start({ data: scope, bars: () => market, emit: value => { entry.result = value; } }, def.defaultInputs());
    return entry;
  });
  const tick = i => {
    if (i % 3 === 2) market.push({ ...native[market.length] });
    else { market.at(-1).high += 0.25; market.at(-1).low -= 0.25; market.at(-1).volume += 1; }
    entries.forEach(e => e.instance.onBars());
  };
  return { entries, tick };
}
function verify(left, right) {
  for (const [i, type] of types.entries()) assert.deepEqual(left.entries[i].result, right.entries[i].result, type);
}

const nativeResults = [];
for (const size of [2404, 8000, 20000]) {
  const before = setup(beforeDefs, size), after = setup(afterDefs, size);
  verify(before, after);
  const oldTimes = [], newTimes = [];
  for (let i = 0; i < 30; i++) {
    for (const [view, times] of [[before, oldTimes], [after, newTimes]]) {
      const start = performance.now(); view.tick(i); times.push(performance.now() - start);
    }
    verify(before, after);
  }
  nativeResults.push({ size, beforeP50: round(median(oldTimes)), afterP50: round(median(newTimes)) });
  for (const entry of [...before.entries, ...after.entries]) entry.instance.stop();
}

console.log(JSON.stringify({ dstMinutes, time100k: measure(() => clockTask(oldClock), () => clockTask(clock)),
  ict270: measure(() => ictTask(oldSmc), () => ictTask(smc)), native: nativeResults }, null, 2));
