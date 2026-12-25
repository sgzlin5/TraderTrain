import { t as tr } from './i18n.js';
// 历史实验版本守卫：旧记录缺少快照、引擎版本变化或行情指纹变化时，禁止继续冻结/复核。
import { factorVersions, sameDataSnapshot, versionsCompatible } from './factorVersion.js';

export function evaluateHistoryGuard(run, currentVersions = factorVersions()) {
  if (!run?.historyRecord) {
    if (run?.versionMismatch) {
      return {
        ok: false,
        code: 'version',
        message: tr('factorGuard.err.version'),
      };
    }
    if (run?.dataMismatch) {
      return {
        ok: false,
        code: 'data',
        message: tr('factorGuard.err.data', { saved: run.dataMismatch.saved?.fingerprint || '—', current: run.dataMismatch.current?.fingerprint || '—' }),
      };
    }
    return { ok: true, code: 'fresh', message: '' };
  }
  const record = run.historyRecord;
  if (!record.dataSnapshot || !record.versions) {
    return {
      ok: false,
      code: 'legacy',
      message: tr('factorGuard.err.legacy'),
    };
  }
  if (run.versionMismatch || !versionsCompatible(record.versions, currentVersions)) {
    return {
      ok: false,
      code: 'version',
      message: tr('factorGuard.err.historyVersion'),
    };
  }
  const mismatch = run.dataMismatch || (run.rangeInfo && !sameDataSnapshot(record.dataSnapshot, run.rangeInfo)
    ? { saved: record.dataSnapshot, current: run.rangeInfo }
    : null);
  if (mismatch) {
    return {
      ok: false,
      code: 'data',
      message: tr('factorGuard.err.historyData', { saved: mismatch.saved?.fingerprint || '—', current: mismatch.current?.fingerprint || '—' }),
    };
  }
  return { ok: true, code: 'ok', message: '' };
}
