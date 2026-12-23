// 历史实验配置 -> 页面表单选择的显式映射（普通/PF、标准/Micro、止损模板等）。
export function restoreSelections(config = {}) {
  const pf = config?.pf === true;
  const micro = config?.micro === true;
  const stopType = ['atr', 'points', 'none'].includes(config?.stopType)
    ? config.stopType
    : (pf ? 'atr' : 'none');
  const stopValueRaw = Number(config?.stopValue);
  const stopValue = Number.isFinite(stopValueRaw) && stopValueRaw > 0 ? stopValueRaw : 2;
  const capitalRaw = Number(config?.capital);
  const feeRaw = Number(config?.fee);
  const slippageRaw = Number(config?.slippage);
  const trainRatioRaw = Number(config?.trainRatio);
  const validRatioRaw = Number(config?.validRatio);
  const runMode = config?.runMode === 'walkforward' ? 'walkforward' : 'single';
  const intOr = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.floor(number) : fallback;
  };
  return {
    pf,
    micro,
    account: pf ? 'pf' : 'normal',
    contract: micro ? 'micro' : 'standard',
    stopType,
    stopValue,
    capital: Number.isFinite(capitalRaw) && capitalRaw > 0 ? capitalRaw : null,
    fee: Number.isFinite(feeRaw) && feeRaw >= 0 ? feeRaw : null,
    slippage: Number.isFinite(slippageRaw) && slippageRaw >= 0 ? slippageRaw : null,
    trainRatio: Number.isFinite(trainRatioRaw) ? trainRatioRaw : null,
    validRatio: Number.isFinite(validRatioRaw) ? validRatioRaw : null,
    runMode,
    wfTrainBars: intOr(config?.wfTrainBars, 600),
    wfTestBars: intOr(config?.wfTestBars, 150),
    wfStepBars: intOr(config?.wfStepBars, intOr(config?.wfTestBars, 150)),
    wfWarmupBars: intOr(config?.wfWarmupBars, 0),
  };
}
