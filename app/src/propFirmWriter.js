import { applyCheckpointAccount, mergeCheckpoint, pendingOrderIndices, splitCheckpoint } from './propFirmCheckpoint.js';

// Serialize captured snapshots; an IndexedDB failure or revision conflict is
// sticky so the caller can pause trading rather than continue on unsaved state.
export class PropFirmWriter {
  constructor(record, { save, saveCheckpoint = null, onError = () => {} }) {
    if (!record?.id || !Number.isInteger(record.revision) || typeof save !== 'function') throw new Error('Invalid exam writer');
    this.record = structuredClone(record);
    this.save = save;
    this.saveCheckpoint = saveCheckpoint;
    this._pendingIndices = pendingOrderIndices(this.record.account?.orders);
    this.onError = onError;
    this.failure = null;
    this.tail = Promise.resolve();
  }

  enqueue(account) {
    const captured = structuredClone(account);
    return this._queue(async () => {
      this.record = await this.save({ ...this.record, account: captured }, this.record.revision);
      this._pendingIndices = pendingOrderIndices(this.record.account?.orders);
      return this.record;
    });
  }

  enqueueCheckpoint(checkpoint) {
    const captured = structuredClone(checkpoint);
    return this._queue(async () => {
      const before = this._pendingIndices.map(i => this.record.account.orders[i]);
      splitCheckpoint(before, captured);
      if (this.saveCheckpoint) {
        const meta = await this.saveCheckpoint({ id: this.record.id, profileId: this.record.profileId }, captured, this.record.revision);
        const { account, pendingIndices } = applyCheckpointAccount(this.record.account, captured, this._pendingIndices);
        this.record = { ...this.record, ...meta, account };
        this._pendingIndices = pendingIndices;
      } else {
        const { account } = mergeCheckpoint(this.record.account, captured, this._pendingIndices);
        this.record = await this.save({ ...this.record, account }, this.record.revision);
        this._pendingIndices = pendingOrderIndices(this.record.account.orders);
      }
      return this.record;
    });
  }

  _queue(work) {
    const write = this.tail.then(async () => {
      if (this.failure) throw this.failure;
      try {
        return await work();
      } catch (error) {
        this.failure = error;
        this.onError(error);
        throw error;
      }
    });
    // Keep the queue observed even when callers intentionally batch writes.
    this.tail = write.catch(() => {});
    return write;
  }

  async flush() {
    await this.tail;
    if (this.failure) throw this.failure;
    return this.record;
  }
}
