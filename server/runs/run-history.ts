import { randomUUID } from 'node:crypto';
import type { StorageClient } from '../storage/client.js';
import { RunsRepository } from './storage-repository.js';
import { canonical, type RunDocuments, type RunRow, type RunChange } from './storage-codec.js';
import type { Run, RunInstructions } from '../../shared/types.js';
import { nativeContextObservation } from '../sessions/context.js';
import { attachmentMetadata } from '../stores/attachments.js';
import { continuationsOf } from './continuations.js';
import { LIMIT_WAIT } from './limit-resume.js';
import { parseRunOrigin } from './origin.js';
import { restorePermissionRun } from './permission-continuation.js';
import { FINISHED, finishedTime, MAX_OUTPUT, MAX_PROMPT, notAdmitted, RunError, RunAdmissionUncertain, admissionUncertain } from './run-records.js';
import { isSavedRun, savedLimit, unsavedLimit, type CreatedSession } from './saved-state.js';
import { checkedInstructions } from './turn-notes.js';

/** Finished runs kept; unfinished runs, and runs an automation still has to report, are never dropped for this. */
export const MAX_RUNS = 100;
const MAX_RETAINED = 50;
/** A retained finished run keeps what its result notice uses. */
const RETAINED_OUTPUT = 20_000;
/** Marks, in a saved run, a turn still to run whose instructions (kept only in memory) it cannot go without. */
const NEEDS_INSTRUCTIONS = 'needsInstructions';
/** Marks, in a saved run, a queued turn accepted while Tower switched workers: a restart keeps it queued. */
const KEEP_QUEUED = 'keepQueued';
/** Marks, in a saved run, a finished run an automation still has to report. */
const RETAIN = 'retain';
/** A scheduled continuation Tower was not running for is still delivered this long after its time. */
const SCHEDULE_GRACE_MS = 60 * 60 * 1000;
export const SCHEDULED_OUTPUT = 'Scheduled by the agent. Tower resumes this conversation at the scheduled time.';
export const HANDED_TO_APP_NOT_RESTARTED = 'Agent Session Tower stopped after it handed this task to the open Codex app, which may have run it. It was not started again; check the conversation first, then send an instruction to continue.';
export const RETIRED_STAGE_NOT_STARTED = 'Agent Session Tower stopped while saving this computer\'s run records, so this queued task may already have started. It was not started again; check the conversation and send an instruction to continue.';
export const UPDATE_RESUME_WAIT = 'Tower resumes this conversation on its new version.';
export const INTERRUPTED = 'Agent Session Tower stopped before this task finished. It was not restarted; send the instruction again to continue.';

/** A saved run whose turn outlived the worker goes on as it is; one of which surely nothing was sent waits in the queue again (see HostedTurns). */
export type RestoredAs = 'going on' | 'unsent';

/**
 * SQL run authority and its ordered owner operations.
 */
export class RunHistory {
  private readonly triggerLinks = new Map<string, import('../triggers/storage-commands.js').TriggerAdmissionLink>();
  linkTrigger(runId: string, link: import('../triggers/storage-commands.js').TriggerAdmissionLink): void {
    if (!this.database || !this.repository) throw notAdmitted(new RunError('Atomic trigger admission requires database authority.','unavailable'));
    if (this.triggerLinks.has(runId)) throw new Error('Trigger admission already reserved.');
    this.triggerLinks.set(runId,structuredClone(link));
  }
  forgetTrigger(runId: string): void { this.triggerLinks.delete(runId); }
  private repository?: RunsRepository;
  private database = false;
  private current?: RunDocuments;
  private readonly rows = new Map<string, RunRow>();
  private readonly failedRuns = new Set<string>();
  private readonly failedCreated = new Set<string>();
  private rememberRows(rows: readonly RunRow[]): void {
    this.rows.clear();
    for (const row of rows) this.rows.set(canonical([row.kind, row.id]), row);
  }
  private unknown?: RunAdmissionUncertain;
  private readonly newAdmissions = new Set<string>();
  private writes: Promise<void> = Promise.resolve();
  private persistenceError?: Error;
  /** Queued runs accepted while Tower switched workers, or left waiting by a turn that would have gone on without this one (see RunTable.keepWaiting); a restart keeps them queued (see KEEP_QUEUED). */
  readonly carried = new Set<string>();
  /** Runs saved as retained: kept until the automations that know which runs they need are loaded (`markReady`). */
  readonly restoredRetained = new Set<string>();
  private retained: () => Iterable<string> = () => [];

  /**
   * `_stateDir` is no longer read (the JSON transfer that used it is gone); callers still pass it. `ahead` is what every
   * save waits for: a run must never be saved with what its turn's journal does not have yet (see HostedTurns).
   */
  constructor(_stateDir: string, storage?: StorageClient, private readonly ahead: () => Promise<unknown> | undefined = () => undefined) {
    if (storage) this.repository = new RunsRepository(storage);
  }

  /**
   * Bind exactly the worker's SDK, before restoration. The repository survives its close/reopen. `afterRetiredStage`:
   * this start removed a runs write an earlier worker never finished (see server/storage/stranded-stages.ts). A worker
   * up to 1.190.0 may have left it while a run was starting, so restore then starts no queued run by itself. This build
   * sends nothing before the start is committed (TurnHost.runSaved); its own stages, of large saves, cancel the same way
   * because a stage does not say which build left it.
   */
  useStorage(storage: StorageClient, options: { afterRetiredStage?: boolean } = {}): void {
    if (this.repository && this.repository.storage !== storage) throw new Error('Runs already belongs to another storage owner.');
    this.repository ??= new RunsRepository(storage);
    if (options.afterRetiredStage) this.afterRetiredStage = true;
  }
  private afterRetiredStage = false;
  private async readDatabase(): Promise<void> {
    if (!this.repository) throw new Error('Runs storage is unavailable; SQL authority is required.');
    this.database = await this.repository.databaseAuthority();
    if (!this.database) throw new Error('Runs SQL authority is missing.');
    if (this.database && !this.current) {
      const current = await this.repository.exportCurrent();
      this.current = current.documents; this.rememberRows(current.rows);
    }
  }
  /** Known refusals retain their exact touched identities for the owner's next corrective operation. */
  retryRows(): { runIds: string[]; createdIds: string[] } {
    return this.unknown ? { runIds: [], createdIds: [] } : { runIds: [...this.failedRuns], createdIds: [...this.failedCreated] };
  }
  pendingAdmission(): { commandId: string; sha256: string } | undefined { return this.unknown?.identity; }
  reservingAdmission(id: string): boolean { return this.newAdmissions.has(id); }
  async resolveAdmission(): Promise<{ disposition: 'committed' | 'not-committed'; runIds: Set<string>; newRunIds: string[]; newRuns: Map<string, Run>; touchedRunIds: string[]; touchedCreatedIds: string[] }> {
    if (!this.unknown || !this.repository) throw new Error('No uncertain runs admission.');
    await this.writes;
    const result = await this.repository.resolvePending();
    if (result === 'unknown') throw this.unknown;
    const current = await this.repository.exportCurrent();
    this.unknown = undefined; this.persistenceError = undefined;
    this.current = current.documents; this.rememberRows(current.rows);
    const newRunIds = [...this.newAdmissions];
    const newRuns = new Map<string, Run>();
    for (const run of current.documents.runs) if (this.newAdmissions.has(run.id)) {
      const admitted = { ...unsavedLimit(run), ...(current.documents.instructions[run.id] ? { instructions: current.documents.instructions[run.id] } : {}) };
      for (const marker of [NEEDS_INSTRUCTIONS, KEEP_QUEUED, RETAIN]) delete (admitted as unknown as Record<string, unknown>)[marker];
      newRuns.set(run.id, admitted);
    }
    this.newAdmissions.clear();
    for (const id of newRunIds) this.triggerLinks.delete(id);
    const touchedRunIds = [...this.failedRuns], touchedCreatedIds = [...this.failedCreated];
    this.failedRuns.clear(); this.failedCreated.clear();
    return { disposition: result, runIds: new Set(current.documents.runs.map(run => run.id)), newRunIds, newRuns, touchedRunIds, touchedCreatedIds };
  }

  /** Runtime reads only the imported SQL authority; JSON belongs to transfer/export. */
  async readCreated(): Promise<unknown> {
    await this.readDatabase();
    return structuredClone(this.current!.created);
  }

  /** `as` is asked once, with the runs as they were saved. */
  async restore(as: (rows: readonly Run[]) => ReadonlyMap<string, RestoredAs> = () => new Map()): Promise<Run[]> {
    await this.readDatabase();
    const kept = new Map(Object.entries(this.current!.instructions).map(([id, value]) => [id, { ...checkedInstructions(value), required: true }]));
    const restored = restoreRuns(this.current!.runs, kept, Date.now(), { afterRetiredStage: this.afterRetiredStage, as });
    for (const id of restored.restoredRetained) this.restoredRetained.add(id);
    for (const id of restored.carried) this.carried.add(id);
    return restored.runs;
  }
  /** Startup reconciliation includes rows dropped by restore's bounded pruning. */
  storedRunIds(): string[] { return [...new Set([...this.current!.runs.map(run => run.id), ...Object.keys(this.current!.instructions)])]; }

  /** Runs an automation still has to report: kept through pruning and restarts. */
  setRetained(retained: () => Iterable<string>): void { this.retained = retained; }

  /**
   * The retained runs that are still here, newest first, at most MAX_RETAINED, each with what carried its work on (its
   * outcome is there); and the `receipts`.
   */
  retainedIds(runs: ReadonlyMap<string, Run>, receipts: readonly string[]): Set<string> {
    const ids = [...new Set([...this.restoredRetained, ...this.retained()])].map(id => runs.get(id)).filter((run): run is Run => !!run)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, MAX_RETAINED).map(run => run.id);
    const all = [...runs.values()];
    return new Set([...ids.flatMap(id => [id, ...continuationsOf(all, id).map(run => run.id)]), ...receipts]);
  }

  /** One owner operation: snapshot only its touched rows before joining the ordered write queue. */
  saveRows(input: { runs: readonly Run[]; deleted: readonly string[]; created: readonly CreatedSession[];
    deletedCreated: readonly string[]; retained: ReadonlySet<string> }): void {
    if (!this.database || !this.repository) throw notAdmitted(new RunError('Runs SQL authority is required.', 'unavailable'));
    if (!input.runs.length && !input.deleted.length && !input.created.length && !input.deletedCreated.length) return;
    const snapshots: RunRow[] = [], removals: { kind: RunRow['kind']; id: string }[] = [];
    for (const run of input.runs) {
      if (run.status !== 'queued') this.carried.delete(run.id);
      if (!this.rows.has(canonical(['run', run.id]))) this.newAdmissions.add(run.id);
      snapshots.push({ kind: 'run', id: run.id, json: canonical(savedRun(run, {
        required: Boolean(run.instructions?.required), carried: this.carried.has(run.id), retained: input.retained.has(run.id),
      })) });
      if (run.instructions?.required && !FINISHED.has(run.status)) snapshots.push({ kind: 'instruction', id: run.id, json: canonical(run.instructions) });
      else removals.push({ kind: 'instruction', id: run.id });
    }
    for (const value of input.created) snapshots.push({ kind: 'created', id: value.session.id, json: canonical(value) });
    for (const id of input.deleted) { removals.push({ kind: 'run', id }, { kind: 'instruction', id }); this.carried.delete(id); }
    for (const id of input.deletedCreated) removals.push({ kind: 'created', id });
    const touchedRuns = [...input.runs.map(run => run.id), ...input.deleted];
    const touchedCreated = [...input.created.map(value => value.session.id), ...input.deletedCreated];
    this.writes = this.writes.then(async () => {
      const ahead = this.ahead();
      if (ahead) await ahead;
      if (this.unknown) throw this.unknown;
      const id = `runs-${randomUUID()}`;
      const changes: RunChange[] = [];
      for (const row of snapshots) {
        const previous = this.rows.get(canonical([row.kind, row.id]));
        // Compare only the explicitly touched identity; never enumerate history to discover mutations.
        if (row.json !== previous?.json) changes.push({ ...row, previous: previous?.json ?? null });
      }
      for (const key of removals) {
        const previous = this.rows.get(canonical([key.kind, key.id]));
        if (previous) changes.push({ ...previous, previous: previous.json, remove: true });
      }
      const triggerLinks = changes.filter(row => row.kind === 'run' && row.previous === null && !row.remove)
        .flatMap(row => { const link = this.triggerLinks.get(row.id); return link ? [link] : []; });
      try { await this.repository!.update(changes, id, triggerLinks); }
      catch (error) {
        if (admissionUncertain(error)) {
          this.unknown = new RunAdmissionUncertain('Run admission has an uncertain durable result. Resolve its fixed receipt before starting or resending.',
            this.repository!.lastIntent!, this.repository!.pending()?.finalSent && (error as { disposition?: string }).disposition === 'committed' ? 'committed' : 'unknown', error);
          throw this.unknown;
        }
        throw error;
      }
      for (const row of changes) {
        const key = canonical([row.kind, row.id]);
        if (row.remove) this.rows.delete(key); else this.rows.set(key, { kind: row.kind, id: row.id, json: row.json });
      }
      for (const runId of touchedRuns) { this.newAdmissions.delete(runId); this.triggerLinks.delete(runId); }
      this.current = undefined;
      for (const runId of touchedRuns) this.failedRuns.delete(runId);
      for (const createdId of touchedCreated) this.failedCreated.delete(createdId);
      if (!this.failedRuns.size && !this.failedCreated.size) this.persistenceError = undefined;
    }).catch((error: Error) => {
      for (const runId of touchedRuns) this.failedRuns.add(runId);
      for (const createdId of touchedCreated) this.failedCreated.add(createdId);
      this.persistenceError = error;
    });
  }

  /** Waits for every queued save; a failed one refuses, so nothing is acknowledged that is not on disk. */
  async flush(): Promise<void> {
    await this.writes;
    if (this.unknown) throw this.unknown;
    if (this.persistenceError) throw notAdmitted(new RunError(`Cannot save the instruction queue: ${this.persistenceError.message}`, 'unavailable'));
  }

  /** After a flush: refuses when instructions of turns still to run are not on disk, as a handoff would lose them. */
  checkInstructionsSaved(): void {
    if (this.unknown) throw this.unknown;
    if (this.persistenceError) throw new RunError(`Cannot save instructions of turns still to run: ${this.persistenceError.message}`, 'unavailable');
  }
}

/**
 * The saved runs as a new worker takes them over. Every unfinished run and every run an automation still has to
 * report comes back; of the rest, the newest. Nothing interrupted starts again by itself: a running turn ends as an
 * error and a queued one as cancelled, except Tower's own continuations, a scheduled one still within its grace
 * period, one marked as `carried`, and what `as` says of turns that outlived the worker.
 */
export function restoreRuns(saved: readonly unknown[], kept: ReadonlyMap<string, RunInstructions>, now = Date.now(), options: { afterRetiredStage?: boolean; as?: (rows: readonly Run[]) => ReadonlyMap<string, RestoredAs> } = {}): { runs: Run[]; restoredRetained: string[]; carried: string[] } {
  const runs: Run[] = [], restoredRetained: string[] = [], carried: string[] = [];
  const valid = saved.filter(isSavedRun);
  const marked = (value: Run, key: string) => (value as unknown as Record<string, unknown>)[key] === true;
  const restoredAs = options.as?.(valid);
  const finished = valid.filter(value => FINISHED.has(value.status) && !marked(value, RETAIN) && !restoredAs?.has(value.id)).sort((a, b) => finishedTime(a) - finishedTime(b));
  const dropped = new Set(finished.slice(0, Math.max(0, finished.length - MAX_RUNS)));
  for (const row of valid) {
    if (dropped.has(row)) continue;
    const value = unsavedLimit(row);
    const run: Run = { ...value, prompt: value.prompt.slice(0, MAX_PROMPT), output: value.output.slice(-MAX_OUTPUT),
      ...(value.attachments ? { attachments: value.attachments.map(item => attachmentMetadata(item)!) } : {}) };
    // A malformed origin never reads back as owner work.
    if (value.origin !== undefined) run.origin = parseRunOrigin(value.origin) ?? { kind: 'unknown' };
    // A permission request belongs to a live process, never a restored run.
    delete run.approvals;
    delete run.instructions;
    let needsInstructions = marked(value, NEEDS_INSTRUCTIONS);
    // Tower's own words to that one turn are not worth a turn of their own.
    const again = restoredAs?.get(run.id) === 'unsent' && !FINISHED.has(run.status) && !run.updateWrapUp;
    const keepQueued = marked(value, KEEP_QUEUED) || again;
    if (marked(value, RETAIN)) restoredRetained.push(run.id);
    for (const key of [NEEDS_INSTRUCTIONS, KEEP_QUEUED, RETAIN]) delete (run as unknown as Record<string, unknown>)[key];
    const instructions = needsInstructions && !FINISHED.has(run.status) ? kept.get(run.id) : undefined;
    if (instructions) { run.instructions = instructions; needsInstructions = false; }
    delete run.canSteer; delete run.steerBlocked;
    delete run.backgroundWait;
    if (restoredAs?.get(run.id) === 'going on') { runs.push(run); continue; }
    if (again) { run.status = 'queued'; run.output = ''; delete run.startedAt; delete run.steering; delete run.towerTools; delete run.turn; delete run.handedToApp; delete run.app; }
    if (run.steering?.state === 'sending') run.steering.state = 'uncertain';
    const context = nativeContextObservation(run.contextUsage);
    if (context) run.contextUsage = context; else delete run.contextUsage;
    // A continuation that has not started is only a time and the agent's own prompt; it waits again, unless it needed
    // instructions, which did not survive the restart.
    if (run.status === 'queued' && (run.ownerStopped || run.handedToApp)) {
      // Stopping saves the owner's word before the outcome, so it can be all that reached the disk.
      run.status = 'cancelled';
      run.finishedAt = new Date().toISOString();
      if (run.handedToApp) run.error = HANDED_TO_APP_NOT_RESTARTED;
      delete run.handedToApp;
    } else if (run.status === 'queued' && options.afterRetiredStage && !again) {
      // Releases up to 1.190.0 sent the prompt while the start was still being staged, so a stage they left may be one;
      // not of a run that was surely never sent.
      run.status = 'cancelled';
      run.error = RETIRED_STAGE_NOT_STARTED;
      run.finishedAt = new Date().toISOString();
    } else if (run.status === 'queued' && run.scheduled && needsInstructions) {
      run.status = 'cancelled';
      run.error = 'Agent Session Tower restarted before this continuation, and it would have run without the instructions Tower gave its turn. It was not started; send an instruction to continue.';
      run.finishedAt = new Date().toISOString();
    } else if (restorePermissionRun(run)) { /* A permission notice or continuation (see permission-continuation.ts). */ }
    else if (run.status === 'queued' && run.scheduled?.resume === 'update') run.output = UPDATE_RESUME_WAIT;
    // However long this computer was off: the limit has reset all the more, and the work still waits for it.
    else if (run.status === 'queued' && run.scheduled?.resume === 'limit') run.output = LIMIT_WAIT;
    else if (run.status === 'queued' && run.scheduled && Date.parse(run.scheduled.at) > now - SCHEDULE_GRACE_MS) run.output = SCHEDULED_OUTPUT;
    // The worker before this one was to start it, or was leaving: it runs here, exactly once.
    else if (run.status === 'queued' && keepQueued && !needsInstructions) carried.push(run.id);
    else if (run.status === 'running' || run.status === 'queued') {
      const missedSchedule = run.status === 'queued' && run.scheduled;
      run.status = run.status === 'running' ? 'error' : 'cancelled';
      run.error = run.steering
        ? 'Agent Session Tower stopped before this inserted instruction finished. It was not resent. Check the conversation before sending again.'
        : missedSchedule
          ? 'Agent Session Tower was not running when this scheduled continuation was due. It was not started; send an instruction to continue.'
          : INTERRUPTED;
      run.finishedAt = new Date().toISOString();
    }
    runs.push(run);
  }
  return { runs, restoredRetained, carried };
}

/** A run as its row keeps it: live-only fields left out, the markers a restore reads added. */
export function savedRun(run: Run, marks: { required: boolean; carried: boolean; retained: boolean }): Record<string, unknown> {
  const { approvals: _approvals, canSteer: _canSteer, steerBlocked: _steerBlocked, instructions: _instructions, ...saved } = run;
  const value: Record<string, unknown> = { ...savedLimit(saved) };
  if (marks.required && !FINISHED.has(run.status)) value[NEEDS_INSTRUCTIONS] = true;
  if (marks.carried) value[KEEP_QUEUED] = true;
  if (marks.retained && FINISHED.has(run.status)) { value[RETAIN] = true; value.output = run.output.slice(-RETAINED_OUTPUT); }
  return value;
}
