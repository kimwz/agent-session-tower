import { EventEmitter } from 'node:events';
import type { PermissionRequest } from '../../shared/permissions.js';
import type { RetentionMember } from '../../shared/retention.js';
import type { CreateSessionRequest, MessageAttachments, Provider, Run, RunApprovalResponse, RunDenial, Session, TaskOutput } from '../../shared/types.js';
import { findExecutable } from '../providers/discovery.js';
import { defaultStateDir } from '../state-dir.js';
import type { StorageClient } from '../storage/client.js';
import type { TurnHostClient } from '../turns/client.js';
import { directPipe } from '../turns/pipe.js';
import { AttachmentSweep } from '../stores/attachment-sweep.js';
import { Admission, type RunAdmission } from './admission.js';
import { AppTurns } from './app-turns.js';
import { taskGone, type ClaudeTasks } from './claude-tasks.js';
import { retryClosed } from './denials.js';
import { HostedTurns } from './hosted-turns.js';
import { Inserts, type SteerOptions } from './inserts.js';
import { LaunchGate } from './launch-gate.js';
import { LimitContinuations } from './limit-resume.js';
import { LiveTurns } from './live-turns.js';
import type { SessionOrigin } from './origin.js';
import { Outcomes } from './outcomes.js';
import { OwnerAnswers } from './owner-answers.js';
import { PermissionContinuations, type DecisionOptions } from './permission-continuation.js';
import { Queue } from './queue.js';
import { RetentionGate } from './retention-gate.js';
import { FINISHED, RunError } from './run-records.js';
import { RunTable } from './run-table.js';
import { RunView } from './run-view.js';
import { NO_RUN_TOOLS, type RunToolResolver } from './session-mcp.js';
import { ToolNotices } from './tool-notices.js';
import { sessionEnv } from './turn-env.js';
import type { TurnHost, TurnOptions } from './turn-host.js';
import { TurnNotes } from './turn-notes.js';
import { UpdateDrain } from './update-drain.js';

interface RunnerOptions extends TurnOptions {
  /**
   * Resolve trusted tools for the turn a run starts. Tools follow the run's recorded origin and its session;
   * a credential inside them may be bound to the run itself.
   */
  resolveRunTools?: RunToolResolver;
  /** True when a ledger outside the run registry links any of these IDs of one session to external content. */
  isExternallyLinked?: (sessionIds: readonly string[]) => boolean;
  getSession: (id: string) => Session | undefined;
  refreshSessions: () => Promise<void>;
  /** Latest native user record, read afresh for permission admission; never inferred from activity timestamps. */
  latestUserMessage?: (sessionId: string) => Promise<{ text: string; timestamp: string } | undefined>;
  stateDir?: string;
  /** Only the execution worker owns this common storage SDK. */
  storage?: StorageClient;
  /** Turns run in this host, and outlive this worker; without one, or where it cannot be had, they end with it. */
  turnHost?: TurnHostClient;
  findExecutable?: (provider: Provider) => Promise<string | undefined>;
  maxConcurrent?: number;
  pollMs?: number;
  /**
   * Notes for the first turn of a new conversation, such as earlier sessions that may be related. Asked just before
   * the provider starts; whatever it cannot answer quickly is left out.
   */
  firstTurnNotes?: (run: Run, session: Session) => Promise<string | undefined>;
  /** Notes for every turn, such as the owner's pinned skills; asked and limited like `firstTurnNotes`. */
  turnNotes?: (run: Run, session: Session) => Promise<string | undefined>;
  /** The controlling Tower this computer follows now: its turns get `turnNotes` too (see TurnNotes). */
  followedHost?: () => Promise<string | undefined>;
  /** What other parts of the worker add to every listed session, such as its task summaries. */
  sessionOverlay?: (session: Session) => Session;
  /** Pre-accepts the native folder trust prompt for a newly created session. */
  trustWorkspace?: (provider: Provider, cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
  /** Streamed output alone is saved at most this often; state changes are saved at once. */
  outputPersistMs?: number;
  /** Delay before resuming a provider that exited with unfinished background work. */
  backgroundRecoveryMs?: number;
  /** Queued runs wait until `markReady()`: a worker first sets up everything a launch asks (tools, gates, limits). */
  holdUntilReady?: boolean;
}

/**
 * The runs of this computer, for everything outside `server/runs`: it puts the parts together, and does what the owner
 * asks of a live turn. Each part owns its state and its rules. It owns only processes launched by this monitor and never
 * signals an external agent.
 */
export class RunManager extends EventEmitter {
  protected readonly table: RunTable;
  protected readonly live: LiveTurns;
  protected readonly view: RunView;
  protected readonly attachmentSweep: AttachmentSweep;
  protected readonly drain: UpdateDrain;
  protected readonly inserts: Inserts;
  protected readonly outcomes: Outcomes;
  protected readonly notices: ToolNotices;
  protected readonly queue: Queue;
  protected readonly retention: RetentionGate;
  private readonly hosted: HostedTurns;
  private readonly inApp: AppTurns;
  private readonly permissions: PermissionContinuations;
  private readonly limits: LimitContinuations;
  private readonly gate: LaunchGate;
  private readonly admission: Admission;
  private readonly answers = new OwnerAnswers();

  constructor(private readonly options: RunnerOptions) {
    super();
    const stateDir = options.stateDir ?? defaultStateDir();
    const executable = async (provider: Provider) => options.findExecutable?.(provider) ?? findExecutable(provider, options.env);
    const refreshSessions = () => options.refreshSessions();
    const table = this.table = new RunTable({ stateDir, storage: options.storage, outputPersistMs: options.outputPersistMs }, {
      native: id => options.getSession(id), changed: () => this.emit('change'), wake: () => { void this.queue.pump(); },
      sweep: () => { this.drain.track(); this.permissions.sweep(); }, live: runId => this.live.get(runId) !== undefined,
      carried: run => (this.drain.active || this.table.storageHeld) && !this.drain.isWrapUp(run.id), recorded: () => this.hosted.recorded(),
    });
    const live = this.live = new LiveTurns(table);
    const view = this.view = new RunView(table, { stateDir, options, cold: id => this.retention.cold(id), page: run => this.page(run) });
    const retention = this.retention = new RetentionGate(table, view, () => live.occupied());
    const steer = (runId: string, options: SteerOptions) => this.steer(runId, options);
    const permissions = this.permissions = new PermissionContinuations(table, { events: this, steer, getSession: id => view.session(id), latestUserMessage: id => options.latestUserMessage?.(id) });
    const mergePermission: PermissionContinuations['mergeInto'] = (...args) => permissions.mergeInto(...args);
    const drainHost = { steer, cancel: (runId: string, reason?: string) => this.cancel(runId, reason), mergePermission, outlives: (runId: string) => this.outlives(runId) };
    const drain = this.drain = new UpdateDrain(table, live, drainHost);
    const notes = new TurnNotes(() => options);
    const gate = this.gate = new LaunchGate(table, retention, permissions, drain);
    const inserts = this.inserts = new Inserts(table, live, view, gate, drain, notes, run => retention.held(run.sessionId) || permissions.noticeBlocked(run));
    this.limits = new LimitContinuations(table, mergePermission);
    const outcomes = this.outcomes = new Outcomes(table, live, this.limits, { refreshSessions, backgroundRecoveryMs: options.backgroundRecoveryMs });
    const notices = this.notices = new ToolNotices(table, live, view, () => drain.active);
    this.admission = new Admission(table, live, view, retention, this.limits, { stateDir, env: options.env, trustWorkspace: options.trustWorkspace, executable });
    this.attachmentSweep = new AttachmentSweep('Run', () => this.admission.sweepAttachments());
    const host: TurnHost = {
      options, registry: table.registry, attachments: table.attachments, notes,
      changed: (...runs) => table.changed(...runs), touch: run => table.touch(run.id), append: (run, text) => table.append(run, text), notifyOutput: run => table.notifyOutput(run), runSaved: run => table.saved(run),
      stopping: () => table.stopping, updating: () => drain.active, goalMayContinue: run => this.queue.goalMayContinue(run),
      prepareLaunch: run => gate.look(run), refusedAtLaunch: run => gate.refused(run),
      exited: exit => { outcomes.exited(exit); hosted.over(exit.run); }, answered: (run, error, limit) => outcomes.answered(run, error, limit),
      placeFor: (run, longestLine) => hosted.placeFor(run, longestLine),
      runTools: (run, session, toolPort) => { const tools = options.resolveRunTools?.(run, session, toolPort) ?? NO_RUN_TOOLS; notices.composed(run, tools); return tools; },
      executable, getSession: id => view.session(id), writtenElsewhere: session => live.writtenElsewhere(session), masterSession: session => view.master(session),
    };
    const hosted: HostedTurns = this.hosted = new HostedTurns({ client: options.turnHost, direct: longestLine => options.openPipe ?? directPipe(options.spawnProcess, longestLine), table, live, inserts, notices, host, options, tools: () => options.resolveRunTools });
    this.inApp = new AppTurns(host, { table, live, inserts });
    this.queue = new Queue({ table, live, view, retention, permissions, drain, gate, inserts, notices, refreshSessions, maxConcurrent: options.maxConcurrent, host }, !options.holdUntilReady);
  }

  // What the worker sets up once its parts exist.
  setFirstTurnNotes(notes: NonNullable<RunnerOptions['firstTurnNotes']>): void { this.options.firstTurnNotes = notes; }
  setTurnNotes(notes: NonNullable<RunnerOptions['turnNotes']>): void { this.options.turnNotes = notes; }
  setFollowedHost(followed: NonNullable<RunnerOptions['followedHost']>): void { this.options.followedHost = followed; }
  setSessionOverlay(overlay: NonNullable<RunnerOptions['sessionOverlay']>): void { this.options.sessionOverlay = overlay; }
  setClaudeSettings(settings: NonNullable<RunnerOptions['claudeSettings']>): void { this.options.claudeSettings = settings; }
  setRunToolResolver(resolver: NonNullable<RunnerOptions['resolveRunTools']>): void { this.options.resolveRunTools = resolver; }
  setExternalLinkResolver(resolver: NonNullable<RunnerOptions['isExternallyLinked']>): void { this.options.isExternallyLinked = resolver; }
  setLaunchGate(gate: (run: Run) => string | undefined, prepare?: (run: Run) => Promise<void>): void { this.gate.set(gate, prepare); }
  setAutomationLimit(limit: number): void { this.queue.limitAutomation(limit); }
  /** Runs an automation still has to report: kept through pruning and restarts. */
  setRetained(retained: () => Iterable<string>): void { this.table.history.setRetained(retained); }
  useStorage(storage: StorageClient, options: { afterRetiredStage?: boolean } = {}): void { this.table.history.useStorage(storage, options); }
  /** Fills provenance for sessions created before it was recorded (see CreatedSessionRegistry.backfill). */
  backfillSessionOrigins(links: { sessionIds: ReadonlySet<string>; requestIds: ReadonlySet<string> }): number { return this.table.registry.backfill(links, id => this.table.runs.get(id)); }

  /** `waiting` is called while the start waits for a turn host that does not answer (see HostedTurns.attach). */
  async start({ waiting }: { waiting?: () => unknown } = {}): Promise<void> {
    if (this.table.started) return;
    await this.hosted.attach(waiting);
    // Without a worker to load the automations later, the retained runs are whatever they report from now on.
    await this.table.start(!this.queue.ready, this.hosted, this.inApp);
    // Whoever hears that this worker is ready takes what it shows for the state of things: an approval must not be missing.
    await this.hosted.caughtUp();
    if (this.queue.ready) this.hosted.openTools();
    this.queue.start(this.options.pollMs ?? 1500);
    this.resumeAttachmentCleanup();
  }
  /** Starts queued runs once everything a launch asks for is in place (see `holdUntilReady`). */
  markReady(): void { if (this.queue.ready) return; this.queue.ready = true; this.table.history.restoredRetained.clear(); this.hosted.openTools(); this.table.wake(); }

  async close(): Promise<void> {
    await this.pauseAttachmentCleanup();
    if (this.table.stopping) return;
    this.table.stop();
    this.notices.clear();
    this.queue.stop();
    for (const run of this.table.runs.values()) {
      // A continuation that has not started stays saved; the next worker delivers it.
      if (run.status === 'queued' && run.scheduled) continue;
      if ((run.status === 'queued' || run.status === 'running') && !this.live.get(run.id)?.confirms) {
        run.status = 'cancelled';
        run.finishedAt = new Date().toISOString();
        run.error = 'Stopped when Agent Session Tower shut down. This task will not restart automatically.';
        this.table.touch(run.id);
      }
    }
    await Promise.all(this.live.entries().map(([id, turn]) => turn.end().catch(() => {
      const run = this.table.runs.get(id);
      if (run) { this.table.touch(run.id); run.status = 'error'; run.error = 'Codex 앱과 연결이 끊어져 중지 여부를 확인하지 못했습니다. 원래 앱에서 작업 상태를 확인하세요. 이 요청은 자동 재전송하지 않습니다.'; }
    })));
    await this.table.flushState();
    await this.hosted.close();
  }

  // Runs and conversations as others see them.
  list(sessionId?: string): Run[] { return this.view.list(sessionId); }
  get(id: string): Run | undefined { return this.view.get(id); }
  followed(id: string): Run | undefined { return this.view.followed(id); }
  requested(id: string): Run | undefined { return this.view.requested(id); }
  settledRunIds(): ReadonlySet<string> { return new Set(this.table.settled); }
  nativeSessionId(id: string): string { return this.view.nativeId(id); }
  getSession(id: string): Session | undefined { return this.view.session(id); }
  sessionList(nativeSessions: readonly Session[]): Session[] { return this.view.sessions(nativeSessions); }
  sessionOrigin(id: string): SessionOrigin | undefined { return this.view.origin(id); }
  /** The environment a command run for a conversation gets (see sessionEnv). */
  launchEnv(sessionId: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv { return sessionEnv(env, this.view.session(sessionId), this.options.launchMarks); }
  /**
   * What the owner answered the agent's questions in a conversation, kept from the moment it is sent: native history
   * may not have it yet when Tower's permission reviewer reads the owner's words.
   */
  ownerAnswers(sessionId: string): { at: string; question: string; answer: string }[] { return this.answers.list(this.view.monitorId(sessionId)); }

  /** What the owner can do with a run now. */
  private page(run: Run): Partial<Run> {
    return { ...this.inserts.offered(run), ...this.live.get(run.id)?.tasks?.shown(), ...(run.denied ? { denied: this.denials(run) } : {}) };
  }
  /** The run's refusals; the ones the owner can have retried now say so (see approveDenied). */
  private denials(run: Run): RunDenial[] {
    const turn = run.status === 'running' && !this.table.stopping ? this.live.get(run.id) : undefined;
    return (run.denied ?? []).map(denial => ({ ...denial, ...(turn?.canApproveDenied?.(denial.id) ? { retry: 'open' as const } : {}) }));
  }

  // Requests, and what waits in the queue.
  create(input: CreateSessionRequest, internal: RunAdmission = {}): Promise<{ session: Session; run: Run }> { return this.admission.create(input, internal); }
  enqueue(sessionId: string, prompt: string, request: MessageAttachments = {}, internal: RunAdmission = {}): Promise<Run> { return this.admission.enqueue(sessionId, prompt, request, internal); }
  steer(runId: string, options?: SteerOptions): Promise<Run> { return this.inserts.steer(runId, options); }
  takeBack(runId: string): Promise<Run> { return this.inserts.takeBack(runId); }
  /** Records the owner's decision about an agent's permission request (see permission-continuation.ts). */
  permissionDecision(request: PermissionRequest, prompt: string, options: DecisionOptions = {}): Promise<Run> { return this.permissions.decide(request, prompt, options); }
  /** The owner does not wait for the limit to reset: this continuation starts now. */
  async resumeLimited(runId: string): Promise<Run> {
    const run = this.table.find(runId);
    if (run.status !== 'queued' || run.scheduled?.resume !== 'limit') throw new RunError('This task does not wait for a usage limit any more. Refresh the conversation.', 'conflict');
    this.limits.bringForward(item => item === run);
    await this.table.flush();
    return this.view.get(runId)!;
  }
  /**
   * Another account answers for `provider` on this computer now, so what waited for the last one's limit starts. Not where
   * a process kept from before the switch would take it: that one still uses the last account, whose limit has not reset.
   */
  async resumeProviderLimits(provider: Provider): Promise<number> {
    const count = this.limits.bringForward(run => this.view.provider(run.sessionId) === provider && !this.live.kept(run.sessionId));
    if (count) await this.table.flush();
    return count;
  }

  /** `reason` is recorded on the cancelled run (a forced update says why it stopped). */
  async cancel(runId: string, reason?: string): Promise<void> {
    const run = this.table.find(runId);
    const turn = this.live.get(runId);
    // A run that ended at its answer while its process was kept for background work: Stop ends that work. The run
    // keeps its outcome. Answered once the turn host has it, so that no worker's end undoes it; the save of a run that
    // is stopped waits for that by itself.
    if (FINISHED.has(run.status)) { await turn?.stop(); await this.hosted.recorded(); return; }
    if (run.steering) throw new RunError('An inserted instruction belongs to the active turn. Stop the active turn instead.', 'conflict');
    // Stopped by the owner, not by the update's deadline: the update does not bring the work back.
    if (!reason) { run.ownerStopped = true; this.table.changed(run); }
    this.table.stopWaiting(runId);
    if (turn?.confirms) {
      // It is over when the provider says so (see Outcomes.exited); only the turn itself is interrupted, never the app's server.
      try { await turn.stop(); }
      finally { if (reason && run.status === 'cancelled' && run.error !== reason) { run.error = reason; this.table.changed(run); } }
    } else {
      try { this.table.finish(run, 'cancelled', reason); } finally { await turn?.stop(); }
    }
    await this.table.flush();
  }

  // The owner and a live turn.
  async respondToApproval(runId: string, approvalId: string, decision: RunApprovalResponse): Promise<Run> {
    const run = this.table.find(runId);
    const turn = this.live.get(runId);
    if (this.table.stopping || run.status !== 'running' || !turn?.answer || !run.approvals?.some(approval => approval.id === approvalId)) {
      throw new RunError('This permission request is no longer pending. Refresh the conversation.', 'conflict');
    }
    // The owner's own words to the agent, kept whole with what was asked, before they go (see ownerAnswers).
    this.answers.record(run.sessionId, run.approvals!.find(approval => approval.id === approvalId)!, decision);
    await turn.answer(approvalId, decision);
    return this.view.get(runId)!;
  }

  /** The owner approves one retry of an action Codex's reviewer refused. Whose request this is, the web decides (`ownerPage`). */
  async approveDenied(runId: string, denialId: string): Promise<Run> {
    const run = this.table.find(runId);
    const turn = this.live.get(runId);
    if (!turn?.approveDenied || !this.denials(run).some(denial => denial.id === denialId && denial.retry === 'open')) throw retryClosed();
    try { await turn.approveDenied(denialId); }
    // Its one use is gone either way, so the page is told; that Codex took it, the turn tells.
    catch (error) { this.table.changed(run); throw error; }
    return this.view.get(runId)!;
  }

  /** The owner stops one background task of the run's Claude process, also once another run took the process over. Whose request this is, the web decides (`ownerPage`). */
  async stopTask(runId: string, taskId: string): Promise<void> { await this.tasksOf(runId).stop(taskId); }
  /** The end of such a task's log, for the owner's page alone: kept nowhere but in the turn's journal, which goes with the process. */
  async taskOutput(runId: string, taskId: string): Promise<TaskOutput> { return this.tasksOf(runId).output(taskId); }
  private tasksOf(runId: string): ClaudeTasks {
    const tasks = this.live.get(this.live.served(runId))?.tasks;
    if (!tasks) throw taskGone();
    return tasks;
  }

  /** An explicit owner connection targets one session; never creates or resumes a provider turn. */
  notifyToolChange(instructions: string, sessionId: string): void { this.notices.notify(instructions, sessionId); }
  /** The run the Claude process started for `runId` serves now: a turn's tool credentials follow its process. */
  servingRun(runId: string): Run | undefined { return this.get(this.live.served(runId)); }
  keepsProcess(): boolean { return this.live.keepsProcess(); }
  holdsProcess(runId: string): boolean { return this.live.holdsProcess(runId); }

  // Storage, and moving conversations to cold storage.
  /** Storage failure pauses durable starts without disposing providers or their approvals. */
  holdStorage(): void { this.table.storageHeld = true; }
  releaseStorage(): void { this.table.releaseStorage(); }
  pendingAdmission(): { commandId: string; sha256: string } | undefined { return this.table.pendingAdmission(); }
  resolveAdmission(commandId: string): Promise<{ disposition: 'committed' | 'not-committed'; runIds: string[] }> { return this.table.resolveAdmission(commandId); }
  flushState(): Promise<void> { return this.table.flushState(); }
  pauseAttachmentCleanup(): Promise<void> { return this.attachmentSweep.pause(); }
  resumeAttachmentCleanup(): void { if (this.table.started && !this.table.stopping) this.attachmentSweep.resume(); }
  setRetentionLineage(members: readonly RetentionMember[], launchers?: ReadonlyMap<string, readonly string[]>): void { this.retention.setLineage(members, launchers); }
  setColdSessions(ids: Iterable<string>, restore?: (id: string) => Promise<void>): void { this.retention.setCold(ids, restore); }
  reserveRetention(ids: readonly string[]): (() => void) | undefined { return this.retention.reserve(ids); }
  retentionReservedIds(): ReadonlySet<string> { return this.retention.reservedIds(); }

  // Updates of Tower and of the CLIs.
  /** The owner asked Tower to switch to its new version now (see UpdateDrain). */
  beginUpdateDrain(deadline: number, delegated: (run: Run) => boolean): void { this.drain.begin(deadline, delegated); }
  /** Gives up a forced update that could not hand off: queued turns start again here and nothing is cancelled. */
  endUpdateDrain(): void { this.drain.end(); }
  /** Shown while a forced update waits for running turns to wrap up. */
  updateDrainStatus(): { startedAt: string; deadline: string; running: number } | undefined { return this.drain.status(); }
  /** Called about once a second while a forced update waits: wrap-up requests, the deadline. */
  driveUpdateDrain(now = Date.now()): void { this.drain.drive(now); }
  holdGoalFollowing(held: boolean): void { this.queue.goalsHeld = held; }
  /** Whether a new worker waits also for the turns that would go on without this one, whose goals then give way like the others'. */
  awaitEveryTurn(awaited: boolean): void { this.queue.everyTurnAwaited = awaited; }
  holdProvider(provider: Provider): (() => void) | undefined { return this.queue.holdProvider(provider); }
  hasWorkWithin(withinMs: number): boolean { return this.queue.hasWorkWithin(withinMs); }
  /** Whether the run's turn goes on whatever becomes of this worker: from its start in the turn host until its process is gone, also when the run ended before it; or from when the Codex app has it (see LiveTurn.outlives). */
  outlives(runId: string): boolean { return this.live.get(runId)?.outlives?.() === true; }
  /** Whether anything here would end, or be left halfway, with this worker: all that `busy` counts but the turns that outlive it and are past their start, and decisions whose notice is under way. */
  ownsWork(): boolean {
    return this.live.entries().some(([, turn]) => !turn.outlives?.() || !turn.prompted) || this.live.preparing.size + this.table.admitting.size + this.notices.sending + this.permissions.deciding > 0
      || this.queue.busy || Boolean(this.table.pendingAdmission());
  }
  /** From here the turns that outlive this worker change nothing here and send nothing, until `resumeTurns`; rejects when the end of one could not be told, or the host does not answer within `ms`. */
  pauseTurns(ms?: number): Promise<void> { return this.hosted.pause(ms); }
  resumeTurns(): void { this.hosted.resume(); }
  /** Where the tool calls of those turns go; null holds them for the next worker. */
  serveTools(port: number | null): Promise<void> { return this.hosted.serveTools(port); }
  /** True while any provider process, desktop turn or admission is still live, whatever the run status says. */
  busy(): boolean { return this.live.size + this.live.preparing.size + this.table.admitting.size + this.notices.sending > 0 || this.queue.busy || Boolean(this.table.pendingAdmission()); }
}
