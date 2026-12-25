import { t as tr } from './i18n.js';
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

/** 恢复历史配置前必须找到原档案并确认品种、周期与时间边界完整一致。 */
export function resolveRestoreProfile(config, profiles) {
  if (!config || typeof config !== 'object') {
    return { ok: false, error: tr('factorRestore.err.missingConfig') };
  }
  const profileId = typeof config.profileId === 'string' ? config.profileId.trim() : '';
  if (!profileId) {
    return { ok: false, error: tr('factorRestore.err.missingProfileId') };
  }
  const profile = Array.isArray(profiles) ? profiles.find(item => item && item.id === profileId) : null;
  if (!profile) {
    return { ok: false, error: tr('factorRestore.err.profileMissing', { profileId }) };
  }
  const symbol = typeof config.symbol === 'string' ? config.symbol.trim() : '';
  if (!symbol) {
    return { ok: false, error: tr('factorRestore.err.missingSymbol') };
  }
  if (String(profile.symbol || '') !== symbol) {
    return { ok: false, error: tr('factorRestore.err.symbolMismatch', { symbol, profile: profile.symbol || tr('factorRestore.err.unknownSymbol') }) };
  }
  const periodMin = Number(config.periodMin);
  if (!Number.isFinite(periodMin) || periodMin <= 0) {
    return { ok: false, error: tr('factorRestore.err.missingPeriod') };
  }
  const startTs = Number(config.startTs);
  const endTs = Number(config.endTs);
  if (!Number.isFinite(startTs) || !Number.isFinite(endTs) || endTs <= startTs) {
    return { ok: false, error: tr('factorRestore.err.missingRange') };
  }
  return { ok: true, profile, profileId, symbol, periodMin, startTs, endTs };
}

export function restoredConfigMatches(saved, restored) {
  if (!saved || !restored) return false;
  return String(restored.profileId || '') === String(saved.profileId || '') &&
    String(restored.symbol || '') === String(saved.symbol || '') &&
    Number(restored.periodMin) === Number(saved.periodMin) &&
    Number(restored.startTs) === Number(saved.startTs) &&
    Number(restored.endTs) === Number(saved.endTs);
}
