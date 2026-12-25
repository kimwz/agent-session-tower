import type { Run } from '../../shared/types.js';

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
 * The run that carries on `run`'s work: a turn a forced worker update or a usage limit ended goes on in Tower's
 * continuation for it (see carriesOn), possibly more than once. Watchers that follow one run ID follow this one.
 */
export function continuedRun(runs: readonly Run[], run: Run | undefined): Run | undefined {
  const seen = new Set<string>();
  // An instruction delivered into a turn is answered by that turn, and so by whatever carries the turn on; the turn's
  // own record may already have left the history.
  if (run?.steering?.state === 'delivered') {
    const targetId = run.steering.targetRunId;
    const next = runs.find(item => carriesOn(item.scheduled) && item.scheduled.afterRunId === targetId);
    if (next) run = next;
  }
  while (run && !seen.has(run.id)) {
    seen.add(run.id);
    const id = run.id;
    const next = runs.find(item => carriesOn(item.scheduled) && item.scheduled.afterRunId === id);
    if (!next) break;
    run = next;
  }
  return run;
}

/** Like `continuedRun`, from a run ID whose own record may already be pruned. */
export function continuedRunById(runs: readonly Run[], id: string | undefined): Run | undefined {
  if (!id) return undefined;
  return continuedRun(runs, runs.find(item => item.id === id) ?? runs.find(item => carriesOn(item.scheduled) && item.scheduled.afterRunId === id));
}

/**
 * A run as one that follows it by ID sees it: its own identity, with the outcome and output of whatever carries it on.
 * So a workflow that started a run waits while a continuation is queued (`scheduled` says for what), and reads what that
 * ended with.
 */
export function followedRun(runs: readonly Run[], id: string): Run | undefined {
  const own = runs.find(item => item.id === id), last = continuedRunById(runs, id);
  if (!last || last.id === id) return own;
  return { ...last, id, ...(own ? { prompt: own.prompt, createdAt: own.createdAt } : {}), ...(own?.autoPromptId ? { autoPromptId: own.autoPromptId } : {}) };
}

/**
 * What a run Tower queues to carry `after`'s work on keeps of it: the same authority (origin, delegation), the
 * instructions it could not go without (a first turn's notes do not go on), unattended, model and effort. A permission
 * continuation also keeps the Codex reviewer its thread chose (`reviewer`).
 */
export function inheritedRunFields(after: Run, options: { reviewer?: boolean } = {}): Pick<Run, 'origin' | 'delegation' | 'heartbeat' | 'heartbeatRootRunId' | 'instructions' | 'codexApprovalsReviewer' | 'unattended' | 'model' | 'effort'> {
  return { origin: after.origin ?? { kind: 'unknown' },
    ...(after.heartbeat ? { heartbeat: structuredClone(after.heartbeat), heartbeatRootRunId: after.heartbeatRootRunId ?? after.id } : {}),
    ...(after.delegation ? { delegation: { ...after.delegation } } : {}),
    ...(after.instructions?.required ? { instructions: { ...after.instructions } } : {}),
    ...(options.reviewer && after.codexApprovalsReviewer ? { codexApprovalsReviewer: after.codexApprovalsReviewer } : {}),
    ...(after.unattended ? { unattended: true } : {}), ...(after.model ? { model: after.model } : {}), ...(after.effort ? { effort: after.effort } : {}) };
}

/**
 * What a Tower notice that starts a turn of its own about `about`'s work (a permissions_run result or refusal) is admitted
 * as: that work's origin and calling turn, so it runs with the same authority and secret review, never as the owner's own
 * turn. A run no longer known, or one from before origins, leaves the owner's admission notices always had.
 */
export function noticeAdmission(about: Run | undefined): Pick<Run, 'origin' | 'delegation' | 'unattended'> {
  if (!about?.origin) return { origin: { kind: 'owner' } };
  return { origin: about.origin, ...(about.delegation ? { delegation: { ...about.delegation } } : {}), ...(about.unattended ? { unattended: true } : {}) };
}
