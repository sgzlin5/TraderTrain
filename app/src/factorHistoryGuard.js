// 历史实验版本守卫：旧记录缺少快照、引擎版本变化或行情指纹变化时，禁止继续冻结/复核。
import { factorVersions, sameDataSnapshot, versionsCompatible } from './factorVersion.js';

export function evaluateHistoryGuard(run, currentVersions = factorVersions()) {
  if (!run?.historyRecord) {
    if (run?.versionMismatch) {
      return {
        ok: false,
        code: 'version',
        message: '引擎或公式版本与实验快照不一致，不能继续冻结或复核；请重新运行并保存为新实验。',
      };
    }
    if (run?.dataMismatch) {
      return {
        ok: false,
        code: 'data',
        message: `行情快照与实验不一致（保存 ${run.dataMismatch.saved?.fingerprint || '—'} / 当前 ${run.dataMismatch.current?.fingerprint || '—'}），不能继续冻结或复核；请重新运行保存为新实验。`,
      };
    }
    return { ok: true, code: 'fresh', message: '' };
  }
  const record = run.historyRecord;
  if (!record.dataSnapshot || !record.versions) {
    return {
      ok: false,
      code: 'legacy',
      message: '旧实验缺少数据/引擎版本快照，不能继续冻结或复核；请恢复配置并重新运行保存为新实验。',
    };
  }
  if (run.versionMismatch || !versionsCompatible(record.versions, run.versions || currentVersions)) {
    return {
      ok: false,
      code: 'version',
      message: '引擎或公式版本与历史实验不一致，不能继续冻结或复核；请重新运行并保存为新实验。',
    };
  }
  const mismatch = run.dataMismatch || (run.rangeInfo && !sameDataSnapshot(record.dataSnapshot, run.rangeInfo)
    ? { saved: record.dataSnapshot, current: run.rangeInfo }
    : null);
  if (mismatch) {
    return {
      ok: false,
      code: 'data',
      message: `行情快照与历史实验不一致（保存 ${mismatch.saved?.fingerprint || '—'} / 当前 ${mismatch.current?.fingerprint || '—'}），不能继续冻结或复核；请恢复配置并重新运行保存为新实验。`,
    };
  }
  return { ok: true, code: 'ok', message: '' };
}
