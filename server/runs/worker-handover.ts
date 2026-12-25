import { randomBytes } from 'node:crypto';
import { APP_VERSION } from '../../shared/app-identity.js';
import { TowerError } from '../../shared/errors.js';
import { parseSuccessor, spawnSuccessor, writeHandoff, type SuccessorCommand } from './handoff.js';
import { FORCE_UPDATE_DEADLINE_MS, FORCE_UPDATE_GIVE_UP_MS } from './runner-protocol.js';
import type { RunnerHostOptions } from './worker-host.js';

const HOLD_MS = 6 * 60 * 60 * 1000;
const JOB_ENDED = ['completed', 'error', 'cancelled'];

/** What the handover asks of the host it leaves. */
interface HandoverHost {
  instance: string;
  /** Where the web looks for the handoff record. */
  runtime: string;
  stateDir: string;
  /** Requests and tool calls being answered now. */
  pending(): number;
  /** When a request last arrived. */
  lastRequest(): number;
  changed(): void;
  /** Removes the sockets and the credential, and gives the state lock back. */
  shut(): Promise<void>;
}

/**
 * When this worker leaves and how: to a newer worker at a moment in which nothing it would end is under way, or for
 * good when nothing needs it. Only a web asks for a handoff; the worker itself chooses the moment.
 */
export class WorkerHandover {
  /** Handing over right now: nothing new is admitted, so nothing slips in between the last look and the end. */
  draining = false;
  /** This host is ending, or has ended. */
  closing = false;
  /** `patient`: only asked so a new worker reads its settings again (a restore); it never holds new work back to force a quiet moment. */
  private asked?: { successor: SuccessorCommand; requestedAt: number; held?: boolean; retryAt?: number; patient?: boolean };
  /** The owner asked to switch now: running turns wrap up until this time, then stop. */
  private forced?: { deadline: number };

  constructor(private readonly options: RunnerHostOptions, private readonly host: HandoverHost) {}

  /** The latest web build wins; the worker leaves only at a moment when nothing is running. */
  request(command: unknown, how: unknown): { accepted: true } {
    const before = this.asked;
    const patient = ((how ?? {}) as { patient?: unknown }).patient === true && (!before || before.patient === true);
    // An ordinary handoff waits its own long hold from when it is asked, not from an earlier patient one.
    const requestedAt = before && (patient || !before.patient) ? before.requestedAt : Date.now();
    this.asked = { successor: parseSuccessor(command, this.host.stateDir), requestedAt, held: before?.held, retryAt: before?.retryAt, ...(patient ? { patient } : {}) };
    return { accepted: true };
  }

  /** The owner's explicit request: no new turn starts, running turns wrap up, and at the deadline the rest stop. */
  force(command: unknown, how: unknown): { accepted: true; deadline: string } {
    const successor = parseSuccessor(command, this.host.stateDir);
    const { deadlineMs = FORCE_UPDATE_DEADLINE_MS } = (how ?? {}) as { deadlineMs?: unknown };
    if (typeof deadlineMs !== 'number' || !Number.isInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > 60 * 60 * 1000) throw new TowerError('invalid', 'Invalid wrap-up time.');
    this.asked = { successor, requestedAt: this.asked?.requestedAt ?? Date.now(), held: true, retryAt: undefined };
    if (!this.forced) {
      this.forced = { deadline: Date.now() + deadlineMs };
      this.options.holdIntake?.();
      this.options.runs.beginUpdateDrain(this.forced.deadline, this.options.delegated ?? (() => false));
      this.host.changed();
    }
    return { accepted: true, deadline: new Date(this.forced.deadline).toISOString() };
  }

  /** The owner's "update now" is under way: pages show what it waits for. */
  get wrappingUp(): boolean { return Boolean(this.forced); }

  private storageHeld(): boolean { return Boolean(this.options.storage && !this.options.storage().admissionOpen); }

  /** Nothing is under way that would end, or be lost, with this worker. */
  private quiet(): boolean {
    const { runs, autoPrompts, inFlight, transient, storageBusy } = this.options;
    // Status alone is not enough: a cancelled turn may still be closing its provider process.
    if (this.host.pending() || runs.busy() || autoPrompts?.busy()) return false;
    // With storage held nothing goes on to its end here; what is saved goes on in the next worker.
    if (this.storageHeld()) return !(storageBusy ?? transient ?? inFlight)?.() && !runs.list().some(run => run.status === 'running' || run.approvals?.length);
    if (autoPrompts?.list().some(job => !JOB_ENDED.includes(job.status))) return false;
    // A forced update hands queued turns and the workflows waiting on them to the successor; otherwise a continuation
    // scheduled for later is saved and delivered by the successor, but nothing due soon or underway may be left behind.
    if (this.forced) return !(transient ?? inFlight)?.();
    return !runs.hasWorkWithin(5 * 60 * 1000) && !inFlight?.();
  }

  /** The worker's regular look at whether it can leave now. */
  async attempt(): Promise<void> {
    this.driveForced();
    const asked = this.asked;
    if (!asked || this.closing || this.draining || (asked.retryAt && Date.now() < asked.retryAt)) return;
    if (!asked.held && !asked.patient && Date.now() - asked.requestedAt >= (this.options.handoffHoldMs ?? HOLD_MS)) { asked.held = true; this.options.holdIntake?.(); }
    if (!this.quiet()) return;
    // Refuse new admissions first, then confirm nothing slipped in before this synchronous point.
    this.draining = true;
    if (!this.quiet()) { this.draining = false; return; }
    const successor = asked.successor;
    const nonce = randomBytes(16).toString('hex');
    try {
      await this.options.quiesce?.();
      // Work that slipped in while writes were saved keeps this worker in service.
      if (!this.quiet()) throw new Error('Work started while the worker was pausing.');
      await writeHandoff(this.host.runtime, { previous: this.host.instance, successor: nonce, version: APP_VERSION, clean: true, at: new Date().toISOString(), ...(this.storageHeld() ? { storageTransition: true } : {}) });
      await this.options.closeStorage?.();
    } catch (error) {
      // A quiesce that failed halfway has still paused something.
      this.options.resume?.();
      this.draining = false;
      if (!(error instanceof Error && error.message.startsWith('Work started'))) {
        // A handoff that cannot be recorded is retried later, not every second, so intake is not paused repeatedly.
        asked.retryAt = Date.now() + 60_000;
        console.error('Execution worker handoff failed; staying in service:', error);
      }
      return;
    }
    // Socket and credential are removed while this worker still holds the lock, so a successor's are never touched.
    await this.close();
    let carry: Buffer | undefined;
    // State the successor may do without never stands in the way of starting it.
    try { carry = this.options.handoffCarry?.(); } catch { console.error('The open vault could not be handed to the successor; it starts locked.'); }
    (this.options.startSuccessor ?? spawnSuccessor)(successor, nonce, carry);
    this.options.onHandedOff?.();
  }

  private driveForced(): void {
    if (!this.forced || this.closing || this.draining) return;
    this.options.runs.driveUpdateDrain();
    // A switch that still cannot happen well after the deadline must not keep new work waiting for good.
    if (Date.now() <= this.forced.deadline + FORCE_UPDATE_GIVE_UP_MS) return;
    console.error('The forced update could not hand off; new turns start again on this worker.');
    this.forced = undefined;
    this.options.runs.endUpdateDrain();
    this.options.releaseIntake?.();
    // The ordinary handoff goes on waiting for a quiet moment, its long hold counted from now.
    if (this.asked) { this.asked.held = false; this.asked.requestedAt = Date.now(); }
    this.host.changed();
  }

  /** Closes an idle worker: nothing runs or waits in it, and no request has come for a while. */
  closeIdle(): void {
    const { runs, autoPrompts, slack, github, triggers, publicAgents, inFlight } = this.options;
    // A handoff past its quiet check owns shutdown until it hands off or resumes: the state stays locked meanwhile.
    if (!this.options.onIdle || this.closing || this.draining || this.host.pending() || Date.now() - this.host.lastRequest() < (this.options.idleMs ?? 30_000)) return;
    if (runs.list().some(run => run.status === 'running' || run.status === 'queued')) return;
    // A Claude process kept for background work (a dev server) after its run ended lives in this worker too.
    if (runs.keepsProcess()) return;
    if (autoPrompts?.list().some(job => !JOB_ENDED.includes(job.status))) return;
    if (slack?.hasActive()) return;
    if (github?.hasPending() || github?.inFlight()) return;
    if (triggers?.hasActive() || triggers?.inFlight()) return;
    if (publicAgents?.hasActive() || publicAgents?.inFlight()) return;
    // A Claude Code or Codex update keeps the worker: closing would hold its lock until npm ends, keeping a new web out.
    if (inFlight?.()) return;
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
