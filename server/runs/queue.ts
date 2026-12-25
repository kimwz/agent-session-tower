import type { Provider, Run, Session } from '../../shared/types.js';
import { prepareBridgeTurn } from './bridge-turn.js';
import { prepareClaudeTurn } from './claude-turn.js';
import { prepareCodexTurn } from './codex-turn.js';
import type { Inserts } from './inserts.js';
import type { LaunchGate } from './launch-gate.js';
import type { LiveTurns } from './live-turns.js';
import { automatedOrigin } from './origin.js';
import type { PermissionContinuations } from './permission-continuation.js';
import type { RetentionGate } from './retention-gate.js';
import { admissionUncertain, assertResumable, due, errorMessage } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { RunView } from './run-view.js';
import type { ToolNotices } from './tool-notices.js';
import type { LiveTurn, Prepared, TurnHost } from './turn-host.js';
import { UPDATE_WAIT, type UpdateDrain } from './update-drain.js';

const automated = (run: Run): boolean => automatedOrigin(run.origin);

export interface QueueParts {
  table: RunTable; live: LiveTurns; view: RunView; retention: RetentionGate; permissions: PermissionContinuations;
  drain: UpdateDrain; gate: LaunchGate; inserts: Inserts; notices: ToolNotices;
  /** What the turn modules get. */
  host: TurnHost;
  refreshSessions(): Promise<void>;
  /** Only callers that set a limit have a global queue; independent conversations run at once. */
  maxConcurrent?: number;
}

/**
 * Starts the queued runs whose turn it is, and is the only place that starts one. Two steps are never split by an await:
 * a conversation is reserved in the step that finds it free, and a turn is registered and started in the step that finds
 * it may still start (manager-shape.test.ts holds this).
 */
export class Queue {
  private pumping = false;
  private timer?: ReturnType<typeof setInterval>;
  /** CLIs being updated: none of their runs start until the update is done. */
  private readonly heldProviders = new Set<Provider>();
  private automationLimit = Infinity;
  /** While a new worker has waited too long for a quiet moment, goals end at their next turn so it can take over. */
  goalsHeld = false;
  /** That worker waits also for the turns that would go on without this one. */
  everyTurnAwaited = false;

  /** `ready`: false until everything a launch asks for is in place. */
  constructor(private readonly parts: QueueParts, public ready: boolean) {}

  get busy(): boolean { return this.pumping; }

  start(pollMs: number): void { this.timer = setInterval(() => { void this.pump(); }, pollMs).unref(); }
  stop(): void { clearInterval(this.timer); }

  /** Slack and trigger work together start at most this many provider turns at once; the rest wait in the queue. */
  limitAutomation(limit: number): void { this.automationLimit = limit; void this.pump(); }

  async pump(): Promise<void> {
    const { table, drain } = this.parts;
    if (this.pumping || table.stopping || !table.started || !this.ready || table.held()) return;
    this.pumping = true;
    try {
      await table.flush();
      if (table.held()) return;
      this.parts.notices.flush();
      if (!table.all().some(run => run.status === 'queued' && due(run))) return;
      await this.parts.refreshSessions();
      if (table.held()) return;
      // While Tower switches workers an owner message does not extend a turn that is being wrapped up.
      if (!drain.active) this.parts.inserts.intoWaitingTurns();
      // Tower's continuation after an update resumes the interrupted turn before any message queued behind that turn.
      const ordered = table.all().sort((a, b) => Number(b.scheduled?.resume === 'update') - Number(a.scheduled?.resume === 'update'));
      for (const run of ordered) {
        if (table.stopping || (this.parts.maxConcurrent !== undefined && this.parts.live.size >= this.parts.maxConcurrent)) break;
        await this.consider(run);
      }
    } catch (error) {
      // A failed refresh must never allow a write based on stale activity data.
      if (admissionUncertain(error)) { table.storageHeld = true; return; }
      for (const run of table.runs.values()) if (run.status === 'queued') { run.output = `Waiting for session activity to refresh: ${errorMessage(error)}`; table.touch(run.id); }
      table.changed();
    } finally { this.pumping = false; }
  }

  /** Starts the run, says on its page what it waits for, or ends it when it may not start any more. */
  private async consider(run: Run): Promise<void> {
    const { table, live, view, retention, gate } = this.parts;
    if (run.status !== 'queued' || table.admitting.has(run.id) || !due(run) || run.permissionNotice) return;
    if (live.get(run.id)) {
      // The Codex app has it in its own queue, whichever worker gave it to it: whether it may start is no question here any more.
      const session = view.session(run.sessionId);
      if (session) table.waits(run, live.waitReason(session));
      return;
    }
    if (retention.delays(run) || !this.parts.permissions.launchable(run)) return;
    if (view.continuedOutside(run)) { table.supersede(run, 'The conversation continued before the scheduled time.'); return; }
    // Each run's own look, taken now: an earlier run's start may have taken a while.
    await gate.look(run);
    await table.flush();
    if (run.status !== 'queued' || table.admitting.has(run.id) || table.stopping || table.storageHeld || retention.delays(run) || gate.cancelled(run)) return;
    if (automated(run) && table.all().filter(item => item.status === 'running' && automated(item)).length >= this.automationLimit) {
      table.waits(run, 'Waiting: Slack and trigger work is already running at the limit set in Triggers.');
      return;
    }
    try {
      const session = view.session(run.sessionId), creating = table.registry.creationRun(run.sessionId) === run.id;
      // A turn an earlier worker left may go on in a conversation this one has not seen yet: it waits for that turn.
      if (!session && live.occupies(view.monitorId(run.sessionId))) { table.waits(run, live.waitReason(session)); return; }
      assertResumable(session, creating);
      // Looked at in the step of the reservation, so neither a switch to a new worker nor a CLI's update crosses a launch.
      const wait = live.isWorking(session) || live.occupies(session.id) ? live.waitReason(session) : this.parts.drain.active ? UPDATE_WAIT
        : this.heldProviders.has(session.provider) ? `Waiting: ${session.provider === 'claude' ? 'Claude Code' : 'Codex'} is being updated to its latest version; this starts right after.` : undefined;
      if (wait) { table.waits(run, wait); return; }
      live.preparing.add(session.id);
      try { await this.launch(run, session, creating); } finally { live.preparing.delete(session.id); }
    } catch (error) {
      if (admissionUncertain(error)) { table.markUncertain(run.id); table.admitting.add(run.id); table.storageHeld = true; }
      else table.fail(run, error);
    }
  }

  private async launch(run: Run, session: Session, creating: boolean): Promise<void> {
    const { live, view, host } = this.parts;
    if (session.provider === 'codex' && !creating) {
      // The app holding the conversation open takes the turn, unless it cannot; the run occupies the queue until it is
      // submitted. The master talks through Tower's own Codex, never a desktop app with its own sign-in.
      if (!view.master(session) && await this.begin(run, await prepareBridgeTurn(host, run, session), { inApp: true })) return;
      const held = view.session(session.id);
      if (held?.activeProcess) { this.parts.table.waits(run, live.waitReason(held)); return; }
    }
    await this.begin(run, await (session.provider === 'codex' ? prepareCodexTurn : prepareClaudeTurn)(host, run, session, creating), { creating });
  }

  /**
   * The last look, the registration and the start, in one step: nothing can land between them. False when the provider
   * cannot take the run at all. `inApp`: the app that holds the conversation takes it; any other turn writes there itself,
   * so nobody else may be writing.
   */
  private async begin(run: Run, prepared: Prepared, { creating = false, inApp = false } = {}): Promise<boolean> {
    if (prepared.kind !== 'ready') return prepared.kind === 'refused';
    const { table, live, view, gate } = this.parts;
    let turn: LiveTurn | undefined;
    try {
      const session = view.session(run.sessionId);
      if (run.status === 'queued' && !table.stopping && (inApp || !live.writtenElsewhere(session)) && !gate.refused(run)) {
        assertResumable(session, creating);
        turn = prepared.open();
      }
    } catch (error) { await prepared.dispose(); throw error; }
    if (!turn) { await prepared.dispose(); return true; }
    live.add(run.id, turn);
    await prepared.start();
    return true;
  }

  /**
   * A goal's turns can go on for hours; each turn end is where they give way. Whatever is waiting for this conversation
   * runs next and, being a Codex run on the same goal, carries it on. A turn that goes on without this worker gives way
   * to a new one only where that waits for every turn.
   */
  goalMayContinue(run: Run): boolean {
    const { table, live, drain } = this.parts;
    return !table.stopping && (!this.everyTurnAwaited && live.get(run.id)?.outlives?.() || !drain.active && !this.goalsHeld) && !automated(run)
      && !table.all().some(other => other.id !== run.id && other.sessionId === run.sessionId && other.status === 'queued' && due(other) && !other.steering && !other.permissionNotice);
  }

  /** Work that is live, or will start within `withinMs`. A continuation due later waits in saved state for any worker. */
  hasWorkWithin(withinMs: number): boolean {
    const until = Date.now() + withinMs;
    return this.parts.table.all().some(run => run.status === 'running' || (run.status === 'queued' && due(run, until)));
  }

  /**
   * Holds new launches of `provider` while its CLI is updated, but only when none of its runs is starting or running;
   * undefined when one is. Synchronous, so nothing launches between the look and the hold. Releasing it starts what
   * waited.
   */
  holdProvider(provider: Provider): (() => void) | undefined {
    const { table, live, view } = this.parts;
    if (this.heldProviders.has(provider) || live.occupied().some(id => view.provider(id) === provider)
      || table.all().some(run => run.status === 'running' && view.provider(run.sessionId) === provider)) return undefined;
    this.heldProviders.add(provider);
    // Called twice, it does not end a hold taken since.
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.heldProviders.delete(provider);
      void this.pump();
    };
  }
}
