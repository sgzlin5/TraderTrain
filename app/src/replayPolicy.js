// 实时追赶策略：纯函数，不碰 DOM / 定时器 / 网络。
// 从 main.js 的 catchUpLive 里提出来，是为了让「什么时候该追、追多少、要不要整窗重载」
// 成为可离线验证的规则，而不是散在一个 async 函数里的魔数。
//
// 语义与提之前逐条一致：
//  - 3 秒内重复触发 → 跳过（节流）
//  - 没有图表 / 回放态 / 没有窗口尾巴 → 跳过
//  - 落后超过 120 根 → 整窗重载（增量推 120+ 根不如重建）
//  - 否则 → 增量，取 behindBars + 2 根（多要两根防边界）
export const CATCHUP_MIN_INTERVAL_MS = 3_000;
export const CATCHUP_FULL_RELOAD_BARS = 120;
export const BAR_MS = 60_000;

/**
 * 追赶决策
 * @param {object} s
 * @param {number} [s.newestTs] 已知最新的 bar 时间戳（缺省用 now）
 * @param {number|null} [s.tailTs] 当前窗口最后一根
 * @param {number} s.now 当前时刻
 * @param {number|null} [s.lastAt] 上一次追赶的时刻（节流用）
 * @param {boolean} [s.replaying] 是否在回放态
 * @param {boolean} [s.hasChart] 是否有活动图表
 * @returns {{action:'skip'|'full'|'incremental', reason?:string, behindBars?:number, at?:number, need?:number}}
 */
export function decideCatchUp({ newestTs, tailTs, now, lastAt, replaying = false, hasChart = true }) {
  if (lastAt && now - lastAt < CATCHUP_MIN_INTERVAL_MS) return { action: 'skip', reason: 'throttled' };
  if (!hasChart) return { action: 'skip', reason: 'no-chart' };
  if (replaying) return { action: 'skip', reason: 'replaying' };
  if (!tailTs) return { action: 'skip', reason: 'no-tail' };

  const target = newestTs || now;
  const behindBars = Math.ceil((target - tailTs) / BAR_MS);
  if (behindBars <= 0) return { action: 'skip', reason: 'ahead', behindBars };

  if (behindBars > CATCHUP_FULL_RELOAD_BARS) {
    return { action: 'full', behindBars, at: Math.min(now, target + BAR_MS) };
  }
  return { action: 'incremental', behindBars, need: behindBars + 2 };
}
