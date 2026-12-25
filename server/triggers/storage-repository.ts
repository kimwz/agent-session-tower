import { randomUUID } from 'node:crypto';
import type { StorageClient } from '../storage/client.js';
import { StorageCommandError } from '../storage/contract.js';
import { RowRepository, type WriteIdentity } from '../storage/row-repository.js';
import type { EngineState } from './state.js';
import { ROW_KINDS, rowsOf, stateOf, triggersFormat, validateRow, type TriggerChange, type TriggerRow, type TriggerRowKind } from './storage-codec.js';
import type { TriggersHead, TriggerWriteMode } from './storage-commands.js';

export class TriggersRepository extends RowRepository<TriggerRow, TriggersHead> {
  constructor(storage: StorageClient) { super(storage, triggersFormat); }

  async readCurrentRows(kinds: readonly TriggerRowKind[]): Promise<{ rows: TriggerRow[]; head: TriggersHead }> {
    const current = await this.readRows(kinds.map(kind => ({ kind })));
    for (const row of current.rows) validateRow(row);
    return current;
  }
  async exportCurrent(): Promise<{ documents: EngineState; rows: TriggerRow[]; head: TriggersHead }> {
    const { rows, head } = await this.readCurrentRows(ROW_KINDS);
    try { return { documents: stateOf(rows), rows, head }; }
    catch (error) { throw new StorageCommandError({ phase: 'command', code: 'domain-failed', message: `Current triggers data is malformed: ${(error as Error).message}`, disposition: 'not-committed', retryable: false }); }
  }
  /** Guarded touched rows. `settle` may use the room kept above the limit at which new work is refused. */
  async update(changes: readonly TriggerChange[], mode: TriggerWriteMode = 'grow', id = `triggers-${randomUUID()}`, expectedRevision?: number): Promise<WriteIdentity | undefined> {
    if (!changes.length) { await this.head(); return undefined; }
    return this.write({ id, request: { mode }, rows: changes, expectedRevision });
  }
  async restore(documents: EngineState, id: string, expectedGeneration?: number): Promise<WriteIdentity> { return this.restoreRows(rowsOf(documents), id, expectedGeneration); }
  async importPrepared(documents: EngineState, manifestSha256: string, id: string, verifyBeforeCommit?: () => Promise<void>): Promise<WriteIdentity> {
    return this.importRows(rowsOf(documents), manifestSha256, id, verifyBeforeCommit);
  }
}
