import type { WorkerSqlSettings } from '../backup/payload.js';
import type { WorkerStorageStatus } from '../../shared/storage.js';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request } from 'node:http';
import { isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { summarizeSlackStatus, type SlackPublicStatus, type SlackStatusSummary, type SlackWorkflow } from '../../shared/slack.js';
import { found, tagged, type Tagged } from '../slack/reads.js';
import type { PublicAgentOverview, PublicConversationView, PublicVisitorState } from '../../shared/public-agents.js';
import type { SessionSearchPage, SessionSearchRequest } from '../../shared/session-search.js';
import type { AutoPromptJob, AutoPromptInput, NewSessionInput, MessageAttachments, Provider, Run, RunApprovalResponse, Session, SessionCompaction } from '../../shared/types.js';
import type { RunAdmission } from './manager.js';
import { retryClosed } from './denials.js';
import { FORCE_UPDATE_DEADLINE_MS, MAX_RPC_BYTES, MIN_WORKER_VERSION, OLD_WORKER_OPERATIONS, RUNNER_PROTOCOL, runnerPaths, type RunnerCapability, type RunnerReply, type RunnerSnapshot, type SecretBlockNotice, type SessionHistoryPage, type UpdateDrainStatus } from './runner-protocol.js';
import { readHandoff } from './handoff.js';
import { stillRuns } from '../instance/process-start.js';
import type { TriggerOverview } from '../../shared/triggers.js';
import { APP_VERSION } from '../../shared/app-identity.js';
import { newerVersion } from '../link/service.js';
import type { TriggerBackup } from '../triggers/backup.js';
import type { SkillBackup } from '../skills/backup.js';
import { TowerError, fromStatus, statusOf, type Disposition } from '../../shared/errors.js';
import type { ManagedSection } from '../../shared/managed.js';
import type { SecretShareNotice } from '../../shared/secrets.js';

interface Options { stateDir: string; workerEntry?: string; startupTimeoutMs?: number; pollMs?: number; version?: string;
  /** How long the worker may stay silent before this web, once that worker is proven gone, starts one itself. */
  successorTimeoutMs?: number;
  /** While an update of this computer is being tried, the worker is not handed over to this web's build; rejects when that cannot be told. */
  handoffHeld?: () => Promise<boolean>;
  /** Meanwhile a worker that has to be started is the previous version's, from this entry point. */
  heldWorkerEntry?: () => Promise<string | undefined>;
  spawn?: (command: { execPath: string; args: string[] }) => void }

const SEARCH_NEEDS_WORKER = '실행 워커가 아직 새 버전으로 바뀌지 않아 대화 본문을 검색할 수 없습니다. 진행 중인 작업이 끝나면 바뀝니다.';

/** A worker that ends sooner than this after this web started it is started again only after a growing pause. */
const WORKER_SETTLED_MS = 10 * 60_000;
const MAX_RESTART_DELAY_MS = 60_000;

/** What of an admission the worker is told; the rest (`validate`) is this process's own. */
const forwarded = ({ heartbeat, autoPromptId, origin, requestId, sender, senderMaster, callerCapability }: RunAdmission) => ({ heartbeat, autoPromptId, origin, requestId, sender, senderMaster, callerCapability });

/** A disposable UI connection. Only the independent worker owns provider lifetimes. */
export class DurableRunManager extends EventEmitter {
  private paths?: Awaited<ReturnType<typeof runnerPaths>>;
  private snapshot?: RunnerSnapshot;
  private closedIds = new Set<string>();
  private archiveRequestedIds = new Set<string>();
  private unreachableSince?: number;
  /** The attached worker, once proven gone: whichever worker answers next takes its place. Its last state stays shown until then. */
  private gone?: string;
  /** Set once the silent worker is proven gone (handed off, or its process ended); retried with backoff until a worker answers. */
  private recovery?: { nextAt: number; delay: number };
  /** The last worker started that way, and the pause before the next one if it ends soon as well. */
  private restarted?: { at: number; delay: number };
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private closed = false;
  /** A handoff this build asks for once the update that started it is kept. */
  private handoffDue = false;
  constructor(private readonly options: Options) { super(); }

  async start(): Promise<void> {
    this.paths = await runnerPaths(this.options.stateDir);
    try { await this.call('snapshot'); }
    catch (error) {
      // A responding but incompatible worker must never be replaced underneath tasks.
      if ((error as { incompatible?: boolean }).incompatible) throw error;
      await this.spawnWorker();
    }
    this.timer = setInterval(() => {
      if (this.polling || this.closed) return;
      this.polling = true;
      void this.poll().finally(() => { this.polling = false; });
    }, this.options.pollMs ?? 1000);
    this.timer.unref();
    if ((await this.holdState()).held) this.handoffDue = true;
    else await this.requestHandoff().catch(() => {});
  }

  /** The command for this build's worker; an outdated worker starts it itself when it hands off. */
  private workerCommand() {
    const entry = this.options.workerEntry ?? fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url));
    const args = isSea() ? ['--runner-worker', this.paths!.stateDir] : [...process.execArgv.filter(arg => !/^--inspect(?:-brk|-port|-publish-uid)?(?:=|$)/.test(arg)), entry, '--runner-worker', this.paths!.stateDir];
    return { execPath: process.execPath, args };
  }

  private async spawnWorker(): Promise<void> {
    let held: string | undefined;
    try { held = await this.options.heldWorkerEntry?.(); }
    catch (error) { console.error('Previous worker could not be verified; current worker must start behind its storage gate:', error); }
    if (this.closed) throw new TowerError('unavailable', 'This web is closing.');
    const command = held ? { execPath: process.execPath, args: [held, '--runner-worker', this.paths!.stateDir] } : this.workerCommand();
    let spawnError: Error | undefined;
    if (this.options.spawn) this.options.spawn(command);
    else {
      const child = spawn(command.execPath, command.args, { detached: true, stdio: 'ignore', env: process.env });
      child.on('error', error => { spawnError = error; });
      child.unref();
    }
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 60_000);
    for (;;) {
      if (spawnError) throw spawnError;
      try { await this.call('snapshot'); break; }
      catch (retryError) {
        if (this.closed || (retryError as { incompatible?: boolean }).incompatible || Date.now() >= deadline) throw retryError;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  /**
   * Asks an outdated worker to start this build's worker at its next quiet moment. Running turns and
   * approvals are never interrupted; the worker waits for them to finish on its own.
   */
  async requestHandoff(force = false, options: { patient?: boolean } = {}): Promise<boolean> {
    const own = this.options.version ?? APP_VERSION;
    // A worker newer than this build (left by an update that was then undone) is never handed back to it.
    // One that says no version predates handing over.
    const worker = this.snapshot?.version;
    if (!worker || (!force && (worker === own || newerVersion(worker, own)))) return false;
    await this.call('requestHandoff', [this.workerCommand(), ...(options.patient ? [{ patient: true }] : [])]);
    return true;
  }

  /**
   * Asks the worker to hand over to a new worker of this build at its next quiet moment, whatever version it runs, so
   * the new worker reads again what it keeps in memory (a restore). Running turns and approvals are never
   * interrupted. False when the worker cannot hand over.
   */
  async restartWorker(): Promise<boolean> {
    await this.refuseWhileHeld('Tower is still verifying an update. Try again in a few minutes.');
    // A worker newer than this build (left by an update that was undone) is never handed back to it.
    if (this.snapshot?.version && newerVersion(this.snapshot.version, this.options.version ?? APP_VERSION)) return false;
    // Only a worker of this same build waits patiently; an older one is replaced by the ordinary update handoff anyway.
    return this.requestHandoff(true, { patient: this.snapshot?.version === (this.options.version ?? APP_VERSION) });
  }

  /**
   * The owner's "update now": the worker starts no new turn, asks running turns to wrap up, stops those still running
   * at the deadline, then hands off; the conversations it stopped go on in the new worker.
   */
  async forceUpdate(deadlineMs = FORCE_UPDATE_DEADLINE_MS): Promise<{ deadline: string }> {
    const own = this.options.version ?? APP_VERSION;
    const { version: worker, instance } = this.snapshot ?? {};
    if (!this.snapshot || !worker || worker === own || newerVersion(worker, own)) throw new TowerError('conflict', 'The execution worker already runs this version.');
    // While a service update is still being verified, the web may yet go back to the version the worker runs.
    await this.refuseWhileHeld('Tower is still verifying this update. Try again in a few minutes.');
    // Meant for that worker only: one that took its place meanwhile refuses it, and its turns go on.
    return await this.call('forceHandoff', [this.workerCommand(), { deadlineMs }], instance) as { deadline: string };
  }

  /** While a forced update waits for running turns to wrap up. */
  updateDrain(): UpdateDrainStatus | undefined { return this.snapshot?.updateDrain; }

  private async poll(): Promise<void> {
    try { await this.call('snapshot'); this.unreachableSince = undefined; this.recovery = undefined; await this.releaseHandoff(); return; }
    catch (error) {
      if ((error as { incompatible?: boolean }).incompatible) {
        // Another web replaced the worker after it ended: attach to that one, as a restarted web would.
        if (await this.workerEnded()) this.letGo();
        return;
      }
      if (statusOf(error) !== 503) return;
    }
    if (!this.recovery) {
      // A worker that handed off started its successor, and one that lives may still answer. Only when that successor
      // stays silent, or the worker's own process has ended (a crash, an idle close), is a worker started here.
      this.unreachableSince ??= Date.now();
      if (Date.now() - this.unreachableSince < (this.options.successorTimeoutMs ?? 20_000) || !this.snapshot
        || !(await this.handoffFrom(this.snapshot.instance)) && !(await this.workerEnded())) return;
      const again = this.restarted && Date.now() - this.restarted.at < WORKER_SETTLED_MS ? this.restarted.delay : undefined;
      this.recovery = { nextAt: again ? Date.now() + again : 0, delay: again ?? 1000 };
      this.letGo();
    }
    const recovery = this.recovery;
    if (this.closed || Date.now() < recovery.nextAt) return;
    const longer = Math.min(recovery.delay * 2, MAX_RESTART_DELAY_MS);
    try { await this.spawnWorker(); this.recovery = undefined; this.unreachableSince = undefined; this.restarted = { at: Date.now(), delay: longer }; }
    catch { recovery.nextAt = Date.now() + recovery.delay; recovery.delay = longer; }
  }

  /** Whether the attached worker's process is proven to have ended. A worker that never said which process it is proves nothing. */
  private async workerEnded(): Promise<boolean> {
    const worker = this.snapshot?.process;
    return worker !== undefined && !(await stillRuns(worker));
  }

  /** From here it is like a web restart: attach to whichever worker holds the lock, and ask an outdated one to hand off. */
  private letGo(): void {
    this.gone = this.snapshot?.instance;
    this.handoffDue = true;
  }

  private async releaseHandoff(): Promise<void> {
    if (!this.handoffDue || (await this.holdState()).held) return;
    this.handoffDue = false;
    await this.requestHandoff().catch(() => { this.handoffDue = true; });
  }

  /** Whether an update keeps the worker where it is. A hold that cannot be checked keeps it until it can. */
  private async holdState(): Promise<{ held: boolean; error?: string }> {
    try { return { held: Boolean(await this.options.handoffHeld?.()) }; }
    catch (error) { return { held: true, error: error instanceof Error ? error.message : String(error) }; }
  }

  private async refuseWhileHeld(message: string): Promise<void> {
    const { held, error } = await this.holdState();
    if (!held) return;
    throw new TowerError('conflict', error === undefined ? message
      : `Tower could not check whether an update is being verified (${error}). The worker is not handed over until it can be checked; try again later.`);
  }

  private async handoffFrom(instance: string) {
    const record = await readHandoff(this.paths!.runtime);
    return record?.previous === instance ? record : undefined;
  }

  async close(): Promise<void> { this.closed = true; if (this.timer) clearInterval(this.timer); }
  storageStatus(): WorkerStorageStatus | undefined { return this.snapshot?.storage && structuredClone(this.snapshot.storage); }
  async storageRetry(): Promise<WorkerStorageStatus> { return this.call('storageRetry') as Promise<WorkerStorageStatus>; }
  async storageRecovery(action: string, input: Record<string, unknown>): Promise<unknown> { return this.call('storageRecovery', [action, input]); }
  list(): Run[] { return structuredClone(this.snapshot?.runs ?? []); }
  /**
   * Whether the worker answered, could read its storage and restored its runs and jobs. Until then its lists are empty,
   * which says nothing about the work.
   */
  sessionsKnown(): boolean { return this.snapshot !== undefined && !this.snapshot.restoring && this.snapshot.storage?.sessionsAvailable !== false; }
  /** The attached worker keeps its own code until it is idle, so it can lag behind the web version. */
  runnerVersion(): string | undefined { return this.snapshot ? this.snapshot.version ?? 'legacy' : undefined; }
  settledRunIds(): ReadonlySet<string> { return new Set(this.snapshot?.settled ?? []); }
  /**
   * Whether the attached worker is one the web works with in full. An older one is served little (see `call`), and pages
   * and controlling computers are not offered the rest meanwhile. One that says no version is older than any that does,
   * and before the first answer it is unknown.
   */
  fullService(): boolean { return this.snapshot?.version !== undefined && !newerVersion(MIN_WORKER_VERSION, this.snapshot.version); }
  /** Answers for the attached worker; after a proven handoff that is its successor. */
  supports(capability: RunnerCapability): boolean { return this.snapshot?.capabilities?.includes(capability) ?? false; }
  sessionList(): Session[] { return structuredClone(this.snapshot?.sessions ?? []); }
  getSession(id: string): Session | undefined {
    return structuredClone(this.snapshot?.sessions.find(session => session.id === id || this.snapshot?.nativeIds[session.id] === id));
  }
  nativeSessionId(id: string): string { return this.snapshot?.nativeIds[id] ?? id; }
  /** What the worker says of a session's place in pages: closed by the owner, or waiting to leave for cold storage. */
  applyClosed(session: Session): Session {
    const { closed: _, archiveRequested: __, ...native } = session;
    return { ...native, ...(this.closedIds.has(session.id) ? { closed: true } : {}), ...(this.archiveRequestedIds.has(session.id) ? { archiveRequested: true as const } : {}) };
  }
  async setClosed(id: string, closed: boolean): Promise<Session | undefined> {
    return this.call('setClosed', [id, closed]) as Promise<Session | undefined>;
  }
  async retention(action: string, value?: string | readonly string[], extra?: string): Promise<unknown> {
    return this.call('retention', [action, value, extra]);
  }
  /** Coordinator conversations the worker reports; undefined while no worker says. */
  coordinators(): ReadonlySet<string> | undefined { return this.snapshot?.coordinators && new Set(this.snapshot.coordinators); }
  async create(input: NewSessionInput, internal: RunAdmission = {}): Promise<{ session: Session; run: Run }> {
    internal.validate?.();
    return this.call('create', [input, forwarded(internal)]) as Promise<{ session: Session; run: Run }>;
  }
  async enqueue(id: string, prompt: string, attachments: MessageAttachments = {}, internal: RunAdmission = {}): Promise<Run> {
    internal.validate?.();
    return this.call('enqueue', [id, prompt, attachments, forwarded(internal)]) as Promise<Run>;
  }
  async steer(id: string, options: { targetRunId?: string } = {}): Promise<Run> { return this.call('steer', [id, options]) as Promise<Run>; }
  async cancel(id: string): Promise<void> { await this.call('cancel', [id]); }
  /** Starts a continuation that waits for a usage limit now. A worker from before them holds none. */
  async resumeLimited(id: string): Promise<Run> {
    if (!this.supports('limitResume')) throw new TowerError('unavailable', '이 실행기는 한도 대기 작업을 지원하지 않습니다.');
    return this.call('resumeLimited', [{ runId: id }]) as Promise<Run>;
  }
  /** The same for every one of `provider`'s on this computer, once another account answers for it. */
  async resumeProviderLimits(provider: Provider): Promise<number> { return this.supports('limitResume') ? await this.call('resumeLimited', [{ provider }]) as number : 0; }
  /** The owner's compaction of a conversation into a new session (server/sessions/compaction/service.ts). */
  async compaction(action: 'start' | 'get' | 'cancel', id: string, input: { title?: string } = {}, internal: RunAdmission = {}): Promise<SessionCompaction | null> {
    if (action === 'get') return await this.call('compactionGet', [id]) as SessionCompaction | null;
    if (action === 'cancel') return await this.call('compactionCancel', [id]) as SessionCompaction;
    internal.validate?.();
    // The owner's button: no calling turn's credential is passed on.
    return await this.call('compactionStart', [id, input, { origin: internal.origin, requestId: internal.requestId }]) as SessionCompaction;
  }
  async respondToApproval(id: string, approvalId: string, decision: RunApprovalResponse): Promise<Run> {
    return this.call('respondToApproval', [id, approvalId, decision]) as Promise<Run>;
  }
  /** An older worker lists no refusals, so there is nothing of its own to retry. */
  async approveDenied(id: string, denialId: string): Promise<Run> {
    if (!this.supports('deniedRetry')) throw retryClosed();
    return this.call('approveDenied', [id, denialId]) as Promise<Run>;
  }
  autoPromptList(): AutoPromptJob[] { return structuredClone(this.snapshot?.autoPrompts ?? []); }
  triggerOverview(): TriggerOverview | undefined { return this.snapshot?.triggers && structuredClone(this.snapshot.triggers); }
  /** Secret uses the worker refused lately, for owner notifications only; none from a worker that predates them. */
  secretBlocks(): SecretBlockNotice[] {
    const blocks: unknown = this.snapshot?.secretBlocks;
    if (!Array.isArray(blocks)) return [];
    return blocks.filter((block): block is SecretBlockNotice => !!block && typeof block === 'object' && typeof block.key === 'string' && typeof block.sessionId === 'string'
      && Number.isSafeInteger(block.at) && typeof block.reason === 'string' && Array.isArray(block.secrets) && block.secrets.every((name: unknown) => typeof name === 'string')).map(block => structuredClone(block));
  }
  /** Secret requests of computers that follow this Tower, for the owner's share notifications; none from older workers. */
  secretShares(): SecretShareNotice[] {
    const notices: unknown = this.snapshot?.secretShares;
    if (!Array.isArray(notices)) return [];
    return notices.filter((notice): notice is SecretShareNotice => !!notice && typeof notice === 'object' && typeof notice.key === 'string' && Number.isSafeInteger(notice.at)
      && (notice.kind === 'not-shared' || notice.kind === 'host-locked') && typeof notice.nodeId === 'string'
      && ['hostId', 'secretId', 'secretName'].every(key => notice[key] === undefined || typeof notice[key] === 'string')).map(notice => structuredClone(notice));
  }
  /** Tower operations run in the worker. A controlling computer's request keeps whose it is there and runs once. */
  async api(operation: string, input: unknown, internal: RunAdmission = {}): Promise<unknown> {
    const { origin, requestId, callerCapability, sender, senderMaster } = internal;
    return this.call('api', [operation, input, origin?.controllerId ? { origin, requestId, callerCapability } : { sender, senderMaster, callerCapability }]);
  }
  async slackOverview(): Promise<SlackPublicStatus> { return this.call('slackOverview', []) as Promise<SlackPublicStatus>; }
  /** What a page follows: the list, and the one conversation it has open. A worker without `slackSummary` only gives everything whole. */
  async slackSummary(held?: string): Promise<Tagged<SlackStatusSummary>> {
    if (this.supports('slackSummary')) return this.call('slackOverview', [{ summary: true, ...(held ? { etag: held } : {}) }]) as Promise<Tagged<SlackStatusSummary>>;
    return tagged(summarizeSlackStatus(await this.slackOverview()), held);
  }
  async slackWorkflow(id: string, held?: string): Promise<Tagged<SlackWorkflow>> {
    if (this.supports('slackSummary')) return this.call('slackWorkflow', held ? [id, held] : [id]) as Promise<Tagged<SlackWorkflow>>;
    return tagged(found((await this.slackOverview()).events.find(event => event.id === id)), held);
  }
  async secretCall(operation: string, args: unknown[] = []): Promise<unknown> { return this.call('secretCall', [operation, ...args]); }
  async slackMutate(action: string, body: Record<string, unknown>): Promise<SlackPublicStatus> { return this.call('slackMutate', [action, body]) as Promise<SlackPublicStatus>; }
  /** The same change without the overview it otherwise answers with. A worker without `slackSummary` ignores the option; its answer goes no further. */
  async slackChange(action: string, body: Record<string, unknown>): Promise<void> { await this.call('slackMutate', [action, body, { answer: false }]); }
  async publicAgentsOverview(): Promise<Omit<PublicAgentOverview, 'listener'>> { return this.call('publicAgentsOverview', []) as Promise<Omit<PublicAgentOverview, 'listener'>>; }
  async publicAgentsConversation(agentId: string, conversationId: string): Promise<PublicConversationView> { return this.call('publicAgentsConversation', [agentId, conversationId]) as Promise<PublicConversationView>; }
  async publicAgentsMutate(action: string, body: Record<string, unknown>): Promise<Omit<PublicAgentOverview, 'listener'>> { return this.call('publicAgentsMutate', [action, body]) as Promise<Omit<PublicAgentOverview, 'listener'>>; }
  async publicVisit(action: string, slug: string, input: { token?: string; ip: string; password?: unknown; text?: unknown }): Promise<{ state: PublicVisitorState; token?: string }> {
    return this.call('publicVisit', [action, slug, input]) as Promise<{ state: PublicVisitorState; token?: string }>;
  }
  async skills(operation: 'skillsOverview' | 'skillsDetail' | 'skillsSummary' | 'skillsMutate' | 'skillsExport' | 'skillsImportPlan', args: unknown[]): Promise<unknown> { return this.call(operation, args); }
  /** A full backup's share of the worker: every skill kept in Tower with the owner's guidance, the triggers, and the settings in its database. */
  async skillsBackup(): Promise<SkillBackup> { return this.call('skillsBackup', []) as Promise<SkillBackup>; }
  async triggersBackup(): Promise<TriggerBackup> { return this.call('triggersBackup', []) as Promise<TriggerBackup>; }
  async settingsBackup(): Promise<WorkerSqlSettings> { return this.call('settingsBackup', []) as Promise<WorkerSqlSettings>; }
  /** A settings section kept in step with the followed Tower: exported here on a controller, applied on a follower. */
  async managedCall(section: ManagedSection, action: 'export' | 'apply', value?: unknown, context?: { hostId: string }): Promise<unknown> {
    return this.call('managed', action === 'export' ? [section, action] : [section, action, value, context]);
  }
  getAutoPrompt(id: string): AutoPromptJob | undefined { return this.autoPromptList().find(job => job.id === id.toLowerCase()); }
  async submitAutoPrompt(input: AutoPromptInput, internal: RunAdmission = {}): Promise<AutoPromptJob> { return this.call('submitAutoPrompt', [input, forwarded(internal)]) as Promise<AutoPromptJob>; }
  async cancelAutoPrompt(id: string): Promise<AutoPromptJob> { return this.call('cancelAutoPrompt', [id]) as Promise<AutoPromptJob>; }
  async sessionHistory(nativeId: string, before?: number, limit?: number, after?: number): Promise<SessionHistoryPage | undefined> {
    // An older worker would answer with the newest page instead of the one after this place.
    if (after !== undefined && !this.supports('sessionSearch')) throw new TowerError('unavailable', SEARCH_NEEDS_WORKER, { disposition: 'not-admitted' });
    return await this.call('sessionHistory', [nativeId, before, limit, ...(after === undefined ? [] : [after])]) as SessionHistoryPage | undefined;
  }
  /** The owner's search of what conversations say (server/sessions/page-search.ts). */
  async sessionSearch(input: SessionSearchRequest): Promise<SessionSearchPage> {
    if (!this.supports('sessionSearch')) throw new TowerError('unavailable', SEARCH_NEEDS_WORKER, { disposition: 'not-admitted' });
    return await this.call('sessionSearch', [input]) as SessionSearchPage;
  }

  private async credential(): Promise<string> {
    if (this.closed || !this.paths) throw new TowerError('unavailable', 'Runner connection is closed.');
    let file;
    try { file = await open(this.paths.token, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new TowerError('unavailable', 'The execution worker is not running.', { disposition: 'not-admitted', cause: error });
      throw error;
    }
    let token: string;
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()) || info.size !== 64) throw new Error('Invalid runner credentials.');
      token = await file.readFile('utf8');
    } finally { await file.close(); }
    return token;
  }

  /** `instance` names the one worker a request is meant for; otherwise it is the attached one. */
  private async call(method: string, args: unknown[] = [], instance?: string): Promise<unknown> {
    if (!this.fullService() && !OLD_WORKER_OPERATIONS.has(method)) {
      throw Object.assign(new TowerError('unavailable', '실행 워커를 새 버전으로 바꾸는 중입니다. 진행 중인 작업이 끝나면 바뀝니다. 요청은 보내지 않았으니 그 뒤에 다시 시도하세요.', { disposition: 'not-admitted' }), { code: 'worker-update-pending' });
    }
    const token = await this.credential();
    const body = JSON.stringify({ protocol: RUNNER_PROTOCOL, method, args, instance: instance ?? this.snapshot?.instance, revision: this.snapshot?.revision });
    const reply = await new Promise<RunnerReply>((resolve, reject) => {
      const req = request({ socketPath: this.paths!.socket, method: 'POST', path: '/rpc', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        const chunks: Buffer[] = []; let size = 0;
        // The worker received the request, so a reply lost from here on leaves its outcome unknown.
        const lost = (error: Error) => reject(Object.assign(error, { statusCode: 503, disposition: 'uncertain' }));
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_RPC_BYTES) res.destroy(new Error('Runner reply is too large.')); else chunks.push(chunk); });
        res.on('error', lost);
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as RunnerReply); } catch { lost(new Error('Invalid runner response.')); } });
      });
      let sent = false;
      req.setTimeout(60_000, () => req.destroy(Object.assign(new Error('Runner response timed out. The request was not retried; check its state before resending.'), { disposition: 'uncertain' })));
      req.on('finish', () => { sent = true; });
      // Before the request left, nothing ran. After it, the worker may have acted.
      req.on('error', error => reject(Object.assign(error, { statusCode: 503, disposition: (error as { disposition?: string }).disposition ?? (sent ? 'uncertain' : 'not-admitted') })));
      req.end(body);
    });
    const incompatible = () => Object.assign(new TowerError('unavailable', 'Runner identity changed or is incompatible. Restart Tower to reconnect; requests were not retried.'), { incompatible: true });
    if (reply.protocol !== RUNNER_PROTOCOL || reply.stateDir !== this.paths!.stateDir) throw incompatible();
    let adopted = false;
    if (this.snapshot && reply.instance !== this.snapshot.instance) {
      // Only the successor that the attached worker recorded and started may replace it, or any once that worker is gone.
      const gone = this.gone === this.snapshot.instance, record = gone ? undefined : await this.handoffFrom(this.snapshot.instance);
      if (!reply.snapshot || reply.snapshot.instance !== reply.instance || !gone && (!record || reply.snapshot.handoff !== record.successor)) throw incompatible();
      this.snapshot = undefined;
      this.closedIds.clear(); this.archiveRequestedIds.clear();
      adopted = true;
    }
    if (reply.snapshot && (!this.snapshot || reply.snapshot.revision >= this.snapshot.revision)) {
      this.snapshot = reply.snapshot;
      this.closedIds = new Set(reply.snapshot.closedIds ?? []);
      this.archiveRequestedIds = new Set(reply.snapshot.archiveRequestedIds ?? []);
      this.emit('change');
    }
    // The successor refused a request addressed to its predecessor; it never ran.
    if (adopted && reply.error?.statusCode === 409) {
      throw new TowerError('unavailable', 'Tower just updated its execution worker. The request was not submitted; send it again.', { disposition: 'not-admitted' });
    }
    if (reply.error) {
      const error = fromStatus(reply.error.statusCode, reply.error.message, reply.error.disposition ? { disposition: reply.error.disposition as Disposition } : {});
      if (typeof reply.error.code === 'string') Object.assign(error, { code: reply.error.code });
      if (reply.error.commitDisposition) Object.assign(error, { commitDisposition: reply.error.commitDisposition });
      if (reply.error.admission) Object.assign(error, { admission: reply.error.admission });
      throw error;
    }
    return reply.result;
  }
}
