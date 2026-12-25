import { randomUUID } from 'node:crypto';
import type { StorageClient } from '../storage/client.js';
import { RowRepository, type WriteIdentity } from '../storage/row-repository.js';
import { externalFormat, type ExternalChange, type ExternalCodec, type ExternalRow } from './storage-rows.js';

/**
 * One owner of external effects: its writes keep their order, and one that did not go through can hold all later ones.
 * A write whose answer was lost holds them until its receipt is looked up (`resolvePending`, which no product code calls
 * here yet), a staged one that was refused for as long as this repository lives. A refused `apply` holds nothing.
 */
export class ExternalRowRepository extends RowRepository<ExternalRow> {
  private failure?: unknown;
  private operations: Promise<void> = Promise.resolve();
  constructor(storage: StorageClient, readonly codec: ExternalCodec, readonly collections: readonly { channel: string; kind: string }[]) { super(storage, externalFormat(codec.scope)); }

  override async gate(): Promise<void> { if (this.failure) throw this.failure; await super.gate(); }
  protected override uncertainError(error: unknown): unknown {
    return Object.assign(new Error('저장 결과가 불확실합니다. 새 요청이나 자동 재시도 없이 소유자 복구가 필요합니다.', { cause: error }), { disposition: 'uncertain' });
  }
  /** Reads run outside the write queue, so a write may move their fence. */
  async loadRows(): Promise<ExternalRow[]> {
    const { rows } = await this.fenced(() => this.readRows(this.collections));
    this.codec.validateCollection(rows); return rows;
  }
  unfinished(channel: string): Promise<boolean> {
    return this.fenced(async () => this.storage.read<boolean>(this.codec.scope, 'unfinished', { channel, ...(await this.fence()).fence }));
  }
  update(changes: readonly ExternalChange[], id = `external-${randomUUID()}`): Promise<void> {
    const rows = changes.map(row => ({ ...row }));
    const work = this.operations.then(async () => {
      if (!rows.length) { await this.gate(); return; }
      for (const row of rows) this.codec.validate(row);
      const staged = rows.some(row => !row.remove && this.codec.needsIntent?.(row, row.previous));
      try { await this.write({ id, request: { mode: 'update' }, rows, staged }); }
      catch (error) {
        // A partially staged definite refusal also holds: never silently allocate another intent.
        if (this.lastIntent?.id === id && this.lastIntent.staged && !this.pending()) this.failure = error;
        throw error;
      }
    });
    // best-effort: only the queue tail is normalized; the returned work still rejects to its caller.
    this.operations = work.catch(() => {}); return work;
  }
  async importPrepared(rows: readonly ExternalRow[], manifestSha256: string, id: string, verifyBeforeCommit: () => Promise<void>): Promise<WriteIdentity> {
    this.codec.validateCollection(rows);
    return this.importRows(rows, manifestSha256, id, verifyBeforeCommit);
  }
}
