import type { Run, RunInstructions } from '../../shared/types.js';
import { isCreatedSession, isSavedRun, UUID, type CreatedSession } from './saved-state.js';
import { checkedInstructions } from './turn-notes.js';
import { canonical, object, rowKey, type RowChange, type RowFormat } from '../storage/rows.js';

export { canonical };

export const RUN_SOURCE_BYTES = 64 * 1024 * 1024;
export const RUN_DEPENDENCY_BYTES = 12_000_000;
// Six times raw JSON bounds finite numeric canonicalization, which adds nothing to escape; escaping a row's
// text for its transfer line at most doubles the rest.
export const RUN_INTENT_BYTES = 6 * (RUN_SOURCE_BYTES + 2 * RUN_DEPENDENCY_BYTES) + 1024 * 1024;
export const runsFormat: RowFormat = { scope: 'runs', label: 'Runs', moved: 'Runs authority or current generation changed.', intentBytes: RUN_INTENT_BYTES, collection: ['kind'], order: 'insertion' };
export interface RunDocuments { runs: Run[]; created: CreatedSession[]; instructions: Record<string, RunInstructions> }
export type RunRowKind = 'run' | 'created' | 'instruction';
/** The collections in the order documents list them. */
export const RUN_ROW_KINDS: readonly RunRowKind[] = ['created', 'run', 'instruction'];
export interface RunRow { kind: RunRowKind; id: string; json: string }
export type RunChange = RowChange<RunRow>;
export function validateRow(row: RunRow): void {
  if (typeof row.id !== 'string' || typeof row.json !== 'string') throw new Error('Invalid run storage row.');
  const value: unknown = JSON.parse(row.json);
  if (canonical(value) !== row.json) throw new Error('Run storage row is not canonical JSON.');
  if (row.kind === 'run') {
    if (!isSavedRun(value) || value.id !== row.id) throw new Error('Invalid saved run.');
    const data = object(value);
    for (const key of ['needsInstructions', 'keepQueued', 'retain']) if (key in data && data[key] !== true) throw new Error('Unknown run restoration marker.');
    if ('instructions' in data || 'approvals' in data || 'canSteer' in data || 'steerBlocked' in data) throw new Error('Live-only run fields cannot enter storage.');
  } else if (row.kind === 'created') {
    if (!isCreatedSession(value) || value.session.id !== row.id) throw new Error('Invalid created session.');
  } else if (row.kind === 'instruction') {
    if (!UUID.test(row.id)) throw new Error('Invalid instruction run ID.');
    const instructions = object(value);
    if (instructions.required !== undefined && typeof instructions.required !== 'boolean') throw new Error('Unknown required instructions marker.');
    checkedInstructions(value as RunInstructions);
  } else throw new Error('Unknown run storage row kind.');
}
export function rowsOf(documents: RunDocuments): RunRow[] {
  if (!Array.isArray(documents.runs) || !Array.isArray(documents.created)) throw new Error('Invalid run documents.');
  object(documents.instructions);
  const rows: RunRow[] = [
    ...documents.created.map(value => ({ kind: 'created' as const, id: value?.session?.id, json: canonical(value) })),
    ...documents.runs.map(value => ({ kind: 'run' as const, id: value?.id, json: canonical(value) })),
    ...Object.entries(documents.instructions).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, value]) => ({ kind: 'instruction' as const, id, json: canonical(value) })),
  ];
  const keys = new Set<string>();
  for (const row of rows) { validateRow(row); const key = rowKey(runsFormat, row); if (keys.has(key)) throw new Error('Duplicate run storage identity.'); keys.add(key); }
  for (const [name, bytes] of [['runs', RUN_SOURCE_BYTES], ['created', RUN_DEPENDENCY_BYTES], ['instructions', RUN_DEPENDENCY_BYTES]] as const) {
    if (Buffer.byteLength(canonical(documents[name])) > 6 * bytes) throw new Error(`Current ${name} exceeds its lossless canonical source allowance.`);
  }
  return rows;
}
export function documentsOf(rows: readonly RunRow[]): RunDocuments {
  const documents: RunDocuments = { runs: [], created: [], instructions: {} };
  for (const row of rows) {
    validateRow(row);
    if (row.kind === 'run') documents.runs.push(JSON.parse(row.json));
    else if (row.kind === 'created') documents.created.push(JSON.parse(row.json));
    else Object.defineProperty(documents.instructions, row.id, { value: JSON.parse(row.json), enumerable: true, configurable: true, writable: true });
  }
  rowsOf(documents);
  return documents;
}
/** Validate raw JSON without executing restart reconciliation, truncation, pruning or origin upgrades. */
export function parseRunDocuments(raw: { runs: Buffer; created: Buffer; instructions: Buffer }, current = false): RunDocuments {
  for (const [key, limit] of [['runs', RUN_SOURCE_BYTES], ['created', RUN_DEPENDENCY_BYTES], ['instructions', RUN_DEPENDENCY_BYTES]] as const) {
    if (raw[key].length > limit * (current ? 6 : 1)) throw new Error(`Runs ${key} source is too large.`);
    if (!Buffer.from(raw[key].toString('utf8')).equals(raw[key])) throw new Error('Runs source is not lossless UTF-8.');
  }
  const documents = Object.fromEntries(Object.entries(raw).map(([key, bytes]) => [key, JSON.parse(bytes.toString('utf8'))])) as unknown as RunDocuments;
  rowsOf(documents);
  return documents;
}
