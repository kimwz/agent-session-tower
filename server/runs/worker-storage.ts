import { join } from 'node:path';
import { TowerError } from '../../shared/errors.js';
import type { WorkerStorageStatus } from '../../shared/storage.js';
import type { SessionService } from '../sessions/service.js';
import { adoptSnapshot, preflightStorage, readRecoveryBarrier, reconcileRecovery, StorageCommandError, type StorageClient, type captureStorageBundle, type storageBuildContext } from '../storage/index.js';
import { openWorkerStorage, type StorageRefusal } from '../storage/initialize.js';
import { privateFile } from '../storage/paths.js';
import { settleRunsRetirements, unsettledRunsRetirements } from '../storage/stranded-stages.js';
import type { RunManager } from './manager.js';
import type { WorkerServices } from './worker-services.js';

export interface WorkerStorageOptions {
  stateDir: string;
  bundle: Awaited<ReturnType<typeof captureStorageBundle>>;
  build: ReturnType<typeof storageBuildContext>;
  runs: Pick<RunManager, 'pendingAdmission' | 'resolveAdmission' | 'flushState'>;
  sessions: Pick<SessionService, 'resume'>;
  services: Pick<WorkerServices, 'hold' | 'release'>;
  /** Serves pages while the start waits here: they see why, and the owner can retry, recover or hand over. */
  serve(): Promise<unknown>;
  /** The status changed: pages are told. */
  changed(): void;
}

const NOT_ADMITTED = { disposition: 'not-admitted' } as const;
const text = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * The worker's storage: opened once, and held from the first failure until the owner's retry. While it is held nothing
 * durable starts (WorkerServices), what runs goes on, and the worker keeps serving its diagnosis.
 */
export class WorkerStorage {
  /** Kept once opened: a retry reopens the same client. */
  database?: StorageClient;
  status: WorkerStorageStatus;
  /** Every SQL authority is loaded; no effect is allowed before. */
  domainsReady = false;
  /** A permission write whose outcome is not known yet: the file one left behind says so, until its repository does. */
  permissionsHeld = async (): Promise<boolean> => Boolean(await privateFile(join(this.options.stateDir, 'storage-permissions-pending.json')));
  /** A write to an outside service whose outcome is not known yet. */
  externalPending = (): boolean => false;
  /** Loads the permissions again after a retry, before they may change. */
  bindPermissions?: () => Promise<void>;
  /** Shows the moved-away sessions as they are now (session retention). */
  publishCold?: () => void;
  /** Every service is there, and the runs are this worker's own: a retry settles what the storage left open of them. */
  wired = false;

  /** The start is done: a retry opens admission by itself. Before, only the start does, from the gate it waits at. */
  private serving = false;
  /** Moves on with every failure and recovery command, so an attempt underway knows it is no longer current. */
  private generation = 0;
  private ended: Promise<void> = Promise.resolve();
  private recovering = false;
  private retrying?: Promise<WorkerStorageStatus>;
  /** Lets the start go on that waits at a gate. */
  private wake?: () => void;
  /** Tells the retry that let the start go on how that came out: past its gate or step, or held again. */
  private outcome?: () => void;

  constructor(private readonly options: WorkerStorageOptions) {
    this.status = { state: 'starting', code: 'starting', reason: 'Storage is starting.', admissionOpen: false, sessionsAvailable: false, healthStatus: 200,
      ...(options.build.ok ? { identity: options.build.identity } : {}) };
  }

  /** An owner's recovery command is underway: it is never left halfway. */
  busy(): boolean { return this.recovering; }
  /** Settles when what a hold was ending has ended. */
  settled(): Promise<void> { return this.ended; }

  /** Storage failed, or something that needs it. What `why` says goes before the storage's own failure. */
  readonly fail = (why: Partial<WorkerStorageStatus> = {}, reported = this.database?.status()): void => {
    this.generation += 1;
    const failure = reported?.failure;
    this.status = { ...this.status, state: 'unavailable', code: failure?.code ?? 'not-ready', reason: failure?.message ?? 'Storage is unavailable.', admissionOpen: false, healthStatus: 503,
      ...(failure ? { failure: { ...failure, ...(['thread-exited', 'deadline-exceeded'].includes(failure.code) ? { disposition: 'unknown' as const } : {}) } } : {}), ...why };
    this.hold();
  };

  private ready(): boolean { return this.status.state === 'ready'; }

  private hold(): void {
    this.status.admissionOpen = false;
    this.outcome?.();
    this.options.changed();
    const held = this.options.services.hold('storage');
    this.ended = Promise.all([this.ended, held]).then(() => { if (this.wired) this.show(); })
      .catch(error => console.error('Storage hold has unfinished maintenance:', error));
  }

  /** What pages can read while storage is held. */
  show(): void {
    this.publishCold?.();
    if (this.status.sessionsAvailable) this.options.sessions.resume();
  }

  /** The failure of one command, for the status. */
  private commandFailure(error: StorageCommandError): Partial<WorkerStorageStatus> {
    return { code: error.code, failure: { phase: error.phase, code: error.code, message: error.message, retryable: error.retryable,
      sourcePreserved: this.database?.status().failure?.sourcePreserved ?? this.status.failure?.sourcePreserved ?? false, at: new Date().toISOString(), disposition: error.disposition } };
  }

  /** A refusal of openWorkerStorage, as the worker reports it: admission stays closed and nothing was changed to get past it. */
  private refused(refusal: StorageRefusal): void {
    const { failure: _failure, ...held } = this.status;
    this.status = { ...held, state: refusal.state, code: refusal.code, reason: refusal.reason, healthStatus: refusal.healthStatus, admissionOpen: false,
      ...(refusal.failure ? { failure: refusal.failure } : {}) };
  }

  /**
   * One start of the storage (and every explicit retry): a fresh runtime preflight, then openWorkerStorage, which opens
   * an existing storage unchanged or refuses it, and creates the schema and empty domain authorities only where there
   * is nothing yet. A newer hold (its generation) wins over an attempt underway.
   */
  async attempt(): Promise<boolean> {
    const { stateDir, bundle } = this.options;
    const generation = this.generation;
    const current = () => generation === this.generation;
    const preflight = await preflightStorage({ bundle, stateDir });
    if (!current()) return false;
    let opened: Awaited<ReturnType<typeof openWorkerStorage>>;
    try {
      opened = await openWorkerStorage({ stateDir, bundle, preflight, database: this.database, reopen: Boolean(this.database), limits: { maxPayloadBytes: 16 * 1024 * 1024 }, onUnavailable: status => this.fail({}, status), proceed: current });
    } catch (error) {
      if (!current()) return false;
      this.fail();
      if (error instanceof StorageCommandError) this.status = { ...this.status, reason: error.message, ...this.commandFailure(error) };
      console.error('Storage preparation remains held:', error); return false;
    }
    this.database = opened.database ?? this.database;
    // A failed open (a behind store refused at open included) arrives here through `fail`, which moved the generation
    // on: it answers `aborted`, and its status is already set.
    if (opened.aborted || !current()) return false;
    if (opened.refusal) { this.refused(opened.refusal); return false; }
    if (await this.permissionsHeld()) {
      this.status = { ...this.status, state: 'recovery-required', code: 'permissions-receipt-held', reason: 'Permission receipt/effect reconciliation requires its explicit owner.', admissionOpen: false };
      return false;
    }
    if (!current()) return false;
    this.status = { ...this.status, state: 'ready', code: 'ready', reason: 'Storage is ready.', healthStatus: 200 };
    delete this.status.failure;
    return true;
  }

  readonly close = async (): Promise<void> => { try { await this.database?.close(); } catch (error) { this.fail(); throw error; } };

  /** Asked right before every effect that must not happen unless its record is kept. */
  readonly requireEffects = async (): Promise<void> => {
    if (!this.domainsReady) throw new TowerError('unavailable', 'All seven SQL authorities must be ready before effects.');
    if (this.externalPending()) throw new TowerError('unavailable', 'External SQL receipt reconciliation remains held.', NOT_ADMITTED);
    if (await this.permissionsHeld()) throw new TowerError('unavailable', 'Permission SQL receipt/effect reconciliation remains held.', NOT_ADMITTED);
    // Asked again after the gate has answered: it may have failed meanwhile.
    const gate = this.ready() ? await this.database?.gate('core') : undefined;
    if (!gate?.open || !this.ready()) throw new TowerError('unavailable', this.ready() && gate ? gate.reasons.join(', ') : this.status.reason, NOT_ADMITTED);
  };
  /** What `requireEffects` knows without waiting (no database probe): false while storage is held. */
  readonly effectsReady = (): boolean => this.domainsReady && !this.externalPending() && this.ready() && Boolean(this.database);

  /** Before each step of the start that has an effect: goes on only with an open storage, else waits for the owner's retry. */
  startupGate(): Promise<void> { return this.step(async () => {}); }

  /**
   * A step of the start that can be done again, behind its gate. One that fails for a reason `held` knows waits for the
   * owner's retry too, and is done again then: starting over instead would replay restores and services already running.
   */
  async step<T>(run: () => Promise<T>, held: (error: unknown) => Partial<WorkerStorageStatus> | undefined = error => this.lost(error)): Promise<T> {
    for (;;) {
      while (!await this.passes()) {
        this.hold();
        const woken = new Promise<void>(resolve => { this.wake = resolve; });
        await this.options.serve();
        this.show();
        await woken;
        this.wake = undefined;
      }
      this.options.services.release('storage');
      try { return await run(); }
      catch (error) {
        const why = held(error);
        if (!why) throw error;
        console.error('A step of the start waits for the storage:', error);
        this.fail(why);
      } finally { this.outcome?.(); }
    }
  }

  /** Why a step could not go on, when that was for the storage: it is held by now, refused a command, or lets nothing have an effect. */
  private lost(error: unknown): Partial<WorkerStorageStatus> | undefined {
    if (!this.ready()) return this.status;
    if (error instanceof StorageCommandError) return { reason: error.message, ...this.commandFailure(error) };
    return error instanceof TowerError && error.disposition === 'not-admitted' ? { reason: error.message } : undefined;
  }

  private async passes(): Promise<boolean> {
    if (!this.ready() || !this.database) return false;
    try {
      const gate = await this.database.gate('core');
      const admission = this.options.runs.pendingAdmission();
      const receipt = await this.permissionsHeld() || this.externalPending();
      // It may have failed while the gate was asked.
      if (!this.ready()) return false;
      if (gate.open && !receipt && !admission) return true;
      this.status = { ...this.status, state: 'recovery-required', code: 'storage-gate-held', admissionOpen: false,
        reason: receipt ? 'Permission SQL receipt/effect reconciliation remains held.' : admission ? `Run admission receipt ${admission.commandId} remains unresolved.` : gate.reasons.join(', ') };
    } catch (error) {
      this.fail({ reason: text(error) });
      if (error instanceof StorageCommandError) this.status = { ...this.status, ...this.commandFailure(error) };
      console.error('Startup storage gate remains held:', error);
    }
    return false;
  }

  /** The start is done: admission opens, unless storage failed meanwhile; then the owner's retry opens it. */
  admit(): void { this.serving = true; this.status.admissionOpen = this.ready(); }

  /** Only the owner's explicit retry starts the storage again: a refused or failed storage never retries itself. */
  readonly retry = (): Promise<WorkerStorageStatus> => {
    if (this.recovering) return Promise.reject(new TowerError('conflict', 'A recovery command is underway.'));
    // A start under way opens nothing beside a retry: what fails in it for the storage waits at its gate for the next
    // one. A start that failed for good has nothing left to go on with.
    if (!this.wake && !this.serving) return Promise.resolve(this.status);
    return this.retrying ??= this.again().finally(() => { this.retrying = undefined; });
  };

  private async again(): Promise<WorkerStorageStatus> {
    const { runs, services } = this.options;
    const generation = this.generation;
    this.hold();
    await this.ended;
    if (!await this.attempt()) return this.status;
    if (this.wired) {
      await this.requireEffects();
      const pending = runs.pendingAdmission();
      if (pending) await runs.resolveAdmission(pending.commandId);
      if (runs.pendingAdmission()) return this.status;
    }
    await this.bindPermissions?.();
    if (generation !== this.generation) return this.status;
    if (this.wake) {
      const outcome = new Promise<void>(resolve => { this.outcome = resolve; });
      this.wake();
      await outcome;
      if (!this.ready()) return this.status;
    } else { this.admit(); services.release('storage'); }
    // A runs stage this retry retired was this worker's own: its runs are live here, so once they are saved again
    // the marks known now must not cancel the queued runs of the next start. Marks a later retry makes are its own.
    if (this.wired) try {
      const marks = await unsettledRunsRetirements(this.options.stateDir);
      if (marks.length) { await runs.flushState(); await settleRunsRetirements(marks); }
    } catch (error) { console.error(`Retired runs stage evidence stays unsettled after a storage retry: ${text(error)}`); }
    return this.status;
  }

  /** The owner's recovery commands: what is held stays held after them, until a retry. */
  readonly recover = async (action: string, input: Record<string, unknown>): Promise<unknown> => {
    const { build, stateDir, runs } = this.options;
    if (!build.ok) throw new TowerError('unavailable', build.failure.message);
    if (action === 'barrier') return readRecoveryBarrier(stateDir);
    if (!['runs-receipt', 'snapshot', 'adopt', 'reconcile'].includes(action)) throw new TowerError('invalid', 'Unknown storage recovery action.');
    if (action === 'runs-receipt' && typeof input.commandId !== 'string') throw new TowerError('invalid', 'Run receipt resolution needs its fixed command ID.');
    if (this.recovering) throw new TowerError('conflict', 'A storage recovery command is underway.');
    this.recovering = true;
    try {
      if (action === 'runs-receipt') return await runs.resolveAdmission(input.commandId as string);
      if (action === 'snapshot') {
        if (!this.database || !this.status.admissionOpen) throw new TowerError('unavailable', 'Storage is held.');
        return await this.database.snapshot();
      }
      if (action === 'adopt' && (typeof input.snapshotId !== 'string' || typeof input.reason !== 'string')) throw new TowerError('invalid', 'Snapshot adoption needs an ID and reason.');
      if (action === 'reconcile' && (typeof input.barrierId !== 'string' || !Array.isArray(input.scopes) || !input.scopes.every(scope => typeof scope === 'string') || typeof input.by !== 'string' || typeof input.evidence !== 'string')) throw new TowerError('invalid', 'Recovery reconciliation needs named scopes, owner and evidence.');
      this.generation += 1;
      this.status = { ...this.status, state: 'recovery-required', code: 'owner-recovery', reason: 'Owner recovery holds durable effects.' };
      this.hold();
      await this.ended;
      if (action === 'adopt') {
        await this.close();
        return await adoptSnapshot(stateDir, { snapshotId: input.snapshotId as string, reason: input.reason as string, context: build });
      }
      return await reconcileRecovery(stateDir, { barrierId: input.barrierId as string, scopes: input.scopes as string[], by: input.by as string, evidence: input.evidence as string, context: build });
    } finally { this.recovering = false; }
  };
}
