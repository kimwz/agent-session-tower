import { randomUUID } from 'node:crypto';
import type { StorageClient } from '../storage/client.js';
import { StorageCommandError } from '../storage/contract.js';
import { RowRepository, type WriteIdentity } from '../storage/row-repository.js';
import type { RowHead, RowRequest } from '../storage/rows.js';
import type { TriggerAdmissionLink } from '../triggers/storage-commands.js';
import { documentsOf, rowsOf, runsFormat, RUN_ROW_KINDS, type RunChange, type RunDocuments, type RunRow } from './storage-codec.js';

export class RunsRepository extends RowRepository<RunRow> {
  constructor(storage: StorageClient) { super(storage, runsFormat); }

  /** An admission that also links trigger events writes their domain too, so that one must be open as well. */
  protected override async writeGate(request: RowRequest): Promise<void> {
    await super.writeGate(request);
    if (!request.triggerLinks) return;
    const gate = await this.storage.gate('triggers');
    if (!gate.open) throw new Error(`Trigger admission storage held: ${gate.reasons.join('; ')}`);
  }
  async exportCurrent(): Promise<{ documents: RunDocuments; rows: RunRow[]; head: RowHead }> {
    const { rows, head } = await this.readRows(RUN_ROW_KINDS.map(kind => ({ kind })));
    try { return { documents: documentsOf(rows), rows, head }; }
    catch (error) { throw new StorageCommandError({ phase: 'command', code: 'domain-failed', message: `Current runs data is malformed: ${(error as Error).message}`, disposition: 'not-committed', retryable: false }); }
  }
  /** Guarded touched rows from one owner operation; its receipt commits all dependencies, trigger links included, together. */
  async update(changes: readonly RunChange[], id = `runs-${randomUUID()}`, triggerLinks?: readonly TriggerAdmissionLink[]): Promise<WriteIdentity | undefined> {
    if (!changes.length) { await this.head(); return undefined; }
    return this.write({ id, request: { mode: 'update', ...(triggerLinks?.length ? { triggerLinks } : {}) }, rows: changes });
  }
  async restore(documents: RunDocuments, id: string, expectedGeneration?: number): Promise<WriteIdentity> { return this.restoreRows(rowsOf(documents), id, expectedGeneration); }
  async importPrepared(documents: RunDocuments, manifestSha256: string, id: string, verifyBeforeCommit?: () => Promise<void>): Promise<WriteIdentity> {
    return this.importRows(rowsOf(documents), manifestSha256, id, verifyBeforeCommit);
  }
}
