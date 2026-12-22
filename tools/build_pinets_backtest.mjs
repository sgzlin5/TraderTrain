// Rebuild the strategy-only PineTS browser bundle with host broker hooks.
// PineTS 0.13.1 ships its upstream TypeScript sources in the browser source map.
// Keep the upstream indicator bundle untouched. Each patch checks its anchor
// so an upstream upgrade cannot silently drop the custom broker behavior.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, posix } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const packageRoot = resolve(root, 'node_modules/pinets');
const map = JSON.parse(readFileSync(resolve(packageRoot, 'dist/pinets.min.browser.es.js.map'), 'utf8'));
const sources = new Map(map.sources.flatMap((name, index) =>
  name.startsWith('../src/') ? [[name.slice(7), map.sourcesContent[index]]] : []));
sources.set('Indicator/index.ts', 'export * from "./Indicator.class";');
sources.set('TraderTrainHistory.ts', readFileSync(resolve(root, 'app/src/pineHistoryBuffer.js'), 'utf8'));

function patch(file, from, to) {
  const value = sources.get(file);
  if (!value || value.split(from).length !== 2) throw new Error(`PineTS patch anchor changed: ${file}: ${from}`);
  sources.set(file, value.replace(from, to));
}

const runtime = 'PineTS.class.ts';
const broker = 'namespaces/strategy/utils.ts';
const revision = createHash('sha256');
for (const file of ['tools/build_pinets_backtest.mjs', 'app/src/pineCore.js', 'app/src/pineBacktestBroker.js',
  'app/src/pineHistoryBuffer.js', 'app/src/longBacktest.js', 'app/src/backtest.js', 'app/src/propFirm.js', 'app/src/pfRules.js']) {
  revision.update(readFileSync(resolve(root, file)));
}
sources.set(runtime, sources.get(runtime) + `\nexport const TRADERTRAIN_BACKTEST_REVISION = "${revision.digest('hex').slice(0, 16)}";\n`);
patch('Context.class.ts', 'import { Series } from \'./Series\';', "import { Series } from './Series';\nimport { rollingHistory, captureHistory } from './TraderTrainHistory';");
patch('Context.class.ts', '    private typedSeries(data: any[], value: any, offset: number = 0): Series {',
  `    public traderTrainHistoryLimit = 0;
    public traderTrainCapture?: any;
    public traderTrainCaptureName?: string;
    public traderTrainBeginCapture(name: string) {
        this.traderTrainCaptureName = name;
        this.traderTrainCapture = captureHistory();
    }
    public traderTrainHistory(data: any[]): any[] { return rollingHistory(data, this.traderTrainHistoryLimit); }
    private typedSeries(data: any[], value: any, offset: number = 0): Series {
        data = this.traderTrainHistory(data);`);
patch('Context.class.ts', 'if (!this.params[name]) this.params[name] = [];',
  'if (!this.params[name]) this.params[name] = this.traderTrainHistory([]);');
for (const file of ['namespaces/math/methods/param.ts', 'namespaces/request/methods/param.ts', 'namespaces/ta/methods/param.ts']) {
  patch(file, 'if (!context.params[name]) context.params[name] = [];',
    'if (!context.params[name]) context.params[name] = context.traderTrainHistory ? context.traderTrainHistory([]) : [];');
}
sources.set(runtime, sources.get(runtime) + '\nexport { Indicator };\n');
patch(runtime, '    public data: any = [];', `    public data: any = [];
    private traderTrainBroker: any;
    public setTraderTrainBroker(broker: any) { this.traderTrainBroker = broker; }
    private traderTrainRequestTarget?: string;
    private traderTrainRequestName?: string;
    private traderTrainRequestAncestors: string[] = [];
    public setTraderTrainRequestContext(parent: any, expressionName: string) {
        const key = String(expressionName ?? '').trim();
        if (!key) throw new Error('Pine request context is missing its expression identity');
        const ancestors = parent.traderTrainRequestAncestors ?? [];
        if (ancestors.includes(key) || ancestors.length >= 12) throw new Error('Pine request context recursion limit');
        this.traderTrainRequestTarget = key;
        this.traderTrainRequestName = expressionName;
        this.traderTrainRequestAncestors = [...ancestors, key];
    }`);
patch(runtime, '        context.importResolver = this._importResolver;', `        context.importResolver = this._importResolver;
        (context as any).traderTrainBroker = isSecondary ? undefined : this.traderTrainBroker;
        (context as any).traderTrainRequestTarget = this.traderTrainRequestTarget;
        (context as any).traderTrainRequestAncestors = this.traderTrainRequestAncestors;
        (context as any).traderTrainRequestTargetDone = undefined;`);

// A full minute archive uses compact, immutable numeric pages. Replace the
// eager ten-column materialisation with column views for these datasets.
patch(runtime, '        const _open = marketData.map((d) => d.open);', `        if ((marketData as any).traderTrainPacked) {
            const packed: any = marketData;
            this.open = packed.column('open');
            this.close = packed.column('close');
            this.high = packed.column('high');
            this.low = packed.column('low');
            this.volume = packed.column('volume');
            this.hl2 = packed.column('hl2');
            this.hlc3 = packed.column('hlc3');
            this.ohlc4 = packed.column('ohlc4');
            this.hlcc4 = packed.column('hlcc4');
            this.openTime = packed.column('openTime');
            this.closeTime = packed.column('closeTime');
        } else {
        const _open = marketData.map((d) => d.open);`);
patch(runtime, '        this.closeTime = _closeTime;\n\n        if (source', '        this.closeTime = _closeTime;\n        }\n\n        if (source');
patch(runtime, '        context.length = this.data.length;\n\n        return context;', `        context.length = this.data.length;
        if ((this.data as any).traderTrainPacked) {
            context.traderTrainHistoryLimit = (this.data as any).historyLimit;
            for (const item of Object.values(context.data)) {
                if (item instanceof Series) item.data = context.traderTrainHistory(item.data);
            }
            if (isSecondary && this.traderTrainRequestName) context.traderTrainBeginCapture(this.traderTrainRequestName);
        }
        return context;`);
patch(runtime, '            //collect results\n            if (typeof result', '            //collect results\n            if (!context.traderTrainHistoryLimit) {\n            if (typeof result');
patch(runtime, '            // Sync drawing object plots after all mutations for this bar.', '            }\n\n            // Sync drawing object plots after all mutations for this bar.');
patch(runtime, '            shiftVariables(context);\n            if (context.lctx)', `            if (context.traderTrainHistoryLimit) {
                if (context.traderTrainCapture) {
                    const captured = context.params[context.traderTrainCaptureName];
                    context.traderTrainCapture.push(captured?.[captured.length - 1] ?? NaN);
                }
                for (const plot of Object.values(context.plots ?? {}) as any[]) {
                    if (Array.isArray(plot.data)) plot.data = context.traderTrainHistory(plot.data);
                }
            }
            shiftVariables(context);
            if (context.lctx)`);

// Only the call currently being evaluated in a secondary context substitutes
// its own expression. Legitimate nested or upstream dependent requests must
// still fetch their own markets/timeframes.
patch('namespaces/request/utils/runSecondary.ts',
  '    const slice = context._ltfTruncatedBodies?.[sliceKey];',
  `    // Nested user-function calls carry a composite path id; a static pN slice
    // only covers its own call path, so fall back to the full script.
    const slice = exprNameStr.includes('|') ? undefined : context._ltfTruncatedBodies?.[sliceKey];`);

patch('namespaces/request/utils/runSecondary.ts',
  '    return pineTS.runPretranspiled(slice ?? context.transpiledFn, context.inputs);',
  `    if (context._ltfTruncatedBodies && slice) slice._ltfSlices = context._ltfTruncatedBodies;
    pineTS.setTraderTrainRequestContext(context, exprNameStr);
    const result = await pineTS.runPretranspiled(slice ?? context.transpiledFn, context.inputs);
    if (result.traderTrainCapture) {
        result.params[exprNameStr] = result.traderTrainCapture.values;
        result.data.openTime.data = result.marketData.column('openTime');
        result.data.closeTime.data = result.marketData.column('closeTime');
    }
    return result;`);

// Function slices truncate the function body at the request call. Keep the
// statements after the call (notably the transpiled return) so callers receive
// the requested value instead of undefined.
patch('transpiler/slicing/buildLtfSlices.ts',
  '    const slicedFn = sliceAlongPath(fnNode, fnSlicePath, 0);',
  `    const slicedFn = sliceAlongPath(fnNode, fnSlicePath, 0);
    if (slicedFn?.body?.type === 'BlockStatement' && fnNode?.body?.type === 'BlockStatement') {
        const slicedBody = slicedFn.body.body || [];
        const originalBody = fnNode.body.body || [];
        if (slicedBody.length < originalBody.length) {
            slicedFn.body.body = slicedBody.concat(originalBody.slice(slicedBody.length));
        }
    }`);

// gaps_on must expose the first resolved HTF value just like the cached path;
// only subsequent calls with the same HTF bar index are na.
patch('namespaces/request/methods/security.ts',
  `        // Handle gaps for HTF (Higher Timeframe) - First call
        if (!isLTF && _gaps) {
            // First call: Store index and return NaN (no previous state to compare)
            context.cache[gapCacheKey] = secContextIdx;
            return NaN;
        }`,
  `        // Handle gaps for HTF (Higher Timeframe) - First call
        if (!isLTF && _gaps) {
            context.cache[gapCacheKey] = secContextIdx;
            return Array.isArray(value) ? [value] : value;
        }`);

// Requests over multi-year datasets need logarithmic timestamp alignment.
// The provider guarantees ordered, non-overlapping candle intervals.
const htfLookup = 'namespaces/request/utils/findSecContextIdx.ts';
const ltfLookup = 'namespaces/request/utils/findLTFContextIdx.ts';
const htfOriginal = sources.get(htfLookup);
sources.set(htfLookup, htfOriginal.slice(0, htfOriginal.indexOf('    for (let i = 0;')) + `
    let lo = 0, hi = openTime.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openTime[mid] <= myOpenTime) lo = mid + 1; else hi = mid;
    }
    const i = lo - 1;
    if (i < 0) return -1;
    // At the exact close boundary (or after a data gap) the last HTF bar has
    // completed. gaps_off carries it; gaps_on is handled by the caller's index
    // change tracking. Only a bar still inside an unfinished HTF interval needs
    // the previous completed bar for lookahead_off.
    if (myOpenTime >= closeTime[i]) return i;
    return lookahead || isRealtime || myCloseTime >= closeTime[i] ? i : i - 1;
}
`);
const ltfOriginal = sources.get(ltfLookup);
sources.set(ltfLookup, ltfOriginal.slice(0, ltfOriginal.indexOf('    // Find the latest intrabar')) + `
    let lo = 0, hi = closeTime.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (closeTime[mid] <= myCloseTime) lo = mid + 1; else hi = mid;
    }
    const latest = lo - 1;
    if (latest < 0 || openTime[latest] < myOpenTime) return -1;
    if (!lookahead) return latest;
    lo = 0; hi = latest;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openTime[mid] < myOpenTime) lo = mid + 1; else hi = mid;
    }
    return lo;
}
`);
patch('namespaces/request/methods/security_lower_tf.ts',
  '        for (let i = 0; i < secOpenTimes.length; i++) {',
  `        let lo = 0, hi = secOpenTimes.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (secOpenTimes[mid] < myOpenTime) lo = mid + 1; else hi = mid;
        }
        for (let i = lo; i < secOpenTimes.length; i++) {`);
for (const file of ['namespaces/request/methods/security.ts', 'namespaces/request/methods/security_lower_tf.ts']) {
  patch(file, '        if (context.isSecondaryContext) {', `        const requestIdentity = String(_expression_name ?? '');
        const requestTargetDone = context.traderTrainRequestTargetDone === context.idx;
        if (context.isSecondaryContext && (requestTargetDone || !context.traderTrainRequestTarget ||
            context.traderTrainRequestTarget === requestIdentity || context.traderTrainRequestAncestors?.includes(requestIdentity))) {
            if (context.isSecondaryContext && context.traderTrainRequestTarget === requestIdentity) context.traderTrainRequestTargetDone = context.idx;`);
}
patch(runtime, 'applyPendingCloseMarginCall, snapshotStrategyState', 'applyPendingCloseMarginCall, traderTrainClose, computeEquityAtPrice, snapshotStrategyState');
patch(runtime, '                    if (context.strategy.config?.calc_on_order_fills) await this._processBarWithOrderFills(context, transpiledFn, rawBar);'.trimStart(),
  `const host = (context as any).traderTrainBroker;
                if (host?.enabled(context.strategy.config)) {
                    const candles = await host.candles(this.data[i], context.strategy.config);
                    await this._processTraderTrainBar(context, transpiledFn, rawBar, candles);
                } else if (context.strategy.config?.calc_on_order_fills) await this._processBarWithOrderFills(context, transpiledFn, rawBar);`);

// Reuse the original broker segment loop (including fill recalculation,
// variable rollback and excursion tracking) with a real sequence of 1m bars.
const methodStart = sources.get(runtime).indexOf('    private async _processBarWithOrderFills(');
const methodEnd = sources.get(runtime).indexOf('    /**', methodStart);
if (methodStart < 0 || methodEnd < methodStart) throw new Error('PineTS segment loop changed');
const original = sources.get(runtime).slice(methodStart, methodEnd);
let custom = original.replace('_processBarWithOrderFills(context: Context, transpiledFn: Function, rawBar: OHLC | null)',
  '_processTraderTrainBar(context: Context, transpiledFn: Function, rawBar: OHLC | null, candles: any[])');
function change(from, to) {
  if (custom.split(from).length !== 2) throw new Error(`PineTS segment anchor changed: ${from}`);
  custom = custom.replace(from, to);
}
change('        const path = barPath(real.open, real.high, real.low, real.close);', `        const host = (context as any).traderTrainBroker;
        const chartTime = d.openTime.data[last];
        const pointCount = candles.reduce((n, c) => n + (c.traderTrainTick ? 1 : 4), 0);
        function* points() {
          for (const candle of candles) {
            const snap = (p: number) => context._fillsOnTickGrid ? snapToTick(p, context.pine.syminfo.mintick) : p;
            if (candle.traderTrainTick) {
                const price = snap(candle.open);
                yield { from: price, to: price, time: candle.openTime, first: true, high: price, low: price };
                continue;
            }
            const c = { open: snap(candle.open), high: snap(candle.high), low: snap(candle.low), close: snap(candle.close) };
            const path = host.candlePath(context, c) ?? barPath(c.open, c.high, c.low, c.close);
            for (let index = 0; index < path.length; index++) {
                const to = path[index];
                yield { from: index ? path[index - 1] : to, to, time: candle.openTime, first: index === 0, high: c.high, low: c.low };
            }
          }
        }
        const api = {
            equity: (price: number) => computeEquityAtPrice(context, price),
            close: (price: number, time: number, reason: string) => traderTrainClose(context, price, time, reason)
        };`);
change(`        for (let k = 0; k < path.length; k++) {
            const from = k === 0 ? path[0] : path[k - 1];
            const to = path[k];`, `        let k = -1;
        for (const point of points()) {
            k++;
            const from = point.from;
            d.openTime.data[last] = point.time;
            const to = host.beforePoint(context, point, api);`);
change('(context as any)._excSeg = k === 0 ? { offset: 0, scale: 0 } : { offset: k - 1, scale: 1 / 3 };',
  '(context as any)._excSeg = k === 0 ? { offset: 0, scale: 0 } : { offset: (k - 1) * 3 / (pointCount - 1), scale: 1 / (pointCount - 1) };');
change('            processBarOrders(context);', `            if (!(context.traderTrainBroker?.conservative && point.first)) processBarOrders(context);
            host.afterPoint(context, { ...point, to: d.close.data[last] }, api);
            d.openTime.data[last] = chartTime;`);
change('if (k === path.length - 1 || (strategy._fillCount ?? 0) === fills) continue;',
  'if (!strategy.config.calc_on_order_fills || k === pointCount - 1 || (strategy._fillCount ?? 0) === fills) continue;');
change('            await transpiledFn(context);',
  '            await transpiledFn(context);\n            host.validatePending(context, point.time, to);');
change('        setBar(real.open, real.high, real.low, real.close);', `        d.openTime.data[last] = chartTime;
        setBar(real.open, real.high, real.low, real.close);`);
patch(runtime, original, original + custom);

patch(runtime, `                processOrdersOnClose(context);
                if (rawBar) this._restoreRawBar(context, rawBar);
            }

            //collect results`, `                const host = (context as any).traderTrainBroker;
                const closeTime = host?.closeTime?.(context.data.closeTime.data[i]) ?? context.data.closeTime.data[i];
                host?.validatePending(context, closeTime, context.data.close.data[i]);
                (context as any).traderTrainCloseTime = closeTime;
                processOrdersOnClose(context);
                (context as any).traderTrainCloseTime = undefined;
                if (host) {
                    const price = context.data.close.data[i];
                    host.afterClose(context, closeTime, price, {
                        equity: (p: number) => computeEquityAtPrice(context, p),
                        close: (p: number, ts: number, reason: string) => traderTrainClose(context, p, ts, reason)
                    }, i === this.data.length - 1);
                }
                if (rawBar) this._restoreRawBar(context, rawBar);
            }

            //collect results`);

patch(broker, 'const given = { ...config, ...(context._propOverrides ?? {}) };',
  'const given = { ...config, ...(context._propOverrides ?? {}) , ...(context.traderTrainBroker?.strategyConfig() ?? {}) };');
patch(broker, 'if (!Array.isArray(candles) || candles.length === 0) return NaN;',
  'if ((!Array.isArray(candles) && !candles?.traderTrainPacked) || candles.length === 0) return NaN;');
patch(broker, 'const priceEnd = Array.isArray(candles) && candles.length > 0 ? candles[candles.length - 1]?.close : NaN;',
  'const priceEnd = (Array.isArray(candles) || candles?.traderTrainPacked) && candles.length > 0 ? candles[candles.length - 1]?.close : NaN;');
patch('namespaces/strategy/methods/any.ts',
  'context.strategy.config = { ...context.strategy.config, ...options, ...(context._propOverrides ?? {}) };',
  'context.strategy.config = { ...context.strategy.config, ...options, ...(context._propOverrides ?? {}), ...(context.traderTrainBroker?.strategyConfig() ?? {}) };');
sources.set(broker, sources.get(broker) + `
export function traderTrainClose(context: any, price: number, time: number, reason: string): void {
    const strategy = context.strategy;
    if (strategy.position_size !== 0) closePartialPosition(context, Math.abs(strategy.position_size), price, time, { exitId: reason, forced: true });
    for (const order of strategy.pending_orders) if (order.status === 'pending') order.status = 'cancelled';
    markToMarket(context, price);
    updateStrategyMetrics(context);
}
`);
patch(broker, `    if (strategy) (strategy as any)._fillCount = ((strategy as any)._fillCount ?? 0) + 1;
    const fillPnl`, `    if (strategy) (strategy as any)._fillCount = ((strategy as any)._fillCount ?? 0) + 1;
    const host = context.traderTrainBroker;
    if (host?.exam) host.afterFill(context, price, context.traderTrainCloseTime ?? Series.from(context.data.openTime).get(0), {
        equity: (p: number) => computeEquityAtPrice(context, p),
        close: (p: number, time: number, reason: string) => traderTrainClose(context, p, time, reason)
    });
    const fillPnl`);
patch(broker, `export function processOrdersOnClose(context: any): void {
    const strategy: StrategyState = context.strategy;
    if (!strategy || strategy.pending_orders.length === 0) return;
    const onClose = strategy.config.process_orders_on_close === true;
    const closePrice = Series.from(context.data.close).get(0);
    const currentTime = Series.from(context.data.openTime).get(0);`, `export function processOrdersOnClose(context: any): void {
    const strategy: StrategyState = context.strategy;
    if (!strategy || strategy.pending_orders.length === 0) return;
    const onClose = strategy.config.process_orders_on_close === true;
    const closePrice = Series.from(context.data.close).get(0);
    const currentTime = context.traderTrainCloseTime ?? Series.from(context.data.openTime).get(0);`);
patch(broker, '    // Execute the order using the pre-calculated qty\n    executeOrder(context, order, fillPrice, currentTime);',
  `    if (context.traderTrainBroker?.allowEntry(context, order, fillPrice, direction, context.traderTrainCloseTime ?? currentTime) === false) {
        order.status = 'cancelled';
        return;
    }
    // Execute the order using the pre-calculated qty
    context._ttDeferredProfitUntil = context.traderTrainBroker?.deferProfit(order, fillPrice, currentTime);
    executeOrder(context, order, fillPrice, currentTime);
    context._ttDeferredProfitUntil = undefined;`);
patch(broker, '    trade._entry_qty = Math.abs(trade.size);',
  '    if (context._ttDeferredProfitUntil) (trade as any)._ttDeferredProfitUntil = context._ttDeferredProfitUntil;\n    trade._entry_qty = Math.abs(trade.size);');
patch(broker, '            const { tp, sl } = exitBracket(order, entry, isLong ? 1 : -1, mintick);',
  `            let { tp, sl } = exitBracket(order, entry, isLong ? 1 : -1, mintick);
            if (currentTime < ((t as any)._ttDeferredProfitUntil ?? 0)) tp = undefined;`);
patch(broker, "if (kind === 'profit') tpEvents.push({ qty: tQty, price: openPastTp ? openPrice : (tp as number), kind: 'profit', tradeId: t.id });",
  "if (kind === 'profit') tpEvents.push({ qty: tQty, price: openPastTp && !context.traderTrainBroker?.conservative ? openPrice : (tp as number), kind: 'profit', tradeId: t.id });");
patch(broker, "if (tpHit && slHit) kind = openPastSl ? 'loss' : openPastTp ? 'profit' : favorableFirst ? 'profit' : 'loss';",
  "if (tpHit && slHit) kind = context.traderTrainBroker?.conservative ? 'loss' : openPastSl ? 'loss' : openPastTp ? 'profit' : favorableFirst ? 'profit' : 'loss';");

// Recheck the floor after entries and before later intrabar exits.
patch(broker, `    processStrategyOrders(context);
    // Margin checkpoints along the intra-bar path`, `    processStrategyOrders(context);
    if (context.traderTrainBroker?.exam) {
        const d = context.data;
        const index = d.close.data.length - 1;
        const from = d.open.data[index], to = d.close.data[index];
        context.traderTrainBroker.beforeSegmentExits(context, from, to, d.openTime.data[index], {
            equity: (price: number) => computeEquityAtPrice(context, price),
            close: (price: number, time: number, reason: string) => traderTrainClose(context, price, time, reason)
        });
    }
    // Margin checkpoints along the intra-bar path`);
patch(broker, '\n                    if (order._stopTriggered) activation = openPrice;',
  `\n                    if (order._stopTriggered) {
                        if (context.traderTrainBroker?.conservative && (order as any)._ttStopActivation === currentTime) break;
                        activation = openPrice;
                    }`);
patch(broker, '                        order._stopTriggered = true;\n                        activation =',
  `                        order._stopTriggered = true;
                        if (context.traderTrainBroker?.conservative) {
                            (order as any)._ttStopActivation = currentTime;
                            break;
                        }
                        activation =`);
patch(broker, 'onClose && (order.category ?? \'entry\') !== \'exit\' && marketableAtClose(order, closePrice)',
  'onClose && (order.category ?? \'entry\') !== \'exit\' && !(context.traderTrainBroker?.conservative && order.type === \'stop-limit\') && marketableAtClose(order, closePrice)');

const plugin = {
  name: 'pinets-source-map',
  setup(builder) {
    builder.onResolve({ filter: /^pinets-backtest$/ }, () => ({ path: runtime, namespace: 'pinets' }));
    builder.onResolve({ filter: /^(\.|@pinets\/)/, namespace: 'pinets' }, args => {
      const base = args.path.startsWith('@pinets/') ? args.path.slice(8) :
        posix.normalize(posix.join(posix.dirname(args.importer), args.path));
      const file = [base, base + '.ts', base + '/index.ts'].find(name => sources.has(name));
      if (!file) return { errors: [{ text: `Missing PineTS source ${base} (${args.importer})` }] };
      return { path: file, namespace: 'pinets' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'pinets' }, args => ({
      contents: sources.get(args.path), loader: 'ts', resolveDir: packageRoot
    }));
  }
};

await build({
  entryPoints: ['pinets-backtest'], plugins: [plugin], bundle: true,
  format: 'esm', platform: 'browser', target: 'es2022', minify: true,
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: true } },
  outfile: resolve(root, 'app/vendor/pinets.backtest.bundle.js'),
  banner: { js: '/*! PineTS 0.13.1, Copyright LuxAlgo, AGPL-3.0-only. TraderTrain broker extensions: tools/build_pinets_backtest.mjs. */' }
});
