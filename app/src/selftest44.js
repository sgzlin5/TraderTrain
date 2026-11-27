// M44 验收：Smart Money Concepts（SMC_MST）结构可见
// [vela] 结构图形由 native 实例自己 emit（boxes/lines/labels，见 app/src/smcNative.js），
//        不再走自绘渲染层。判据用 chart.inspect() 里该 nativeType 的原语数：
//        上图 → 框/线/标签都 > 0；摘掉 → 归零。
export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 8000) => {
    const t0 = performance.now();
    while (performance.now() - t0 < ms) { if (fn()) return true; await wait(120); }
    return !!fn();
  };

  try {
    for (let i = 0; i < 80 && !(window.__APP__ && window.__APP__.app); i++) await wait(150);
    if (window.__APP_READY__) await window.__APP_READY__;
    if (state.profile?.id !== 'XAUUSD-1m' && window.__TT_LOAD_PROFILE__) {
      const t = (state.profiles || []).find(p => p.id === 'XAUUSD-1m');
      if (t) { await window.__TT_LOAD_PROFILE__(t); if (window.__APP_READY__) await window.__APP_READY__; await wait(500); }
    }
    // 回放窗口里根数太少算不出结构，先回到实时边缘
    if (state.replayMode) { try { await window.__TT_JUMP_LATEST__?.({ silent: true }); } catch {} await wait(400); }
    const app = state.app;
    if (!app) throw new Error('应用未就绪（先导入数据）');
    const chart = app.chart;

    /** TT_SMC_MST 上挂着的原语（inspect 里的字段是数字，不是数组） */
    const prims = () => {
      const out = { boxes: 0, lines: 0, labels: 0 };
      try {
        for (const ind of chart.inspect?.()?.indicators || []) {
          if (ind.nativeType !== 'TT_SMC_MST') continue;
          out.boxes += Number(ind.boxes || 0);
          out.lines += Number(ind.lines || 0);
          out.labels += Number(ind.labels || 0);
        }
      } catch {}
      return out;
    };
    const total = (p) => p.boxes + p.lines + p.labels;

    // 清干净
    try { chart.removeIndicator({ name: 'SMC_MST' }); } catch {}
    await until(() => total(prims()) === 0, 9000);
    const clean = { overlays: state.app.overlayList().length, prims: prims() };

    // 1) SMC_MST：结构要有框（订单块）+ 线（BOS/CHoCH 水平线）+ 标签
    chart.createIndicator('SMC_MST', true);
    const okPrims = await until(() => { const p = prims(); return p.boxes > 0 && p.lines > 0 && p.labels > 0; }, 12000);
    log('mst', { ...prims(), overlays: state.app.overlayList().length, ok: okPrims });
    log('clean', clean);

    // 3) 摘掉后应清场
    try { chart.removeIndicator({ name: 'SMC_MST' }); } catch {}
    const cleared = await until(() => total(prims()) === 0, 9000);
    log('cleared', { ok: cleared, prims: prims() });

    const s = R.checks;
    R.pass = s.clean.overlays === 0 && total(s.clean.prims) === 0
      && s.mst.ok === true && s.mst.boxes > 0 && s.mst.lines > 0 && s.mst.labels > 0
      && s.cleared.ok === true;
  } catch (err) {
    R.errors.push(String(err && err.message || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
