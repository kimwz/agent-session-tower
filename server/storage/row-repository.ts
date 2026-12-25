import type { StorageClient } from './client.js';
import { StorageCommandError, type CommitDisposition, type ReceiptRecord } from './contract.js';
import { canonical, object, replacesRows, requestDigest, rowLines, rowsDigest, sha256, ROW_CHUNK_BYTES, type RowChange, type RowFormat, type RowHead, type RowRequest, type StoredRow } from './rows.js';

/** `staged`: the intent went through `begin`, `stage` and `commit` instead of one `apply`. */
export interface WriteIdentity { id: string; commandId: string; sha256: string; staged: boolean }
export interface PendingWrite extends WriteIdentity { attemptedCommandId: string; attemptedPayloadSha256: string; finalSent: boolean; error: unknown }
interface RowIntent<Row extends StoredRow> {
  id: string; request: RowRequest; rows: readonly (Row | RowChange<Row>)[];
  /** Refuse unless this is still the current revision. */
  expectedRevision?: number;
  /** Stage even an intent one `apply` could carry. */
  staged?: boolean;
  /** The source of a first import, and its last check right before the final command. */
  manifestSha256?: string; verifyBeforeCommit?: () => Promise<void>;
}
const FINAL = ['commit', 'apply'];
/** Tries of one fenced read, the first included. */
export const FENCE_ATTEMPTS = 3;

/**
 * One domain's only writer on the worker's storage client. A write whose answer was lost holds the domain here, also
 * across a reopen, until `resolvePending` reads its receipt; it is never sent again and gets no new ID.
 */
export class RowRepository<Row extends StoredRow, Head extends RowHead = RowHead> {
  private uncertain?: PendingWrite;
  private resolved?: CommitDisposition;
  lastIntent?: WriteIdentity;
  constructor(readonly storage: StorageClient, private readonly format: RowFormat) {}

  pending(): Readonly<PendingWrite> | undefined { return this.uncertain; }
  private async storageGate(): Promise<void> {
    const core = await this.storage.gate('core'), domain = await this.storage.gate(this.format.scope);
    if (!core.open || !domain.open) throw new StorageCommandError({ phase: 'command', code: 'not-ready', message: `${this.format.label} storage held: ${[...core.reasons, ...domain.reasons].join('; ')}`, disposition: 'not-committed', retryable: false });
  }
  async gate(): Promise<void> { if (this.uncertain) throw this.uncertain.error; await this.storageGate(); }
  /** Asked before a write starts and again right before its final command. */
  protected async writeGate(_request: RowRequest): Promise<void> { await this.gate(); }
  /** What callers see of a write whose result is unknown. */
  protected uncertainError(error: unknown): unknown { return error; }

  async head(): Promise<Head> {
    await this.gate();
    const head = await this.storage.read<Head>(this.format.scope, 'head', {});
    if (head.authority && head.authority.authority !== 'database') throw new StorageCommandError({ phase: 'command', code: 'authority-missing', message: `${this.format.label} legacy-exported authority requires explicit owner recovery; never reimport JSON.`, disposition: 'not-committed', retryable: false });
    return head;
  }
  async databaseAuthority(): Promise<boolean> { return (await this.head()).authority?.authority === 'database'; }
  /** The current head with the fence its revision and generation make for reads and writes. */
  protected async fence(): Promise<{ head: Head; fence: { revision: number; generation: number } }> {
    const head = await this.head();
    if (!head.authority || head.revision === null) throw new Error(`${this.format.label} has no imported SQL authority.`);
    return { head, fence: { revision: head.revision, generation: head.authority.generation } };
  }

  /** Restarts a read-only call whose fence a concurrent write moved; the last failure propagates. Never wrap a write. */
  protected async fenced<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await read(); }
      catch (error) { if (attempt >= FENCE_ATTEMPTS || ![this.format.moved, this.pagingMoved].includes((error as Error).message)) throw error; }
    }
  }
  private get pagingMoved(): string { return `${this.format.label} changed while paging current export.`; }

  /** Every row of the named collections as of one revision; a write committed meanwhile refuses the whole read. */
  protected async readRows(collections: readonly { channel?: string; kind: string }[]): Promise<{ rows: Row[]; head: Head }> {
    const { scope, intentBytes, order } = this.format, { head, fence } = await this.fence(), rows: Row[] = [];
    let total = 0;
    for (const collection of collections) for (let after = 0; ;) {
      const page = await this.storage.read<{ ordinal: number; idBytes: number; bytes: number }[]>(scope, 'keys', { ...fence, ...collection, after });
      if (!page.length) break;
      for (const { ordinal, idBytes, bytes } of page) {
        const read = async (field: 'id' | 'json', size: number) => {
          total += size;
          if (!Number.isSafeInteger(size) || size < 0 || total > intentBytes) throw new Error(`Current ${scope} export exceeds its bounded allowance.`);
          const chunks: Buffer[] = [];
          for (let offset = 0; offset < size; offset += ROW_CHUNK_BYTES) chunks.push(Buffer.from(await this.storage.read<string>(scope, 'chunk', { ...fence, ...collection, ordinal, field, offset }), 'base64'));
          const data = Buffer.concat(chunks), text = data.toString('utf8');
          if (data.length !== size || !Buffer.from(text).equals(data)) throw new Error(`Incomplete or malformed current ${scope} export.`);
          return text;
        };
        rows.push({ ...collection, id: await read('id', idBytes), ...(order === 'owner' ? { ordinal } : {}), json: await read('json', bytes) } as Row);
      }
      after = page[page.length - 1].ordinal + 1;
    }
    const last = await this.head();
    if (last.revision !== head.revision || last.authority?.generation !== head.authority!.generation) throw new Error(this.pagingMoved);
    return { rows, head };
  }

  /** Replaces every row of the current authority. The same ID with the same rows is the same restore. */
  protected async restoreRows(rows: readonly Row[], id: string, expectedGeneration?: number): Promise<WriteIdentity> {
    const { fence } = await this.fence();
    if (expectedGeneration !== undefined && fence.generation !== expectedGeneration) throw new Error(`${this.format.label} restore belongs to another authority generation.`);
    return this.write({ id, request: { mode: 'restore' }, rows });
  }
  /** The domain's first authority. Refused once it has one, and by a build whose manifest has no cutover for it. */
  protected async importRows(rows: readonly Row[], manifestSha256: string, id: string, verifyBeforeCommit?: () => Promise<void>): Promise<WriteIdentity> {
    if (!this.storage.context?.manifest.domains.find(domain => domain.scope === this.format.scope)?.cutover) throw new Error(`${this.format.label} preparation has no cutover contract.`);
    if ((await this.head()).authority) throw new Error(`${this.format.label} authority exists; JSON reimport is forbidden.`);
    return this.write({ id, request: { mode: 'import' }, rows, manifestSha256, verifyBeforeCommit });
  }

  /** One guarded batch, whole or not at all. An ID that already committed the same request answers without writing. */
  protected async write({ id, request, rows, expectedRevision, staged: mustStage, manifestSha256, verifyBeforeCommit }: RowIntent<Row>): Promise<WriteIdentity> {
    const { scope, label } = this.format, commandId = `${id}-commit`;
    await this.writeGate(request);
    const lines = rowLines(this.format, rows), requestSha256 = requestDigest(request, lines);
    const committed = await this.storage.receipt(commandId);
    if (committed.found) {
      const answer = this.finalAnswer(committed.receipt);
      if (answer.requestSha256 !== requestSha256 || request.mode !== 'import' && answer.generation !== (await this.fence()).fence.generation) throw new Error(`${label} command ID conflicts with another canonical payload.`);
      return { id, commandId, sha256: answer.intentSha256, staged: committed.receipt.command === 'commit' };
    }
    const fence = request.mode === 'import' ? { revision: null, generation: null, manifestSha256 } : (await this.fence()).fence;
    if (expectedRevision !== undefined && fence.revision !== expectedRevision) throw new Error(`${label} changed after admission readback; draft was not saved.`);
    const header = { ...request, ...fence, requestSha256, ...(replacesRows(request.mode) ? { documentsSha256: rowsDigest(this.format, rows) } : {}) };
    const bytes = Buffer.concat([Buffer.from(`${canonical(header)}\n`), ...lines]);
    const identity = { id, commandId, sha256: sha256(bytes), staged: mustStage === true || bytes.length > ROW_CHUNK_BYTES };
    this.resolved = undefined; this.lastIntent = identity;
    const send = async (command: string, payload: unknown, sentId: string) => {
      try { await this.storage.write(scope, command, payload, sentId); }
      catch (error) {
        // Structural, not instanceof: a client loaded from another bundle has its own error class.
        const disposition = (error as { disposition?: CommitDisposition } | undefined)?.disposition;
        if (disposition !== 'unknown' && disposition !== 'committed') throw error;
        this.uncertain = { ...identity, attemptedCommandId: sentId, attemptedPayloadSha256: sha256(JSON.stringify(payload)), finalSent: FINAL.includes(command), error: this.uncertainError(error) };
        throw this.uncertain.error;
      }
    };
    const chunk = (part: number) => bytes.subarray(part * ROW_CHUNK_BYTES, (part + 1) * ROW_CHUNK_BYTES).toString('base64');
    if (identity.staged) {
      const chunks = Math.ceil(bytes.length / ROW_CHUNK_BYTES);
      await send('begin', { intent: id, bytes: bytes.length, sha256: identity.sha256, chunks }, `${id}-begin`);
      for (let part = 0; part < chunks; part++) await send('stage', { intent: id, part, data: chunk(part) }, `${id}-${part}`);
    }
    await verifyBeforeCommit?.();
    await this.writeGate(request);
    if (identity.staged) await send('commit', { intent: id }, commandId);
    else await send('apply', { intent: id, sha256: identity.sha256, data: chunk(0) }, commandId);
    return identity;
  }
  /** What a final command's receipt says it wrote; any other receipt under that ID proves nothing. */
  private finalAnswer(receipt: ReceiptRecord): { requestSha256: string; intentSha256: string; generation: number; revision: number } {
    const answer = receipt.result.state === 'included' ? object(receipt.result.value) : {};
    if (receipt.scope !== this.format.scope || !FINAL.includes(receipt.command) || typeof answer.intentSha256 !== 'string') throw new Error(`${this.format.label} receipt cannot be verified.`);
    return answer as unknown as ReturnType<RowRepository<Row>['finalAnswer']>;
  }

  /**
   * Settles the uncertain write from its receipt, while everything else here stays held. The storage must have been
   * reopened and prepared first: only then does a missing receipt mean the write was not committed. A receipt of
   * `begin` or `stage` changed no row, because the final command was never sent.
   */
  async resolvePending(): Promise<CommitDisposition> {
    const pending = this.uncertain, { scope, label } = this.format;
    if (!pending) { if (this.resolved) return this.resolved; throw new Error(`No uncertain ${scope} intent to resolve.`); }
    await this.storageGate();
    const lookup = await this.storage.receipt(pending.attemptedCommandId);
    if (lookup.found && (lookup.receipt.scope !== scope || lookup.receipt.payloadSha256 !== pending.attemptedPayloadSha256)) throw new Error(`${label} receipt identity/hash conflict.`);
    const committed = lookup.found && pending.finalSent;
    if (committed) {
      const answer = this.finalAnswer(lookup.receipt), head = await this.storage.read<RowHead>(scope, 'head', {});
      if (answer.intentSha256 !== pending.sha256) throw new Error(`${label} receipt identity/hash conflict.`);
      if (head.authority?.authority !== 'database' || head.authority.generation !== answer.generation || head.revision === null || head.revision < answer.revision) throw new Error(`${label} receipt is not of the current authority.`);
    }
    this.uncertain = undefined;
    return this.resolved = committed ? 'committed' : 'not-committed';
  }
}
