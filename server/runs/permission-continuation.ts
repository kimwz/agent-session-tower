import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { PermissionRequest } from '../../shared/permissions.js';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import type { Run, Session } from '../../shared/types.js';
import { carriesOn, inheritedRunFields } from './continuations.js';
import { FINISHED, finishedTime, RunError, admissionUncertain, shown } from './run-records.js';
import type { RunTable } from './run-table.js';

export interface PermissionHost {
  readonly events: EventEmitter;
  getSession(id: string): Session | undefined;
  steer(runId: string, options: { targetRunId?: string }): Promise<Run>;
  /** Latest native user record, read afresh; never inferred from activity timestamps. */
  latestUserMessage(sessionId: string): Promise<{ text: string; timestamp: string } | undefined> | undefined;
}

export interface DecisionOptions {
  closed?: boolean;
  /** Runs once if a refusal notice counted as handed over still never reaches the turn. */
  undelivered?: () => void;
}

/**
 * A decision about an agent's permission request, carried to its turn: an approval continues the work in a fresh
 * provider turn after the requesting one ends (never an insert), and a refusal is told to the running turn. Every
 * continuation keeps durable receipts of the requests it answers.
 */
export class PermissionContinuations {
  private readonly deliveries = new Map<string, Promise<Run>>();
  constructor(private readonly table: Pick<RunTable, 'all' | 'runs' | 'touch' | 'changed' | 'flush' | 'supersede' | 'wake' | 'admitting' | 'stopping'>, private readonly host: PermissionHost) {}

  /** Decisions being recorded, or whose notice still has to reach its turn: only this worker would tell the owner that it did not. */
  get deciding(): number { return this.deliveries.size + this.following; }
  private following = 0;

  /** The requesting turn's own native task outcome says its goal is done, inside that exact provider turn. */
  private goalFinished(target: Run | undefined): boolean {
    if (!target || target.status !== 'completed' || !target.finishedAt) return false;
    const session = this.host.getSession(target.sessionId);
    return session?.outcome === 'done' && !!session.lastRequestAt
      && Date.parse(session.lastRequestAt) >= Date.parse(target.startedAt ?? target.createdAt)
      && Date.parse(session.lastRequestAt) <= Date.parse(target.finishedAt) && Date.parse(session.updatedAt) >= Date.parse(target.finishedAt);
  }

  private async checkUserMessage(run: Run): Promise<void> {
    // The limit's continuation stands on its own, whatever Tower's turns or inserted messages came since the request; the
    // owner going on elsewhere is looked for when it is due (RunView.continuedOutside).
    if (run.scheduled?.resume === 'limit') return;
    const observed = this.host.getSession(run.sessionId)?.lastRequestAt;
    let latest: { text: string; timestamp: string } | undefined;
    try { latest = await this.host.latestUserMessage(run.sessionId); }
    catch { if (run.status === 'queued') this.table.supersede(run, 'The latest native user instruction could not be verified.'); return; }
    if (run.status !== 'queued') return;
    if (this.goalFinished(this.table.runs.get(run.scheduled!.afterRunId))) {
      this.table.supersede(run, 'The requesting turn already completed the task.'); return;
    }
    const recorded = this.host.getSession(run.sessionId)?.lastRequestAt ?? observed;
    const newest = Math.max(Date.parse(recorded ?? '') || 0, Date.parse(latest?.timestamp ?? '') || 0);
    if (newest <= Date.parse(run.permissionRequestedAt ?? run.createdAt)) return;
    const ownNotice = latest && Date.parse(latest.timestamp) === newest && this.table.all().some(notice =>
      notice.sessionId === run.sessionId && notice.steering?.state === 'delivered' && notice.steering.targetRunId === run.scheduled!.afterRunId
      && (notice.permissionNotice?.targetRunId === run.scheduled!.afterRunId || notice.updateWrapUp)
      && notice.prompt === latest.text);
    if (!ownNotice) this.table.supersede(run, 'A newer native user instruction replaced the permission continuation, or its source could not be confirmed.');
  }

  /** Records a decision about a permission request; the same request answers with the same delivery while it is under way. */
  decide(request: PermissionRequest, prompt: string, options: DecisionOptions = {}): Promise<Run> {
    const pending = this.deliveries.get(request.id);
    if (pending) return pending;
    const delivery = this.record(request, prompt, options);
    this.deliveries.set(request.id, delivery);
    void delivery.finally(() => this.deliveries.delete(request.id)).catch(() => {});
    return delivery;
  }

  /** Records a permission decision once; approval needs a fresh provider turn, never an insert. */
  private async record(request: PermissionRequest, prompt: string, options: DecisionOptions = {}): Promise<Run> {
    const existing = this.table.all().find(run => run.permissionRequestIds?.includes(request.id));
    const revision = `${request.status}:${request.decidedAt ?? request.createdAt}`;
    const reopenedDecision = existing?.error && existing.permissionDecisionRevisions?.[request.id]?.startsWith('withdrawn:')
      && request.status !== 'withdrawn' && request.status !== 'pending' && existing.permissionDecisionRevisions[request.id] !== revision;
    if (existing && !reopenedDecision) { await this.table.flush(); if (!existing.scheduled && existing.error) throw new RunError(existing.error, 'conflict'); return shown(existing); }
    let target = request.runId ? this.table.runs.get(request.runId) : undefined;
    const visited = new Set<string>();
    while (target?.steering && !visited.has(target.id)) { visited.add(target.id); target = this.table.runs.get(target.steering.targetRunId); }
    if (!target || target.sessionId !== request.sessionId) throw new RunError('The requesting turn can no longer be reached.', 'conflict');
    const now = new Date().toISOString();
    const approved = request.status === 'approved' && request.rule.kind !== 'run';
    const resumed = this.table.all().find(run => run.status === 'queued' && run.sessionId === target!.sessionId && run.scheduled?.afterRunId === target!.id && (run.scheduled.resume === 'update' || run.scheduled.resume === 'limit'));
    const session = this.host.getSession(target.sessionId);
    // A latest native outcome is usable only when its user message falls inside this exact provider turn.
    const finishedTask = this.goalFinished(target);
    const superseded = this.table.all().some(run => run.sessionId === target!.sessionId && !run.permissionNotice && !run.permissionRequestIds?.length
      && !carriesOn(run.scheduled) && !run.steering && run.id !== target!.id && Date.parse(run.createdAt) > Date.parse(request.createdAt) && run.origin?.kind === 'owner');
    const stopped = options.closed || session?.closed || finishedTask || superseded || target.ownerStopped
      || ((target.status === 'cancelled' || target.status === 'error') && !resumed);
    const merge = approved && !stopped ? this.table.all().find(run => run.status === 'queued' && run.sessionId === target!.sessionId && run.scheduled?.afterRunId === target!.id && carriesOn(run.scheduled)) : undefined;
    const continuation: Run = merge ?? { id: request.id, sessionId: target.sessionId, ...inheritedRunFields(target, { reviewer: true }),
      prompt: `${TOWER_NOTICE} ${prompt.replace(/the next provider turn/g, 'this provider turn')}\nFirst inspect the conversation, existing artifacts and task results. Continue only unfinished work; do not repeat completed actions.`,
      status: approved && !stopped ? 'queued' : 'cancelled', createdAt: now, output: 'Permission decision recorded.',
      ...(approved && !stopped ? { scheduled: { at: now, afterRunId: target.id, resume: 'permission' as const } } : { finishedAt: now }) };
    if (!approved) continuation.error = 'Permission decision notice could not be delivered to its requesting turn.';
    continuation.permissionRequestedAt = !continuation.permissionRequestedAt || Date.parse(request.createdAt) < Date.parse(continuation.permissionRequestedAt)
      ? request.createdAt : continuation.permissionRequestedAt;
    continuation.permissionDecisionRevisions = { ...(continuation.permissionDecisionRevisions ?? {}), [request.id]: revision };
    continuation.permissionRequestIds = [...(continuation.permissionRequestIds ?? []), request.id];
    if (merge) continuation.prompt += `\n${prompt.replace(/the next provider turn/g, 'this provider turn')}`;
    this.table.runs.set(continuation.id, continuation);
    this.table.changed(continuation); await this.table.flush();
    // Check the native owner record before our notice can become its latest user message.
    if (approved && continuation.status === 'queued') { await this.checkUserMessage(continuation); await this.table.flush(); }
    // Persisted intent precedes any notice. A failed/uncertain insert never becomes a separate native turn.
    if (!stopped && target.status === 'running' && !this.table.stopping && (!approved || continuation.status === 'queued')) {
      // The turn's own origin and delegation: an insert goes only into a turn of the same authority (Inserts.into).
      const notice: Run = { id: randomUUID(), sessionId: target.sessionId, origin: target.origin ?? { kind: 'unknown' }, ...(target.delegation ? { delegation: { ...target.delegation } } : {}),
        prompt: `${TOWER_NOTICE} [Permission decision ${request.id}] ${approved ? 'The permission rule was approved and applies from the next provider turn. Bring the current step to a safe stopping point and end this turn normally. Tower will resume unfinished work in a fresh turn; do not repeat completed actions.' : prompt}`,
        status: 'queued', createdAt: now, output: '', permissionNotice: { targetRunId: target.id } };
      // Not offered for insertion by anyone else while it is saved.
      this.table.runs.set(notice.id, notice); this.table.admitting.add(notice.id); this.table.changed(notice); await this.table.flush(); this.table.admitting.delete(notice.id);
      try {
        await this.host.steer(notice.id, { targetRunId: target.id });
        const sending = () => notice.steering?.state === 'sending' && target.status === 'running' && !this.table.stopping;
        if (!approved && notice.steering?.state === 'sending') await new Promise<void>((resolve, reject) => {
          const finish = (delivered: boolean) => { clearTimeout(timer); this.host.events.off('change', check); if (delivered) resolve(); else reject(new Error('Permission decision notice delivery could not be confirmed.')); };
          const check = () => { if (!sending()) finish(notice.steering?.state === 'delivered'); };
          const timer = setTimeout(() => finish(sending()), 30_000); timer.unref();
          this.host.events.on('change', check); check();
        });
        if (!approved && (notice.steering?.state === 'delivered' || sending())) {
          delete continuation.error; this.table.changed(continuation);
          // Claude takes a notice at its next step, which a long tool call or reply can put minutes away, and the turn
          // waits for it. The decision is not held that long: should Claude end without taking it, it fails then.
          if (sending()) this.lateFailure(notice, continuation, options.undelivered);
          await this.table.flush();
        }
      }
      catch (error) { if (admissionUncertain(error)) throw error; if (notice.status === 'queued') { notice.status = 'cancelled'; notice.finishedAt = new Date().toISOString(); this.table.changed(notice); await this.table.flush(); } }
    }
    if (!approved && continuation.error) throw new RunError(continuation.error, 'conflict');
    this.table.wake();
    return shown(continuation);
  }

  /** A notice still on its way: if it ends without Claude taking it, its receipt fails and `undelivered` runs. */
  private lateFailure(notice: Run, continuation: Run, undelivered?: () => void): void {
    this.following++;
    const check = () => {
      if (notice.steering?.state === 'sending') return;
      this.host.events.off('change', check);
      if (notice.steering?.state === 'delivered') { this.following--; return; }
      continuation.error = 'Permission decision notice could not be delivered to its requesting turn.';
      this.table.changed(continuation);
      // The owner is asked even if the failed receipt could not be saved.
      void this.table.flush().catch(error => console.error(`Permission notice receipt could not be saved: ${error instanceof Error ? error.message : String(error)}`)).then(() => undelivered?.()).finally(() => { this.following--; });
    };
    this.host.events.on('change', check);
    check();
  }

  /** Before a permission continuation starts: a newer native owner instruction, or a finished goal, supersedes it. */
  async verifyBeforeLaunch(run: Run): Promise<void> {
    if (run.status === 'queued' && run.permissionRequestIds?.length && run.scheduled) await this.checkUserMessage(run);
  }

  /** Whether a permission continuation may start now; one whose requesting turn did not finish normally is superseded. */
  launchable(run: Run): boolean {
    if (run.scheduled?.resume !== 'permission') return true;
    const parent = this.table.runs.get(run.scheduled.afterRunId);
    if (!parent || parent.status === 'error' || parent.status === 'cancelled') { this.table.supersede(run, 'The requesting turn did not finish normally.'); return false; }
    return parent.status === 'completed';
  }

  /** A turn-only notice is shown for insertion only while its own requesting turn runs. */
  noticeBlocked(run: Run): boolean {
    return Boolean(run.permissionNotice && run.permissionNotice.targetRunId !== this.table.all().find(item => item.sessionId === run.sessionId && item.status === 'running' && !item.steering)?.id);
  }

  /** In every change: a continuation whose requesting turn stopped is not started. */
  sweep(): void {
    for (const run of this.table.runs.values()) if (run.status === 'queued' && run.permissionRequestIds?.length && run.scheduled) {
      const parent = this.table.runs.get(run.scheduled.afterRunId);
      if (parent && (parent.ownerStopped || (parent.status === 'error' && run.scheduled.resume !== 'limit') || (parent.status === 'cancelled' && run.scheduled.resume !== 'update'))) { run.status = 'cancelled'; run.finishedAt = new Date().toISOString(); run.error = 'The requesting turn stopped; permission continuation was not started.'; this.table.touch(run.id); }
    }
  }

  /** A turn is carried on once: a permission continuation waiting for it becomes the forced update's or the limit's (`scheduled`). */
  mergeInto(run: Run, scheduled: NonNullable<Run['scheduled']>, notice: string, wait: string): boolean {
    const permission = this.table.all().find(other => other.status === 'queued' && other.scheduled?.afterRunId === run.id && other.scheduled.resume === 'permission');
    if (!permission) return false;
    permission.scheduled = scheduled; permission.prompt = `${notice}\n\n${permission.prompt}`; permission.output = wait; this.table.touch(permission.id);
    return true;
  }
}

/** Permission receipts kept through pruning: every unfinished one, and the 200 most recently finished, with their requesting turns. */
export function retainedReceipts(runs: Iterable<Run>): string[] {
  const receipts = [...runs].filter(run => run.permissionRequestIds?.length);
  const kept = [...receipts.filter(run => !FINISHED.has(run.status)), ...receipts.filter(run => FINISHED.has(run.status)).sort((a, b) => finishedTime(b) - finishedTime(a)).slice(0, 200)];
  return kept.flatMap(run => [run.id, ...(run.scheduled ? [run.scheduled.afterRunId] : [])]);
}

/** A restored queued permission notice or continuation; false when `run` is neither. */
export function restorePermissionRun(run: Run): boolean {
  if (run.status === 'queued' && run.permissionNotice) { run.status = 'cancelled'; run.finishedAt = new Date().toISOString(); run.error = 'Turn-only permission notice was not resent after restart.'; return true; }
  if (run.status === 'queued' && run.scheduled?.resume === 'permission') { run.output = 'Waiting for the requesting turn to finish before permission continuation.'; return true; }
  return false;
}
