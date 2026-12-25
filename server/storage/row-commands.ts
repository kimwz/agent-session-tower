import type { SQLInputValue } from 'node:sqlite';
import type { StorageDomainSchema } from './contract.js';
import { defineStorageDomain, type DomainCommand, type DomainReadContext, type DomainWriteContext, type StorageDomain } from './domain.js';
import { canonical, object, replacesRows, requestDigest, rowKey, rowsDigest, sha256, ROW_CHUNK_BYTES, ROW_STAGE_COUNT, ROW_STAGE_INTENTS, type RowFormat, type RowHead, type RowRequest, type StoredRow } from './rows.js';
import { strandedStageCommands } from './stranded-stage-commands.js';
import { authorityOf, type AuthorityRow } from './thread/authority.js';

type SentRow = StoredRow & { previousSha256: string | null; remove?: boolean; [detail: string]: unknown };
/** What a domain adds to a write: columns of its state row, and details of the answer its receipt keeps. */
export interface WriteDetails { state?: Record<string, SQLInputValue>; answer?: Record<string, unknown> }
export interface RowStore<Row extends StoredRow> extends RowFormat {
  schema: StorageDomainSchema;
  /** Names the domain's `<prefix>_state`, `<prefix>_stages` and `<prefix>_stage_chunks`. */
  prefix: Parameters<typeof strandedStageCommands>[0];
  rowTable: string;
  modes: readonly string[];
  /** Refuses an invalid row, and answers the columns kept beside its JSON. */
  columns(row: Row): Record<string, SQLInputValue>;
  /**
   * The domain's own rules around one write. `apply` writes the guarded rows, calling `written` after each; whatever
   * this refuses, before or after them, undoes the whole write, since it all happens in the command's transaction.
   */
  write?(context: DomainWriteContext, request: RowRequest, apply: (written?: (row: Row & SentRow, previous: Row | undefined) => void) => void): WriteDetails;
  commands?: Record<string, DomainCommand>;
}

export function refuse(message: string): never { throw new Error(message); }
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > max) refuse('Invalid storage bound.');
  return Number(value);
}
const list = (names: readonly string[], each: (name: string) => string, separator = ',') => names.map(each).join(separator);
const where = (names: readonly string[]) => list(names, name => `${name} = ?`, ' AND ');
function chunkOf(data: unknown, length?: number): Buffer {
  const bytes = Buffer.from(String(data), 'base64');
  if (bytes.toString('base64') !== data || !bytes.length || bytes.length > ROW_CHUNK_BYTES || length !== undefined && bytes.length !== length) refuse('Invalid storage chunk.');
  return bytes;
}

type StoreTables = Pick<RowStore<StoredRow>, 'scope' | 'label' | 'moved' | 'schema' | 'prefix' | 'rowTable'>;
export function rowHead(context: DomainReadContext, store: StoreTables): RowHead {
  const { label, schema: { preparation } } = store;
  const marker = context.prepare('SELECT * FROM domain_imports WHERE domain = ?').get(store.scope) as unknown as AuthorityRow | undefined;
  const state = context.prepare(`SELECT revision FROM ${store.prefix}_state WHERE singleton = 1`).get() as { revision: number } | undefined;
  const authority = marker ? authorityOf(marker) : null;
  if (authority) {
    if (!['database', 'legacy-exported'].includes(authority.authority) || authority.readerContract !== preparation.readerContract || authority.writerContract !== preparation.writerContract
      || !Number.isSafeInteger(authority.generation) || authority.generation < 1) refuse(`Unknown ${store.scope} authority contract.`);
    if (!state || !Number.isSafeInteger(state.revision) || state.revision < 1) refuse(`Imported ${store.scope} state is missing or malformed.`);
  } else if (state || context.prepare(`SELECT 1 FROM ${store.rowTable} LIMIT 1`).get()) refuse(`${label} rows exist without authority.`);
  const storage = context.prepare("SELECT value FROM storage_meta WHERE key = 'storage_id'").get() as { value: string } | undefined;
  if (!storage) refuse('Missing storage identity.');
  return { storageId: storage.value, authority, revision: state?.revision ?? null };
}
/** Refuses a read or write made for another revision or generation than the current one. */
export function requireCurrent(context: DomainReadContext, store: StoreTables, expected: Record<string, unknown>): RowHead {
  const head = rowHead(context, store);
  if (head.authority?.authority !== 'database' || head.revision !== expected.revision || head.authority.generation !== expected.generation) refuse(store.moved);
  return head;
}

export function putRow<Row extends StoredRow>(context: DomainWriteContext, store: RowStore<Row>, row: Row): void {
  const columns = store.columns(row), key = [...store.collection, 'id'], owned = store.order === 'owner';
  const collection = store.collection.map(column => row[column]!);
  const ordinal = owned ? integer(row.ordinal)
    : (context.prepare(`SELECT coalesce(max(ordinal), -1) + 1 AS n FROM ${store.rowTable} WHERE ${where(store.collection)}`).get(...collection) as { n: number }).n;
  const names = [...key, 'ordinal', 'json', ...Object.keys(columns)];
  context.prepare(`INSERT INTO ${store.rowTable} (${names.join(',')}) VALUES (${list(names, () => '?')})
    ON CONFLICT(${key.join(',')}) DO UPDATE SET ${list(names.filter(name => !key.includes(name) && (owned || name !== 'ordinal')), name => `${name} = excluded.${name}`)}`)
    .run(...collection, row.id, ordinal, row.json, ...Object.values(columns));
}

/** The commands of one row store. `schema` may carry another cutover than the store's own (fixtures); its tables may not differ. */
export function rowDomain<Row extends StoredRow>(store: RowStore<Row>, schema = store.schema): StorageDomain {
  const { label, prefix, rowTable, collection } = store, stages = `${prefix}_stages`, chunks = `${prefix}_stage_chunks`;
  if (schema.domain !== store.scope || canonical([schema.migrations, schema.preparation]) !== canonical([store.schema.migrations, store.schema.preparation])) throw new Error(`${label} schema/contract mismatch.`);
  const selected = [...collection, 'id', 'ordinal', 'json'].join(','), byKey = `SELECT ${selected} FROM ${rowTable} WHERE ${where([...collection, 'id'])}`;
  const identified = (payload: unknown) => {
    const input = object(payload), intent = String(input.intent);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(intent) || !/^[0-9a-f]{64}$/.test(String(input.sha256))) refuse(`Invalid ${store.scope} intent.`);
    return { input, intent, sha256: String(input.sha256) };
  };
  const stageOf = (context: DomainWriteContext, payload: unknown) => {
    const intent = String(object(payload).intent);
    const stage = context.prepare(`SELECT * FROM ${stages} WHERE intent = ?`).get(intent) as { intent: string; owner_epoch: number; chunks: number; bytes: number; sha256: string } | undefined;
    if (!stage || stage.owner_epoch !== context.ownerEpoch) refuse(`Unknown ${store.scope} stage owner.`);
    return stage;
  };

  /** One whole intent: its fence, its guarded rows, the domain's rules and the next revision. */
  function write(context: DomainWriteContext, bytes: Buffer, intentSha256: string): Record<string, unknown> {
    if (sha256(bytes) !== intentSha256) refuse(`${label} intent hash mismatch.`);
    const end = bytes.indexOf(10), body = bytes.subarray(end + 1);
    if (end < 0 || body.length && body[body.length - 1] !== 10) refuse(`Incomplete ${store.scope} intent.`);
    const { revision, generation, requestSha256, manifestSha256, documentsSha256, ...request } = object(JSON.parse(bytes.subarray(0, end).toString('utf8'))) as Record<string, unknown> & RowRequest;
    let previousRevision = 0;
    if (request.mode === 'import') {
      if (rowHead(context, store).authority || revision !== null || generation !== null) refuse(`${label} authority exists; JSON reimport is forbidden.`);
      context.authority.markImported({ manifestSha256: String(manifestSha256 ?? '') });
    } else {
      previousRevision = requireCurrent(context, store, { revision, generation }).revision!;
      if (!store.modes.includes(request.mode)) refuse(`Unknown ${store.scope} write mode.`);
    }
    if (requestDigest(request, [body]) !== requestSha256) refuse(`${label} canonical request hash mismatch.`);
    const apply: Parameters<NonNullable<typeof store.write>>[2] = written => {
      const replacing = replacesRows(request.mode), seen = new Set<string>();
      if (replacing) context.prepare(`DELETE FROM ${rowTable}`).run();
      for (let start = 0; start < body.length;) {
        const next = body.indexOf(10, start) + 1, line = body.subarray(start, next), text = line.toString('utf8');
        start = next;
        if (!Buffer.from(text).equals(line)) refuse(`${label} intent row is not lossless UTF-8.`);
        const row = object(JSON.parse(text)) as unknown as Row & SentRow, key = rowKey(store, row);
        if (seen.has(key)) refuse(`Duplicate ${store.scope} intent row.`);
        // Replacing an ordered collection removes a row and writes it again; its guard then sees no row.
        if (row.remove !== true) seen.add(key);
        const values = [...collection.map(column => String(row[column])), String(row.id)];
        const previous = context.prepare(byKey).get(...values) as unknown as Row | undefined;
        if (row.previousSha256 === null ? previous : !previous || sha256(previous.json) !== row.previousSha256) refuse(`${label} row changed before guarded write.`);
        if (row.remove === true) {
          if (replacing || !previous) refuse(`Invalid ${store.scope} deletion.`);
          store.columns(row);
          context.prepare(`DELETE FROM ${rowTable} WHERE ${where([...collection, 'id'])}`).run(...values);
        } else putRow(context, store, row);
        written?.(row, previous);
      }
      if (replacing && rowsDigest(store, context.prepare(`SELECT ${selected} FROM ${rowTable} ORDER BY rowid`).iterate() as unknown as Iterable<StoredRow>) !== documentsSha256) refuse(`${label} restore/import row digest mismatch.`);
    };
    const details = store.write?.(context, request, apply) ?? (apply(), {});
    const state = { revision: previousRevision + 1, ...details.state }, names = Object.keys(state);
    context.prepare(`INSERT INTO ${prefix}_state (singleton,${names.join(',')}) VALUES (1,${list(names, () => '?')}) ON CONFLICT(singleton) DO UPDATE SET ${list(names, name => `${name} = excluded.${name}`)}`).run(...Object.values(state));
    return { revision: state.revision, generation: context.authority.current()!.generation, mode: request.mode, requestSha256, intentSha256, ...(documentsSha256 === undefined ? {} : { documentsSha256 }), ...details.answer };
  }

  return defineStorageDomain({ schema, commands: {
    head: { kind: 'read', run: context => rowHead(context, store) },
    ...strandedStageCommands(prefix),
    bootstrapHistory: { kind: 'read', run: context => context.prepare(`SELECT count(*) AS stages FROM ${stages}`).get() },
    keys: { kind: 'read', run(context, payload) {
      const input = object(payload); requireCurrent(context, store, input);
      return context.prepare(`SELECT ordinal,length(CAST(id AS BLOB)) AS idBytes,length(CAST(json AS BLOB)) AS bytes FROM ${rowTable} WHERE ${where(collection)} AND ordinal >= ? ORDER BY ordinal LIMIT 32`)
        .all(...collection.map(column => String(input[column])), integer(input.after));
    } },
    chunk: { kind: 'read', run(context, payload) {
      const input = object(payload); requireCurrent(context, store, input);
      if (input.field !== 'id' && input.field !== 'json') refuse(`Unknown ${store.scope} chunk field.`);
      const row = context.prepare(`SELECT substr(CAST(${input.field} AS BLOB),?,?) AS data FROM ${rowTable} WHERE ${where(collection)} AND ordinal = ?`)
        .get(integer(input.offset, store.intentBytes) + 1, ROW_CHUNK_BYTES, ...collection.map(column => String(input[column])), integer(input.ordinal)) as { data: Uint8Array } | undefined;
      if (!row) refuse(`Missing current ${store.scope} row.`);
      return Buffer.from(row.data).toString('base64');
    } },
    /** A whole intent of at most one chunk. It leaves no stage behind: either it committed, or nothing happened. */
    apply: { kind: 'write', run(context, payload) {
      const { input, sha256 } = identified(payload);
      return write(context, chunkOf(input.data), sha256);
    } },
    begin: { kind: 'write', run(context, payload) {
      const { input, intent, sha256 } = identified(payload);
      const bytes = integer(input.bytes, store.intentBytes), parts = integer(input.chunks);
      if (!bytes || parts !== Math.ceil(bytes / ROW_CHUNK_BYTES)) refuse(`Invalid ${store.scope} staging size.`);
      // Every owner epoch's reservations count: a residue is removed only by the explicit retirement at a worker's start.
      const reserved = context.prepare(`SELECT count(*) AS count,coalesce(sum(bytes),0) AS bytes FROM ${stages}`).get() as { count: number; bytes: number };
      if (reserved.count >= ROW_STAGE_COUNT || reserved.bytes + bytes > ROW_STAGE_INTENTS * store.intentBytes) refuse(`${label} staging reservation limit exceeded.`);
      context.prepare(`INSERT INTO ${stages} (intent,owner_epoch,bytes,sha256,chunks) VALUES (?,?,?,?,?)`).run(intent, context.ownerEpoch, bytes, sha256, parts);
      return { intent };
    } },
    stage: { kind: 'write', run(context, payload) {
      const stage = stageOf(context, payload), input = object(payload), part = integer(input.part, stage.chunks - 1);
      chunkOf(input.data, Math.min(ROW_CHUNK_BYTES, stage.bytes - part * ROW_CHUNK_BYTES));
      context.prepare(`INSERT INTO ${chunks} (intent,part,data) VALUES (?,?,?)`).run(stage.intent, part, String(input.data));
      return { intent: stage.intent, part };
    } },
    commit: { kind: 'write', run(context, payload) {
      const stage = stageOf(context, payload);
      const parts = context.prepare(`SELECT part,data FROM ${chunks} WHERE intent = ? ORDER BY part`).all(stage.intent) as { part: number; data: string }[];
      if (parts.length !== stage.chunks || parts.some((row, index) => row.part !== index)) refuse(`Incomplete ${store.scope} stage.`);
      const bytes = Buffer.concat(parts.map(row => Buffer.from(row.data, 'base64')));
      if (bytes.length !== stage.bytes) refuse(`${label} stage size mismatch.`);
      const answer = write(context, bytes, stage.sha256);
      context.prepare(`DELETE FROM ${stages} WHERE intent = ?`).run(stage.intent);
      return answer;
    } },
    ...store.commands,
  } });
}
