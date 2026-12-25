import { createHash } from 'node:crypto';
import type { DomainAuthority } from './contract.js';

/**
 * A row store keeps one domain as JSON rows under one revision. Its writer sends a guarded batch of touched rows (an
 * intent): in one `apply` command when it fits one chunk, otherwise as `begin`, `stage` chunks and `commit`. This file
 * is what both sides of that transfer share; row-commands.ts is the storage thread's side, row-repository.ts the worker's.
 */
export const ROW_CHUNK_BYTES = 192 * 1024;
/** Unfinished staged intents one domain may hold at once, and their bytes in multiples of the domain's intent limit. */
export const ROW_STAGE_COUNT = 16;
export const ROW_STAGE_INTENTS = 2;

export interface StoredRow { channel?: string; kind: string; id: string; ordinal?: number; json: string }
/** `previous` is the stored JSON this write replaces, null for a row that must not exist yet. */
export type RowChange<Row extends StoredRow = StoredRow> = Row & { previous: string | null; remove?: boolean };
/** What a write is, apart from its rows and the revision it expects. Part of the command's identity. */
export interface RowRequest { mode: string; [detail: string]: unknown }
export interface RowHead { storageId: string; authority: DomainAuthority | null; revision: number | null }

export interface RowFormat {
  scope: string;
  /** The domain's name in errors. */
  label: string;
  /** The refusal of a read or write made for a revision or generation that is no longer current. */
  moved: string;
  /** Bytes of one whole intent, and of one whole export. */
  intentBytes: number;
  /** The columns that name one ordered collection of rows. */
  collection: readonly ('channel' | 'kind')[];
  /** Who numbers a collection's rows: their owner, or the store (a new row goes last and keeps its place). */
  order: 'owner' | 'insertion';
}

export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid stored object.');
  return value as Record<string, unknown>;
}
/** JSON with sorted keys: a stable identity in which unknown fields still count. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}

/** `import` creates the domain's authority and `restore` keeps it; both replace every row. */
export const replacesRows = (mode: string): boolean => mode === 'import' || mode === 'restore';
export const rowKey = (format: RowFormat, row: StoredRow): string => canonical([...format.collection.map(column => row[column]), row.id]);

/** The digest of a whole replacement, over the rows in the order they were sent, which is the order they are stored in. */
export function rowsDigest(format: RowFormat, rows: Iterable<StoredRow>): string {
  const hash = createHash('sha256');
  for (const row of rows) hash.update(canonical([...format.collection.map(column => row[column]), row.id, ...(format.order === 'owner' ? [row.ordinal] : [])])).update('\n').update(row.json).update('\n');
  return hash.digest('hex');
}
/** The same command ID may only repeat the same request with the same rows; the expected revision is not part of it. */
export function requestDigest(request: RowRequest, lines: Iterable<Uint8Array>): string {
  const hash = createHash('sha256').update(`${canonical(request)}\n`);
  for (const line of lines) hash.update(line);
  return hash.digest('hex');
}
/** One NDJSON line per row, as buffers: an intent can be longer than one JavaScript string. A guard travels as a hash. */
export function rowLines(format: RowFormat, rows: readonly (StoredRow | RowChange)[]): Buffer[] {
  let size = 0;
  return rows.map(row => {
    const { previous = null, ...sent } = row as RowChange;
    const line = Buffer.from(`${canonical({ ...sent, previousSha256: previous === null ? null : sha256(previous) })}\n`);
    size += line.length;
    if (size > format.intentBytes) throw new Error(`${format.label} intent exceeds its bounded lossless transfer allowance.`);
    return line;
  });
}
