// 因子实验室行情访问层：同时支持普通 OHLCV 对象数组与长区间列式 Float64Array。
export function createColumnBars(columns = {}) {
  const timestamp = columns.timestamp;
  const close = columns.close;
  const length = Math.max(0, Math.floor(Number(timestamp?.length ?? close?.length ?? columns.length ?? 0) || 0));
  return {
    length,
    columns: {
      timestamp, open: columns.open, high: columns.high, low: columns.low,
      close, volume: columns.volume,
    },
  };
}

export function isColumnBars(bars) {
  return !!(bars && typeof bars === 'object' && !Array.isArray(bars) && bars.columns && typeof bars.columns === 'object');
}

export function createBarAccess(bars) {
  if (isColumnBars(bars)) {
    const columns = bars.columns;
    const length = Math.max(0, Math.floor(Number(bars.length) || 0));
    return {
      length,
      columnar: true,
      columns,
      open: index => Number(columns.open?.[index]),
      high: index => Number(columns.high?.[index]),
      low: index => Number(columns.low?.[index]),
      close: index => Number(columns.close?.[index]),
      volume: index => Number(columns.volume?.[index]),
      timestamp: index => Number(columns.timestamp?.[index]),
    };
  }
  const list = Array.isArray(bars) ? bars : [];
  return {
    length: list.length,
    columnar: false,
    columns: null,
    open: index => Number(list[index]?.open),
    high: index => Number(list[index]?.high),
    low: index => Number(list[index]?.low),
    close: index => Number(list[index]?.close),
    volume: index => Number(list[index]?.volume),
    timestamp: index => Number(list[index]?.timestamp),
  };
}
