import { randomUUID } from 'node:crypto';
import type { StorageClient } from '../../storage/client.js';
import { RowRepository, type WriteIdentity } from '../../storage/row-repository.js';
import type { RowHead } from '../../storage/rows.js';
import { documentsOf, journalOf, retentionFormat, rowsOf, type JournalDocument, type RetentionChange, type RetentionDocuments, type RetentionRow, type RetentionRowKind } from './storage-codec.js';

const collections = (...kinds: RetentionRowKind[]) => kinds.map(kind => ({ kind }));
export class RetentionRepository extends RowRepository<RetentionRow> {
  constructor(storage: StorageClient) { super(storage, retentionFormat); }

  async exportCurrent(): Promise<{ documents: RetentionDocuments; head: RowHead }> {
    const { rows, head } = await this.readRows(collections('journal', 'observations', 'entry', 'policy', 'observation'));
    return { documents: documentsOf(rows), head };
  }
  /** Cold membership must remain available when only observation metadata is malformed. */
  async readCurrentJournal(): Promise<{ journal: JournalDocument; head: RowHead }> {
    const { rows, head } = await this.readRows(collections('journal', 'entry', 'policy'));
    return { journal: journalOf(rows), head };
  }
  async update(changes: readonly RetentionChange[], id = `retention-${randomUUID()}`): Promise<void> {
    if (!changes.length) { await this.head(); return; }
    await this.write({ id, request: { mode: 'update' }, rows: changes });
  }
  async importPrepared(documents: RetentionDocuments, manifestSha256: string, id: string, verifyBeforeCommit?: () => Promise<void>): Promise<WriteIdentity> {
    return this.importRows(rowsOf(documents), manifestSha256, id, verifyBeforeCommit);
  }
}
