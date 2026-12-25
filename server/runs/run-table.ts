import { mkdir } from 'node:fs/promises';
import type { Run, Session } from '../../shared/types.js';
import { AttachmentStore } from '../stores/attachments.js';
import type { StorageClient } from '../storage/client.js';
import { continuedForLimit } from './limit-resume.js';
import { noteHanded } from './own-requests.js';
import { retainedReceipts } from './permission-continuation.js';
import { MAX_RUNS, RunHistory, type RestoredAs } from './run-history.js';
import { addOutput, admissionUncertain, errorMessage, FINISHED, finishedTime, RunError } from './run-records.js';
import { CreatedSessionRegistry } from './session-registry.js';

/** What the table asks of, and tells, the parts around it. */
export interface RunTableHooks {
  /** The provider's own session of this ID, as discovery sees it. */
  native(id: string): Session | undefined;
  /** Something watchers see changed. */
  changed(): void;
  /** Something may be able to start now. */
  wake(): void;
  /** In every change: the rules that end runs or queue what carries them on, before anything is dropped or saved. */
  sweep(): void;
  /** Whether a provider process lives under this run, whose record then stays. */
  live(runId: string): boolean;
  /** Whether a run accepted now is started by the worker that takes over (see RunHistory.carried). */
  carried(run: Run): boolean;
  /** What has to be over before a save, if anything (see HostedTurns.recorded). */
  recorded?(): Promise<unknown> | undefined;
}

/** The turns that outlived the worker before this one (see HostedTurns and AppTurns). */
export interface Outlived {
  restoredAs(rows: readonly Run[]): ReadonlyMap<string, RestoredAs>;
  /** Goes on with them, once the runs are back and before anything is saved or dropped. */
  takeOver(): void;
}

/** What undoes an admission nobody knows the outcome of, or the turn an instruction was held back from. */
interface Unsaved { createdIds?: string[]; sessionId?: string; unsentTo?: string }

/**
 * The runs and the conversations they created: the only owner of their records, of telling that they changed, and of
 * saving them. A run is changed in place by whoever decides about it, followed by `changed`, which applies in one step
 * every rule that depends on other runs, and saves.
 */
export class RunTable {
  readonly runs = new Map<string, Run>();
  readonly registry: CreatedSessionRegistry;
  readonly attachments: AttachmentStore;
  readonly history: RunHistory;
  /** Runs being admitted or inserted right now: nothing else starts, inserts or drops them. */
  readonly admitting = new Set<string>();
  /** Runs whose provider is known to be done with them; a restored finished run is, its transport is gone. */
  readonly settled = new Set<string>();
  /** Runs whose save has no receipt yet. */
  private readonly unsaved = new Map<string, Unsaved>();
  private readonly saveWaiters = new Map<string, { commandId: string; settle(saved: boolean, error?: Error): void }>();
  private readonly touched = new Set<string>();
  private retained = new Set<string>();
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private outputTimer?: ReturnType<typeof setTimeout>;
  started = false;
  stopping = false;
  /** Storage failure pauses durable starts without disposing providers or their approvals. */
  storageHeld = false;

  constructor(private readonly options: { stateDir: string; storage?: StorageClient; outputPersistMs?: number }, private readonly hooks: RunTableHooks) {
    this.history = new RunHistory(options.stateDir, options.storage, hooks.recorded);
    this.attachments = new AttachmentStore(options.stateDir);
    this.registry = new CreatedSessionRegistry({ native: hooks.native, persist: () => this.persist() });
  }

  all(): Run[] { return [...this.runs.values()]; }
  find(id: string): Run {
    const run = this.runs.get(id);
    if (!run) throw new RunError('Task not found.', 'not-found');
    return run;
  }

  /** `keepRestored`: the automations that know which finished runs they still report are loaded later. */
  async start(keepRestored: boolean, ...outlived: readonly Outlived[]): Promise<void> {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    await this.attachments.start();
    const saved = await this.history.readCreated();
    if (saved !== undefined) this.registry.load(saved);
    for (const run of await this.history.restore(rows => new Map(outlived.flatMap(turns => [...turns.restoredAs(rows)])))) this.runs.set(run.id, run);
    this.touch(...this.history.storedRunIds(), ...this.runs.keys());
    this.started = true;
    if (!keepRestored) this.history.restoredRetained.clear();
    for (const turns of outlived) turns.takeOver();
    // No transport from the predecessor remains for an already terminal history item but those.
    // Unread results and approvals have their own retention protection; native activity is checked separately.
    for (const run of this.runs.values()) if (FINISHED.has(run.status) && !this.hooks.live(run.id)) this.settled.add(run.id);
    this.changed();
    await this.flush();
  }

  /** Nothing is saved on a timer from here; what waits for a save is told it did not come. */
  stop(): void {
    this.stopping = true;
    for (const id of [...this.saveWaiters.keys()]) this.stopWaiting(id);
    if (this.notifyTimer) clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
    this.cancelOutputPersist();
  }

  touch(...ids: string[]): void { for (const id of ids) this.touched.add(id); }
  add(run: Run): void { this.runs.set(run.id, run); this.changed(run); }
  remove(id: string): void { this.runs.delete(id); this.touch(id); }
  wake(): void { this.hooks.wake(); }

  /** The end of a run, whoever decided it. */
  finish(run: Run, status: 'completed' | 'error' | 'cancelled', error?: string): void {
    run.status = status; run.finishedAt = new Date().toISOString();
    if (error !== undefined) run.error = error;
    this.changed(run);
  }
  fail(run: Run, error: unknown): void { if (run.status !== 'cancelled') this.finish(run, 'error', errorMessage(error)); }
  supersede(run: Run, reason: string): void { run.output = `Scheduled continuation not started: ${reason}`; this.finish(run, 'cancelled'); }
  /** Why a queued run does not start yet, for its page. */
  waits(run: Run, reason: string): void { if (run.output !== reason) { run.output = reason; this.changed(run); } }

  append(run: Run, value: string): void {
    addOutput(run, value);
    this.notifyOutput(run);
  }

  /** What a run shows changed: told at most every 200 ms. */
  notifyOutput(run: Run): void {
    this.touch(run.id);
    this.notifyTimer ??= setTimeout(() => { this.notifyTimer = undefined; this.outputChanged(); }, 200).unref();
  }

  /**
   * Output is shown at once but saved on a slower cadence: a restored in-progress run is marked
   * interrupted anyway, and every state change saves the latest output with it.
   */
  private outputChanged(): void {
    this.hooks.changed();
    if (this.stopping) return;
    this.outputTimer ??= setTimeout(() => { this.outputTimer = undefined; this.persist(); }, this.options.outputPersistMs ?? 2000).unref();
  }

  private cancelOutputPersist(): void {
    if (this.outputTimer) clearTimeout(this.outputTimer);
    this.outputTimer = undefined;
  }

  changed(...changed: Run[]): void {
    this.touch(...changed.map(run => run.id));
    changed.forEach(noteHanded);
    for (const run of this.runs.values()) {
      if (run.status !== 'running' || run.steering?.state !== 'delivered') continue;
      const target = this.runs.get(run.steering.targetRunId);
      if (target && FINISHED.has(target.status)) {
        run.status = target.status; run.finishedAt = target.finishedAt; run.error = target.error;
        this.settled.add(run.id); this.touch(run.id);
      }
    }
    this.hooks.sweep();
    const retained = this.retainedIds();
    this.prune(retained);
    this.persist(retained); this.hooks.changed();
  }

  private retainedIds(): Set<string> { return this.history.retainedIds(this.runs, [...retainedReceipts(this.runs.values()), ...continuedForLimit(this.runs)]); }

  /** The runs that finished longest ago go first: a long turn that just finished is still read by its watchers. */
  private prune(retained: ReadonlySet<string>): void {
    const finished = this.all().filter(run => FINISHED.has(run.status) && !retained.has(run.id) && !this.history.reservingAdmission(run.id) && !this.admitting.has(run.id) && !this.hooks.live(run.id)).sort((a, b) => finishedTime(a) - finishedTime(b));
    for (const run of finished.slice(0, Math.max(0, finished.length - MAX_RUNS))) { this.remove(run.id); this.settled.delete(run.id); }
  }

  /** Saves everything `change` does at once: a run's end must not be on disk without what carries its work on, nor the other way round. */
  atOnce(change: () => void): void {
    this.together = true;
    try { change(); } finally { this.together = false; this.persist(); }
  }
  private together = false;

  /** Queues every touched row for saving, in the state it has now. */
  persist(retained = this.retainedIds()): void {
    if (this.together) return;
    // This save includes any streamed output that was waiting for its slower cadence.
    this.cancelOutputPersist();
    for (const run of this.runs.values()) if (run.status === 'queued' && !this.history.carried.has(run.id) && this.hooks.carried(run)) { this.history.carried.add(run.id); this.touch(run.id); }
    // Marker changes are explicit set operations, independent of run-state observation.
    this.touch(...[...retained].filter(id => !this.retained.has(id)), ...[...this.retained].filter(id => !retained.has(id)));
    this.retained = new Set(retained);
    const retry = this.history.retryRows();
    this.touch(...retry.runIds);
    for (const id of retry.createdIds) this.registry.touch(id);
    const ids = [...this.touched]; this.touched.clear();
    const createdIds = this.registry.takeTouched();
    this.history.saveRows({
      runs: ids.flatMap(id => { const run = this.runs.get(id); return run ? [run] : []; }),
      deleted: ids.filter(id => !this.runs.has(id)),
      created: createdIds.flatMap(id => { const row = this.registry.records.get(id); return row ? [row] : []; }),
      deletedCreated: createdIds.filter(id => !this.registry.records.has(id)), retained,
    });
  }

  /**
   * The turn before them in the conversation, which would have gone on without this worker, is over: messages that wait
   * there are still started if this worker ends before it starts them, by the next one (see restoreRuns).
   */
  keepWaiting(sessionId: string): void {
    for (const run of this.runs.values()) if (run.sessionId === sessionId && run.status === 'queued' && !run.scheduled && !run.updateWrapUp) { this.history.carried.add(run.id); this.touch(run.id); }
  }

  /** Once no other worker is to take over, a scheduled continuation keeps to its time again: marked, it would start however late (see restoreRuns). */
  uncarry(): void {
    const again = this.all().filter(run => run.scheduled && !this.hooks.carried(run) && this.history.carried.delete(run.id));
    if (again.length) this.changed(...again);
  }

  /** Waits for every change so far to reach disk; one that did not refuses. */
  flush(): Promise<void> { return this.history.flush(); }

  /** Like `flush`, with the latest output and everything a worker that takes over needs. */
  async flushState(): Promise<void> {
    // Before restore completes, the empty live maps do not represent the saved source.
    if (this.started) this.persist();
    await this.flush();
    this.history.checkInstructionsSaved();
  }

  pendingAdmission(): { commandId: string; sha256: string } | undefined { return this.history.pendingAdmission(); }
  /** Whether nothing may start: storage is held, or a save's outcome is not known. */
  held(): boolean { return this.storageHeld || Boolean(this.pendingAdmission()); }
  releaseStorage(): void { if (this.pendingAdmission()) return; this.storageHeld = false; this.uncarry(); this.wake(); }

  uncertain(runId: string): boolean { return this.unsaved.has(runId); }
  /** The save of this run has no receipt: what was prepared for it is kept until `resolveAdmission` knows. */
  markUncertain(runId: string, prepared: Unsaved = {}): void { this.unsaved.set(runId, { ...this.unsaved.get(runId), ...prepared }); }

  /**
   * Waits until what was reported of the run so far is on disk, through the receipt of a write whose answer was lost;
   * false means it was stopped meanwhile (see TurnHost.runSaved).
   */
  async saved(run: Run): Promise<boolean> {
    for (;;) {
      try { await this.flush(); return true; }
      catch (error) {
        if (!admissionUncertain(error)) {
          // Another conversation's refused save: this run's own rows are on disk.
          const { runIds, createdIds } = this.history.retryRows();
          if (!runIds.includes(run.id) && !createdIds.includes(run.sessionId)) return true;
          throw error;
        }
        const pending = this.history.pendingAdmission();
        if (!pending) throw error;
        if (this.stopping || run.ownerStopped || FINISHED.has(run.status)) return false;
        // Only explicit receipt resolution wakes this wait. No polling or provider replay.
        const saved = await new Promise<boolean>((resolve, reject) => {
          // A new conversation's start and identity can wait at once, for the same receipt.
          const other = this.saveWaiters.get(run.id);
          this.saveWaiters.set(run.id, { commandId: pending.commandId, settle: (saved, failure) => {
            this.saveWaiters.delete(run.id);
            other?.settle(saved, failure);
            if (failure) reject(failure); else resolve(saved);
          } });
        });
        if (!saved) return false;
        // Whatever the receipt said, this run's own state was queued for saving again: the write may
        // have been another conversation's, or this one's and not committed.
      }
    }
  }
  /** The run is over or stopped: whoever waits for its save hears that it does not go on. */
  stopWaiting(runId: string): void { this.saveWaiters.get(runId)?.settle(false); }

  /** Receipt inspection settles durability only; it never starts a provider or resends work. */
  async resolveAdmission(commandId: string): Promise<{ disposition: 'committed' | 'not-committed'; runIds: string[] }> {
    if (this.history.pendingAdmission()?.commandId !== commandId) throw new RunError('Unknown admission receipt identity.', 'conflict');
    const resolved = await this.history.resolveAdmission(), runIds = [...new Set([...resolved.newRunIds, ...this.unsaved.keys()])];
    // The history holds nothing any more, so until the current state is queued again below, a turn that asks whether its
    // start is saved would hear yes. Nothing is awaited in between; the files follow.
    const files: Promise<void>[] = [];
    for (const id of runIds) {
      const prepared = this.unsaved.get(id), run = resolved.newRuns.get(id) ?? this.runs.get(id);
      if (resolved.newRunIds.includes(id) && !resolved.runIds.has(id) && !prepared?.unsentTo) {
        this.runs.delete(id);
        if (prepared?.sessionId) this.registry.removeUnconfirmed(prepared.sessionId, id);
        if (prepared?.createdIds) files.push(this.attachments.rollback(prepared.createdIds));
      } else if (run) {
        if (resolved.newRuns.has(id)) this.runs.set(id, run);
        if (prepared?.unsentTo) {
          // A storage receipt cannot authorize a new turn for an instruction never handed to its target.
          run.steering = { targetRunId: prepared.unsentTo, state: 'uncertain', requestedAt: run.steering?.requestedAt ?? run.createdAt };
          run.status = 'error'; run.finishedAt = new Date().toISOString();
          run.error = 'Instruction was not sent to the target turn. Send a new instruction to deliver it.';
        }
        files.push(this.retainAttachments(run));
      }
      this.unsaved.delete(id); this.admitting.delete(id);
    }
    this.touch(...resolved.touchedRunIds, ...runIds);
    for (const id of resolved.touchedCreatedIds) this.registry.touch(id);
    this.changed();
    // The current state is queued by now: a waiter goes on with its save, and only a run whose admission was undone ends.
    for (const [id, waiter] of [...this.saveWaiters]) if (waiter.commandId === commandId) {
      if (this.runs.has(id)) waiter.settle(true);
      else waiter.settle(false, new Error('The write was not committed. No receipt authorized delivery.'));
    }
    await Promise.all(files);
    await this.flush();
    return { disposition: resolved.disposition, runIds };
  }

  async retainAttachments(run: Run): Promise<void> {
    try { await this.attachments.retain(run.attachments?.map(item => item.id) ?? []); }
    catch { console.error('Accepted run attachment retention failed; durable references protect the files until the next sweep.'); }
  }
}
