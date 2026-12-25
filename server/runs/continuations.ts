import { randomUUID } from 'node:crypto';
import type { Run } from '../../shared/types.js';
import { FINISHED } from './run-records.js';

/**
 * Whether this continuation goes on with the work of the run it comes after, as Tower's own do: after a forced update,
 * an approved permission or a usage limit. Everything that follows a run follows it into these; an agent's own wakeup
 * and a background recovery are work of their own.
 */
export function carriesOn(scheduled: Run['scheduled']): scheduled is NonNullable<Run['scheduled']> {
  return scheduled?.resume === 'update' || scheduled?.resume === 'permission' || scheduled?.resume === 'limit';
}

/** Heartbeat authority follows only this same-session managed work; incomplete ancestry is unknown. */
export function heartbeatRunLineage(runs: readonly Run[], run: Run): Run[] | undefined {
  const lineage: Run[] = [];
  let current: Run | undefined = run;
  while (current) {
    if (lineage.length >= 32 || lineage.some(item => item.id === current!.id) || current.sessionId !== run.sessionId) return undefined;
    lineage.push(current);
    const parent: string | undefined = current.steering?.state === 'delivered' ? current.steering.targetRunId
      : carriesOn(current.scheduled) ? current.scheduled.afterRunId : undefined;
    if (!parent) return lineage;
    current = runs.find(item => item.id === parent);
    if (!current) return undefined;
  }
  return lineage;
}
/** A latest continuation/steering must not hide an explicit stop in the work it carries on. */
export function heartbeatRunProtected(runs: readonly Run[], run: Run | undefined): boolean {
  if (!run) return false;
  const lineage = heartbeatRunLineage(runs, run);
  return !lineage || lineage.some(item => item.ownerStopped);
}

/**
 * The runs that carried on what `id` began, in order: a turn a forced worker update or a usage limit ended goes on in
 * Tower's continuation for it (see carriesOn), possibly more than once. Until a run is over it speaks for itself, and
 * so it does when the continuation was taken back before it started. The run's own record may have left the history.
 */
export function continuationsOf(runs: readonly Run[], id: string): Run[] {
  const chain: Run[] = [];
  for (let before = runs.find(item => item.id === id); !before || FINISHED.has(before.status);) {
    const next = runs.find(item => carriesOn(item.scheduled) && item.scheduled.afterRunId === id && !(item.status === 'cancelled' && !item.startedAt));
    if (!next || chain.includes(next)) break;
    chain.push(next); before = next; id = next.id;
  }
  return chain;
}

/** Whether `run` belongs to `work`: that run itself, an instruction sent into it, or its continuation, also one taken back before it started. */
export function partOf(run: Run, work: Run): boolean {
  return run.id === work.id || run.steering?.targetRunId === work.id || (carriesOn(run.scheduled) && run.scheduled.afterRunId === work.id);
}

/** The run that carries on `run`'s work now, or `run` itself. Watchers that follow one run ID follow this one. */
export function continuedRun(runs: readonly Run[], run: Run | undefined): Run | undefined {
  // An instruction delivered into a turn is answered by that turn, and so by whatever carries the turn on.
  return run && (continuationsOf(runs, run.steering?.state === 'delivered' ? run.steering.targetRunId : run.id).at(-1) ?? run);
}

/** Like `continuedRun`, from a run ID whose own record may already be pruned. */
export function continuedRunById(runs: readonly Run[], id: string | undefined): Run | undefined {
  if (!id) return undefined;
  const own = runs.find(item => item.id === id);
  // Without the run, a continuation that never started is still what is known of it.
  return own ? continuedRun(runs, own) : continuationsOf(runs, id).at(-1) ?? runs.find(item => carriesOn(item.scheduled) && item.scheduled.afterRunId === id);
}

/**
 * A run as one that follows it by ID sees it: its own identity, with the outcome and output of whatever carries it on.
 * So a workflow that started a run waits while a continuation is queued (`scheduled` says for what), and reads what that
 * ended with. `copy` is made only of the runs the answer is taken from.
 */
export function followedRun(runs: readonly Run[], id: string, copy = (run: Run) => run): Run | undefined {
  const own = runs.find(item => item.id === id), last = continuedRunById(runs, id);
  if (!last || last.id === id) return own && copy(own);
  return { ...copy(last), id, ...(own ? { prompt: own.prompt, createdAt: own.createdAt } : {}), ...(own?.autoPromptId ? { autoPromptId: own.autoPromptId } : {}) };
}

/** A controlling Tower's todo as a run that carries `after`'s work on has it: still by the run it was given to. */
const carriedHostTodo = (after: Run): Pick<Run, 'hostTodo'> => after.hostTodo ? { hostTodo: { ...after.hostTodo, runId: after.hostTodo.runId ?? after.id } } : {};

/**
 * What a run Tower queues to carry `after`'s work on keeps of it: the same authority (origin, delegation, host's todo), the
 * instructions it could not go without (a first turn's notes do not go on), unattended, model and effort. A permission
 * continuation also keeps the Codex reviewer its thread chose (`reviewer`).
 */
export function inheritedRunFields(after: Run, options: { reviewer?: boolean } = {}): Pick<Run, 'origin' | 'delegation' | 'hostTodo' | 'heartbeat' | 'heartbeatRootRunId' | 'instructions' | 'codexApprovalsReviewer' | 'unattended' | 'model' | 'effort'> {
  return { origin: after.origin ?? { kind: 'unknown' },
    ...(after.heartbeat ? { heartbeat: structuredClone(after.heartbeat), heartbeatRootRunId: after.heartbeatRootRunId ?? after.id } : {}),
    ...(after.delegation ? { delegation: { ...after.delegation } } : {}), ...carriedHostTodo(after),
    ...(after.instructions?.required ? { instructions: { ...after.instructions } } : {}),
    ...(options.reviewer && after.codexApprovalsReviewer ? { codexApprovalsReviewer: after.codexApprovalsReviewer } : {}),
    ...(after.unattended ? { unattended: true } : {}), ...(after.model ? { model: after.model } : {}), ...(after.effort ? { effort: after.effort } : {}) };
}

/** A run that goes on after `after` in its conversation, for whoever queues it. */
export function continuation(after: Run, fields: Pick<Run, 'prompt' | 'output' | 'scheduled'> & Partial<Run>, options?: { reviewer?: boolean }): Run {
  return { id: randomUUID(), sessionId: after.sessionId, ...inheritedRunFields(after, options), status: 'queued', createdAt: new Date().toISOString(), ...fields };
}

/**
 * What a Tower notice that starts a turn of its own about `about`'s work (a permissions_run result or refusal) is admitted
 * as: that work's origin and calling turn, so it runs with the same authority and secret review, never as the owner's own
 * turn. A run no longer known, or one from before origins, leaves the owner's admission notices always had.
 */
export function noticeAdmission(about: Run | undefined): Pick<Run, 'origin' | 'delegation' | 'hostTodo' | 'unattended'> {
  if (!about?.origin) return { origin: { kind: 'owner' } };
  return { origin: about.origin, ...(about.delegation ? { delegation: { ...about.delegation } } : {}), ...carriedHostTodo(about), ...(about.unattended ? { unattended: true } : {}) };
}

/**
 * When such a notice may be sent into a conversation with these runs. `later`: something runs or waits there, so a close
 * meanwhile is seen before the notice starts a turn; or the usage limit is waited for, which would end that turn too.
 * `unneeded`: a conversation that set itself a wakeup comes back on its own and reads the result then, and a message now
 * would replace that wakeup.
 */
export function noticeTiming(own: readonly Run[]): 'now' | 'later' | 'unneeded' {
  if (own.some(item => item.status === 'running' || (item.status === 'queued' && (!item.scheduled || item.scheduled.resume === 'limit')))) return 'later';
  return own.some(item => item.status === 'queued') ? 'unneeded' : 'now';
}
