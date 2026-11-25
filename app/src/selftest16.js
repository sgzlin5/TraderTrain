// M16 验收：@klinecharts/extension 集成 —— 已下线，现为「下线守卫」
// [vela 第 1 批 #7a] 扩展包（18 个 overlay）、#moreTools 弹层、EXT_TOOLS 与 window.klinecharts
// 代理都已从仓库删除。本用例改为断言它们确实不再存在：DOM 无入口、内核清单无扩展工具名、
// 全局代理不复存在。任何一项被重新加回来，这条立刻变红。
export async function run(state) {
  const R = (window.__RESULT__ = { checks: {}, errors: [], t0: Date.now() });
  const log = (k, v) => { R.checks[k] = v; };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  const EXT = ['measure', 'gannBox', 'fibonacciExtension', 'fibonacciSegment', 'fibonacciCircle',
    'fibonacciSpeedResistanceFan', 'fibonacciSpiral', 'abcd', 'xabcd', 'threeWaves',
    'fiveWaves', 'eightWaves', 'anyWaves', 'arrow', 'rect', 'circle', 'triangle', 'parallelogram'];

  try {
    for (let i = 0; i < 80 && !(window.__APP__ && window.__APP__.app); i++) await wait(150);
    if (window.__APP_READY__) await window.__APP_READY__;
    const chart = state.app?.chart || null;

    // 1) 弹层 / 网格 / 关闭按钮都不在 DOM 里
    const panel = document.getElementById('moreTools');
    const grid = document.getElementById('moreToolsGrid');
    const closeBtn = document.getElementById('closeMoreTools');
    // 2) 自制工具栏不再提供「更多」入口
    const moreBtn = document.querySelector('#tools button[data-act=more]');
    // 3) 内核可用清单里没有任何扩展工具名
    const supported = (chart?.getSupportedOverlays?.() || []);
    const hit = EXT.filter(n => supported.includes(n));
    // 4) 全局代理已撤（第 1 批 #2）：内核身份不再有第二份表示
    const proxyGone = typeof window.klinecharts === 'undefined';

    log('dom', { panel: !!panel, grid: !!grid, close: !!closeBtn, moreBtn: !!moreBtn });
    log('overlays', { total: EXT.length, hit: hit.length, names: hit.slice(0, 4) });
    log('proxy', { gone: proxyGone });

    R.pass = !panel && !grid && !closeBtn && !moreBtn && hit.length === 0 && proxyGone;
  } catch (err) {
    R.errors.push(String(err && err.message || err));
    R.pass = false;
  } finally {
    R.done = true;
    R.elapsedMs = Date.now() - R.t0;
  }
}
