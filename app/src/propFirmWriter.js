// Serialize captured snapshots; an IndexedDB failure or revision conflict is
// sticky so the caller can pause trading rather than continue on unsaved state.
export class PropFirmWriter {
  constructor(record, { save, onError = () => {} }) {
    if (!record?.id || !Number.isInteger(record.revision) || typeof save !== 'function') throw new Error('Invalid exam writer');
    this.record = structuredClone(record);
    this.save = save;
    this.onError = onError;
    this.failure = null;
    this.tail = Promise.resolve();
  }

  enqueue(account) {
    const captured = structuredClone(account);
    const write = this.tail.then(async () => {
      if (this.failure) throw this.failure;
      const next = { ...this.record, account: captured };
      try {
        this.record = await this.save(next, this.record.revision);
        return this.record;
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
