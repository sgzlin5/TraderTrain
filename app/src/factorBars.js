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

/** 截取 [start, end) 区间行情；列式行情用 subarray 零拷贝视图。 */
export function sliceBars(bars, start, end) {
  const from = Math.max(0, Math.floor(Number(start) || 0));
  const to = Math.max(from, Math.floor(Number(end) || from));
  if (isColumnBars(bars)) {
    const columns = bars.columns;
    const out = {};
    for (const key of ['timestamp', 'open', 'high', 'low', 'close', 'volume']) {
      const column = columns[key];
      if (column && typeof column.subarray === 'function') out[key] = column.subarray(from, to);
      else if (Array.isArray(column)) out[key] = column.slice(from, to);
      else out[key] = column;
    }
    return createColumnBars(out);
  }
  const list = Array.isArray(bars) ? bars : [];
  return list.slice(from, to);
}

/** 截取 [start, end) 特征矩阵；typed array 使用零拷贝 subarray。 */
export function sliceFeatureMatrix(featureMatrix, start, end) {
  const from = Math.max(0, Math.floor(Number(start) || 0));
  const to = Math.max(from, Math.floor(Number(end) || from));
  const series = {};
  for (const [name, values] of Object.entries(featureMatrix?.series || {})) {
    if (values && typeof values.subarray === 'function') series[name] = values.subarray(from, to);
    else if (Array.isArray(values)) series[name] = values.slice(from, to);
    else series[name] = values;
  }
  return {
    names: Array.isArray(featureMatrix?.names) ? featureMatrix.names.slice() : Object.keys(series),
    series,
    length: Math.max(0, to - from),
    warmup: featureMatrix?.warmup ?? 0,
  };
}
