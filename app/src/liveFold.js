/**
 * 实时根的周期折叠 —— 纯函数，无依赖（node 里可直接测）。
 *
 * 上游（biquote）只有 1m 根，但图表可能是 5m / 1h / 1d。直接把 M1 时间戳塞进
 * 长周期序列会让整段序列不再按周期对齐：窗口右端落在桶中间、`lastTs()` 返回一个
 * 不存在的开盘时间、回放/绘图锚点跟着漂（自检 #1 的 `switch_5m` 断言就是这么红的）。
 * 所以长周期先按 UTC 桶对齐，再合并进尾桶。
 *
 * 约定：镜像与入参都是 Vela 形状 { time, open, high, low, close, volume }，升序。
 */

/** 把一根 1m 根的时间折到所属桶的起点（UTC 对齐，与 aggregate.js 同一套算法） */
export function bucketTime(ts, spanMs) {
  return spanMs === 60_000 ? ts : Math.floor(ts / spanMs) * spanMs;
}

/**
 * 把一根 1m 实时根折进升序镜像（就地修改）。
 * @returns {number|null} 真正落到镜像上的时间戳；被丢弃（比尾根老）返回 null
 */
export function applyLiveBar(mirror, bar, spanMs) {
  const time = bucketTime(bar.timestamp, spanMs);
  const v = { time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume };
  const last = mirror.length ? mirror[mirror.length - 1] : null;
  if (!last || v.time > last.time) { mirror.push(v); return v.time; }
  if (v.time !== last.time) return null;      // 落在历史里：历史窗口由 BarSource 负责，不回头改
  if (spanMs === 60_000) {                    // 1m：同 ts 覆盖（forming bar 语义）
    mirror[mirror.length - 1] = v;
    return v.time;
  }
  mirror[mirror.length - 1] = {
    time: last.time,
    open: last.open,                          // 桶的第一根决定开盘
    high: Math.max(last.high, v.high),
    low: Math.min(last.low, v.low),
    close: v.close,                           // 最新一根决定收盘
    volume: (last.volume || 0) + (v.volume || 0)
  };
  return last.time;
}
