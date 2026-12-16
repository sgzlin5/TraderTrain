// M24 验收：新建 SMC 只展示 LuxAlgo 原版；旧 native 类型仍可读取历史图表。
import { LUX_SMC_ID } from './smcPreset.js';

export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const mounted = () => !!state.pine?.list().some(x => x.id === LUX_SMC_ID);
  try {
    for (let i = 0; i < 80 && !window.__UI_READY__; i++) await wait(100);
    if (window.__APP_READY__) await window.__APP_READY__;
    const chart = state.app?.chart;
    if (!chart) throw new Error('应用未就绪');
    if (mounted()) {
      await state.pine.remove(LUX_SMC_ID);
      await (await import('./pineUi.js')).persistApplied();
    }
    const legacy = ['SMC_FVG', 'SMC_MST', 'SMC_ICT', 'SMC_HTF'];
    log('legacyRegistered', legacy.filter(n => (chart.getSupportedIndicators() || []).includes(n)));
    if (document.getElementById('indicatorPanel').hidden) document.getElementById('btnIndicator').click();
    await wait(500);
    document.querySelector('#indCats [data-cat="smc"]').click();
    await wait(350);
    const rows = [...document.querySelectorAll('#indList .ind-item')].map(r => ({
      id: r.querySelector('[data-add]')?.dataset.add,
      title: r.querySelector('.nm b')?.textContent
    }));
    log('rows', rows);
    const add = document.querySelector(`#indList [data-add="${LUX_SMC_ID}"]`);
    if (!add) throw new Error('LuxAlgo SMC 未出现在指标库');
    add.click();
    for (let i = 0; i < 80 && !mounted(); i++) await wait(250);
    log('mounted', mounted());
    log('onChart', (chart.getIndicators() || []).map(i => i.name));
    log('legend', document.getElementById('chartLegend').textContent);
    log('status', document.getElementById('stMsg')?.textContent || '');
    document.querySelector(`#indList [data-add="${LUX_SMC_ID}"]`)?.click();
    for (let i = 0; i < 40 && mounted(); i++) await wait(150);
    log('removed', !mounted());
    R.pass = legacy.every(n => R.checks.legacyRegistered.includes(n))
      && rows.length === 3 && rows.some(r => r.id === LUX_SMC_ID && r.title.includes('LuxAlgo 原版'))
      && rows.some(r => r.id === 'LUX_ICT_CONCEPTS' && r.title.includes('ICT Concepts'))
      && rows.some(r => r.id === 'LUX_ICT_UNICORN' && r.title.includes('ICT Unicorn Model'))
      && R.checks.mounted && R.checks.onChart.some(n => n === `PINE_${LUX_SMC_ID}`)
      && R.checks.legend.includes('Smart Money Concepts')
      && R.checks.removed;
  } catch (err) {
    R.errors.push(String((err && err.stack) || err));
    R.pass = false;
  } finally {
    // 用例不能把脚本留在用户/后续自检图上。
    if (mounted()) {
      try { await state.pine.remove(LUX_SMC_ID); await (await import('./pineUi.js')).persistApplied(); } catch {}
    }
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
