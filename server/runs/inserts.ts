import type { Run, SteerBlock } from '../../shared/types.js';
import { attachmentPrompt, type StoredAttachment } from '../stores/attachments.js';
import type { LaunchGate } from './launch-gate.js';
import { waitsForLimit } from './limit-resume.js';
import type { LiveTurns } from './live-turns.js';
import { sameDelegation, sameOrigin } from './origin.js';
import { admissionUncertain, due, errorMessage, FINISHED, notAdmitted, ownerMessage, RunError } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { RunView } from './run-view.js';
import { insertedAs, SteeringError } from './steering.js';
import type { LiveTurn } from './turn-host.js';
import type { TurnNotes } from './turn-notes.js';
import type { UpdateDrain } from './update-drain.js';

export interface SteerOptions {
  /** Only while the turn still just waits for its background work. */
  whileWaiting?: boolean;
  /** Only into that turn: a decision made about one turn never lands in the next. */
  targetRunId?: string;
}

const rejected = (message: string) => new SteeringError(message, 'rejected');
/** Whether a run only waits for its background work, so the next message may go in by itself: not while its agents ask the owner. */
const onlyWaits = (run: Run): boolean => Boolean(run.backgroundWait) && !run.approvals?.length;

/**
 * What becomes of an instruction that waits in the queue, other than a start of its own: it goes into the turn its
 * conversation runs, becomes the next run of the Claude process kept there, or its owner takes it back.
 */
export class Inserts {
  private readonly deliveries = new Map<string, Promise<Run>>();
  constructor(private readonly table: RunTable, private readonly live: LiveTurns, private readonly view: RunView, private readonly gate: LaunchGate, private readonly drain: UpdateDrain, private readonly notes: TurnNotes,
    /** Whether nothing may be done with the run: its conversation is being moved, or it is a notice for another turn. */
    private readonly held: (run: Run) => boolean) {}

  /** What the page offers for a waiting instruction: the insert button, or why not, and to change it. */
  offered(run: Run): Partial<Run> {
    const into = this.into(run);
    return { canSteer: Boolean(into && 'target' in into), ...(into && 'blocked' in into ? { steerBlocked: into.blocked } : {}), ...(this.takeable(run) ? { editable: true } : {}) };
  }

  /**
   * The running turn a queued instruction can go into now, or why it cannot while one runs in its session. Nothing is
   * said when no turn runs there or the instruction is not one the owner could insert (scheduled, being admitted).
   */
  private into(run: Run): { target: Run; turn: LiveTurn } | { blocked: SteerBlock } | undefined {
    if (this.held(run)) return undefined;
    if (this.table.stopping || run.status !== 'queued' || run.steering || (run.scheduled && !(run.scheduled.resume === 'limit' && due(run))) || this.table.admitting.has(run.id) || this.live.get(run.id)) return undefined;
    const target = this.table.all().find(item => item.sessionId === run.sessionId && item.status === 'running' && !item.steering) ?? this.live.kept(run.sessionId);
    // Tower's continuation after a usage limit goes into a kept process as a turn of its own, never into a running turn.
    if (!target || (run.scheduled && !FINISHED.has(target.status))) return undefined;
    // A turn of its own carries its instructions; inserted text reaches the running turn alone, and would lose them.
    if (run.instructions?.required && !this.adoptable(target)) return { blocked: 'instructions' };
    if (run.model && run.model !== (target.model ?? this.view.session(run.sessionId)?.model)) return { blocked: 'model' };
    if (run.effort && run.effort !== target.effort) return { blocked: 'effort' };
    // An inserted instruction runs with the active turn's tools, approvals and secret credential. They follow origin,
    // the calling turn (secrets/access.ts reviews delegated work) and session, so only the same origin from the same
    // calling turn in the same session carries exactly the same authority.
    if (!sameOrigin(run.origin, target.origin)) return { blocked: 'origin' };
    if (!sameDelegation(run.delegation, target.delegation)) return { blocked: 'delegation' };
    // Work for a controlling Tower's todo reports there with its turn's own tools, so it joins only a turn for that todo;
    // in a kept process it is a turn of its own.
    if (run.hostTodo && !FINISHED.has(target.status) && run.hostTodo.todo !== target.hostTodo?.todo) return { blocked: 'delegation' };
    const turn = this.live.get(target.id);
    // A kept process takes a run only as a turn of its own, between the turns Claude starts there by itself.
    if (FINISHED.has(target.status) && !this.adoptable(target)) return { blocked: 'starting' };
    return turn?.canSteer() ? { target, turn } : { blocked: 'starting' };
  }

  private open(run: Run): { target: Run; turn: LiveTurn } | undefined {
    const into = this.into(run);
    return into && 'target' in into ? into : undefined;
  }

  /**
   * Whether a run goes into `target`'s Claude process as a turn of its own: the process is kept after `target` ended,
   * and runs no turn now. `into` already requires the same origin and calling turn (the process's tools and
   * credentials are theirs).
   */
  private adoptable(target: Run): boolean {
    return FINISHED.has(target.status) && this.live.get(target.id)?.canAdopt?.() === true;
  }

  steer(runId: string, options: SteerOptions = {}): Promise<Run> {
    const pending = this.deliveries.get(runId);
    if (pending) return pending;
    const delivery = this.deliver(runId, options).then(() => this.view.get(runId)!);
    this.deliveries.set(runId, delivery);
    // best-effort: whoever asked for it hears why it failed.
    void delivery.finally(() => this.deliveries.delete(runId)).catch(() => {});
    return delivery;
  }

  private async deliver(runId: string, options: SteerOptions): Promise<void> {
    const run = this.table.find(runId);
    try { await this.table.flush(); }
    catch (error) {
      if (admissionUncertain(error) && options.targetRunId !== undefined && run.status === 'queued' && !run.steering) this.table.markUncertain(run.id, { unsentTo: options.targetRunId });
      throw error;
    }
    if (this.table.storageHeld) throw notAdmitted(new RunError('Storage is unavailable; instruction insertion is held.', 'unavailable'));
    if (run.steering) return;
    const selected = this.open(run);
    if (!selected) throw new RunError('This queued instruction cannot be inserted into an active Tower turn.', 'conflict');
    const { target, turn } = selected;
    if (options.targetRunId !== undefined && target.id !== options.targetRunId) throw rejected('The active turn changed before delivery.');
    // Reserve synchronously before attachment reads so duplicate clicks cannot submit twice.
    this.table.admitting.add(run.id);
    let submitted = false;
    try {
      const attachments = await this.table.attachments.resolve(run.sessionId, run.attachments);
      this.table.admitting.delete(run.id);
      const current = this.open(run);
      this.table.admitting.add(run.id);
      if (!current || current.target !== target || current.turn !== turn || (options.whileWaiting && !onlyWaits(target))) throw rejected('The active turn changed before delivery.');
      if (this.adoptable(target)) { await this.adopt(run, target, attachments); return; }
      run.status = 'running'; run.startedAt = new Date().toISOString(); run.output = '';
      run.steering = { targetRunId: target.id, state: 'sending', requestedAt: run.startedAt };
      this.table.changed(run);
      await this.table.flush();
      if (this.table.held()) throw rejected('Storage held before delivery.');
      if (this.table.stopping || target.status !== 'running' || !turn.canSteer()) throw rejected('The active turn finished before delivery.');
      // Saving yielded; an automatic insert goes only while the turn is still just waiting.
      if (options.whileWaiting && !onlyWaits(target)) throw rejected('The waiting turn resumed before delivery.');
      // After its turn Claude may take nothing before the owner's answer, and a message not taken within 15 s is given up.
      // So what Tower decided to insert into that turn stays queued; the owner's own click names no turn and goes in.
      if (options.targetRunId !== undefined && turn.awaitsAnswer?.()) throw rejected('The turn has answered and waits for the owner to answer a request; the message waits as well.');
      submitted = true;
      this.drain.noteHandedOver(run);
      const delivery = turn.steer({ id: run.id, prompt: attachmentPrompt(run.prompt, attachments), attachments, ...insertedAs(run) });
      if (!turn.confirms) {
        // The provider takes it later, so the answer is that it was handed over and the run records how it ends.
        this.table.admitting.delete(run.id);
        this.settles(run, target.id, delivery);
        return;
      }
      // Codex takes one insert at a time: other queued instructions show they wait for this one. Its outcome is
      // recorded even if telling the page fails.
      try { this.table.changed(run); } finally { await delivery; }
      await this.settle(run, target.id);
    } catch (error) {
      const unsaved = (failure: unknown) => {
        if (submitted || !admissionUncertain(failure)) return false;
        this.table.markUncertain(run.id, { unsentTo: target.id });
        return true;
      };
      if (!unsaved(error)) await this.settle(run, target.id, error, !submitted).catch(failure => { unsaved(failure); throw failure; });
      throw error;
    }
  }

  /**
   * Sends `run` into `target`'s idle Claude process as a turn of its own (see ClaudeTurn `adopt`): from here the
   * process is held under `run`, which gets its own output, approvals and outcome, and its tools' credentials serve
   * `run` (see LiveTurns.served). `into` already requires the same origin and calling turn, so the authority is the same.
   */
  private async adopt(run: Run, target: Run, attachments: readonly StoredAttachment[]): Promise<void> {
    // The notes every turn gets (see TurnNotes), as a launch adds them.
    const session = this.view.session(run.sessionId);
    if (!session) throw rejected('Session no longer exists.');
    await this.notes.add(run, session, false);
    // A turn of its own starts like a launch: the same looks and gate (a trigger switched off, permissions, an update).
    await this.gate.look(run);
    if (run.status !== 'queued' || this.gate.refused(run) || !this.live.get(target.id)) throw rejected('The run may not start now.');
    run.status = 'running'; run.startedAt = new Date().toISOString(); run.output = '';
    this.table.changed(run);
    // Not handed over: back in the queue rather than running with no process.
    try { await this.table.flush(); } catch (error) { if (run.status === 'running') this.requeue(run); throw error; }
    // Saving yielded: the gate answers once more right before the message goes.
    if (run.status === 'running' && this.gate.cancelled(run)) throw rejected('The run may not start now.');
    const turn = this.live.get(target.id);
    const delivery = !this.table.held() && !this.table.stopping && run.status === 'running' && this.adoptable(target) ? turn?.adopt?.(run, attachments) : undefined;
    if (!turn || !delivery) {
      if (run.status === 'running') this.requeue(run);
      throw rejected('The conversation\'s Claude process changed before delivery.');
    }
    // Held under the run it serves from here; the message's write is still under way, Claude's replay comes later.
    if (target.towerTools) run.towerTools = target.towerTools;
    this.live.handOver(target.id, run.id);
    this.table.admitting.delete(run.id);
    this.table.changed(run);
    this.adopted(run, target.id, turn, delivery);
  }
  private adopted(run: Run, previousId: string, turn: LiveTurn, delivery: Promise<unknown>): void {
    void delivery.catch(error => {
      // Claude never took it: the process goes back to being kept for its background work, under the run it served.
      if (this.live.get(run.id) === turn && turn.disown?.(run)) this.live.giveBack(previousId, run.id);
      if (FINISHED.has(run.status)) return;
      if (error instanceof SteeringError && error.disposition === 'rejected') { run.output = ''; this.requeue(run); } else this.unconfirmed(run, error);
    }).catch(error => console.error('Recording an undelivered request failed:', error));
  }

  /** What an earlier worker sent into a turn that goes on here: whether Claude takes it (`delivery`) decides the same as there. */
  resume(run: Run | undefined, turn: LiveTurn, delivery: Promise<unknown>, previousId = ''): void {
    if (run?.status === 'running' && run.steering?.state === 'sending') this.settles(run, run.steering.targetRunId, delivery);
    else if (run?.status === 'running' && !run.steering) this.adopted(run, previousId, turn, delivery);
    // No run, or one that ended already: only the turn may still wait for it, to close its input (see settle).
    // best-effort: whether it was taken is told to nobody any more.
    else void delivery.catch(() => {}).then(() => turn.finishInput?.());
  }

  /** The outcome of one that was handed over. Whoever sent Tower's own words to a turn follows them no more by then: those end here, and start no turn of their own. */
  private settles(run: Run, targetRunId: string, delivery: Promise<unknown>): void {
    const outcome = insertedAs(run).notice ? delivery.catch(error => { throw new SteeringError(errorMessage(error), 'uncertain'); }) : delivery;
    // best-effort: what could not be saved of its end is saved with the next change.
    void outcome.then(() => this.settle(run, targetRunId), error => this.settle(run, targetRunId, error)).catch(() => {});
  }

  /** Records how an instruction for a running turn ended, then lets that turn close if it has nothing left. */
  private async settle(run: Run, targetRunId: string, error?: unknown, unsent = false): Promise<void> {
    this.table.admitting.delete(run.id);
    try {
      if (!run.steering) return;
      if (error === undefined) { run.steering.state = 'delivered'; run.steering.deliveredAt = new Date().toISOString(); this.table.changed(run); }
      else if (unsent || (error instanceof SteeringError && error.disposition === 'rejected')) { delete run.steering; this.requeue(run); }
      else { run.steering.state = 'uncertain'; this.unconfirmed(run, error); }
      await this.table.flush();
    } finally { this.live.get(targetRunId)?.finishInput?.(); }
  }

  private requeue(run: Run): void { delete run.startedAt; run.status = 'queued'; this.table.changed(run); }
  private unconfirmed(run: Run, error: unknown): void {
    this.table.finish(run, 'error', `Delivery could not be confirmed. Check the conversation before sending again. ${errorMessage(error)}`);
  }

  /**
   * A turn that has answered and only waits for its background work takes the owner's next message at once instead
   * of holding it until that work ends; a process kept for background work after its run ended takes it as a turn of
   * its own (see adopt). Only a session's oldest queued message goes, exactly like an explicit insert.
   */
  intoWaitingTurns(): void {
    const seen = new Set<string>();
    for (const run of this.table.runs.values()) {
      if (run.status !== 'queued' || seen.has(run.sessionId) || waitsForLimit(run)) continue;
      seen.add(run.sessionId);
      const target = run.permissionNotice || this.view.continuedOutside(run) ? undefined : this.open(run)?.target;
      // Into a turn that still waits only the owner's own message goes; a kept process takes its origin's next run.
      if (!target || !onlyWaits(target) || (run.origin?.kind !== 'owner' && !FINISHED.has(target.status))) continue;
      // steer reserves the run synchronously, so a later pass cannot insert it twice.
      // best-effort: one that did not go in waits in the queue, and the next pass looks again.
      void this.steer(run.id, { whileWaiting: true }).catch(() => {});
    }
  }

  /**
   * A message the owner wrote that nothing has begun to act on. One the Codex app has, one being inserted, one Tower acted
   * on when it came (`instructions.required`), one an issue master of a controlling computer sent for its todo, and the
   * first of a conversation, which nothing could be written in without it, stay.
   */
  private takeable(run: Run): boolean {
    return run.status === 'queued' && ownerMessage(run) && !run.sender && !run.hostTodo && !run.instructions?.required
      && !run.handedToApp && !this.table.admitting.has(run.id) && this.table.registry.creationRun(run.sessionId) !== run.id;
  }

  /**
   * The owner takes a waiting message back to change it. Unlike a stop this never stops a turn: whether it still waits
   * is looked at in the step that ends it, and every start and insert looks at its status in the step that begins. Asked
   * again after a lost answer it answers the same, saving what an earlier try could not.
   */
  async takeBack(runId: string): Promise<Run> {
    const run = this.table.find(runId);
    if (this.takeable(run)) { run.takenBack = true; this.table.finish(run, 'cancelled'); }
    else if (run.takenBack) this.table.changed(run);
    else throw new RunError('이미 시작했거나 취소된 메시지라 고칠 수 없습니다.', 'conflict');
    await this.table.flush();
    return this.view.get(runId)!;
  }
}
