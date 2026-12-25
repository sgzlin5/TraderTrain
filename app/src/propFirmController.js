import { t as tr } from './i18n.js';
import { PropFirmTrade } from './propFirmTrade.js';
import { PropFirmWriter } from './propFirmWriter.js';
import { createExam, getActiveExam, saveExam, saveExamCheckpoint, verifyActiveExam } from './propFirmStore.js';

// Keep a browser-wide exclusive lock for the complete editing session. IndexedDB
// revisions remain a second line of defense when a stale writer is resumed.
export async function acquireExamLease(locks = globalThis.navigator?.locks) {
  if (!locks?.request) throw new Error(tr('pfCtrl.err.noLocks'));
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
  if (!await acquired) throw new Error(tr('pfCtrl.err.otherWindow'));
  return async () => { release(); await request; };
}

// A quiet replay minute changes market/account marks, but does not require
// rebuilding the order and closed-trade panels.
function checkpointChangesTrades(before, after) {
  if (after.trades.length || before.exam.status !== after.exam.status || before.realized !== after.realized ||
      before.orders.length !== after.orders.length) return true;
  if (before.orders.some((order, i) => ['id', 'done', 'triggered', 'price', 'qty', 'sl', 'tp', 'limit'].some(
    key => order[key] !== after.orders[i][key]))) return true;
  return ['side', 'entry', 'qty', 'sl', 'tp', 'openTs'].some(key => before.pos?.[key] !== after.pos?.[key]);
}

export class PropFirmController {
  constructor({ store = { createExam, getActiveExam, saveExam, saveExamCheckpoint, verifyActiveExam }, acquire = acquireExamLease,
    onChange = () => {}, onError = () => {} } = {}) {
    this.store = store; this.acquire = acquire;
    this.onChange = onChange; this.onError = onError;
    this.sim = null; this.writer = null; this.releaseLease = null;
    this._preparing = null; this._advancing = null; this._pendingReveal = null; this._applyingCommitted = false; this._closing = false;
  }

  async _withLease(work) {
    if (this.releaseLease) throw new Error(tr('pfCtrl.err.windowAlreadyOpen'));
    this.releaseLease = await this.acquire();
    try { return await work(); }
    catch (error) { await this._release(); throw error; }
  }

  async start({ id, symbol = 'GC', startTs, startPrice, micro = false, tag = '', profileId, mode = 'random', endTs = null, coverage = null }) {
    return this._withLease(async () => {
      if (!Number.isFinite(startPrice) || startPrice <= 0 || !profileId) throw new Error(tr('pfCtrl.err.noData'));
      const sim = new PropFirmTrade({ startTs, startPrice, micro, symbol, mode, endTs });
      const record = await this.store.createExam({ id, profileId, tag, coverage, createdAt: Date.now(), account: sim.accountSnapshot() });
      this._attach(record, sim);
      return sim;
    });
  }

  async resume(record = null) {
    return this._withLease(async () => {
      if (record) {
        if (typeof this.store.verifyActiveExam === 'function') record = await this.store.verifyActiveExam(record);
        else record = await this.store.getActiveExam();
      } else record = await this.store.getActiveExam();
      if (!record) throw new Error(tr('pfCtrl.err.noActive'));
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
    this.writer = new PropFirmWriter(record, { save: this.store.saveExam, saveCheckpoint: this.store.saveExamCheckpoint, onError: error => {
      sim.suspended = true;
      sim.suspendReason = tr('pfCtrl.err.saveFailed', { error: error.message });
      this.onError(error);
    } });
    let terminalQueued = false;
    sim.onChange = snapshot => {
      if (this._applyingCommitted) { this.onChange(snapshot, this._applyingCommitted); return; }
      if (terminalQueued || sim.suspended) return;
      const terminal = snapshot.exam.status !== 'active';
      if (terminal) terminalQueued = true;
      const task = this.writer.enqueue(sim.accountSnapshot());
      task.then(() => { if (terminal) return this._release(); }).catch(() => {});
      this.onChange(snapshot);
    };
  }

  /**
   * Compute and persist one undisclosed minute without touching the visible chart.
   * The account stays suspended after a successful commit until the caller
   * confirms that exactly this committed minute has been revealed.
   */
  async prepareBar(bar) {
    if (!this.sim || !this.writer || this._closing || this.sim.suspended || this._preparing || this._pendingReveal) throw new Error(tr('pfCtrl.err.cannotAdvance'));
    const next = bar && { timestamp: bar.timestamp, open: bar.open, high: bar.high, low: bar.low,
      close: bar.close, volume: bar.volume ?? 0 };
    if (!next || !Number.isSafeInteger(next.timestamp) || next.timestamp <= this.sim.exam.cursor ||
        !['open', 'high', 'low', 'close'].every(k => Number.isFinite(next[k]) && next[k] > 0) ||
        !Number.isFinite(next.volume) || next.volume < 0 || next.high < Math.max(next.open, next.close) ||
        next.low > Math.min(next.open, next.close) || next.low > next.high || this.sim.exam.status !== 'active') throw new Error(tr('pfCtrl.err.invalidBar'));
    if (this.sim.exam.mode === 'range' && next.timestamp >= this.sim.exam.endTs) throw new Error(tr('pfCtrl.err.pastEnd'));
    const sim = this.sim, writer = this.writer;
    sim.suspended = true;
    const task = (async () => {
      await writer.flush();
      const account = sim.checkpointSnapshot();
      const preview = new PropFirmTrade({ startTs: account.exam.startTs, micro: account.micro, symbol: account.exam.symbol });
      preview.restoreAccount(account);
      const orderIndices = new Map(preview.orders.map((order, i) => [order, i]));
      preview.onBar(next);
      if (preview.exam.cursor !== next.timestamp) throw new Error(tr('pfCtrl.err.cursorNotAdvanced'));
      const checkpoint = { account: preview.accountSnapshot(), orderIndices: preview.orders.map(order => orderIndices.get(order)) };
      const committed = await writer.enqueueCheckpoint(checkpoint);
      if (this.sim !== sim || this.writer !== writer) throw new Error(tr('pfCtrl.err.controllerChanged'));
      this._pendingReveal = { bar: next, terminal: committed.account.exam.status !== 'active' };
      this._applyingCommitted = { tradeChanged: checkpointChangesTrades(account, checkpoint.account) };
      try {
        if (writer.saveCheckpoint) sim.applyCheckpoint(checkpoint);
        else sim.restoreAccount(committed.account);
      }
      finally { this._applyingCommitted = false; }
      return { timestamp: next.timestamp, status: committed.account.exam.status, revision: committed.revision };
    })();
    this._preparing = task;
    try { return await task; }
    catch (error) {
      sim.suspended = true;
      sim.suspendReason ||= tr('pfCtrl.err.advanceFailed', { error: error.message });
      throw error;
    } finally { this._preparing = null; }
  }

  /** A mismatched or failed reveal must leave the account frozen. */
  async acknowledgeBar(bar) {
    const pending = this._pendingReveal;
    if (!pending || !bar || !this.sim || ['timestamp', 'open', 'high', 'low', 'close'].some(k => pending.bar[k] !== bar[k]) ||
        pending.bar.volume !== (bar.volume ?? 0)) throw new Error(tr('pfCtrl.err.revealMismatch'));
    this._pendingReveal = null;
    if (pending.terminal) await this._release();
    else this.sim.suspended = false;
  }

  /** 换考核品种后更新记录上的档案（下一次写入生效），供“继续考试”找回同一个数据档案。 */
  noteProfile(profileId) {
    if (!this.writer || !profileId) return;
    if (this._preparing || this._pendingReveal || this.sim?.suspended) throw new Error(tr('pfCtrl.err.cannotSwitchProfile'));
    this.writer.record = { ...this.writer.record, profileId };
  }

  async _release() {
    const release = this.releaseLease;
    this.releaseLease = null;
    if (release) await release();
  }

  async close() {
    this._closing = true;
    if (this.sim) this.sim.suspended = true;
    try {
      // A post-commit chart rebuild must finish or abort before another chart
      // can restore the ordinary account and its original replay position.
      if (this._advancing) await this._advancing.catch(() => {});
      if (this._preparing) await this._preparing;
      if (this.writer) await this.writer.flush();
    } finally { await this._release(); this.sim = null; this.writer = null; this._pendingReveal = null; this._closing = false; }
  }
}
