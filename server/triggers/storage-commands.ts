import type { StorageDomainSchema } from '../storage/contract.js';
import type { DomainReadContext, DomainWriteContext } from '../storage/domain.js';
import { putRow, refuse, rowDomain, rowHead, type RowStore } from '../storage/row-commands.js';
import { object, sha256, type RowHead } from '../storage/rows.js';
import type { EngineState } from './state.js';
import { triggersSchema } from './storage-schema.js';
import { canonical, triggersFormat, WRAPPER_BYTES, ACCEPT_TRIGGER_BYTES, MAX_TRIGGER_BYTES, projectedJson, rowCost, validateRow, type TriggerRow } from './storage-codec.js';

export interface TriggersHead extends RowHead { logicalBytes: number | null }
export type TriggerWriteMode = 'grow' | 'settle';
/** Worker-private fence; never parsed from a public request. */
export interface TriggerAdmissionLink { storageId: string; generation: number; revision: number; eventId: string; requestId: string; eventSha256: string }
/** Fixed domain operation on the runs command's connection and transaction. */
export function linkTriggerAdmissions(context: DomainWriteContext, links: readonly TriggerAdmissionLink[], runs: readonly Record<string, unknown>[]): { revision: number; generation: number } {
  if (!links.length || links.length > 100) refuse('Invalid trigger admission count.');
  const state = rowHead(context,triggersStore), seen = new Set<string>();
  for (const link of links) {
    if (state.storageId !== link.storageId || state.authority?.authority !== 'database' || state.authority.generation !== link.generation || state.revision !== link.revision) refuse('Trigger admission authority fence changed.');
    if (seen.has(link.eventId)) refuse('Duplicate trigger admission event.'); seen.add(link.eventId);
    const row = context.prepare("SELECT kind,id,ordinal,json FROM triggers_rows WHERE kind = 'events' AND id = ?").get(link.eventId) as unknown as TriggerRow | undefined;
    if (!row || sha256(row.json) !== link.eventSha256) refuse('Trigger admission event changed.');
    const otherEvents = context.prepare("SELECT json FROM triggers_rows WHERE kind = 'events' AND id != ?").all(link.eventId) as { json: string }[];
    if (otherEvents.some(item => object(JSON.parse(item.json)).requestId === link.requestId)) refuse('Trigger request belongs to another event.');
    const event = object(JSON.parse(row.json)), input = object(event.input), target = object(input.target);
    const candidates = runs.filter(run => run.autoPromptId === link.requestId);
    if (candidates.length !== 1) refuse('Trigger admission needs one fresh run.');
    const run = candidates[0], origin = object(run.origin);
    if (event.id !== link.eventId || event.requestId !== link.requestId || event.status !== 'claimed' || input.handler === 'coordinator' || input.remote !== undefined || input.untrustedInput === true || target.node !== 'local' || target.mode !== 'session'
      || run.status !== 'queued' || run.sessionId !== target.sessionId || origin.kind !== 'trigger' || origin.triggerId !== event.triggerId || origin.eventId !== event.id || origin.controllerId !== undefined) refuse('Invalid local session trigger admission.');
    if (run.needsInstructions === true && !context.prepare("SELECT 1 FROM runs_rows WHERE kind = 'instruction' AND id = ?").get(String(run.id))) refuse('Trigger admission instructions are incomplete.');
    const duplicates = context.prepare("SELECT id,json FROM runs_rows WHERE kind = 'run' AND id != ?").all(String(run.id)) as { id: string; json: string }[];
    if (duplicates.some(item => object(JSON.parse(item.json)).autoPromptId === link.requestId)) refuse('Trigger request already admitted.');
    const json = canonical({ ...event,status: 'running',updatedAt: context.now,dispatch: { runId: run.id,sessionId: run.sessionId } });
    putRow(context,triggersStore,{ ...row,json }); recost(context,{ ...row,json },{});
  }
  const size = budget(context,MAX_TRIGGER_BYTES);
  const revision = state.revision! + 1;
  context.prepare('UPDATE triggers_state SET revision = ?,logical_bytes = ? WHERE singleton = 1').run(revision,size);
  return { revision,generation: state.authority!.generation };
}
function recost(context: DomainWriteContext, row: TriggerRow, ledger: EngineState['onceConsumed']): void {
  context.prepare('UPDATE triggers_rows SET logical_bytes = ? WHERE kind = ? AND id = ?').run(rowCost(row,projectedJson(row,ledger)),row.kind,row.id);
}
const storedBytes = (context: DomainReadContext) => (context.prepare('SELECT logical_bytes FROM triggers_state WHERE singleton = 1').get() as { logical_bytes: number } | undefined)?.logical_bytes;
/** The logical size after this write; past `limit` it may only shrink. */
function budget(context: DomainWriteContext, limit: number): number {
  const groups = context.prepare('SELECT kind,count(*) AS n,sum(logical_bytes) AS bytes FROM triggers_rows GROUP BY kind').all() as { kind: string; n: number; bytes: number }[];
  const size = WRAPPER_BYTES + groups.reduce((sum,row) => sum + row.bytes + (row.kind === 'settings' ? 0 : Math.max(0,row.n - 1)),0);
  if (size > limit && size > (storedBytes(context) ?? 0)) refuse('Trigger logical history is full.');
  return size;
}
/** A restore may add history, but never take back what shows that a trigger already ran. */
function requireEvidence(context: DomainWriteContext, evidence: readonly TriggerRow[]): void {
  const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
  for (const previous of evidence) {
    const row = context.prepare('SELECT json FROM triggers_rows WHERE kind = ? AND id = ?').get(previous.kind,previous.id) as { json: string } | undefined;
    const old = JSON.parse(previous.json), next = row ? JSON.parse(row.json) : undefined;
    if (previous.kind === 'onceConsumed' || previous.kind === 'fired' || previous.kind === 'recentFires') {
      if (!row || !same(old,next)) refuse('Restore would retreat trigger execution evidence.');
    } else if (previous.kind === 'events') {
      if (!next || ['requestId','dedupKey','triggerId','status','claimedAt','dispatch','issueActions'].some(key => !same(old[key],next[key])))
        refuse('Restore would retreat trigger dispatch or cancellation evidence.');
    } else if (['polling','github','lastSlot','turnedOffAt'].some(key => old[key] !== undefined && !same(old[key],next?.[key])))
      refuse('Restore would retreat trigger cursor execution evidence.');
  }
}
const triggersStore: RowStore<TriggerRow> = {
  ...triggersFormat,schema: triggersSchema,prefix: 'triggers',rowTable: 'triggers_rows',modes: ['grow','settle','restore'],
  columns(row) {
    validateRow(row);
    const value = JSON.parse(row.json);
    return {
      // Priced below, once this write's own changes to the consumption ledger are known.
      logical_bytes: 0,
      trigger_id: ['triggers','tombstones','revisions'].includes(row.kind) ? row.id : row.kind === 'events' ? value.triggerId : null,
      status: row.kind === 'events' ? value.status : null,
    };
  },
  write(context,{ mode },apply) {
    const evidence = mode === 'restore' ? context.prepare("SELECT kind,id,ordinal,json FROM triggers_rows WHERE kind IN ('onceConsumed','fired','events','cursors','recentFires')").all() as unknown as TriggerRow[] : [];
    const currentEventIds = new Set(evidence.filter(row => row.kind === 'events').map(row => row.id));
    const changed: TriggerRow[] = [], consumed = new Set<string>();
    apply((row,previous) => {
      if (previous && previous.ordinal !== row.previousOrdinal) refuse('Triggers row changed before guarded write.');
      // Absence after pruning proves nothing about whether an event was already dispatched.
      if (mode === 'restore' && row.kind === 'events' && !currentEventIds.has(row.id) && ['queued','claimed','running'].includes(JSON.parse(row.json).status))
        refuse('Restore would resurrect an absent unfinished trigger event.');
      if (row.kind === 'onceConsumed') consumed.add(row.id);
      if (!row.remove) changed.push(row);
    });
    requireEvidence(context,evidence);
    // Recompute only changed rows and definitions affected by changed independent consumption.
    const ledger = consumed.size || changed.some(row => ['triggers','tombstones','revisions'].includes(row.kind))
      ? Object.fromEntries((context.prepare("SELECT id,json FROM triggers_rows WHERE kind = 'onceConsumed'").all() as { id: string; json: string }[]).map(row => [row.id,JSON.parse(row.json)])) : {};
    const affected = new Map(changed.map(row => [canonical([row.kind,row.id]),row]));
    for (const id of consumed) for (const row of context.prepare(`SELECT kind,id,ordinal,json FROM triggers_rows WHERE trigger_id = ? AND kind IN ('triggers','tombstones')
      UNION ALL SELECT kind,id,ordinal,json FROM triggers_rows WHERE kind = 'revisions' AND EXISTS (SELECT 1 FROM json_each(triggers_rows.json) WHERE json_extract(value,'$.id') = ?)`).all(id,id) as unknown as TriggerRow[]) affected.set(canonical([row.kind,row.id]),row);
    for (const row of affected.values()) recost(context,row,ledger);
    const groups = context.prepare('SELECT kind,count(*) AS n,count(DISTINCT ordinal) AS distinct_n,min(ordinal) AS low,max(ordinal) AS high FROM triggers_rows GROUP BY kind').all() as { kind: string; n: number; distinct_n: number; low: number; high: number }[];
    if (groups.find(row => row.kind === 'settings')?.n !== 1 || groups.some(row => row.low !== 0 || row.high !== row.n - 1 || row.distinct_n !== row.n)) refuse('Invalid trigger collection order or settings.');
    return { state: { logical_bytes: budget(context,mode === 'import' ? Infinity : mode === 'grow' ? ACCEPT_TRIGGER_BYTES : MAX_TRIGGER_BYTES) } };
  },
  commands: { head: { kind: 'read',run: (context): TriggersHead => ({ ...rowHead(context,triggersStore),logicalBytes: storedBytes(context) ?? null }) } },
};
/** The same tables and commands under another cutover contract. */
export const triggersDomainFor = (schema: StorageDomainSchema) => rowDomain(triggersStore,schema);
export const triggersDomain = triggersDomainFor(triggersSchema);
