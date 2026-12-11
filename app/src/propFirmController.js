import { PropFirmTrade } from './propFirmTrade.js';
import { PropFirmWriter } from './propFirmWriter.js';
import { createExam, getActiveExam, saveExam } from './propFirmStore.js';

// Keep a browser-wide exclusive lock for the complete editing session. IndexedDB
// revisions remain a second line of defense when a stale writer is resumed.
export async function acquireExamLease(locks = globalThis.navigator?.locks) {
  if (!locks?.request) throw new Error('考试需要浏览器支持 Web Locks');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let report;
  const acquired = new Promise((resolve, reject) => { report = { resolve, reject }; });
  const request = locks.request('TraderTrain:pf-exam', { ifAvailable: true }, async lock => {
    if (!lock) { report.resolve(false); return; }
    report.resolve(true);
    await held;
  });
  request.catch(error => report.reject(error));
  if (!await acquired) throw new Error('考试正在其他窗口进行');
  return async () => { release(); await request; };
}

export class PropFirmController {
  constructor({ store = { createExam, getActiveExam, saveExam }, acquire = acquireExamLease,
    onChange = () => {}, onError = () => {} } = {}) {
    this.store = store; this.acquire = acquire;
    this.onChange = onChange; this.onError = onError;
    this.sim = null; this.writer = null; this.releaseLease = null;
  }

  async _withLease(work) {
    if (this.releaseLease) throw new Error('当前窗口已打开考试');
    this.releaseLease = await this.acquire();
    try { return await work(); }
    catch (error) { await this._release(); throw error; }
  }

  async start({ id, symbol = 'XAUUSD', startTs, startPrice, micro = false, tag = '', profileId, mode = 'random', endTs = null, coverage = null }) {
    return this._withLease(async () => {
      if (!Number.isFinite(startPrice) || startPrice <= 0 || !profileId) throw new Error('缺少有效行情或数据档案');
      const sim = new PropFirmTrade({ startTs, startPrice, micro, symbol, mode, endTs });
      const record = await this.store.createExam({ id, profileId, tag, coverage, createdAt: Date.now(), account: sim.accountSnapshot() });
      this._attach(record, sim);
      return sim;
    });
  }

  async resume() {
    return this._withLease(async () => {
      const record = await this.store.getActiveExam();
      if (!record) throw new Error('没有进行中的考试');
      const sim = new PropFirmTrade({
        startTs: record.account.exam.startTs,
        micro: record.account.micro,
        symbol: record.account.exam.symbol
      });
      sim.restoreAccount(record.account);
      this._attach(record, sim);
      return { sim, record };
    });
  }

  _attach(record, sim) {
    this.sim = sim;
    this.writer = new PropFirmWriter(record, { save: this.store.saveExam, onError: error => {
      sim.suspended = true;
      sim.suspendReason = `保存失败：${error.message}`;
      this.onError(error);
    } });
    let terminalQueued = false;
    sim.onChange = snapshot => {
      if (terminalQueued || sim.suspended) return;
      const terminal = snapshot.exam.status !== 'active';
      if (terminal) terminalQueued = true;
      const task = this.writer.enqueue(sim.accountSnapshot());
      task.then(() => { if (terminal) return this._release(); }).catch(() => {});
      this.onChange(snapshot);
    };
  }

  /** 换考核品种后更新记录上的档案（下一次写入生效），供“继续考试”找回同一个数据档案。 */
  noteProfile(profileId) {
    if (!this.writer || !profileId) return;
    this.writer.record = { ...this.writer.record, profileId };
  }

  async _release() {
    const release = this.releaseLease;
    this.releaseLease = null;
    if (release) await release();
  }

  async close() {
    if (this.sim) this.sim.suspended = true;
    try { if (this.writer) await this.writer.flush(); }
    finally { await this._release(); this.sim = null; this.writer = null; }
  }
}
