import { TOWER_NOTICE } from '../../shared/task-notification.js';
import type { Run } from '../../shared/types.js';
import { continuation } from './continuations.js';
import type { LimitContinuations, LimitStop } from './limit-resume.js';
import type { LiveTurns } from './live-turns.js';
import { automatedOrigin } from './origin.js';
import { SCHEDULED_OUTPUT } from './run-history.js';
import { FINISHED, MAX_QUEUED } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { ClaudeExitSummary, TurnExit } from './turn-host.js';
import { UPDATE_WAIT } from './update-drain.js';
import type { Wakeup } from './wakeup.js';

const MAX_RECOVERIES = 3;
const RECOVERY_NOTICE = `${TOWER_NOTICE} The previous Claude process exited while background work still had pending results. Resume the unfinished work in this conversation. First inspect existing output files, task records, and running processes: the delegated work may still be running or may already have finished. Do not start it again or repeat completed actions without checking. Continue through the result and report it. If work is still running, wait using a foreground blocking tool call instead of ending with a promise to return.`;

/**
 * How turns end: the only place an outcome is decided from what a turn module reports, and where what carries the work on
 * (the agent's own wakeup, a background recovery, the usage limit's reset) is queued, in the step that shows the end.
 */
export class Outcomes {
  constructor(private readonly table: RunTable, private readonly live: LiveTurns, private readonly limits: LimitContinuations,
    private readonly options: { refreshSessions(): Promise<void>; backgroundRecoveryMs?: number }) {}

  /**
   * A Claude run ended at its answer while its process stays for background work no run waits for (see ClaudeTurn):
   * it is settled now, and its conversation is free for its next run, which goes into that process.
   */
  answered(run: Run, error?: string, limit?: LimitStop): void {
    if (run.status === 'cancelled') return;
    this.over(run);
    // Told again by a turn that outlived the worker it was told to (see ClaudeTurn.goOn).
    if (FINISHED.has(run.status)) return;
    this.table.atOnce(() => { if (error) this.table.fail(run, this.withLimit(run, limit, error)); else this.table.finish(run, 'completed'); });
    if (!this.table.stopping) this.table.wake();
  }

  /** The turn leaves the live turns, frees its conversation, and its run gets its outcome. */
  exited(exit: TurnExit): void { this.table.atOnce(() => this.ended(exit)); }
  private ended(exit: TurnExit): void {
    const { run } = exit;
    this.table.stopWaiting(run.id);
    this.live.remove(run.id);
    // Once the app was asked to take it, never fall back to a new writer: a lost acknowledgement must not double it.
    if (exit.kind === 'not started') { this.table.fail(run, exit.error); return; }
    if (exit.kind === 'unstarted') {
      if (!FINISHED.has(run.status)) { run.status = 'queued'; delete run.startedAt; delete run.towerTools; delete run.turn; this.table.changed(run); }
      if (!this.table.stopping) this.table.wake();
      return;
    }
    if (exit.kind === 'claude') this.claudeEnded(run, exit.summary);
    else {
      // Taken back out of the app's queue before it started: it waits in Tower's queue for the new worker.
      if (exit.withdrawn && run.status === 'queued' && !run.ownerStopped) {
        run.output = UPDATE_WAIT; delete run.towerTools; delete run.handedToApp;
        this.table.changed(run);
        return;
      }
      this.codexEnded(exit);
    }
    // What waits for the conversation starts once its native history says the turn is over.
    // best-effort: the queue reads it again before it starts anything.
    if (!this.table.stopping) void this.options.refreshSessions().catch(() => {}).finally(() => this.table.wake());
  }

  private codexEnded({ run, result, started, settled }: Extract<TurnExit, { kind: 'codex' }>): void {
    delete run.approvals;
    if (settled) this.table.settled.add(run.id);
    if (settled && started) this.live.ended(run.sessionId);
    if (!FINISHED.has(run.status)) {
      run.status = result.status; run.finishedAt = result.finishedAt ?? new Date().toISOString();
      run.error = this.withLimit(run, result.limit, result.error);
    }
    this.table.changed(run);
  }

  private claudeEnded(run: Run, exit: ClaudeExitSummary): void {
    this.over(run);
    // Saved with the outcome, so no later worker tells this end again. Of one that was lost nobody has seen the end yet.
    if (run.turn && !this.live.lingering.has(run.id)) run.turn = { ...run.turn, ended: true };
    // The process is gone: nothing it ran keeps its conversation busy any more, whatever set the wait last.
    delete run.backgroundWait;
    const left = exit.outstanding > 0 || exit.noticePending;
    if (FINISHED.has(run.status)) {
      // Stopped, or ended at its answer (see answered) and the process was kept only for background work.
      if (run.status !== 'cancelled') this.wakeUp(run, exit.wakeup);
    } else {
      if (left) this.table.append(run, `\n[Tower] Provider exit: code=${exit.code ?? 'none'}, signal=${exit.signal ?? 'none'}, result=${exit.sawCompletion}, inputClosedByTower=${exit.inputClosedByTower}, runningTasks=${exit.runningTasks}, unreadTasks=${exit.unreadTasks}.\n`);
      const error = exit.streamError || unfinished(exit, left);
      if (error || exit.code !== 0) {
        // One that never started, or whose end nobody saw, has only the error to tell.
        const detail = error && exit.code === null && !exit.signal ? undefined : `The provider exited ${exit.signal ? `with signal ${exit.signal}` : `with code ${exit.code ?? 'unknown'}`}.`;
        this.table.fail(run, this.withLimit(run, exit.limit, error, detail, exit.stderr.trim()));
        if (left && !exit.streamError && !exit.waitTimedOut && exit.sawSessionId && !exit.pendingApproval && !exit.pendingSteer && run.origin?.kind === 'owner' && !this.table.stopping) this.recover(run);
      } else {
        run.status = 'completed'; run.finishedAt = new Date().toISOString();
        this.wakeUp(run, exit.wakeup);
      }
    }
    this.table.changed(run);
  }

  private over(run: Run): void { this.table.settled.add(run.id); this.live.ended(run.sessionId); }

  private wakeUp(run: Run, wakeup: Wakeup | undefined): void { if (wakeup && !this.table.stopping) this.schedule(run, wakeup); }

  /** The process exited by itself with results the agent has not read: Tower has it look at what became of the work. */
  private recover(run: Run): void {
    const attempt = (run.scheduled?.backgroundRecoveryAttempt ?? 0) + 1;
    if (attempt > MAX_RECOVERIES) { this.table.append(run, '\n[Tower] Automatic background recovery stopped after three attempts.\n'); return; }
    if (this.schedule(run, { at: Date.now() + (this.options.backgroundRecoveryMs ?? 15_000) * attempt, prompt: RECOVERY_NOTICE }, attempt)) this.table.append(run, `\n[Tower] Scheduled background recovery ${attempt}/${MAX_RECOVERIES}.\n`);
  }

  /**
   * Queues the agent's own continuation with the authority of the turn that scheduled it. Slack and trigger
   * work follows its event's lifecycle, so an agent there does not schedule more of it.
   */
  schedule(after: Run, { prompt, at }: Wakeup, backgroundRecoveryAttempt?: number): boolean {
    if (automatedOrigin(after.origin)) return false;
    // Tower's continuation after a forced update already resumes this conversation.
    if (this.table.all().some(run => run.status === 'queued' && run.scheduled?.resume === 'update' && run.scheduled.afterRunId === after.id)) return false;
    const live = this.table.all().filter(run => run.status === 'queued' || run.status === 'running');
    // An instruction inserted into the finished turn still mirrors it until the next change; it is part of that turn.
    if (live.some(run => run.sessionId === after.sessionId && run.steering?.targetRunId !== after.id)
      || live.filter(run => run.scheduled && run.scheduled.resume !== 'update' && run.scheduled.resume !== 'limit').length >= MAX_QUEUED) return false;
    const output = backgroundRecoveryAttempt ? 'Tower will resume unfinished background work after an unexpected provider exit.' : SCHEDULED_OUTPUT;
    this.table.add(continuation(after, { prompt, output, scheduled: { at: new Date(at).toISOString(), afterRunId: after.id, ...(backgroundRecoveryAttempt ? { backgroundRecoveryAttempt } : {}) } }));
    return true;
  }

  /**
   * The run's error, with why nothing continues it when the usage limit ended it (see LimitContinuations.schedule);
   * what does is queued here. A conversation that was never confirmed has nothing to continue in.
   */
  private withLimit(run: Run, limit: LimitStop | undefined, ...parts: (string | undefined)[]): string | undefined {
    const gaveUp = this.table.stopping || run.ownerStopped || this.table.registry.unconfirmed(run.sessionId) ? undefined : this.limits.schedule(run, limit);
    return [...parts, gaveUp].filter(Boolean).join('\n') || undefined;
  }
}

/** Why a Claude process that ended by itself did not finish its turn, when it did not. */
function unfinished({ code, sawCompletion, sawSessionId, waitTimedOut }: ClaudeExitSummary, left: boolean): string | undefined {
  if (code === 0 && (!sawCompletion || !sawSessionId)) return 'The provider exited without confirming completion in the requested conversation.';
  if (waitTimedOut) return waitTimedOut === 'work' ? 'The turn answered, but its background work did not finish within the time Tower waits; the work was ended with the turn.'
    : 'The turn answered, but Claude did not take the results of its finished background work within the time Tower waits.';
  return left ? 'Claude Code exited before it took the results of background work it started in this turn.' : undefined;
}
