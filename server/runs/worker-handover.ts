import { randomBytes } from 'node:crypto';
import { APP_VERSION } from '../../shared/app-identity.js';
import { TowerError } from '../../shared/errors.js';
import { parseSuccessor, removeHandoff, spawnSuccessor, writeHandoff, type SuccessorCommand } from './handoff.js';
import { FORCE_UPDATE_DEADLINE_MS, FORCE_UPDATE_GIVE_UP_MS } from './runner-protocol.js';
import type { RunnerHostOptions } from './worker-host.js';
import type { HoldReason } from './worker-services.js';

const HOLD_MS = 6 * 60 * 60 * 1000;
/** So long the worker waits for commands and reviews to end by themselves; then no further one starts here. */
const OVERDUE_MS = 10 * 60 * 1000;
/** A turn started in a process that outlives this worker is this worker's own only for the seconds the start takes. */
const TURN_START_MS = 30_000;
/** A handover not done by then is held up, and pages say so. */
const HELD_UP_MS = 60_000;
/** What was accepted before nothing new was gets this long for its answer; then the turns get their tools back for a while. */
const SETTLE_MS = 10_000;
const UNSETTLED_RETRY_MS = 30_000;
const JOB_ENDED = ['completed', 'error', 'cancelled'];

/** What the handover asks of the host it leaves. */
interface HandoverHost {
  instance: string;
  /** Where the web looks for the handoff record. */
  runtime: string;
  stateDir: string;
  /** Requests and tool calls being answered now. */
  pending(): number;
  /** Where the tool calls of the turns arrive, and whether those made until now end within `ms` (see ToolEndpoint). */
  toolPort(): number;
  toolsSettled(ms: number): Promise<boolean>;
  /** When a request last arrived. */
  lastRequest(): number;
  changed(): void;
  /** Removes the sockets and the credential, and gives the state lock back. */
  shut(): Promise<void>;
}

/** The turns whose processes a turn host holds: they go on without this worker, and the next one takes them over. */
export interface HostedTurns {
  /** Whether anything of the runs would end with this worker: a turn in a process of its own, or one being started. */
  ownsWork(): boolean;
  outlives(runId: string): boolean;
  /** No turn takes a line, sends a step or changes its run any more, until `resumeTurns`. */
  pauseTurns(): Promise<void>;
  resumeTurns(): void;
  /** Where the host sends the tool calls of its turns; null holds them for the next worker. */
  serveTools(port: number | null): Promise<void>;
}

/** Without a turn host every turn ends with the worker, and there is nothing to pause. */
export function hostedTurns(runs: RunnerHostOptions['runs'] & Partial<HostedTurns>): HostedTurns {
  return {
    ownsWork: () => runs.ownsWork?.() ?? runs.busy(), outlives: runId => runs.outlives?.(runId) === true,
    pauseTurns: async () => runs.pauseTurns?.(), resumeTurns: () => runs.resumeTurns?.(), serveTools: async port => runs.serveTools?.(port),
  };
}

/** Something came in between: the worker stays, and looks again at the next moment, or after `later` ms. */
class NotNow extends Error { constructor(readonly later = 0) { super(); } }

/**
 * When this worker leaves and how: to a newer worker at a moment in which nothing it would end is under way, or for
 * good when nothing needs it. Only a web asks for a handoff; the worker itself chooses the moment.
 */
export class WorkerHandover {
  /** Handing over right now: nothing new is admitted, so nothing slips in between the last look and the end. */
  draining = false;
  /** This host is ending, or has ended. */
  closing = false;
  /** Going through the steps of `leave`, of which `draining` is one. */
  private leaving = false;
  /**
   * `update`: a newer worker is wanted, for which new work may be held back; without it nothing ever is.
   * `restore`: restored settings apply as the next worker starts, whoever asked for it, so nothing may still go by the
   * ones before. Only the owner's "update now" takes that back.
   */
  private asked?: { successor: SuccessorCommand; requestedAt: number; held?: boolean; retryAt?: number; update: boolean; restore: boolean };
  /** The owner asked to switch now: running turns wrap up until this time, then stop. */
  private forced?: { deadline: number };
  /** Since when, without a break, the runs keep this worker; the start of a turn that outlives it does so only for seconds. */
  private turnSince?: number;
  private readonly holding = new Set<HoldReason>();
  /** What pages were told last (see `heldUp`). */
  private toldHeldUp = false;
  private readonly turns: HostedTurns;

  constructor(private readonly options: RunnerHostOptions, private readonly host: HandoverHost) { this.turns = hostedTurns(options.runs); }

  /** The latest web build wins; the worker leaves only at a moment when nothing it would end is running. */
  request(command: unknown, how: unknown): { accepted: true } {
    const before = this.asked;
    const patient = ((how ?? {}) as { patient?: unknown }).patient === true;
    const update = !patient || before?.update === true;
    // An update waits its own long hold from when it is asked, not from an earlier restore.
    const requestedAt = before?.update === update ? before.requestedAt : Date.now();
    this.asked = { successor: parseSuccessor(command, this.host.stateDir), requestedAt, held: before?.held, retryAt: before?.retryAt, update, restore: patient || before?.restore === true };
    return { accepted: true };
  }

  /** The owner's explicit request: no new turn starts, running turns wrap up, and at the deadline the rest stop. */
  force(command: unknown, how: unknown): { accepted: true; deadline: string } {
    const successor = parseSuccessor(command, this.host.stateDir);
    const { deadlineMs = FORCE_UPDATE_DEADLINE_MS } = (how ?? {}) as { deadlineMs?: unknown };
    if (typeof deadlineMs !== 'number' || !Number.isInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > 60 * 60 * 1000) throw new TowerError('invalid', 'Invalid wrap-up time.');
    this.asked = { successor, requestedAt: this.asked?.requestedAt ?? Date.now(), held: true, update: true, restore: false };
    if (!this.forced) {
      this.forced = { deadline: Date.now() + deadlineMs };
      this.options.hold?.('intake');
      this.holdStarts(this.forced.deadline);
      this.host.changed();
    }
    return { accepted: true, deadline: new Date(this.forced.deadline).toISOString() };
  }

  /** The owner's "update now" is under way: pages show what it waits for. */
  get wrappingUp(): boolean { return Boolean(this.forced); }

  private running() { return this.options.runs.list().filter(run => run.status === 'running' && !run.steering); }

  /** How many of the running turns end with this worker, so that it waits for them. */
  endingTurns(): number { return this.running().filter(run => !this.turns.outlives(run.id)).length; }

  /** Whether the update takes longer than a change of workers does: for a turn that ends with this one, or for anything else by now. */
  heldUp(): boolean { return this.endingTurns() > 0 || this.asked !== undefined && Date.now() - this.asked.requestedAt >= HELD_UP_MS; }

  private storageHeld(): boolean { return Boolean(this.options.storage && !this.options.storage().admissionOpen); }

  /** From here messages are taken and queued, for the next worker to start. */
  private holdStarts(until: number): void { this.options.runs.beginUpdateDrain(until, this.options.delegated ?? (() => false)); }

  /** Whether the next worker starts from restored settings; also when the restore's own request never got here. */
  private restores(): boolean { return this.asked?.restore === true || !this.forced && this.options.restoreWaits?.() === true; }

  /** Nothing is under way that would end, or be lost, with this worker. */
  private quiet(): boolean { return !this.host.pending() && this.free(); }
  /** The same but for requests, which are answered in a moment. */
  private free(): boolean {
    const { runs, autoPrompts, busy } = this.options;
    if (autoPrompts?.busy()) return false;
    // With storage held nothing goes on to its end here; what is saved goes on in the next worker.
    if (this.storageHeld()) return !runs.busy() && !busy?.('storage') && !runs.list().some(run => run.status === 'running' || run.approvals?.length);
    if (this.restores()) return !runs.busy() && !busy?.('ordinary') && !runs.hasWorkWithin(5 * 60 * 1000) && !autoPrompts?.list().some(job => !JOB_ENDED.includes(job.status));
    // Queued messages, and the workflows waiting on them, are saved: the next worker takes them up.
    return !this.turns.ownsWork() && !busy?.(this.forced ? 'forced' : 'handoff');
  }

  /** The worker's regular look at whether it can leave now. */
  async attempt(): Promise<void> {
    if (this.closing || this.leaving) return;
    this.driveForced();
    const asked = this.asked;
    if (!asked) return;
    // It also turns true by time alone, which would reach no page: they get the worker's state only after a change.
    const heldUp = this.heldUp();
    if (heldUp !== this.toldHeldUp) { this.toldHeldUp = heldUp; this.host.changed(); }
    const quiet = this.quiet();
    // Also before the next try: a turn started meanwhile gets its commands.
    if (!quiet) this.holdBack(asked);
    if (!quiet || asked.retryAt && Date.now() < asked.retryAt) return;
    this.leaving = true;
    try { await this.leave(); } finally { this.leaving = false; }
  }

  /**
   * Keeps work of the services from following on work while the worker waits: what they do unasked at once, commands of
   * the agents after a while, new events of Slack, GitHub and triggers after hours. While it waits for a turn, neither of
   * the first two: that would not end it sooner, and would refuse it the commands it needs.
   */
  private holdBack(asked: NonNullable<WorkerHandover['asked']>): void {
    if (!asked.update) return;
    const now = Date.now(), waited = now - asked.requestedAt;
    if (!asked.held && waited >= (this.options.handoffHoldMs ?? HOLD_MS)) { asked.held = true; this.options.hold?.('intake'); }
    // Before a restore every turn is waited for, also one that would go on.
    const [turns, kept] = this.restores() ? [this.running().length, this.options.runs.busy()] : [this.endingTurns(), this.turns.ownsWork()];
    this.turnSince = kept ? this.turnSince ?? now : undefined;
    const forTurn = turns > 0 || this.turnSince !== undefined && now - this.turnSince >= TURN_START_MS;
    this.holdFor('waiting', !forTurn);
    this.holdFor('overdue', !forTurn && waited >= OVERDUE_MS);
  }

  private holdFor(reason: HoldReason, held: boolean): void {
    if (held === this.holding.has(reason)) return;
    if (held) { this.holding.add(reason); this.options.hold?.(reason); }
    else { this.holding.delete(reason); this.options.release?.(reason); }
  }

  /**
   * At a quiet moment: nothing new starts, what may take seconds ends, then what was accepted, the turns that outlive
   * this worker pause, everything is saved, and the next worker is started. Whatever fails before that, this worker goes
   * on in place.
   */
  private async leave(): Promise<void> {
    const nonce = randomBytes(16).toString('hex');
    /** What goes on again if this worker stays, after its services, the last that stopped first. */
    const again: (() => void | Promise<void>)[] = [];
    try {
      if (!this.forced && !this.storageHeld()) {
        // An "update now" said meanwhile has taken the hold over.
        again.push(() => { if (!this.forced) this.options.runs.endUpdateDrain(); });
        this.holdStarts(Date.now());
      }
      // May take seconds, in which the turns keep their tools: once those are held, nothing but writes is waited for.
      await this.options.settle?.();
      if (!this.free()) throw new NotNow();
      again.push(() => { void this.turns.serveTools(this.host.toolPort()).catch(error => { console.error('The turn host was not told that this worker serves the tools again:', error); }); });
      // One limit for both waits: so long the turns go without their tools for a handover that does not happen.
      const until = performance.now() + SETTLE_MS;
      await this.turns.serveTools(null);
      // Requests are still taken: a tool call may need one for its own answer.
      if (!await this.host.toolsSettled(Math.max(0, until - performance.now()))) throw new NotNow(UNSETTLED_RETRY_MS);
      this.draining = true;
      again.push(() => { this.draining = false; });
      while (this.host.pending()) {
        if (performance.now() >= until) throw new NotNow(UNSETTLED_RETRY_MS);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      // A review or a cleanup begun meanwhile takes minutes, which the services would wait for with the turns paused.
      if (!this.quiet()) throw new NotNow();
      again.push(() => this.turns.resumeTurns());
      await this.turns.pauseTurns();
      await this.options.quiesce?.();
      if (!this.quiet()) throw new NotNow();
      await writeHandoff(this.host.runtime, { previous: this.host.instance, successor: nonce, version: APP_VERSION, clean: true, at: new Date().toISOString(), turns: this.running().map(run => run.id), ...(this.storageHeld() ? { storageTransition: true } : {}) });
      again.push(() => removeHandoff(this.host.runtime).catch(error => { console.error('The record of a handoff that did not happen was not removed:', error); }));
      await this.options.closeStorage?.();
      // Socket and credential are removed while this worker still holds the lock, so a successor's are never touched.
      await this.close();
    } catch (error) {
      // Before the turns, which use the services; and whatever failed, as a step that failed halfway has still paused something.
      this.options.resume?.();
      for (const goOn of again.reverse()) await goOn();
      // Tried again later, not every second, so nothing is paused over and over.
      this.asked!.retryAt = Date.now() + (error instanceof NotNow ? error.later : 60_000);
      if (!(error instanceof NotNow)) console.error('Execution worker handoff failed; staying in service:', error);
      return;
    }
    let carry: Buffer | undefined;
    // State the successor may do without never stands in the way of starting it.
    try { carry = this.options.handoffCarry?.(); } catch { console.error('The open vault could not be handed to the successor; it starts locked.'); }
    (this.options.startSuccessor ?? spawnSuccessor)(this.asked!.successor, nonce, carry);
    this.options.onHandedOff?.();
  }

  private driveForced(): void {
    if (!this.forced) return;
    this.options.runs.driveUpdateDrain();
    // A switch that still cannot happen well after the deadline must not keep new work waiting for good.
    if (Date.now() <= this.forced.deadline + FORCE_UPDATE_GIVE_UP_MS) return;
    console.error('The forced update could not hand off; new turns start again on this worker.');
    this.forced = undefined;
    this.options.runs.endUpdateDrain();
    this.options.release?.('intake');
    // The ordinary handoff goes on waiting for a quiet moment, its long hold counted from now.
    if (this.asked) { this.asked.held = false; this.asked.requestedAt = Date.now(); }
    this.host.changed();
  }

  /** Closes an idle worker: nothing runs or waits in it, and no request has come for a while. */
  closeIdle(): void {
    const { runs, autoPrompts, slack, github, triggers, publicAgents, busy } = this.options;
    // A handoff past its quiet check owns shutdown until it hands off or resumes: the state stays locked meanwhile.
    if (!this.options.onIdle || this.closing || this.leaving || this.host.pending() || Date.now() - this.host.lastRequest() < (this.options.idleMs ?? 30_000)) return;
    if (runs.list().some(run => run.status === 'running' || run.status === 'queued')) return;
    // A Claude process kept for background work (a dev server) after its run ended lives in this worker too.
    if (runs.keepsProcess()) return;
    if (autoPrompts?.list().some(job => !JOB_ENDED.includes(job.status))) return;
    if (slack?.hasActive()) return;
    if (github?.hasPending() || github?.inFlight()) return;
    if (triggers?.hasActive() || triggers?.inFlight()) return;
    if (publicAgents?.hasActive() || publicAgents?.inFlight()) return;
    // A Claude Code or Codex update keeps the worker: closing would hold its lock until npm ends, keeping a new web out.
    if (busy?.('ordinary')) return;
    // Stop accepting requests and finish writes before releasing the worker lock.
    void this.close(true).catch(error => { console.error('Runner idle cleanup failed:', error); });
  }

  async close(idle = false): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try {
      await Promise.all([this.options.runs.pauseAttachmentCleanup(), this.options.autoPrompts?.pauseAttachmentCleanup()]);
      if (idle) await this.options.onIdle?.();
      // Keep the authenticated diagnosis and lock until the database has acknowledged close or actually exited.
      await this.options.closeStorage?.();
      await this.host.shut();
    } catch (error) {
      this.closing = false;
      this.options.onCloseFailure?.(error);
      this.options.resume?.();
      throw error;
    }
  }
}
