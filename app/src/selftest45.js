// M45 验收：FVG / ICT 杀区 / 波段结构 —— SMC 结构是否真的交给图元
// [vela] SMC_* 现在由 native 实例自己 emit boxes/lines/labels（见 app/src/smcNative.js），
//        不再走 host 自绘层。可见性判据用 chart.inspect() 里按 nativeType 统计的原语数：
//        挂上图 → 有已确认结构时 boxes+lines+labels > 0；无信号时允许 0；全摘 → 归零。
//        （层着墨像素那条老判据只对 flow 像素层还有意义。）
//        SMC_DASH 已从 vela 版本删除（#28 守下线）。
import { SMC_INDS, bucket, HOUR } from './smc.js';

export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 9000) => {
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
    // 前面用例可能停在回放窗口里；SMC 只看最近几十根，但要有足够根数才算得出结构
    if (state.replayMode) { try { await window.__TT_JUMP_LATEST__?.({ silent: true }); } catch {} await wait(400); }
    const chart = state.app?.chart;
    if (!chart) throw new Error('应用未就绪（先导入数据）');

    const TYPES = { SMC_FVG: 'TT_SMC_FVG', SMC_MST: 'TT_SMC_MST', SMC_ICT: 'TT_SMC_ICT', SMC_HTF: 'TT_SMC_HTF' };
    const ALL = Object.keys(TYPES);
    const htfBars = (state.app.feed?.mirror || []).map(b => ({ ...b, timestamp: b.time }));
    const htfPayload = SMC_INDS.find(i => i.name === 'SMC_HTF').calc(htfBars, { calcParams: [1] }).__smc;
    const htfExpected = (htfPayload.swings?.length || 0) + (htfPayload.events?.length || 0);
    log('htfData', { bars: htfBars.length, hours: bucket(htfBars, HOUR).length, expectedSignals: htfExpected });

    /** 某 native type 实例上挂着的原语总数（inspect 里的字段是数字，不是数组） */
    const primsOf = (type) => {
      let n = 0;
      try {
        const insp = chart.inspect?.() || {};
        for (const ind of insp.indicators || []) {
          if (ind.nativeType !== type) continue;
          n += Number(ind.boxes || 0) + Number(ind.lines || 0) + Number(ind.labels || 0);
        }
      } catch {}
      return n;
    };
    const totalOf = (names) => names.reduce((s, n) => s + primsOf(TYPES[n]), 0);

    for (const n of ALL) { try { chart.removeIndicator({ name: n }); } catch {} }
    await until(() => totalOf(ALL) === 0, 9000);

    // 逐个挂 → 每个都要有原语
    const each = {};
    for (const n of ALL) {
      try { chart.createIndicator(n, true); } catch {}
      // 无已确认的 1H 摆动/突破时，零原语是正确输出；其他类型仍必须绘制。
      const needsPrims = n !== 'SMC_HTF' || htfExpected > 0;
      const ok = needsPrims
        ? await until(() => primsOf(TYPES[n]) > 0, 12000)
        : await until(() => (chart.getIndicators() || []).some(i => i.name === n), 3000) && primsOf(TYPES[n]) === 0;
      each[n] = { ok, prims: primsOf(TYPES[n]) };
      try { chart.removeIndicator({ name: n }); } catch {}
      await until(() => primsOf(TYPES[n]) === 0, 9000);
    }

    // 四个一起挂 → 原语累加（FVG 8 / MST 8+14+22 / ICT 4 / HTF 3+9+9 一带，取 ≥8 作下限）
    for (const n of ALL) { try { chart.createIndicator(n, true); } catch {} }
    const okAll = await until(() => totalOf(ALL) >= 8, 15000);
    const all = {
      ok: okAll,
      prims: totalOf(ALL),
      perType: Object.fromEntries(ALL.map(n => [n, primsOf(TYPES[n])]))
    };

    // 全摘 → 清场
    for (const n of ALL) { try { chart.removeIndicator({ name: n }); } catch {} }
    const cleared = await until(() => totalOf(ALL) === 0, 12000);

    log('each', each);
    log('all', all);
    log('cleared', { ok: cleared, prims: totalOf(ALL) });

    const s = R.checks;
    R.pass = s.each.SMC_FVG.ok && s.each.SMC_ICT.ok && s.each.SMC_HTF.ok && s.each.SMC_MST.ok
      && htfBars.length > 0 && (htfExpected > 0 ? s.all.perType.SMC_HTF > 0 : s.all.perType.SMC_HTF === 0)
      && s.all.ok === true && s.all.prims >= 8
      && s.cleared.ok === true;
  } catch (err) {
    R.errors.push(String(err && err.message || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
