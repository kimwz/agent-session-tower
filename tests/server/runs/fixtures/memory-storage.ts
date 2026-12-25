import { createHash } from 'node:crypto';
import type { StorageClient } from '../../../../server/storage/client.js';
import type { ReceiptLookup } from '../../../../server/storage/contract.js';
import { savedRows } from '../../../helpers/row-writes.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

type StoredRow = { kind: string; id: string; ordinal: number; json: string };
/** The runs' rows in memory, behind the commands RunsRepository sends; every write goes through `save` first. */
export class MemoryStorage {
  readonly rows: StoredRow[] = [];
  private readonly receipts = new Map<string, ReceiptLookup>();
  private revision = 1;
  save: (rows: ReturnType<typeof savedRows>, write: () => unknown) => Promise<unknown> = async (_rows, write) => write();
  readonly client = {
    gate: async () => ({ open: true, reasons: [] }),
    receipt: async (id: string) => this.receipts.get(id) ?? { found: false },
    read: async (_scope: string, query: string, at: { kind: string; after: number; ordinal: number; field: 'id' | 'json'; offset: number }) => {
      if (query === 'head') return { storageId: 'memory', authority: { authority: 'database', generation: 1 }, revision: this.revision };
      const rows = this.rows.filter(row => row.kind === at.kind);
      if (query === 'keys') return rows.filter(row => row.ordinal >= at.after).map(row => ({ ordinal: row.ordinal, idBytes: Buffer.byteLength(row.id), bytes: Buffer.byteLength(row.json) }));
      return Buffer.from(rows.find(row => row.ordinal === at.ordinal)![at.field]).subarray(at.offset, at.offset + 192 * 1024).toString('base64');
    },
    write: (scope: string, command: string, payload: { sha256: string }, commandId: string) => {
      const rows = savedRows([scope, command, payload]);
      return this.save(rows, () => {
        for (const row of rows) {
          const index = this.rows.findIndex(item => item.kind === row.kind && item.id === row.id);
          if (row.remove) { this.rows.splice(index, 1); continue; }
          const json = JSON.stringify(row.value);
          if (index >= 0) this.rows[index].json = json; else this.rows.push({ kind: row.kind, id: row.id, json, ordinal: this.rows.length ? this.rows.at(-1)!.ordinal + 1 : 1 });
        }
        this.revision++;
        this.receipts.set(commandId, { found: true, receipt: { commandId, scope, command, payloadSha256: sha256(JSON.stringify(payload)), ownerEpoch: 1, committedAt: new Date().toISOString(),
          result: { state: 'included', value: { intentSha256: payload.sha256, requestSha256: '', generation: 1, revision: this.revision } } } });
      });
    },
  } as unknown as StorageClient;
}
