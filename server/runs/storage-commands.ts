import type { StorageDomainSchema } from '../storage/contract.js';
import { refuse, rowDomain, type RowStore } from '../storage/row-commands.js';
import { object } from '../storage/rows.js';
import { linkTriggerAdmissions, type TriggerAdmissionLink } from '../triggers/storage-commands.js';
import { runsSchema } from './storage-schema.js';
import { runsFormat, RUN_SOURCE_BYTES, RUN_DEPENDENCY_BYTES, validateRow, type RunRow } from './storage-codec.js';

const runsStore: RowStore<RunRow> = {
  ...runsFormat, schema: runsSchema, prefix: 'runs', rowTable: 'runs_rows', modes: ['update', 'restore'],
  columns(row) {
    validateRow(row);
    const run = row.kind === 'run' ? object(JSON.parse(row.json)) : undefined;
    return { status: run ? String(run.status) : null, session_id: run ? String(run.sessionId) : null };
  },
  write(context, { mode, triggerLinks }, apply) {
    if (triggerLinks !== undefined) {
      if (mode !== 'update' || !Array.isArray(triggerLinks) || !triggerLinks.length || triggerLinks.length > 100) refuse('Invalid trigger link write mode.');
      const requests = new Set(triggerLinks.map(link => String(object(link).requestId)));
      // Inspect before row changes: removing an old run in this same intent cannot authorize replay.
      for (const row of context.prepare("SELECT json FROM runs_rows WHERE kind = 'run'").all() as { json: string }[])
        if (requests.has(String(object(JSON.parse(row.json)).autoPromptId))) refuse('Trigger request already admitted.');
    }
    const freshRuns: Record<string, unknown>[] = [];
    apply((row, previous) => { if (row.kind === 'run' && !previous) freshRuns.push(object(JSON.parse(row.json))); });
    const triggerAdmission = triggerLinks === undefined ? undefined : linkTriggerAdmissions(context, triggerLinks as TriggerAdmissionLink[], freshRuns);
    for (const [kind, limit] of [['run', RUN_SOURCE_BYTES], ['created', RUN_DEPENDENCY_BYTES], ['instruction', RUN_DEPENDENCY_BYTES]] as const) {
      const count = context.prepare('SELECT count(*) AS n,coalesce(sum(length(CAST(json AS BLOB))),0) AS bytes,coalesce(sum(length(CAST(id AS BLOB))),0) AS ids FROM runs_rows WHERE kind = ?').get(kind) as { n: number; bytes: number; ids: number };
      const size = count.bytes + Math.max(0, count.n - 1) + 2 + (kind === 'instruction' ? count.ids + 3 * count.n : 0);
      if (size > 6 * limit) refuse('Runs current state exceeds its lossless canonical allowance.');
    }
    return triggerAdmission ? { answer: { triggerAdmission } } : {};
  },
};
/** The same tables and commands under another cutover contract. */
export const runsDomainFor = (schema: StorageDomainSchema) => rowDomain(runsStore, schema);
export const runsDomain = runsDomainFor(runsSchema);
