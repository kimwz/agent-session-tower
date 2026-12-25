import type { StorageClient } from '../storage/client.js';
import { MASTER_HEARTBEAT_MARK, masterMessageHeader, type HeartbeatAdmission } from '../../shared/master.js';
import { resolveRetentionLineage } from '../sessions/retention/ancestry.js';
import type { RetentionMember } from '../../shared/retention.js';
import { MAX_ATTACHMENTS } from '../../shared/attachments.js';
import type { PermissionRequest } from '../../shared/permissions.js';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CreateSessionRequest, MessageAttachments, Provider, Run, RunApprovalResponse, RunDenial, RunInstructions, RunOrigin, Session, SteerBlock, TaskOutput } from '../../shared/types.js';
import { attachmentPrompt, AttachmentStore, claudeImageBlocks, imagePaths } from '../stores/attachments.js';
import { normalizeSessionTitle } from '../../shared/session-title.js';
import type { CodexBridgeRun, CodexBridgeOptions } from './codex-bridge.js';
import { requestedEffort, requestedModel } from '../providers/models.js';
import { insertedAs, SteeringError } from './steering.js';
import { ClaudeControl } from './claude-control.js';
import { taskGone, type ClaudeTasks } from './claude-tasks.js';
import type { CodexStdioOptions, CodexStdioRun } from './codex-stdio.js';
import { retryClosed } from './denials.js';
import { withNativeContext } from '../sessions/context.js';
import { defaultStateDir } from '../state-dir.js';
import { findExecutable, PROVIDERS } from '../providers/discovery.js';
import { UUID } from './saved-state.js';
import { checkClaudeSubscription, markMaster, masterRefOf, subscriptionOnly } from './subscription.js';
import { NO_RUN_TOOLS, type RunTools } from './session-mcp.js';
import { automatedOrigin, sameDelegation, sameOrigin, type SessionOrigin } from './origin.js';
import type { Wakeup } from './wakeup.js';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import { creationReviewer } from './approval-policy.js';
import { OwnerAnswers } from './owner-answers.js';
import { checkedInstructions, TurnNotes } from './turn-notes.js';
import { sessionEnv, type LaunchMarks } from './turn-env.js';
import { ToolNotices } from './tool-notices.js';
import { noteHanded, requestedRun } from './own-requests.js';
import { errorMessage, FINISHED, finishedTime, MAX_OUTPUT, MAX_PROMPT, notAdmitted, ownerMessage, RunError, shown, admissionUncertain } from './run-records.js';
import { MAX_RUNS, RunHistory, SCHEDULED_OUTPUT } from './run-history.js';
import { PermissionContinuations, retainedReceipts, type DecisionOptions } from './permission-continuation.js';
import { followedRun, inheritedRunFields, heartbeatRunProtected } from './continuations.js';
import { continuedForLimit, LimitContinuations, waitsForLimit, type LimitStop } from './limit-resume.js';
import { CreatedSessionRegistry } from './session-registry.js';
import { UPDATE_WAIT, UpdateDrain } from './update-drain.js';
import { prepareClaudeTurn } from './claude-turn.js';
import { prepareCodexTurn } from './codex-turn.js';
import { prepareBridgeTurn } from './bridge-turn.js';
import type { OwnedProcess, TurnExit, TurnHost } from './turn-host.js';

type SpawnProcess = (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
interface RunnerOptions {
  /**
   * Resolve trusted tools for the turn a run starts. Tools follow the run's recorded origin and its session;
   * a credential inside them may be bound to the run itself.
   */
  resolveRunTools?: (run: Run, session: Session) => RunTools;
  /** True when a ledger outside the run registry links any of these IDs of one session to external content. */
  isExternallyLinked?: (sessionIds: readonly string[]) => boolean;
  getSession: (id: string) => Session | undefined;
  refreshSessions: () => Promise<void>;
  /** Latest native user record, read afresh for permission admission; never inferred from activity timestamps. */
  latestUserMessage?: (sessionId: string) => Promise<{ text: string; timestamp: string } | undefined>;
  stateDir?: string;
  /** Only the execution worker owns this common storage SDK. */
  storage?: StorageClient;
  /** How the master's Claude sign-in is checked before its turn (tests replace it). */
  checkClaudeSubscription?: typeof checkClaudeSubscription;
  env?: NodeJS.ProcessEnv;
  /** The launch shims put first in every turn's PATH (see turn-env.ts). */
  launchMarks?: LaunchMarks;
  spawnProcess?: SpawnProcess;
  findExecutable?: (provider: Provider) => Promise<string | undefined>;
  maxConcurrent?: number;
  pollMs?: number;
  openCodexBridge?: (options: Omit<CodexBridgeOptions, 'codexHome'>) => Promise<CodexBridgeRun | undefined>;
  openCodexStdio?: (options: CodexStdioOptions) => Promise<CodexStdioRun>;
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
  /** Settings for every Claude Code turn Tower starts: the owner's allow rules for its folder. */
  claudeSettings?: (cwd: string, sessionId: string) => string | undefined;
  /** Pre-accepts the native folder trust prompt for a newly created session. */
  trustWorkspace?: (provider: Provider, cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
  /** Streamed output alone is saved at most this often; state changes are saved at once. */
  outputPersistMs?: number;
  /** How long Claude may take to pick up a finished background task on its own before Tower hands it the notice. */
  backgroundFollowUpMs?: number;
  /** How long a turn that has answered stays open for background work still running before its input is closed. */
  backgroundWaitMaxMs?: number;
  /** Delay before resuming a provider that exited with unfinished background work. */
  backgroundRecoveryMs?: number;
  /** How long a Claude turn that has answered waits for task bookends in later output before its input is closed (250 ms). */
  claudeFinishRecheckMs?: number;
  /** Queued runs wait until `markReady()`: a worker first sets up everything a launch asks (tools, gates, limits). */
  holdUntilReady?: boolean;
}
/** Internal admission data is never accepted from the public message endpoint. */
export interface RunAdmission {
  /** Only local session triggers; committed with the fresh run and the runs receipt. */
  triggerLink?: import('../triggers/storage-commands.js').TriggerAdmissionLink;
  heartbeat?: HeartbeatAdmission;
  autoPromptId?: string;
  validate?: () => void;
  /** Recorded on the run; absent means unknown, which never gains owner privileges. */
  origin?: RunOrigin;
  /** Validated reporting links; never supplied by a public request body. */
  delegation?: Run['delegation'];
  /** Only a paired controller names one (HOST_TODO_HEADER). */
  hostTodo?: Run['hostTodo'];
  /** Display only (see RunSender); saved on the run. */
  sender?: Run['sender'];
  /** Which master's own tool call sent it (verified by the web); marks a message into another master's conversation. */
  senderMaster?: Run['senderMaster'];
  /** Transient credential forwarded to the worker, never saved on a run. */
  callerCapability?: string;
  /** The prompt carries Slack, GitHub or HTTP content. Only a session Tower creates for it may receive it. */
  untrustedInput?: boolean;
  /** No one is watching: Claude runs in its automatic permission mode (Codex uses its auto review reviewer). */
  unattended?: boolean;
  /** Triggers never create a missing folder. */
  createFolder?: boolean;
  /** Pre-answer the native folder trust prompt. Only for folders the owner chose. */
  trustWorkspace?: boolean;
  /** A remote controller's ID for this request; the worker runs a retry with the same ID only once. */
  requestId?: string;
  /** Saved on the run (see Run.request and own-requests.ts). */
  request?: Run['request'];
  /** Hidden instructions for this turn (see Run.instructions). */
  instructions?: RunInstructions;
  /**
   * Reads again what `validate` judges, right before it: `create` awaits it after its own preparation, so nothing
   * waits between it, `validate` and registering the conversation.
   */
  refresh?: () => Promise<void>;
}

type SteerableAdapter = CodexStdioRun | CodexBridgeRun | ClaudeControl;
/** What the page shows about inserting a queued instruction now: the button, or why not. */
function steerable(steering: { target: Run } | { blocked: SteerBlock } | undefined): Pick<Run, 'canSteer' | 'steerBlocked'> {
  return steering && 'blocked' in steering ? { canSteer: false, steerBlocked: steering.blocked } : { canSteer: Boolean(steering) };
}
const MAX_QUEUED = 32;
const due = (run: Run, now = Date.now()) => !run.scheduled || Date.parse(run.scheduled.at) <= now;

export { RunError };

/** Owns only processes launched by this monitor; never signals an external agent. */
export class RunManager extends EventEmitter {
  private readonly options: RunnerOptions;
  private readonly history: RunHistory;
  private readonly attachments: AttachmentStore;
  private readonly autoAttachments: AttachmentStore;
  private readonly registry = new CreatedSessionRegistry({ native: id => this.options.getSession(id), persist: () => this.persist() });
  private readonly runs = new Map<string, Run>();
  private readonly touchedRuns = new Set<string>();
  private retainedMarkers = new Set<string>();
  private resolvingLinks = 0;
  private touch(...ids: string[]): void { for (const id of ids) this.touchedRuns.add(id); }
  private readonly answers = new OwnerAnswers();
  private readonly owned = new Map<string, OwnedProcess>();
  private readonly bridged = new Map<string, CodexBridgeRun>();
  private readonly notes = new TurnNotes(() => this.options);
  private readonly stdio = new Map<string, CodexStdioRun>();
  private readonly reservedSessions = new Set<string>();
  private readonly retentionReservations = new Set<string>();
  private readonly retentionWaiters = new Set<() => void>();
  private retentionMembers: readonly RetentionMember[] = [];
  private retentionLaunchers: ReadonlyMap<string, readonly string[]> = new Map();
  setRetentionLineage(members: readonly RetentionMember[], launchers: ReadonlyMap<string, readonly string[]> = new Map()): void {
    this.retentionMembers=structuredClone(members); this.retentionLaunchers=new Map(launchers);
  }
  private coldSessionIds: ReadonlySet<string> = new Set();
  private restoreCold?: (id: string) => Promise<void>;
  setColdSessions(ids: Iterable<string>, restore?: (id: string) => Promise<void>): void {
    this.coldSessionIds = new Set([...ids].map(id => this.nativeSessionId(id))); this.restoreCold = restore;
  }
  reserveRetention(ids: readonly string[]): (() => void) | undefined {
    const keys = new Set(ids.map(id => this.nativeSessionId(id)));
    const metadata = new Map<string, RetentionMember>();
    const provenParents = new Map<string, Set<string>>();
    const edge = (id:string,parent:string) => { const values=provenParents.get(id)||new Set<string>();values.add(parent);provenParents.set(id,values); };
    for(const member of this.retentionMembers) {
      for(const alias of [member.sessionId,`${member.provider}:${member.nativeId}`]) {
        if(member.state==='cold') metadata.set(alias,member);
        if(member.parentId) edge(alias,member.parentId);
      }
      for(const relation of member.relationships || []) for(const alias of [relation.id,`${relation.provider}:${relation.nativeId}`]) edge(alias,relation.parentId);
    }
    const pending=[...keys],seenIds=new Set<string>(),hotById=new Map<string,Session>();
    while(pending.length) {
      const id=pending.pop()!;if(seenIds.has(id))continue;seenIds.add(id);
      const hot=this.getSession(id),cold=metadata.get(id),node=hot||cold;
      if(hot)hotById.set(hot.id,hot);
      if(node?.provider!=='claude')continue;
      if(node.parentId)pending.push(node.parentId);
      for(const alias of [id,hot?.id,cold?.sessionId,`${node.provider}:${node.nativeId}`]) if(alias) {
        pending.push(...provenParents.get(alias)||[],...this.retentionLaunchers.get(alias)||[]);
      }
    }
    const hot=[...hotById.values()];
    const lineage=resolveRetentionLineage(hot,this.retentionMembers,this.retentionLaunchers);
    const nodeFor=(id:string)=>lineage.nodes.get(lineage.aliases.get(id)??id);
    // A lost hot exec edge and each cold intermediate use the same policy-only proof.
    // Reserve every reachable Claude ancestor even when its historical role is unknown.
    for (const id of [...keys]) {
      const seen = new Set<string>(); let node = nodeFor(id);
      while (node?.provider === 'claude' && node.parentId && !seen.has(node.parentId)) {
        seen.add(node.parentId); keys.add(this.nativeSessionId(node.parentId)); node = nodeFor(node.parentId);
      }
    }
    if ([...keys].some(id => this.retentionReservations.has(id))) return undefined;
    if ([...this.reservedSessions].some(id => keys.has(this.nativeSessionId(id)))) return undefined;
    if ([...this.runs.values()].some(run => keys.has(this.nativeSessionId(run.sessionId)) &&
      (run.status === 'queued' || run.status === 'running' || run.approvals?.length || run.backgroundWait || !this.settledRuns.has(run.id)))) return undefined;
    for (const id of keys) this.retentionReservations.add(id);
    let released = false;
    return () => { if (released) return; released = true; for (const id of keys) this.retentionReservations.delete(id); for (const notify of this.retentionWaiters) notify(); void this.pump(); };
  }
  retentionReservedIds(): ReadonlySet<string> { return new Set(this.retentionReservations); }
  private retentionHeld(id: string): boolean { return this.retentionReservations.has(this.nativeSessionId(id)); }
  private assertRetentionAdmission(id: string): void {
    if (this.retentionHeld(id)) throw notAdmitted(new RunError('Session cold storage maintenance has not finished; retry after it finishes.', 'unavailable'));
  }
  private async awaitRetentionAdmission(id: string): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (this.retentionHeld(id) || this.coldSessionIds.has(this.nativeSessionId(id))) {
      if (this.storageHeld) throw notAdmitted(new RunError('Storage is unavailable; no instructions were admitted.', 'unavailable'));
      if (!this.started || this.stopping) throw notAdmitted(new RunError('The task runner is not accepting instructions.', 'unavailable'));
      if (this.retentionHeld(id)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) this.assertRetentionAdmission(id);
        await new Promise<void>((resolve, reject) => {
          const notify = () => { clearTimeout(timer); this.retentionWaiters.delete(notify); resolve(); };
          const timer = setTimeout(() => { this.retentionWaiters.delete(notify); reject(notAdmitted(new RunError('Session cold storage maintenance has not finished; retry after it finishes.', 'unavailable'))); }, remaining);
          this.retentionWaiters.add(notify);
        });
      } else {
        await this.restoreCold?.(id);
        if (this.coldSessionIds.has(this.nativeSessionId(id)) && !this.retentionHeld(id)) throw notAdmitted(new RunError('Session cold storage restore did not complete.', 'unavailable'));
      }
    }
  }
  private retentionWait(run: Run): boolean {
    if (!this.retentionHeld(run.sessionId)) return false;
    run.output = 'Waiting for session cold storage maintenance.'; this.changed(run); return true;
  }

  /** CLIs being updated: none of their runs start until the update is done. */
  private readonly heldProviders = new Set<Provider>();
  private readonly admissions = new Set<string>();
  private readonly uncertainAdmissions = new Set<string>();
  private readonly saveWaiters = new Map<string, { commandId: string; settle(saved: boolean, error?: Error): void }>();
  private readonly unsentSteering = new Map<string, string>();
  private readonly steeringAdmissions = new Map<string, Promise<Run>>();
  /** A run whose Claude process went on to serve another run, while that process lives (see servingRun). */
  private readonly handedOver = new Map<string, string>();
  private readonly uncertainPrepared = new Map<string, { createdIds: string[]; sessionId?: string }>();
  private readonly incomingAttachments = new Set<ReadonlyArray<string>>();
  private readonly locallySettled = new Map<string, number>();
  private readonly settledRuns = new Set<string>();
  /** Runs the owner asked to stop; a Codex app submission taken back for an update is then not queued again. */
  private readonly ownerStopped = new Set<string>();
  private readonly drain = new UpdateDrain({
    runs: this.runs, bridged: this.bridged, ownerStopped: id => this.ownerStopped.has(id), stopping: () => this.stopping,
    steer: (runId, options) => this.steer(runId, options), cancel: (runId, reason) => this.cancel(runId, reason),
    changed: (...runs) => this.changed(...runs), pump: () => { void this.pump(); },
    touch: (...ids) => this.touch(...ids),
    mergePermission: (run, scheduled, notice, wait) => this.permissions.mergeInto(run, scheduled, notice, wait),
  });
  private readonly limits = new LimitContinuations({
    runs: this.runs, touch: (...ids) => this.touch(...ids), changed: (...runs) => this.changed(...runs), pump: () => { void this.pump(); },
    mergePermission: (run, scheduled, notice, wait) => this.permissions.mergeInto(run, scheduled, notice, wait),
  });
  private storageHeld = false;
  /** Storage failure pauses durable starts without disposing providers or their approvals. */
  holdStorage(): void { this.storageHeld = true; }
  releaseStorage(): void { if (this.pendingAdmission()) return; this.storageHeld = false; void this.pump(); }
  private ready: boolean;
  private pollTimer?: ReturnType<typeof setInterval>;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private outputPersistTimer?: ReturnType<typeof setTimeout>;
  private pumping = false;
  private automationLimit = Infinity;
  private launchGate?: (run: Run) => string | undefined;
  private launchPrepare?: (run: Run) => Promise<void>;
  private started = false;
  private stopping = false;
  private goalFollowingHeld = false;
  private attachmentCleanupPaused = true;
  private attachmentCleanupTimer?: ReturnType<typeof setInterval>;
  private attachmentCleanup?: Promise<void>;


  /** What the turn modules use of this manager (see turn-host.ts). */
  private readonly turnHost: TurnHost;

  constructor(options: RunnerOptions) {
    super();
    this.options = options;
    this.history = new RunHistory(options.stateDir ?? defaultStateDir(), options.storage);
    this.ready = !options.holdUntilReady;
    this.attachments = new AttachmentStore(options.stateDir ?? defaultStateDir());
    this.autoAttachments = new AttachmentStore(join(options.stateDir ?? defaultStateDir(), 'auto-prompt-staging'));
    const manager = this;
    this.turnHost = {
      get options() { return manager.options; }, registry: this.registry, attachments: this.attachments, notes: this.notes,
      changed: (...runs) => this.changed(...runs), touch: run => this.touch(run.id), append: (run, text) => this.append(run, text), notifyOutput: run => { this.touch(run.id); this.notifyOutput(); }, flush: () => this.flush(), runSaved: run => this.runSaved(run),
      stopping: () => this.stopping, updating: () => this.updating, goalMayContinue: run => this.goalMayContinue(run), stop: (id, owned) => this.stopOwned(id, owned),
      prepareLaunch: run => this.prepareLaunch(run), refusedAtLaunch: (run, session) => this.refusedAtLaunch(run, session),
      release: sessionId => { this.reservedSessions.delete(sessionId); }, exited: exit => this.exited(exit), answered: (run, _owned, error, limit) => this.answered(run, error, limit),
      runTools: (run, session) => this.runTools(run, session), executable: provider => this.executable(provider),
      getSession: id => this.getSession(id), isWorking: session => this.isWorking(session),
      validateSession: session => this.validateSession(session), masterSession: session => this.masterSession(session),
    };
  }

  /** Slack and trigger work together start at most this many provider turns at once; the rest wait in the queue. */
  setAutomationLimit(limit: number): void { this.automationLimit = limit; void this.pump(); }

  /**
   * Asked right before a queued run starts. A reason means it never starts and ends as cancelled. `prepare` looks again
   * at what the gate needs, after the last asynchronous step before a provider starts; the gate then answers at once.
   */
  setLaunchGate(gate: (run: Run) => string | undefined, prepare?: (run: Run) => Promise<void>): void { this.launchGate = gate; this.launchPrepare = prepare; }
  /** The environment a command run for a conversation gets (see sessionEnv). */
  launchEnv(sessionId: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return sessionEnv(env, this.getSession(sessionId), this.options.launchMarks);
  }

  private async prepareLaunch(run: Run): Promise<void> {
    // A look that fails leaves the gate with what it knows; a folder it cannot tell about counts as private.
    if (run.status === 'queued') await this.launchPrepare?.(run).catch(() => {});
    await this.permissions.verifyBeforeLaunch(run);
  }

  /** Checked again at the last moment before a provider is started, after every asynchronous step. */
  private refusedAtLaunch(run: Run, session: Session): boolean {
    if (this.storageHeld || this.pendingAdmission()) { this.reservedSessions.delete(session.id); return true; }
    if (this.retentionWait(run)) { this.reservedSessions.delete(session.id); return true; }
    // A switch to the new worker began while this turn was being prepared: it waits for the new worker.
    if (this.updating && run.status === 'queued') {
      if (run.output !== UPDATE_WAIT) run.output = UPDATE_WAIT;
      this.reservedSessions.delete(session.id);
      this.changed(run);
      return true;
    }
    const reason = run.status === 'queued' ? this.launchGate?.(run) : undefined;
    if (!reason) return false;
    run.status = 'cancelled'; run.error = reason; run.finishedAt = new Date().toISOString();
    this.reservedSessions.delete(session.id);
    this.changed(run);
    return true;
  }

  setFirstTurnNotes(notes: NonNullable<RunnerOptions['firstTurnNotes']>): void { this.options.firstTurnNotes = notes; }
  setTurnNotes(notes: NonNullable<RunnerOptions['turnNotes']>): void { this.options.turnNotes = notes; }
  setFollowedHost(followed: NonNullable<RunnerOptions['followedHost']>): void { this.options.followedHost = followed; }
  setSessionOverlay(overlay: NonNullable<RunnerOptions['sessionOverlay']>): void { this.options.sessionOverlay = overlay; }
  /**
   * What the owner answered the agent's questions in a conversation, kept from the moment it is sent: native history
   * may not have it yet when Tower's permission reviewer reads the owner's words.
   */
  ownerAnswers(sessionId: string): { at: string; question: string; answer: string }[] { return this.answers.list(this.monitorSessionId(sessionId)); }
  setClaudeSettings(settings: NonNullable<RunnerOptions['claudeSettings']>): void { this.options.claudeSettings = settings; }
  setRunToolResolver(resolver: NonNullable<RunnerOptions['resolveRunTools']>): void {
    this.options.resolveRunTools = resolver;
  }
  setExternalLinkResolver(resolver: NonNullable<RunnerOptions['isExternallyLinked']>): void {
    this.options.isExternallyLinked = resolver;
  }

  private runTools(run: Run, session: Session): RunTools {
    const tools = this.options.resolveRunTools?.(run, session) ?? NO_RUN_TOOLS;
    this.toolNotices.composed(run, tools);
    return tools;
  }

  private readonly permissions = new PermissionContinuations({
    runs: this.runs, events: this, getSession: id => this.getSession(id), supersede: (run, reason) => this.supersede(run, reason),
    steer: (runId, options) => this.steer(runId, options), changed: (...runs) => this.changed(...runs), flush: () => this.flush(), pump: () => { void this.pump(); },
    touch: (...ids) => this.touch(...ids),
    stopping: () => this.stopping, admit: id => { this.admissions.add(id); }, unadmit: id => { this.admissions.delete(id); },
    latestUserMessage: id => this.options.latestUserMessage?.(id), shown,
  });

  /** Records the owner's decision about an agent's permission request (see permission-continuation.ts). */
  permissionDecision(request: PermissionRequest, prompt: string, options: DecisionOptions = {}): Promise<Run> { return this.permissions.decide(request, prompt, options); }

  private readonly toolNotices = new ToolNotices({
    runs: () => this.runs.values(), run: id => this.runs.get(id), getSession: id => this.getSession(id),
    stopping: () => this.stopping, updating: () => this.updating,
    admitting: run => this.admissions.has(run.id) || run.steering?.state === 'sending',
    writer: id => this.stdio.get(id) ?? this.owned.get(id)?.claude,
    finishInput: id => this.owned.get(id)?.finishInput?.(),
  });

  /** An explicit owner connection targets one session; never creates or resumes a provider turn. */
  notifyToolChange(instructions: string, sessionId: string): void { this.toolNotices.notify(instructions, sessionId); }

  private flushToolNotices(): void { this.toolNotices.flush(); }

  /**
   * Provenance of a session Tower created. Native sessions the owner opened elsewhere return undefined.
   * A ledger link to external content always wins over the stored record.
   */
  sessionOrigin(id: string): SessionOrigin | undefined {
    id = this.monitorSessionId(id);
    // The resolver reads the run list, whose steering state asks for origins again: that nested listing skips steering.
    this.resolvingLinks++;
    try { return this.registry.origin(id, this.options.isExternallyLinked?.([id, this.nativeSessionId(id)]) === true); } finally { this.resolvingLinks--; }
  }

  /** Fills provenance for sessions created before it was recorded (see CreatedSessionRegistry.backfill). */
  backfillSessionOrigins(links: { sessionIds: ReadonlySet<string>; requestIds: ReadonlySet<string> }): number {
    return this.registry.backfill(links, id => this.runs.get(id));
  }

  useStorage(storage: StorageClient, options: { afterRetiredStage?: boolean } = {}): void { this.history.useStorage(storage, options); }
  pendingAdmission(): { commandId: string; sha256: string } | undefined { return this.history.pendingAdmission(); }
  private async runSaved(run: Run): Promise<boolean> {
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
        if (this.stopping || this.ownerStopped.has(run.id) || run.status === 'cancelled' || FINISHED.has(run.status)) return false;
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

  /** Receipt inspection settles durability only; it never starts a provider or resends work. */
  async resolveAdmission(commandId: string): Promise<{ disposition: 'committed' | 'not-committed'; runIds: string[] }> {
    if (this.history.pendingAdmission()?.commandId !== commandId) throw new RunError('Unknown admission receipt identity.', 'conflict');
    const resolved = await this.history.resolveAdmission(), runIds = [...new Set([...resolved.newRunIds, ...this.uncertainAdmissions])];
    // The history holds nothing any more, so until the current state is queued again below, a turn that asks whether its
    // start is saved (runSaved) would hear yes. Nothing is awaited in between; the files follow.
    const files: Promise<void>[] = [];
    for (const id of runIds) {
      const prepared = this.uncertainPrepared.get(id), run = resolved.newRuns.get(id) ?? this.runs.get(id);
      const unsentTarget = this.unsentSteering.get(id);
      if (resolved.newRunIds.includes(id) && !resolved.runIds.has(id) && !unsentTarget) {
        this.runs.delete(id);
        if (prepared?.sessionId) this.registry.removeUnconfirmed(prepared.sessionId,id);
        if (prepared) files.push(this.attachments.rollback(prepared.createdIds));
      } else if (run) {
        if (resolved.newRuns.has(id)) this.runs.set(id, run);
        if (unsentTarget) {
          // A storage receipt cannot authorize a new turn for an instruction never handed to its target.
          run.steering = { targetRunId: unsentTarget, state: 'uncertain', requestedAt: run.steering?.requestedAt ?? run.createdAt };
          run.status = 'error'; run.finishedAt = new Date().toISOString();
          run.error = 'Instruction was not sent to the target turn. Send a new instruction to deliver it.';
        }
        files.push(this.retainAttachments(run));
      }
      this.uncertainPrepared.delete(id); this.uncertainAdmissions.delete(id); this.admissions.delete(id);
      this.unsentSteering.delete(id);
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

  async start(): Promise<void> {
    if (this.started) return;
    await mkdir(this.options.stateDir ?? defaultStateDir(), { recursive: true, mode: 0o700 });
    await this.attachments.start();
    const saved = await this.history.readCreated();
    if (saved !== undefined) this.registry.load(saved);
    for (const run of await this.history.restore()) {
      this.runs.set(run.id, run); this.touch(run.id);
      // No transport from the predecessor remains for an already terminal history item.
      // Unread results and approvals have their own retention protection; native activity is checked separately.
      if (FINISHED.has(run.status) && !run.approvals?.length && !run.backgroundWait) this.settledRuns.add(run.id);
    }
    this.touch(...this.history.storedRunIds(), ...this.runs.keys());
    this.started = true;
    // Without a worker to load the automations later, the retained runs are whatever they report from now on.
    if (this.ready) this.history.restoredRetained.clear();
    this.changed();
    await this.flush();
    this.pollTimer = setInterval(() => { void this.pump(); }, this.options.pollMs ?? 1500);
    this.pollTimer.unref();
    this.resumeAttachmentCleanup();
  }

  /** Starts queued runs once everything a launch asks for is in place (see `holdUntilReady`). */
  markReady(): void { if (this.ready) return; this.ready = true; this.history.restoredRetained.clear(); void this.pump(); }

  /** Runs an automation still has to report: kept through pruning and restarts. */
  setRetained(retained: () => Iterable<string>): void { this.history.setRetained(retained); }

  private retainedIds(): Set<string> { return this.history.retainedIds(this.runs, [...retainedReceipts(this.runs.values()), ...continuedForLimit(this.runs)]); }

  /** Copies of the runs, or only one session's: the filter comes before the copying. */
  list(sessionId?: string): Run[] { return [...this.runs.values()].filter(run => sessionId === undefined || run.sessionId === sessionId).map(run => this.copy(run)); }
  /** A copy of one run. Looking an ID up in `list()` copies every run there is, which adds up where it is asked often. */
  get(id: string): Run | undefined { const run = this.runs.get(id); return run && this.copy(run); }
  /** `followedRun` among all runs. The coordinators ask it every second for every task they ever gave away, so only the answer is copied. */
  followed(id: string): Run | undefined { return followedRun([...this.runs.values()], id, run => this.copy(run)); }
  private copy(run: Run): Run { return { ...shown(run), ...steerable(this.steering(run)), ...this.owned.get(run.id)?.tasks?.shown(), ...(this.takeable(run) ? { editable: true as const } : {}), ...(run.steering ? { steering: { ...run.steering } } : {}), ...(run.attachments ? { attachments: run.attachments.map(item => ({ ...item })) } : {}),
    ...(run.contextUsage ? { contextUsage: { ...run.contextUsage } } : {}),
    ...(run.approvals ? { approvals: structuredClone(run.approvals) } : {}), ...(run.denied ? { denied: this.denials(run) } : {}) }; }

  /** The run's refusals; the ones the owner can have retried now say so (see approveDenied). */
  private denials(run: Run): RunDenial[] {
    const stdio = run.status === 'running' && !this.stopping ? this.stdio.get(run.id) : undefined;
    return (run.denied ?? []).map(denial => ({ ...denial, ...(stdio?.canApproveDenied?.(denial.id) ? { retry: 'open' as const } : {}) }));
  }

  settledRunIds(): ReadonlySet<string> { return new Set(this.settledRuns); }

  /** The run an earlier send of this request made (see own-requests.ts). */
  requested(id: string): Run | undefined { return requestedRun(this.runs.values(), id, runId => this.uncertainAdmissions.has(runId)); }

  /** The session with what `runs` say of it: how full its context is, and when a turn set for later starts. */
  private sessionWithContext(session: Session, runs: Iterable<Run> = this.runs.values()): Session {
    let latest: Run['contextUsage'];
    let scheduledAt: string | undefined;
    for (const run of runs) {
      if (run.sessionId !== session.id) continue;
      if (run.contextUsage && (!latest || run.contextUsage.updatedAt > latest.updatedAt)) latest = run.contextUsage;
      if (run.status === 'queued' && run.scheduled) scheduledAt = run.scheduled.at;
    }
    const current = withNativeContext(session, latest);
    return scheduledAt ? { ...current, scheduledAt } : current;
  }

  /** Stable monitor IDs keep layout, titles and closure attached after native discovery. */
  nativeSessionId(id: string): string { return this.registry.nativeId(id); }

  getSession(id: string): Session | undefined { return this.viewSession(id, session => this.sessionWithContext(session)); }

  private viewSession(id: string, withContext: (session: Session) => Session): Session | undefined {
    id = this.monitorSessionId(id);
    if (this.coldSessionIds.has(this.nativeSessionId(id))) return undefined;
    if (this.registry.has(id)) return this.registry.view(id, runId => this.runs.get(runId), withContext);
    const native = this.options.getSession(id);
    if (!native) return undefined;
    return withContext(native.parentId ? { ...native, parentId: this.monitorSessionId(native.parentId) } : native);
  }

  private monitorSessionId(id: string): string { return this.registry.monitorId(id); }

  sessionList(nativeSessions: readonly Session[]): Session[] {
    // Sorted out once: every session looking through every run is what makes a long list expensive.
    const runs = new Map<string, Run[]>();
    for (const run of this.runs.values()) { const own = runs.get(run.sessionId); if (own) own.push(run); else runs.set(run.sessionId, [run]); }
    const withContext = (session: Session) => this.sessionWithContext(session, runs.get(session.id) ?? []);
    const listed = markMaster(this.registry.list(nativeSessions, id => this.viewSession(id, withContext)).filter(session => !this.coldSessionIds.has(this.nativeSessionId(session.id))).map(withContext), this.options.stateDir ?? defaultStateDir());
    const overlay = this.options.sessionOverlay;
    return overlay ? listed.map(overlay) : listed;
  }

  async create(input: CreateSessionRequest, internal: RunAdmission = {}): Promise<{ session: Session; run: Run }> {
    if (internal.triggerLink) throw notAdmitted(new RunError('Atomic trigger admission only continues local sessions.','forbidden'));
    if (internal.heartbeat) throw notAdmitted(new RunError('Heartbeat cannot create sessions.', 'forbidden'));
    const incoming = Array.isArray(input.attachmentIds) ? input.attachmentIds.filter(id => typeof id === 'string') : [];
    this.incomingAttachments.add(incoming);
    try {
      this.validateCorrelation(internal.autoPromptId);
      if (input.attachmentIds?.length && !internal.autoPromptId) throw new RunError('새 세션의 첨부 파일은 Auto Prompt로 보내세요.');
      this.validateAdmission(input.prompt, Boolean(input.attachments?.length || input.attachmentIds?.length));
      if (!PROVIDERS.includes(input.provider)) throw new RunError('Claude 또는 Codex를 선택하세요.');
      const model = requestedModel(input.model);
      const effort = requestedEffort(input.effort, input.provider);
      const approvalsReviewer = creationReviewer(input, internal.origin);
      if (typeof input.cwd !== 'string' || input.cwd.includes('\0') || input.cwd.length > 4096) throw new RunError('작업 폴더의 절대 경로를 입력하세요.');
      const cwd = input.cwd === '~' || input.cwd.startsWith('~/') ? join(homedir(), input.cwd.slice(1)) : input.cwd;
      if (!isAbsolute(cwd)) throw new RunError('작업 폴더의 절대 경로를 입력하세요.');
      input = { ...input, cwd };
      const title = input.title === undefined ? '' : normalizeSessionTitle(input.title);
      if (!(await this.executable(input.provider))) throw new RunError(`Install the ${input.provider} CLI and ensure it is in PATH before creating a session.`, 'unavailable');
      if (internal.createFolder === false) {
        if (!(await stat(cwd).then(info => info.isDirectory(), () => false))) throw new RunError('The working folder does not exist. It was not created.', 'not-found');
      } else {
        // A folder that does not exist yet is created, like `mkdir -p` before starting the CLI there.
        try { await mkdir(cwd, { recursive: true }); if (!(await stat(cwd)).isDirectory()) throw new Error(); }
        catch { throw new RunError('작업 폴더를 만들 수 없습니다. 경로와 권한을 확인하세요.'); }
      }
      const uuid = randomUUID();
      const id = `${input.provider}:${input.provider === 'codex' ? 'monitor-' : ''}${uuid}`;
      const prepared = await this.prepareAttachments(id, input, internal.autoPromptId);
      const runId = randomUUID();
      const marked = this.masterSender(internal, input.cwd, runId, input.prompt);
      try {
        await internal.refresh?.();
        this.validateAdmission(marked.prompt, prepared.attachments.length > 0);
        this.validateCorrelation(internal.autoPromptId);
        internal.validate?.();
      } catch (error) { await this.attachments.rollback(prepared.createdIds); throw error; }
      const createdAt = new Date().toISOString();
      const origin = internal.origin ?? { kind: 'unknown' as const };
      const run: Run = { id: runId, sessionId: id, origin, ...(internal.delegation ? { delegation: { ...internal.delegation } } : {}), ...(internal.hostTodo ? { hostTodo: { ...internal.hostTodo } } : {}), ...marked.fields, prompt: marked.prompt, status: 'queued', createdAt, output: 'Queued — preparing to create this conversation.', ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        ...(internal.unattended ? { unattended: true } : {}), ...(internal.instructions ? { instructions: checkedInstructions(internal.instructions) } : {}),
        ...(approvalsReviewer ? { codexApprovalsReviewer: approvalsReviewer } : {}),
        ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}), ...(internal.autoPromptId ? { autoPromptId: internal.autoPromptId } : {}), ...(internal.request ? { request: internal.request } : {}) };
      // Provenance commits with the session identity, before any provider starts.
      this.registry.add(input, id, input.provider === 'claude' ? uuid : '', run, title, origin, internal.untrustedInput === true);
      this.runs.set(run.id, run); this.touch(run.id);
      this.admissions.add(run.id);
      this.prune();
      this.changed(run);
      try {
        // The run is already registered, so a concurrent request with the same ID is refused while this waits.
        // Only an admitted request answers the native trust prompt; a refused one leaves settings untouched.
        if (internal.trustWorkspace !== false) await this.options.trustWorkspace?.(input.provider, cwd, { ...process.env, ...this.options.env }).catch(() => {});
        await this.flush();
      }
      catch (error) {
        // No provider starts until both records commit. Keep failure visible; never
        // leave an unacknowledged request queued for a later polling cycle.
        if (admissionUncertain(error)) { this.uncertainAdmissions.add(run.id); this.uncertainPrepared.set(run.id, { createdIds: prepared.createdIds, sessionId: id }); throw error; }
        this.fail(run, error);
        try { await this.flush(); }
        catch (compensationError) {
          if (admissionUncertain(compensationError)) {
            this.uncertainAdmissions.add(run.id);
            this.uncertainPrepared.set(run.id, { createdIds: prepared.createdIds, sessionId: id });
          }
          throw compensationError;
        }
        await this.attachments.rollback(prepared.createdIds);
        throw error;
      } finally { if (!this.uncertainAdmissions.has(run.id)) this.admissions.delete(run.id); }
      await this.retainAttachments(run);
      void this.pump();
      return { session: this.getSession(id)!, run: shown(run) };
    } finally { this.incomingAttachments.delete(incoming); }
  }

  private async prepareAttachments(sessionId: string, request: MessageAttachments, autoPromptId?: string) {
    if (!autoPromptId || !request.attachmentIds?.length) return this.attachments.prepare(sessionId, request);
    if (!Array.isArray(request.attachmentIds) || !Array.isArray(request.attachments ?? []) || request.attachmentIds.length + (request.attachments?.length ?? 0) > MAX_ATTACHMENTS) throw new RunError(`첨부 파일은 최대 ${MAX_ATTACHMENTS}개까지 보낼 수 있습니다.`);
    const imported = await this.attachments.import(sessionId, this.autoAttachments, autoPromptId, request.attachmentIds);
    try {
      const prepared = await this.attachments.prepare(sessionId, { attachments: request.attachments, attachmentIds: imported.attachments.map(item => item.id) });
      return { attachments: prepared.attachments, createdIds: [...imported.createdIds, ...prepared.createdIds] };
    } catch (error) { await this.attachments.rollback(imported.createdIds); throw error; }
  }

  private async retainAttachments(run: Run): Promise<void> {
    try { await this.attachments.retain(run.attachments?.map(item => item.id) ?? []); }
    catch { console.error('Accepted run attachment retention failed; durable references protect the files until the next sweep.'); }
  }

  private validateAdmission(prompt: string, hasAttachments = false): void {
    if (this.storageHeld) throw notAdmitted(new RunError('Storage is unavailable; no instructions were admitted.', 'unavailable'));
    if (!this.started || this.stopping) throw notAdmitted(new RunError('The task runner is not accepting instructions.', 'unavailable'));
    if (typeof prompt !== 'string' || (!prompt.trim() && !hasAttachments)) throw new RunError('Enter an instruction or attach a file first.');
    if (prompt.length > MAX_PROMPT) throw new RunError(`Instructions must be at most ${MAX_PROMPT.toLocaleString()} characters.`, 'too-large');
    if ([...this.runs.values()].filter((run) => run.status === 'queued' && !run.scheduled).length >= MAX_QUEUED) throw notAdmitted(new RunError('The task queue is full. Wait for a task to finish.', 'rate-limited'));
  }

  /** External content only enters conversations Tower created and can keep marked. */
  private admitUntrusted(sessionId: string): void {
    if (!this.registry.has(sessionId)) throw new RunError('External trigger content can only continue a conversation Tower created for it.', 'conflict');
  }

  private validateCorrelation(id: string | undefined): void {
    if (id === undefined) return;
    if (!UUID.test(id)) throw new RunError('Invalid Auto Prompt request ID.');
    if ([...this.runs.values()].some(run => run.autoPromptId === id)) throw new RunError('This Auto Prompt already has an execution task.', 'conflict');
  }

  private validateHeartbeat(sessionId: string, prompt: string, guard: HeartbeatAdmission): void {
    const session = this.getSession(sessionId);
    const turns = this.list(sessionId);
    const latest = [...turns].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    const protectedTarget = guard.sessionIds.some(id => {
      const target = this.getSession(id);
      const targetTurns = this.list(this.monitorSessionId(id));
      const targetLatest = [...targetTurns].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      return !target || heartbeatRunProtected(targetTurns, targetLatest)
        || targetTurns.some(run => (run.status === 'running' || run.status === 'queued') && run.approvals?.length);
    });
    if (protectedTarget || !session || !guard.sessionIds.includes(sessionId) || !prompt.startsWith(MASTER_HEARTBEAT_MARK) || !this.masterSession(session) || this.isWorking(session) || this.reservedSessions.has(sessionId)
      || turns.some(run => run.status === 'running' || run.status === 'queued' || run.approvals?.length)
      || session.updatedAt !== guard.updatedAt || session.lastRequestAt !== guard.lastRequestAt || latest?.id !== guard.latestRunId
      || heartbeatRunProtected(turns, latest) || turns.some(run => run.prompt.includes(`(check ${guard.checkId})`))) {
      throw notAdmitted(new RunError('Heartbeat preconditions changed; nothing was submitted.', 'conflict'));
    }
  }

  async enqueue(sessionId: string, prompt: string, request: MessageAttachments = {}, internal: RunAdmission = {}): Promise<Run> {
    const incoming = Array.isArray(request.attachmentIds) ? request.attachmentIds.filter(id => typeof id === 'string') : [];
    this.incomingAttachments.add(incoming);
    try {
      this.validateCorrelation(internal.autoPromptId);
      sessionId = this.monitorSessionId(sessionId);
      while (this.retentionHeld(sessionId) || this.coldSessionIds.has(this.nativeSessionId(sessionId))) await this.awaitRetentionAdmission(sessionId);
      this.assertRetentionAdmission(sessionId);
      const hasAttachments = Boolean(request.attachments?.length || request.attachmentIds?.length);
      this.validateAdmission(prompt, hasAttachments);
      const session = this.getSession(sessionId);
      this.validateSession(session);
      if (internal.untrustedInput) this.admitUntrusted(sessionId);
      const model = requestedModel(request.model);
      const effort = requestedEffort(request.effort, session.provider);
      if (!(await this.executable(session.provider))) throw new RunError(`Install the ${session.provider} CLI and ensure it is in PATH before sending instructions.`, 'unavailable');
      const prepared = await this.prepareAttachments(sessionId, request, internal.autoPromptId);
      const runId = randomUUID();
      const marked = this.masterSender(internal, session.cwd, runId, prompt);
      // File writes yield; recheck admission immediately before inserting the run.
      try {
        // Maintenance may have started while executable/attachment preparation yielded.
        while (this.retentionHeld(sessionId) || this.coldSessionIds.has(this.nativeSessionId(sessionId))) await this.awaitRetentionAdmission(sessionId);
        this.assertRetentionAdmission(sessionId); this.validateAdmission(marked.prompt, prepared.attachments.length > 0); this.validateSession(this.getSession(sessionId)); this.validateCorrelation(internal.autoPromptId); internal.validate?.();
        if (internal.heartbeat) this.validateHeartbeat(sessionId, prompt, internal.heartbeat); }
      catch (error) { await this.attachments.rollback(prepared.createdIds); throw error; }
      if (internal.untrustedInput) {
        // Recorded before the run exists: once external content is queued, the session stays marked.
        this.registry.markUntrusted(sessionId);
      }
      const run: Run = { id: runId, sessionId, origin: internal.origin ?? { kind: 'unknown' }, ...(internal.delegation ? { delegation: { ...internal.delegation } } : {}), ...(internal.hostTodo ? { hostTodo: { ...internal.hostTodo } } : {}), ...marked.fields, ...(internal.heartbeat ? { heartbeat: structuredClone(internal.heartbeat) } : {}), prompt: marked.prompt, status: 'queued', createdAt: new Date().toISOString(), output: this.waitReason(session),
        ...(internal.unattended ? { unattended: true } : {}), ...(internal.instructions ? { instructions: checkedInstructions(internal.instructions) } : {}),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        ...(internal.autoPromptId ? { autoPromptId: internal.autoPromptId } : {}), ...(internal.request ? { request: internal.request } : {}),
        ...(prepared.attachments.length ? { attachments: prepared.attachments } : {}) };
      if (internal.heartbeat) run.heartbeatRootRunId = run.id;
      if (internal.triggerLink) {
        try { this.history.linkTrigger(run.id,internal.triggerLink); }
        catch (error) { await this.attachments.rollback(prepared.createdIds); throw error; }
      }
      // Only what waits by now gives way: a limit reached from here on ends work this message was sent beside.
      const replaced = this.limits.replacedBy(run);
      this.admissions.add(run.id);
      this.runs.set(run.id, run); this.touch(run.id);
      this.prune();
      this.changed(run);
      try { await this.flush(); } // An accepted instruction is durable before launching the provider.
      catch (error) {
        if (admissionUncertain(error)) { this.uncertainAdmissions.add(run.id); this.uncertainPrepared.set(run.id, { createdIds: prepared.createdIds }); throw error; }
        this.history.forgetTrigger(run.id); this.runs.delete(run.id); this.touch(run.id); this.changed(run); await this.attachments.rollback(prepared.createdIds); throw error;
      }
      finally { if (!this.uncertainAdmissions.has(run.id)) this.admissions.delete(run.id); }
      await this.retainAttachments(run);
      // An accepted instruction replaces the continuation the agent planned; its next turn can schedule again.
      // Tower's own continuation after an update is not the agent's plan: it runs first, then this instruction. One that
      // waits for a usage limit gives way only to the owner's own words (`replaced`).
      for (const other of this.runs.values()) if (other.sessionId === sessionId && other.status === 'queued' && !other.handedToApp && other.scheduled
        && (other.scheduled.resume === 'limit' ? replaced.includes(other) : other.scheduled.resume !== 'update' || other.permissionRequestIds?.length)) this.supersede(other, 'A newer instruction was sent before the scheduled time.');
      void this.pump();
      return shown(run);
    } finally { this.incomingAttachments.delete(incoming); }
  }

  private steeringTarget(run: Run) {
    const steering = this.steering(run);
    return steering && 'target' in steering ? steering : undefined;
  }

  /**
   * The running turn a queued instruction can go into now, or why it cannot while one runs in its session. Nothing is
   * said when no turn runs there or the instruction is not one the owner could insert (scheduled, being admitted).
   */
  private steering(run: Run): { target: Run; adapter: SteerableAdapter } | { blocked: SteerBlock } | undefined {
    if (this.resolvingLinks) return undefined;
    if (this.retentionHeld(run.sessionId) || this.permissions.noticeBlocked(run)) return undefined;
    if (this.stopping || run.status !== 'queued' || run.steering || (run.scheduled && !(run.scheduled.resume === 'limit' && due(run))) || this.admissions.has(run.id) || this.bridged.has(run.id)) return undefined;
    const target = [...this.runs.values()].find(item => item.sessionId === run.sessionId && item.status === 'running' && !item.steering) ?? this.keptRun(run.sessionId);
    // Tower's continuation after a usage limit goes into a kept process as a turn of its own, never into a running turn.
    if (!target || (run.scheduled && !FINISHED.has(target.status))) return undefined;
    // A turn of its own carries its instructions; inserted text reaches the running turn alone, and would lose them.
    if (run.instructions?.required && !this.adoptable(target)) return { blocked: 'instructions' };
    if (run.model && run.model !== (target.model ?? this.getSession(run.sessionId)?.model)) return { blocked: 'model' };
    if (run.effort && run.effort !== target.effort) return { blocked: 'effort' };
    // An inserted instruction runs with the active turn's tools, approvals and secret credential. They follow origin,
    // the calling turn (secrets/access.ts reviews delegated work) and session, so only the same origin from the same
    // calling turn in the same session carries exactly the same authority.
    if (!sameOrigin(run.origin, target.origin)) return { blocked: 'origin' };
    if (!sameDelegation(run.delegation, target.delegation)) return { blocked: 'delegation' };
    // Work for a controlling Tower's todo reports there with its turn's own tools, so it joins only a turn for that todo;
    // in a kept process it is a turn of its own.
    if (run.hostTodo && !FINISHED.has(target.status) && run.hostTodo.todo !== target.hostTodo?.todo) return { blocked: 'delegation' };
    const adapter = this.stdio.get(target.id) ?? this.bridged.get(target.id) ?? this.owned.get(target.id)?.claude;
    // A kept process takes a run only as a turn of its own, between the turns Claude starts there by itself.
    if (FINISHED.has(target.status) && !this.adoptable(target)) return { blocked: 'starting' };
    return adapter?.canSteer?.() && adapter.steer ? { target, adapter } : { blocked: 'starting' };
  }

  /** Whether a Claude process Tower started still lives for this conversation: never start a second one beside it. */
  private liveProcess(sessionId: string): boolean {
    for (const id of this.owned.keys()) if (this.runs.get(id)?.sessionId === sessionId) return true;
    return false;
  }

  /** The Claude process kept for background work after its last run ended (see claudeProcess), as that run. */
  private keptRun(sessionId: string): Run | undefined {
    for (const id of this.owned.keys()) {
      const run = this.runs.get(id);
      if (run?.sessionId === sessionId && FINISHED.has(run.status)) return run;
    }
    return undefined;
  }

  /**
   * Whether `run` goes into `target`'s Claude process as a turn of its own: the process is kept after `target` ended,
   * and runs no turn now. `steering` already requires the same origin and calling turn (the process's tools and
   * credentials are theirs).
   */
  private adoptable(target: Run): boolean {
    return FINISHED.has(target.status) && Boolean(this.owned.get(target.id)?.canAdopt?.());
  }

  /** The run the Claude process started for `runId` serves now: a turn's tool credentials follow its process. */
  servingRun(runId: string): Run | undefined {
    return this.get(this.servedBy(runId));
  }

  /** Whether a Claude process is kept for background work after its run ended (see claudeProcess). */
  keepsProcess(): boolean {
    for (const id of this.owned.keys()) { const run = this.runs.get(id); if (run && FINISHED.has(run.status) && run.backgroundWait) return true; }
    return false;
  }

  /** Whether the Claude process a run's credentials were issued to still lives (they are kept while it does). */
  holdsProcess(runId: string): boolean {
    const owned = this.owned.get(this.servedBy(runId));
    // One told to stop still takes a moment to go.
    return owned !== undefined && !owned.killTimer;
  }

  private servedBy(runId: string): string {
    let id = runId;
    for (let hops = 0; this.handedOver.has(id) && hops < 1000; hops++) id = this.handedOver.get(id)!;
    return id;
  }

  /** `targetRunId` inserts only into that turn: a decision made about one turn never lands in the next. */
  steer(runId: string, options: { whileWaiting?: boolean; targetRunId?: string } = {}): Promise<Run> {
    const pending = this.steeringAdmissions.get(runId);
    if (pending) return pending;
    const delivery = this.admitSteer(runId, options);
    this.steeringAdmissions.set(runId, delivery);
    void delivery.finally(() => this.steeringAdmissions.delete(runId)).catch(() => {});
    return delivery;
  }

  private async admitSteer(runId: string, options: { whileWaiting?: boolean; targetRunId?: string }): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    try { await this.flush(); }
    catch (error) {
      if (admissionUncertain(error) && options.targetRunId !== undefined && run.status === 'queued' && !run.steering) {
        this.unsentSteering.set(run.id, options.targetRunId); this.uncertainAdmissions.add(run.id);
      }
      throw error;
    }
    if (this.storageHeld) throw notAdmitted(new RunError('Storage is unavailable; instruction insertion is held.', 'unavailable'));
    if (run.steering) return this.get(runId)!;
    const selected = this.steeringTarget(run);
    if (!selected) throw new RunError('This queued instruction cannot be inserted into an active Tower turn.', 'conflict');
    if (options.targetRunId !== undefined && selected.target.id !== options.targetRunId) throw new SteeringError('The active turn changed before delivery.', 'rejected');
    // Reserve synchronously before attachment reads so duplicate clicks cannot submit twice.
    this.admissions.add(run.id);
    let submitted = false;
    try {
      const attachments = await this.attachments.resolve(run.sessionId, run.attachments);
      this.admissions.delete(run.id);
      const current = this.steeringTarget(run);
      this.admissions.add(run.id);
      if (!current || current.target !== selected.target || current.adapter !== selected.adapter || (options.whileWaiting && !onlyWaits(current.target))) throw new SteeringError('The active turn changed before delivery.', 'rejected');
      if (selected.adapter instanceof ClaudeControl && this.adoptable(selected.target)) {
        submitted = await this.adopt(run, selected.target, attachments);
        return this.get(runId)!;
      }
      run.status = 'running'; run.startedAt = new Date().toISOString(); run.output = '';
      run.steering = { targetRunId: selected.target.id, state: 'sending', requestedAt: run.startedAt };
      this.changed(run);
      await this.flush();
      if (this.storageHeld || this.pendingAdmission()) throw new SteeringError('Storage held before delivery.', 'rejected');
      if (this.stopping || selected.target.status !== 'running' || !selected.adapter.canSteer?.()) throw new SteeringError('The active turn finished before delivery.', 'rejected');
      // Saving yielded; an automatic insert goes only while the turn is still just waiting.
      if (options.whileWaiting && !onlyWaits(selected.target)) throw new SteeringError('The waiting turn resumed before delivery.', 'rejected');
      // After its turn Claude may take nothing before the owner's answer, and a message not taken within 15 s is given up.
      // So what Tower decided to insert into that turn stays queued; the owner's own click names no turn and goes in.
      if (options.targetRunId !== undefined && this.owned.get(selected.target.id)?.awaitsAnswer?.()) throw new SteeringError('The turn has answered and waits for the owner to answer a request; the message waits as well.', 'rejected');
      const prompt = attachmentPrompt(run.prompt, attachments);
      submitted = true;
      this.drain.noteHandedOver(run);
      if (selected.adapter instanceof ClaudeControl) {
        const delivery = selected.adapter.steer({ type: 'user', uuid: run.id, session_id: this.getSession(run.sessionId)!.nativeId, parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'text', text: prompt }, ...claudeImageBlocks(attachments)] } }, insertedAs(run));
        // Claude confirms only when it takes the instruction at its next step, which can be minutes away, so the
        // answer is that it was handed over and the run records how it ends.
        this.admissions.delete(run.id);
        void delivery.then(() => this.settleSteer(run, selected.target.id), error => this.settleSteer(run, selected.target.id, error)).catch(() => {});
        return this.get(runId)!;
      }
      const sending = selected.adapter.steer!({ id: run.id, prompt, imagePaths: imagePaths(attachments) });
      // Codex takes one insert at a time: other queued instructions show they wait for this one. Its outcome is
      // recorded even if telling the page fails.
      try { this.changed(run); } finally { await sending; }
      await this.settleSteer(run, selected.target.id);
      return this.get(runId)!;
    } catch (error) {
      if (!submitted && admissionUncertain(error)) { this.unsentSteering.set(run.id, selected.target.id); this.uncertainAdmissions.add(run.id); throw error; }
      try { await this.settleSteer(run, selected.target.id, error, !submitted); }
      catch (settlementError) {
        if (!submitted && admissionUncertain(settlementError)) {
          this.unsentSteering.set(run.id, selected.target.id); this.uncertainAdmissions.add(run.id);
        }
        throw settlementError;
      }
      throw error;
    }
  }

  /**
   * Sends `run` into `target`'s idle Claude process as a turn of its own (see claudeProcess `adopt`): from here the
   * process is held under `run`, which gets its own output, approvals and outcome, and its tools' credentials serve
   * `run` (servingRun). Steering already requires the same origin and calling turn, so the authority is the same.
   * True once the message may have been written.
   */
  private async adopt(run: Run, target: Run, attachments: Awaited<ReturnType<AttachmentStore['resolve']>>): Promise<boolean> {
    // The notes every turn gets (see TurnNotes), as a launch adds them.
    const session = this.getSession(run.sessionId);
    if (!session) throw new SteeringError('Session no longer exists.', 'rejected');
    await this.notes.add(run, session, false);
    // A turn of its own starts like a launch: the same looks and gate (a trigger switched off, permissions, an update).
    await this.prepareLaunch(run);
    // The conversation stays reserved for the process it goes into while that lives, whatever the look decides.
    const refused = run.status !== 'queued' || this.refusedAtLaunch(run, session);
    if (this.liveProcess(session.id)) this.reservedSessions.add(session.id);
    if (refused || !this.owned.has(target.id)) throw new SteeringError('The run may not start now.', 'rejected');
    run.status = 'running'; run.startedAt = new Date().toISOString(); run.output = '';
    this.changed(run);
    try { await this.flush(); }
    catch (error) {
      // Not handed over: back in the queue rather than running with no process.
      if (run.status === 'running') { delete run.startedAt; run.status = 'queued'; this.changed(run); }
      throw error;
    }
    // Saving yielded: the gate answers once more right before the message goes.
    const gated = run.status === 'running' ? this.launchGate?.(run) : undefined;
    if (gated) {
      run.status = 'cancelled'; run.error = gated; run.finishedAt = new Date().toISOString(); this.changed(run);
      throw new SteeringError('The run may not start now.', 'rejected');
    }
    const owned = this.owned.get(target.id);
    const delivery = !this.storageHeld && !this.pendingAdmission() && !this.stopping && owned && run.status === 'running' && this.adoptable(target) ? owned.adopt?.(run, attachments) : undefined;
    if (!owned || !delivery) {
      if (run.status === 'running') { delete run.startedAt; run.status = 'queued'; this.changed(run); }
      throw new SteeringError('The conversation\'s Claude process changed before delivery.', 'rejected');
    }
    // Held under the run it serves from here; the message's write is still under way, Claude's replay comes later.
    if (target.towerTools) run.towerTools = target.towerTools;
    this.owned.delete(target.id); this.owned.set(run.id, owned);
    // Every credential of the process points straight at the run it serves (see servingRun).
    for (const [from, to] of this.handedOver) if (to === target.id) this.handedOver.set(from, run.id);
    this.handedOver.set(target.id, run.id);
    this.drain.noteHandedOver(run);
    this.admissions.delete(run.id);
    this.changed(run);
    void delivery.then(() => {}, error => {
      // Claude never took it: the process goes back to being kept for its background work, under the run it served.
      if (this.owned.get(run.id) === owned && owned.disown?.(run, target)) {
        this.owned.delete(run.id); this.owned.set(target.id, owned); this.handedOver.delete(target.id);
        for (const [from, to] of this.handedOver) if (to === run.id) this.handedOver.set(from, target.id);
      }
      if (FINISHED.has(run.status)) return;
      if (error instanceof SteeringError && error.disposition === 'rejected') { delete run.startedAt; run.status = 'queued'; run.output = ''; }
      else { run.status = 'error'; run.finishedAt = new Date().toISOString(); run.error = `Delivery could not be confirmed. Check the conversation before sending again. ${errorMessage(error)}`; }
      this.changed(run);
    }).catch(error => console.error('Recording an undelivered request failed:', error));
    return true;
  }

  /** Records how an instruction for a running turn ended, then lets that turn close if it has nothing left. */
  private async settleSteer(run: Run, targetRunId: string, error?: unknown, unsent = false): Promise<void> {
    this.admissions.delete(run.id);
    if (!run.steering) { this.owned.get(targetRunId)?.finishInput?.(); return; }
    if (error === undefined) { run.steering.state = 'delivered'; run.steering.deliveredAt = new Date().toISOString(); }
    else if (unsent || (error instanceof SteeringError && error.disposition === 'rejected')) { delete run.steering; delete run.startedAt; run.status = 'queued'; }
    else {
      run.steering.state = 'uncertain'; run.status = 'error'; run.finishedAt = new Date().toISOString();
      run.error = `Delivery could not be confirmed. Check the conversation before sending again. ${errorMessage(error)}`;
    }
    this.changed(run);
    try { await this.flush(); } finally { this.owned.get(targetRunId)?.finishInput?.(); }
  }

  /** `reason` is recorded on the cancelled run (a forced update says why it stopped). */
  async cancel(runId: string, reason?: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    // A run that ended at its answer while its process was kept for background work: Stop ends that work. The run
    // keeps its outcome.
    const kept = FINISHED.has(run.status) ? this.owned.get(runId) : undefined;
    if (kept) { this.stopOwned(runId, kept); return; }
    if (FINISHED.has(run.status)) return;
    if (run.steering) throw new RunError('An inserted instruction belongs to the active turn. Stop the active turn instead.', 'conflict');
    const noted = () => { if (reason && run.status === 'cancelled' && run.error !== reason) { run.error = reason; this.changed(run); } };
    // Stopped by the owner, not by the update's deadline: the update does not bring the work back.
    if (!reason) { this.ownerStopped.add(runId); run.ownerStopped = true; this.changed(run); }
    this.saveWaiters.get(runId)?.settle(false);
    const bridge = this.bridged.get(runId);
    if (bridge) {
      // The shared server owns the process. Interrupt only our correlated turn.
      try { await bridge.cancel(); } finally { noted(); }
      await this.flush();
      return;
    }
    const stdio = this.stdio.get(runId);
    if (stdio) {
      try { await stdio.cancel(); } finally { noted(); }
      await this.flush();
      return;
    }
    run.status = 'cancelled';
    run.finishedAt = new Date().toISOString();
    if (reason) run.error = reason;
    const owned = this.owned.get(runId);
    owned?.claude?.close();
    if (owned) this.stopOwned(runId, owned);
    this.changed(run);
    await this.flush();
  }

  /**
   * A message the owner wrote that nothing has begun to act on. One the Codex app has, one being inserted, one Tower acted
   * on when it came (`instructions.required`), one an issue master of a controlling computer sent for its todo, and the
   * first of a conversation, which nothing could be written in without it, stay.
   */
  private takeable(run: Run): boolean {
    return run.status === 'queued' && ownerMessage(run) && !run.sender && !run.hostTodo && !run.instructions?.required
      && !run.handedToApp && !this.admissions.has(run.id) && this.registry.creationRun(run.sessionId) !== run.id;
  }

  /**
   * The owner takes a waiting message back to change it. Unlike `cancel` this never stops a turn: whether it still waits
   * is looked at in the step that ends it, and every start and insert looks at its status in the step that begins. Asked
   * again after a lost answer it answers the same, saving what an earlier try could not.
   */
  async takeBack(runId: string): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    if (this.takeable(run)) { run.status = 'cancelled'; run.takenBack = true; run.finishedAt = new Date().toISOString(); }
    else if (!run.takenBack) throw new RunError('이미 시작했거나 취소된 메시지라 고칠 수 없습니다.', 'conflict');
    this.changed(run);
    await this.flush();
    return this.list(run.sessionId).find(item => item.id === runId)!;
  }

  async respondToApproval(runId: string, approvalId: string, decision: RunApprovalResponse): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    const owned = this.owned.get(runId);
    const stdio = this.stdio.get(runId);
    if (this.stopping || run.status !== 'running' || (!owned?.claude && !stdio) || !run.approvals?.some(approval => approval.id === approvalId)) {
      throw new RunError('This permission request is no longer pending. Refresh the conversation.', 'conflict');
    }
    // The owner's own words to the agent, kept whole with what was asked, before they go (see ownerAnswers).
    this.answers.record(run.sessionId, run.approvals!.find(approval => approval.id === approvalId)!, decision);
    if (stdio) await stdio.respondToApproval(approvalId, decision);
    else {
      await owned!.claude!.respond(approvalId, decision);
    }
    return this.get(runId)!;
  }

  /** The owner approves one retry of an action Codex's reviewer refused. Whose request this is, the web decides (`ownerPage`). */
  async approveDenied(runId: string, denialId: string): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    const stdio = this.stdio.get(runId);
    if (!stdio?.approveDenied || !this.denials(run).some(denial => denial.id === denialId && denial.retry === 'open')) throw retryClosed();
    try { await stdio.approveDenied(denialId); }
    // Its one use is gone either way, so the page is told.
    catch (error) { this.changed(run); throw error; }
    // Gone when a goal's next turn began meanwhile.
    if (run.denied) run.denied = run.denied.map(denial => denial.id === denialId ? { ...denial, retry: 'approved' as const } : denial);
    this.changed(run);
    return this.get(runId)!;
  }

  /** The owner stops one background task of the run's Claude process, also once another run took the process over. Whose request this is, the web decides (`ownerPage`). */
  async stopTask(runId: string, taskId: string): Promise<void> { await this.tasksOf(runId).stop(taskId); }
  /** The end of such a task's log, for the owner's page alone: it is kept nowhere. */
  async taskOutput(runId: string, taskId: string): Promise<TaskOutput> { return this.tasksOf(runId).output(taskId); }
  private tasksOf(runId: string): ClaudeTasks {
    const tasks = this.owned.get(this.servedBy(runId))?.tasks;
    if (!tasks) throw taskGone();
    return tasks;
  }

  /** The state lock cannot be released while this store still deletes published originals. */
  async pauseAttachmentCleanup(): Promise<void> {
    this.attachmentCleanupPaused = true;
    if (this.attachmentCleanupTimer) clearInterval(this.attachmentCleanupTimer);
    this.attachmentCleanupTimer = undefined;
    await this.attachmentCleanup;
  }

  resumeAttachmentCleanup(): void {
    if (!this.started || this.stopping || this.attachmentCleanupTimer) return;
    this.attachmentCleanupPaused = false;
    this.attachmentCleanupTimer = setInterval(() => { void this.cleanupAttachments(); }, 60_000);
    this.attachmentCleanupTimer.unref();
  }

  private cleanupAttachments(): Promise<void> {
    if (this.attachmentCleanupPaused) return Promise.resolve();
    if (this.attachmentCleanup) return this.attachmentCleanup;
    const pending = this.sweepAttachments().catch(error => console.error('Run attachment cleanup failed:', error));
    this.attachmentCleanup = pending;
    void pending.then(() => { if (this.attachmentCleanup === pending) this.attachmentCleanup = undefined; });
    return pending;
  }

  private sweepAttachments(): Promise<void> {
    const protectedIDs = new Set([...this.runs.values()].filter(run => !this.admissions.has(run.id)).flatMap(run => run.attachments?.map(item => item.id) ?? []));
    return this.attachments.sweepPending(protectedIDs, new Set(), { isProtected: id =>
      [...this.runs.values()].some(run => run.attachments?.some(item => item.id === id))
      || [...this.incomingAttachments].some(ids => ids.includes(id)) });
  }

  async close(): Promise<void> {
    await this.pauseAttachmentCleanup();
    if (this.stopping) return;
    this.stopping = true;
    for (const waiter of [...this.saveWaiters.values()]) waiter.settle(false);
    this.toolNotices.clear();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.notifyTimer) { clearTimeout(this.notifyTimer); this.notifyTimer = undefined; }
    this.cancelOutputPersist();
    for (const run of this.runs.values()) {
      // A continuation that has not started stays saved; the next worker delivers it.
      if (run.status === 'queued' && run.scheduled) continue;
      if ((run.status === 'queued' || run.status === 'running') && !this.bridged.has(run.id) && !this.stdio.has(run.id)) {
        run.status = 'cancelled';
        run.finishedAt = new Date().toISOString();
        run.error = 'Stopped when Agent Session Tower shut down. This task will not restart automatically.';
        this.touch(run.id);
      }
    }
    const processes = [...this.owned.entries()];
    const bridges = [...this.bridged.entries()];
    const stdio = [...this.stdio.values()];
    for (const [id, owned] of processes) this.stopOwned(id, owned);
    await Promise.all([
      ...processes.map(([, owned]) => owned.done),
      ...stdio.map(async owned => { try { await owned.cancel(); } catch { /* The adapter records unconfirmed cancellation as an error. */ } finally { owned.close(); await owned.done; } }),
      ...bridges.map(async ([id, bridge]) => {
        try { await bridge.cancel(); }
        catch {
          const run = this.runs.get(id);
          if (run) { this.touch(run.id); run.status = 'error'; run.error = 'Codex 앱과 연결이 끊어져 중지 여부를 확인하지 못했습니다. 원래 앱에서 작업 상태를 확인하세요. 이 요청은 자동 재전송하지 않습니다.'; }
        } finally { bridge.close(); }
      }),
    ]);
    this.persist();
    await this.flush();
  }

  private validateSession(session: Session | undefined): asserts session is Session {
    if (!session) throw new RunError('Session no longer exists. Refresh and select another session.', 'not-found');
    if (!session.resumable) throw new RunError('This session cannot be resumed by its provider.');
    if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(session.nativeId)) throw new RunError('The native session ID is invalid.');
    if (!isAbsolute(session.cwd)) throw new RunError('The session has no valid working directory.');
  }

  private executable(provider: Provider): Promise<string | undefined> {
    return this.options.findExecutable?.(provider) ?? findExecutable(provider, this.options.env);
  }

  private waitReason(session: Session): string {
    if (this.isWorking(session)) return 'Waiting for the current turn to finish before resuming this conversation.';
    if (this.keptRun(session.id)) return 'Waiting: this conversation\'s Claude process still runs background work it started, and this request cannot go into it; it starts once that work ends.';
    if (session.provider === 'codex' && session.activeProcess) return 'Codex 앱이 이 세션의 쓰기 권한을 보유하고 있습니다. 기존 앱 서버에 연결할 수 있을 때 전달하거나, 원래 세션의 연결이 종료되면 재개합니다.';
    if (this.reservedSessions.has(session.id)) return 'Waiting for the previous instruction in this conversation.';
    return 'Queued — preparing to resume this conversation.';
  }

  private isWorking(session: Session): boolean {
    if (session.status !== 'working') return false;
    const settledAt = this.locallySettled.get(session.id);
    return settledAt === undefined || Date.parse(session.updatedAt) > settledAt;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopping || !this.started || !this.ready || this.storageHeld || this.pendingAdmission()) return;
    this.pumping = true;
    try {
      await this.flush();
      if (this.storageHeld || this.pendingAdmission()) return;
      this.flushToolNotices();
      if (![...this.runs.values()].some((run) => run.status === 'queued' && due(run))) return;
      await this.options.refreshSessions();
      if (this.storageHeld || this.pendingAdmission()) return;
      // While Tower switches workers an owner message does not extend a turn that is being wrapped up.
      if (!this.updating) this.insertIntoWaitingTurns();
      // Tower's continuation after an update resumes the interrupted turn before any message queued behind that turn.
      const ordered = [...this.runs.values()].sort((a, b) => Number(b.scheduled?.resume === 'update') - Number(a.scheduled?.resume === 'update'));
      for (const run of ordered) {
        if (this.stopping) break;
        // Independent conversations can run immediately. Only callers that
        // explicitly configure a worker limit impose a global queue.
        if (this.options.maxConcurrent !== undefined && this.owned.size + this.bridged.size + this.stdio.size >= this.options.maxConcurrent) break;
        if (run.status !== 'queued' || this.admissions.has(run.id) || !due(run) || run.permissionNotice) continue;
        if (this.retentionWait(run)) continue;
        if (!this.permissions.launchable(run)) continue;
        if (this.continuedOutside(run)) { this.supersede(run, 'The conversation continued before the scheduled time.'); continue; }
        // Each run's own look, taken now: an earlier run's start may have taken a while.
        await this.prepareLaunch(run);
        await this.flush();
        if (run.status !== 'queued' || this.admissions.has(run.id) || this.stopping || this.storageHeld || this.retentionWait(run)) continue;
        const refused = this.launchGate?.(run);
        if (refused) {
          run.status = 'cancelled'; run.error = refused; run.finishedAt = new Date().toISOString(); this.changed(run);
          continue;
        }
        if (automated(run) && [...this.runs.values()].filter(item => item.status === 'running' && automated(item)).length >= this.automationLimit) {
          const reason = 'Waiting: Slack and trigger work is already running at the limit set in Triggers.';
          if (run.output !== reason) { run.output = reason; this.changed(run); }
          continue;
        }
        const session = this.getSession(run.sessionId);
        const creating = this.registry.creationRun(run.sessionId) === run.id;
        try {
          if (!session) throw new RunError('Session no longer exists.', 'not-found');
          if (!creating) this.validateSession(session);
          if (this.isWorking(session) || this.reservedSessions.has(session.id) || this.liveProcess(session.id)) {
            const reason = this.waitReason(session);
            if (run.output !== reason) { run.output = reason; this.changed(run); }
            continue;
          }
          // Looked at in the same step as the reservation below, so a switch to a new worker and a launch never cross.
          if (this.updating) {
            if (run.output !== UPDATE_WAIT) { run.output = UPDATE_WAIT; this.changed(run); }
            continue;
          }
          // Looked at in the same step as the reservation below, so an update's hold and a launch never cross.
          if (this.heldProviders.has(session.provider)) {
            const reason = `Waiting: ${session.provider === 'claude' ? 'Claude Code' : 'Codex'} is being updated to its latest version; this starts right after.`;
            if (run.output !== reason) { run.output = reason; this.changed(run); }
            continue;
          }
          this.reservedSessions.add(session.id);
          try {
            // The master talks through Tower's own Codex, never a desktop app with its own sign-in.
            if (!creating && session.provider === 'codex' && !this.masterSession(session) && await this.launchBridge(run, session)) continue;
            if (!creating && session.provider === 'codex' && this.getSession(session.id)?.activeProcess) {
              this.reservedSessions.delete(session.id);
              const reason = this.waitReason(session);
              if (run.output !== reason) { run.output = reason; this.changed(run); }
              continue;
            }
            await this.launch(run, session, creating);
          }
          catch (error) { this.reservedSessions.delete(session.id); throw error; }
        } catch (error) {
          if (admissionUncertain(error)) { this.uncertainAdmissions.add(run.id); this.admissions.add(run.id); this.holdStorage(); }
          else this.fail(run, error);
        }
      }
    } catch (error) {
      // A failed refresh must never allow a write based on stale activity data.
      if (admissionUncertain(error)) { this.holdStorage(); return; }
      for (const run of this.runs.values()) if (run.status === 'queued') {
        run.output = `Waiting for session activity to refresh: ${errorMessage(error)}`; this.touch(run.id);
      }
      this.changed();
    } finally { this.pumping = false; }
  }

  /**
   * A turn that has answered and only waits for its background work takes the owner's next message at once instead
   * of holding it until that work ends; a process kept for background work after its run ended takes it as a turn of
   * its own (see adopt). Only a session's oldest queued message goes, exactly like an explicit insert.
   */
  private insertIntoWaitingTurns(): void {
    const seen = new Set<string>();
    for (const run of this.runs.values()) {
      if (run.status !== 'queued' || seen.has(run.sessionId) || waitsForLimit(run)) continue;
      seen.add(run.sessionId);
      const target = run.permissionNotice || this.continuedOutside(run) ? undefined : this.steeringTarget(run)?.target;
      // Into a turn that still waits only the owner's own message goes; a kept process takes its origin's next run.
      if (!target || !onlyWaits(target) || (run.origin?.kind !== 'owner' && !FINISHED.has(target.status))) continue;
      // steer reserves the run synchronously, so a later pass cannot insert it twice.
      void this.steer(run.id, { whileWaiting: true }).catch(() => {});
    }
  }

  /**
   * Hands a turn to the Codex app holding the conversation open; false when the app cannot take it. The submission is
   * awaited only after it was registered and started in one step, so a run occupies the loop exactly as long as before.
   */
  private async launchBridge(run: Run, session: Session): Promise<boolean> {
    const prepared = await prepareBridgeTurn(this.turnHost, run, session);
    if (prepared.kind === 'unsupported') return false;
    if (prepared.kind === 'refused') return true;
    // The last look, in the same step as the start: nothing can land between them. A look that throws frees the adapter.
    let refused: boolean;
    try { refused = run.status !== 'queued' || this.stopping || this.refusedAtLaunch(run, session); }
    catch (error) { await prepared.dispose({ heldForUpdate: false }); throw error; }
    if (refused) {
      await prepared.dispose({ heldForUpdate: run.status === 'queued' && this.updating });
      this.reservedSessions.delete(session.id);
      return true;
    }
    this.bridged.set(run.id, prepared.handle);
    const submitted = prepared.start();
    await submitted;
    return true;
  }

  /** The master's session talks only through a subscription sign-in (see subscription.ts). */
  private masterSession(session: Session): boolean { return subscriptionOnly(this.options.stateDir ?? defaultStateDir(), session.cwd); }
  /**
   * How a request the master host sent is marked. In an ordinary conversation the master's mark is for display. What
   * reaches a master's own conversation through the host is the owner's (spoken words it relays) or Tower's (reports),
   * unmarked; only another master's own tool call is marked there, with which master it was, and its words start with
   * a line saying so (and the request id `master_reply` answers it by), so that master's model knows too. Never the
   * owner's word (server/master/session.ts `ownerMessage`).
   */
  private masterSender(internal: RunAdmission, cwd: string, runId: string, prompt: string): { fields: Pick<Run, 'sender' | 'senderMaster'>; prompt: string } {
    if (internal.sender !== 'master') return { fields: {}, prompt };
    const target = masterRefOf(this.options.stateDir ?? defaultStateDir(), cwd);
    if (!target) return { fields: { sender: 'master' }, prompt };
    if (!internal.senderMaster || internal.senderMaster === target) return { fields: {}, prompt };
    return { fields: { sender: 'master', senderMaster: internal.senderMaster }, prompt: `${masterMessageHeader(internal.senderMaster, runId)}\n\n${prompt}` };
  }

  private async launchCodex(run: Run, session: Session, creating: boolean): Promise<void> {
    const prepared = await prepareCodexTurn(this.turnHost, run, session, creating);
    if (prepared.kind !== 'ready') return;
    // The last look, in the same step as the start: nothing can land between them. A look that throws frees the adapter.
    let refused: boolean;
    try {
      const current = this.getSession(session.id);
      refused = run.status !== 'queued' || this.stopping || Boolean(current && (this.isWorking(current) || current.activeProcess)) || this.refusedAtLaunch(run, session);
    } catch (error) { await prepared.dispose(); throw error; }
    if (refused) {
      await prepared.dispose();
      this.reservedSessions.delete(session.id);
      return;
    }
    this.stdio.set(run.id, prepared.handle);
    prepared.start();
    // Initialization is independently cancellable and does not block unrelated sessions.
    void prepared.handle.start().catch(() => { prepared.handle.close(); });
  }

  private async launch(run: Run, session: Session, creating = false): Promise<void> {
    if (session.provider === 'codex') return this.launchCodex(run, session, creating);
    const prepared = await prepareClaudeTurn(this.turnHost, run, session, creating);
    if (prepared.kind !== 'ready') return;
    // The last look, in the same step as the start: nothing can land between them.
    let refused: boolean;
    try {
      const latest = this.getSession(session.id);
      refused = run.status !== 'queued' || this.stopping || Boolean(latest && (this.isWorking(latest) || (latest.provider === 'codex' && latest.activeProcess))) || this.refusedAtLaunch(run, session);
      if (!refused) {
        if (!creating) this.validateSession(latest);
        else if (!latest) throw new RunError('Session no longer exists.', 'not-found');
      }
    } catch (error) { await prepared.dispose(); throw error; }
    if (refused) { await prepared.dispose(); this.reservedSessions.delete(session.id); return; }
    const owned = prepared.handle();
    this.owned.set(run.id, owned);
    prepared.start();
  }

  /**
   * A Claude run ended at its answer while its process stays for background work no run waits for (see claudeProcess):
   * it is settled now, and its conversation is free for its next run, which goes into that process (adopt).
   */
  private answered(run: Run, error?: string, limit?: LimitStop): void {
    if (FINISHED.has(run.status)) return;
    this.settledRuns.add(run.id);
    this.locallySettled.delete(run.sessionId); this.locallySettled.set(run.sessionId, Date.now());
    if (this.locallySettled.size > 1000) this.locallySettled.delete(this.locallySettled.keys().next().value!);
    if (error) this.fail(run, [error, this.continueAtLimit(run, limit)].filter(Boolean).join('\n'));
    else { run.status = 'completed'; run.finishedAt = new Date().toISOString(); this.changed(run); }
    if (!this.stopping) void this.pump();
  }

  /** The only place a turn's end is decided: it leaves the live turns, frees its conversation, and gets its outcome. */
  private exited(exit: TurnExit): void {
    const { run, session } = exit;
    this.saveWaiters.get(run.id)?.settle(false);
    if (exit.kind === 'claude') {
      const { owned, summary } = exit;
      if (owned.killTimer) clearTimeout(owned.killTimer);
      this.owned.delete(run.id);
      this.reservedSessions.delete(session.id);
      this.settledRuns.add(run.id);
      this.locallySettled.delete(session.id);
      this.locallySettled.set(session.id, Date.now());
      if (this.locallySettled.size > 1000) this.locallySettled.delete(this.locallySettled.keys().next().value!);
      // The credentials of this process serve nothing any more (see servingRun).
      for (const from of [...this.handedOver.keys()]) if (this.servedBy(from) === run.id) this.handedOver.delete(from);
      const { code, signal, sawCompletion, sawSessionId, waitTimedOut, outstanding, noticePending } = summary;
      let streamError = summary.streamError;
      // The process is gone: nothing it ran keeps its conversation busy any more, whatever set the wait last.
      delete run.backgroundWait;
      // Its last run already ended at its answer (see answered); the process was kept only for background work.
      if (run.status === 'completed' || run.status === 'error') {
        if (summary.wakeup && !this.stopping) this.scheduleContinuation(run, summary.wakeup);
        this.changed(run);
      } else if (run.status !== 'cancelled') {
        const recover = !streamError && !waitTimedOut && sawSessionId && (outstanding > 0 || noticePending)
          && !summary.pendingApproval && !summary.pendingSteer && !this.stopping && run.origin?.kind === 'owner';
        if (outstanding || noticePending) this.append(run, `\n[Tower] Provider exit: code=${code ?? 'none'}, signal=${signal ?? 'none'}, result=${sawCompletion}, inputClosedByTower=${summary.inputClosedByTower}, runningTasks=${summary.runningTasks}, unreadTasks=${summary.unreadTasks}.\n`);
        if (!streamError && code === 0 && (!sawCompletion || !sawSessionId)) streamError = 'The provider exited without confirming completion in the requested conversation.';
        if (!streamError && waitTimedOut) streamError = waitTimedOut === 'work' ? 'The turn answered, but its background work did not finish within the time Tower waits; the work was ended with the turn.'
          : 'The turn answered, but Claude did not take the results of its finished background work within the time Tower waits.';
        else if (!streamError && (outstanding || noticePending)) streamError = 'Claude Code exited before it took the results of background work it started in this turn.';
        if (streamError || code !== 0) {
          const detail = `The provider exited ${signal ? `with signal ${signal}` : `with code ${code ?? 'unknown'}`}.`;
          this.fail(run, [streamError, detail, summary.stderr.trim(), this.continueAtLimit(run, summary.limit)].filter(Boolean).join('\n'));
          if (recover) {
            const attempt = (run.scheduled?.backgroundRecoveryAttempt ?? 0) + 1;
            if (attempt <= 3) {
              this.scheduleContinuation(run, { at: Date.now() + (this.options.backgroundRecoveryMs ?? 15_000) * attempt,
                prompt: `${TOWER_NOTICE} The previous Claude process exited while background work still had pending results. Resume the unfinished work in this conversation. First inspect existing output files, task records, and running processes: the delegated work may still be running or may already have finished. Do not start it again or repeat completed actions without checking. Continue through the result and report it. If work is still running, wait using a foreground blocking tool call instead of ending with a promise to return.` }, attempt);
            } else this.append(run, '\n[Tower] Automatic background recovery stopped after three attempts.\n');
          }
        }
        else {
          run.status = 'completed'; run.finishedAt = new Date().toISOString();
          if (summary.wakeup && !this.stopping) this.scheduleContinuation(run, summary.wakeup);
          this.changed(run);
        }
      } else this.changed(run);
      exit.finish();
      if (!this.stopping) void this.options.refreshSessions().catch(() => {}).finally(() => this.pump());
    } else if (exit.kind === 'codex') {
      const { result, started } = exit;
      this.stdio.delete(run.id); this.reservedSessions.delete(session.id); delete run.approvals;
      // A run that completes without a turn (`/goal resume` with nothing to lift) has settled too.
      if (started || result.status === 'completed') this.settledRuns.add(run.id);
      if (started) {
        this.locallySettled.delete(session.id); this.locallySettled.set(session.id, Date.now());
        if (this.locallySettled.size > 1000) this.locallySettled.delete(this.locallySettled.keys().next().value!);
      }
      if (!FINISHED.has(run.status)) {
        run.status = result.status; run.error = [result.error, this.continueAtLimit(run, result.limit)].filter(Boolean).join('\n') || undefined; run.finishedAt = result.finishedAt ?? new Date().toISOString();
      }
      this.changed(run);
      if (!this.stopping) void this.options.refreshSessions().catch(() => {}).finally(() => this.pump());
    } else if (exit.kind === 'bridge') {
      const { result, started } = exit;
      this.bridged.delete(run.id);
      this.reservedSessions.delete(session.id);
      // Taken back out of the app's queue before it started: it waits in Tower's queue for the new worker.
      if ((result.withdrawn || exit.heldForUpdate) && !started && run.status === 'queued' && !this.ownerStopped.has(run.id)) {
        run.output = UPDATE_WAIT; delete run.towerTools; delete run.handedToApp;
        this.changed(run);
        return;
      }
      // A lost shared connection does not prove the native turn stopped.
      if (started && result.status === 'completed') {
        this.settledRuns.add(run.id);
        this.locallySettled.set(session.id, Date.now());
      }
      if (!FINISHED.has(run.status)) {
        run.status = result.status; run.error = [result.error, this.continueAtLimit(run, result.limit)].filter(Boolean).join('\n') || undefined; run.finishedAt = new Date().toISOString();
        this.changed(run);
      }
      if (!this.stopping) void this.options.refreshSessions().catch(() => {}).finally(() => this.pump());
    } else {
      this.bridged.delete(run.id); this.reservedSessions.delete(session.id);
      exit.handle.close();
      // Once a shared-server submission was attempted, never fall back to a new
      // writer: a lost acknowledgement must not duplicate the user's instruction.
      this.fail(run, exit.error);
    }
  }

  /**
   * Queues the agent's own continuation with the authority of the turn that scheduled it. Slack and trigger
   * work follows its event's lifecycle, so an agent there does not schedule more of it.
   */
  private scheduleContinuation(after: Run, wakeup: Wakeup, backgroundRecoveryAttempt?: number): void {
    if (automated(after)) return;
    // Tower's continuation after a forced update already resumes this conversation.
    if ([...this.runs.values()].some(run => run.status === 'queued' && run.scheduled?.resume === 'update' && run.scheduled.afterRunId === after.id)) return;
    const live = [...this.runs.values()].filter(run => run.status === 'queued' || run.status === 'running');
    // An instruction inserted into the finished turn still mirrors it until the next change; it is part of that turn.
    if (live.some(run => run.sessionId === after.sessionId && run.steering?.targetRunId !== after.id)
      || live.filter(run => run.scheduled && run.scheduled.resume !== 'update' && run.scheduled.resume !== 'limit').length >= MAX_QUEUED) return;
    // Instructions the turn could not go without (receipts, policy) go on with it; a first turn's notes do not.
    const run: Run = { id: randomUUID(), sessionId: after.sessionId, ...inheritedRunFields(after), prompt: wakeup.prompt, status: 'queued',
      createdAt: new Date().toISOString(), output: SCHEDULED_OUTPUT, scheduled: { at: new Date(wakeup.at).toISOString(), afterRunId: after.id, ...(backgroundRecoveryAttempt ? { backgroundRecoveryAttempt } : {}) } };
    if (backgroundRecoveryAttempt) {
      run.output = 'Tower will resume unfinished background work after an unexpected provider exit.';
      this.append(after, `\n[Tower] Scheduled background recovery ${backgroundRecoveryAttempt}/3.\n`);
    }
    this.runs.set(run.id, run); this.touch(run.id);
    this.prune();
    this.changed(run);
  }

  /** Queues what continues a run the usage limit is ending, or says why nothing does (see LimitContinuations.schedule). */
  private continueAtLimit(run: Run, limit: LimitStop | undefined): string | undefined {
    // Its conversation was never confirmed: there is nothing to continue in.
    if (this.stopping || this.ownerStopped.has(run.id) || this.registry.unconfirmed(run.sessionId)) return undefined;
    return this.limits.schedule(run, limit);
  }

  /** The owner does not wait for the limit to reset: this continuation starts now. */
  async resumeLimited(runId: string): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new RunError('Task not found.', 'not-found');
    if (run.status !== 'queued' || run.scheduled?.resume !== 'limit') throw new RunError('This task does not wait for a usage limit any more. Refresh the conversation.', 'conflict');
    this.limits.bringForward(item => item === run);
    await this.flush();
    return this.list(run.sessionId).find(item => item.id === runId)!;
  }

  /**
   * Another account answers for `provider` on this computer now, so what waited for the last one's limit starts. Not where
   * a process kept from before the switch would take it: that one still uses the last account, whose limit has not reset.
   */
  async resumeProviderLimits(provider: Provider): Promise<number> {
    const count = this.limits.bringForward(run => this.providerOf(run.sessionId) === provider && !this.keptRun(run.sessionId));
    if (count) await this.flush();
    return count;
  }

  /**
   * Someone continued the conversation outside Tower after this was scheduled. Tower's continuation after an update
   * follows its own wrap-up message, which counts as a request; Tower's own turns while a limit is waited for (a Slack
   * message, say) are requests there too.
   */
  private continuedOutside(run: Run): boolean {
    // One the Codex app already has is that request itself.
    if (!run.scheduled || run.handedToApp || run.scheduled.resume === 'update' || run.scheduled.resume === 'permission') return false;
    const requested = Date.parse(this.getSession(run.sessionId)?.lastRequestAt ?? '');
    if (!(requested > Date.parse(run.createdAt))) return false;
    return run.scheduled.resume !== 'limit' || ![...this.runs.values()].some(item => item.sessionId === run.sessionId && item.startedAt && Date.parse(item.createdAt) <= requested
      && (!item.finishedAt || requested <= Date.parse(item.finishedAt)));
  }

  /** The owner asked Tower to switch to its new version now (see UpdateDrain). */
  /**
   * A goal's turns can go on for hours; each turn end is where they give way. Whatever is waiting for this conversation
   * runs next and, being a Codex run on the same goal, carries it on.
   */
  private goalMayContinue(run: Run): boolean {
    return !this.stopping && !this.updating && !this.goalFollowingHeld && !automated(run)
      && ![...this.runs.values()].some(other => other.id !== run.id && other.sessionId === run.sessionId && other.status === 'queued' && due(other) && !other.steering && !other.permissionNotice);
  }

  /** While a new worker has waited too long for a quiet moment, goals end at their next turn so it can take over. */
  holdGoalFollowing(held: boolean): void { this.goalFollowingHeld = held; }

  beginUpdateDrain(deadline: number, delegated: (run: Run) => boolean): void { this.drain.begin(deadline, delegated); }

  /** While a forced update holds new turns back. */
  private get updating(): boolean { return this.drain.active; }

  /** Gives up a forced update that could not hand off: queued turns start again here and nothing is cancelled. */
  endUpdateDrain(): void { this.drain.end(); }

  /** Shown while a forced update waits for running turns to wrap up. */
  updateDrainStatus(): { startedAt: string; deadline: string; running: number } | undefined { return this.drain.status(); }

  /** Called about once a second while a forced update waits: wrap-up requests, Codex app submissions, the deadline. */
  driveUpdateDrain(now = Date.now()): void {
    this.drain.drive(now);
    // No turn holds a process kept for background work: at the deadline it stops like the turns, or the worker
    // could never hand over. The run it served keeps its outcome.
    const status = this.drain.status();
    if (!status || now < Date.parse(status.deadline)) return;
    for (const [id, owned] of [...this.owned]) { const run = this.runs.get(id); if (run && FINISHED.has(run.status)) this.stopOwned(id, owned); }
  }

  private supersede(run: Run, reason: string): void {
    run.status = 'cancelled'; run.finishedAt = new Date().toISOString(); run.output = `Scheduled continuation not started: ${reason}`;
    this.changed(run);
  }

  /** Work that is live, or will start within `withinMs`. A continuation due later waits in saved state for any worker. */
  hasWorkWithin(withinMs: number): boolean {
    const until = Date.now() + withinMs;
    return [...this.runs.values()].some(run => run.status === 'running' || (run.status === 'queued' && due(run, until)));
  }

  private stopOwned(id: string, owned: OwnedProcess): void {
    owned.claude?.close();
    const signal = (name: NodeJS.Signals): void => {
      if (this.owned.get(id) !== owned) return;
      try {
        if (owned.child.pid && process.platform !== 'win32') process.kill(-owned.child.pid, name);
        else if (owned.child.exitCode === null) owned.child.kill(name);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH' && owned.child.exitCode === null) owned.child.kill(name); }
    };
    signal('SIGTERM');
    if (!owned.killTimer) {
      owned.killTimer = setTimeout(() => { signal('SIGKILL'); }, 3000);
      owned.killTimer.unref();
    }
  }

  private fail(run: Run, error: unknown): void {
    if (run.status === 'cancelled') return;
    run.status = 'error'; run.error = errorMessage(error); run.finishedAt = new Date().toISOString(); this.changed(run);
  }

  private append(run: Run, value: string): void {
    run.output = (run.output + value).slice(-MAX_OUTPUT);
    this.touch(run.id);
    this.notifyOutput();
  }

  /** What a run shows changed: told at most every 200 ms. */
  private notifyOutput(): void {
    if (!this.notifyTimer) {
      this.notifyTimer = setTimeout(() => { this.notifyTimer = undefined; this.outputChanged(); }, 200);
      this.notifyTimer.unref();
    }
  }

  /**
   * Output is shown at once but saved on a slower cadence: a restored in-progress run is marked
   * interrupted anyway, and every state change saves the latest output with it.
   */
  private outputChanged(): void {
    this.emit('change');
    if (this.outputPersistTimer || this.stopping) return;
    this.outputPersistTimer = setTimeout(() => { this.outputPersistTimer = undefined; this.persist(); }, this.options.outputPersistMs ?? 2000);
    this.outputPersistTimer.unref();
  }

  private cancelOutputPersist(): void {
    if (this.outputPersistTimer) clearTimeout(this.outputPersistTimer);
    this.outputPersistTimer = undefined;
  }

  private changed(...changedRuns: Run[]): void {
    this.touch(...changedRuns.map(run => run.id));
    changedRuns.forEach(noteHanded);
    for (const run of this.runs.values()) {
      if (run.status !== 'running' || run.steering?.state !== 'delivered') continue;
      const target = this.runs.get(run.steering.targetRunId);
      if (target && FINISHED.has(target.status)) {
        run.status = target.status; run.finishedAt = target.finishedAt; run.error = target.error;
        this.settledRuns.add(run.id); this.touch(run.id);
      }
    }
    this.drain.track();
    this.permissions.sweep();
    const retained = this.retainedIds();
    this.prune(retained);
    this.persist(retained); this.emit('change');
  }

  private prune(retained = this.retainedIds()): void {
    // The runs that finished longest ago go first: a long turn that just finished is still read by its watchers.
    const finished = [...this.runs.values()].filter(run => FINISHED.has(run.status) && !retained.has(run.id) && !this.history.reservingAdmission(run.id) && !this.admissions.has(run.id) && !this.owned.has(run.id)).sort((a, b) => finishedTime(a) - finishedTime(b));
    for (const run of finished.slice(0, Math.max(0, finished.length - MAX_RUNS))) { this.runs.delete(run.id); this.touch(run.id); this.settledRuns.delete(run.id); }
    for (const id of this.ownerStopped) if (!this.runs.has(id) || FINISHED.has(this.runs.get(id)!.status)) this.ownerStopped.delete(id);
  }

  private persist(retained = this.retainedIds()): void {
    // This save includes any streamed output that was waiting for its slower cadence.
    this.cancelOutputPersist();
    // A wrap-up request is never carried: after a restart it would start as a turn of its own.
    if (this.updating || this.storageHeld) for (const run of this.runs.values()) if (run.status === 'queued' && !run.scheduled && !this.drain.isWrapUp(run.id)) if (!this.history.carried.has(run.id)) { this.history.carried.add(run.id); this.touch(run.id); }
    // Marker changes are explicit set operations, independent of run-state observation.
    for (const id of retained) if (!this.retainedMarkers.has(id)) this.touch(id);
    for (const id of this.retainedMarkers) if (!retained.has(id)) this.touch(id);
    this.retainedMarkers = new Set(retained);
    const retry = this.history.retryRows();
    this.touch(...retry.runIds);
    for (const id of retry.createdIds) this.registry.touch(id);
    const ids = [...this.touchedRuns]; this.touchedRuns.clear();
    const createdIds = this.registry.takeTouched();
    this.history.saveRows({
      runs: ids.flatMap(id => { const run = this.runs.get(id); return run ? [run] : []; }),
      deleted: ids.filter(id => !this.runs.has(id)),
      created: createdIds.flatMap(id => { const row = this.registry.records.get(id); return row ? [row] : []; }),
      deletedCreated: createdIds.filter(id => !this.registry.records.has(id)), retained,
    });
  }

  /** Waits for every accepted change to reach disk, without stopping or cancelling anything. */
  async flushState(): Promise<void> {
    // Before restore completes, the empty live maps do not represent the saved source.
    if (this.started) this.persist();
    await this.flush();
    this.history.checkInstructionsSaved();
  }

  /**
   * Holds new launches of `provider` while its CLI is updated, but only when none of its runs is starting or running;
   * undefined when one is. Synchronous, so nothing launches between the look and the hold. Releasing it starts what
   * waited.
   */
  holdProvider(provider: Provider): (() => void) | undefined {
    const inFlight = [...this.reservedSessions].some(id => this.providerOf(id) === provider)
      || [...this.runs.values()].some(run => run.status === 'running' && this.providerOf(run.sessionId) === provider);
    if (inFlight || this.heldProviders.has(provider)) return undefined;
    this.heldProviders.add(provider);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.heldProviders.delete(provider);
      void this.pump();
    };
  }

  private providerOf(sessionId: string): string { return (this.getSession(sessionId) ?? this.registry.created(sessionId))?.provider ?? sessionId.split(':')[0]; }

  /** True while any provider process, desktop turn or admission is still live, whatever the run status says. */
  busy(): boolean { return this.owned.size + this.bridged.size + this.stdio.size + this.admissions.size + this.reservedSessions.size + this.toolNotices.sending > 0 || this.pumping || Boolean(this.pendingAdmission()); }

  private flush(): Promise<void> { return this.history.flush(); }
}

/** Whether a run only waits for its background work, so the next message may go in by itself: not while its agents ask the owner. */
function onlyWaits(run: Run): boolean { return Boolean(run.backgroundWait) && !run.approvals?.length; }
function automated(run: Run): boolean { return automatedOrigin(run.origin); }
