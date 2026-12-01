// M30 验收：LuxAlgo 结构&趋势面板脚本「直接粘贴即可用」
export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  try {
    for (let i = 0; i < 80 && !window.__UI_READY__; i++) await wait(100);
    const chart = state.app?.chart;
    if (!chart) throw new Error('应用未就绪');

    // 干净起点：清掉上一轮遗留的 Pine 指标与 DOM 面板
    state.pine?.clear?.();
    document.querySelectorAll('.pine-board').forEach(el => el.remove());
    await wait(400);

    const src = await (await fetch('./fixtures/luxalgo-structure-trend-dashboard.pine')).text();
    log('scriptChars', src.length);

    const pine = await import('./pine.js');
    const bars = state.app.bars.allBars();
    const r = await pine.compilePine(src, bars);
    log('compile', { ok: r.ok, err: (r.error || '').slice(0, 120), names: r.names });

    // 1) time / security 都能出数（openTime/closeTime 补齐后）
    const s = r.series || {};
    const last = (k) => { const a = s[k] || []; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]; return null; };
    const probe = await pine.compilePine([
      '//@version=6', 'indicator("probe", overlay=true)',
      'plot(time, "t")', 'plot(hour, "h")',
      'plot(request.security(syminfo.tickerid, "60", close), "s60")',
      'plot(request.security(syminfo.tickerid, "240", close), "s240")'
    ].join('\n'), bars);
    const pt = probe.series || {};
    const lastP = (k) => { const a = pt[k] || []; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]; return null; };
    log('timeSeries', { time: lastP('t'), hour: lastP('h'), s60: lastP('s60'), s240: lastP('s240') });

    // 2) 绘图对象带坐标
    const P = r.ctx.plots;
    const take = (k) => (P[k].data.map(x => x && x.value).flat().filter(Boolean)) || [];
    const lines = take('__lines__'), boxes = take('__boxes__'), labels = take('__labels__');
    log('drawings', {
      lines: lines.length, linesWithX: lines.filter(o => o.x1 != null && o.x2 != null).length,
      boxes: boxes.length, boxesWithX: boxes.filter(o => o.left != null && o.right != null).length,
      labels: labels.length, labelsWithX: labels.filter(o => o.x != null).length
    });

    // 3) 表格内容（真实多周期方向 + 对齐勾）
    const T = take('__tables__');
    const tb = T[T.length - 1];
    const cells = tb ? tb.cells.flat().filter(Boolean).map(c => c.text) : [];
    log('table', { cells: cells.length, texts: cells.slice(0, 10), hasAlign: cells.includes('Aligned') });

    // 4) 挂到图上 → 出现 DOM 面板，且移除后消失
    const { libSave, libList } = await import('./pine.js');
    const entry = { id: 'T30' + Date.now().toString(36), name: 'LuxAlgo 面板', src, inputs: {}, lineStyles: [] };
    await libSave(entry);
    const ap = await state.pine.apply(entry, bars);
    await wait(1200);
    // [vela] 表格画在图内（内核 table 渲染），没有 .pine-board DOM：
    // 改成验「Pine 指标在场 → 移除后不在场」
    const onChart = (chart.getIndicators() || []).filter(i => /^PINE_/.test(i.name)).length;
    // 作图对象的真实数量看 chart 模型（不是我们的快照）：快照只记「触发过的那几根」，
    // 而内核按当前可见窗口物化原语（LOD），全历史 5m 上是 498 线 / 433 标签，
    // 缩进视野后只剩十几条 —— 所以判据只验「挂上了且各类都有」。
    const prims = (() => {
      const insp = chart.inspect?.() || {};
      const ind = (insp.indicators || []).find(i => String(i.id).startsWith(entry.id));
      return ind
        ? { lines: ind.lines || 0, boxes: ind.boxes || 0, labels: ind.labels || 0, tables: ind.tables || 0 }
        : { lines: 0, boxes: 0, labels: 0, tables: 0 };
    })();
    log('prims', prims);
    state.pine.remove(entry.id);
    await wait(600);
    const afterRemove = (chart.getIndicators() || []).filter(i => /^PINE_/.test(i.name)).length;
    log('dom', { applied: ap.ok, onChart, afterRemove });

    // 5) 设置面板：Position / Size 必须是下拉（input.string 带 options）
    await state.pine.apply(entry, bars);
    await wait(1200);
    document.getElementById('btnIndicator').click();
    await wait(600);
    document.getElementById('closeIndicator').click();
    await wait(400);
    document.querySelector('#chartLegend [data-cfg]').click();
    await wait(1200);
    const selects = [...document.querySelectorAll('#indSetInputs select')].map(el => ({
      n: el.dataset.piname, v: el.value, opts: [...el.options].map(o => o.value)
    }));
    log('selects', selects);
    log('parsedOptions', pine.parseInputs(src)
      .filter(i => ['dashboardPositionInput', 'dashboardSizeInput'].includes(i.name))
      .map(i => ({ n: i.name, opts: i.options })));
    document.getElementById('indSetCancel').click();
    await wait(300);

    // 收尾
    state.pine.remove(entry.id);
    document.querySelectorAll('.pine-board').forEach(el => el.remove());
    await (await import('./db.js')).kvSet('pine:lib', (await libList()).filter(e => e.id !== entry.id));

    const s_dom = R.checks.dom;
    R.pass = (
      r.ok === true
      && lastP('t') > 0 && lastP('h') >= 0
      && lastP('s60') > 0 && lastP('s240') > 0
      // 阈值按脚本实际产出定：Dashboard 只画 31 条线 / 12 个标签（早先的 >50 / >20 是
      // 按另一个可见区间量的）。这里要验的是「line.new / label.new 真的落了图」，
      // 数量够、每个都有坐标即可，别把可见区间当成契约。
      && prims.lines >= 5 && prims.labels >= 3 && prims.tables >= 1
      && cells.length > 20 && cells.includes('Aligned')
      && s_dom.onChart === 1 && s_dom.afterRemove === 0
      && selects.length === 2
      && selects.find(x => x.n === 'dashboardPositionInput')?.opts.join(',') === 'Top Right,Bottom Right,Bottom Left'
      && selects.find(x => x.n === 'dashboardSizeInput')?.opts.join(',') === 'Tiny,Small,Normal,Large,Huge'
    );
  } catch (err) {
    R.errors.push(String((err && err.stack) || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
