import type { StorageDomainSchema } from '../../storage/contract.js';
import { refuse, rowDomain, type RowStore } from '../../storage/row-commands.js';
import { object } from '../../storage/rows.js';
import { retentionSchema } from './storage-schema.js';
import { retentionFormat, validateRow, type RetentionRow } from './storage-codec.js';

const retentionStore: RowStore<RetentionRow> = {
  ...retentionFormat, schema: retentionSchema, prefix: 'retention', rowTable: 'retention_metadata', modes: ['update'],
  columns(row) {
    validateRow(row);
    const parsed = JSON.parse(row.json), value = object(row.kind === 'observation' ? parsed[1] : parsed);
    return {
      phase: row.kind === 'entry' && typeof value.phase === 'string' ? value.phase : null,
      archive_revision: row.kind === 'policy' ? Number(value.archiveRevision) : null,
      inactive_since: row.kind === 'observation' ? String(value.since) : null,
    };
  },
  write(_context, _request, apply) {
    apply((row, previous) => {
      if (!row.remove || !previous) return;
      if (row.kind === 'entry' && !['planned', 'blocked-provider'].includes(String(object(JSON.parse(previous.json)).phase))) refuse('Retention metadata removal phase is protected.');
      if (row.kind === 'journal' || row.kind === 'observations') refuse('Cannot remove retention document metadata.');
    });
    return {};
  },
};
/** The same tables and commands under another cutover contract. */
export const retentionDomainFor = (schema: StorageDomainSchema) => rowDomain(retentionStore, schema);
export const retentionDomain = retentionDomainFor(retentionSchema);
