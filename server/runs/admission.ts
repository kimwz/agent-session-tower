import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { MAX_ATTACHMENTS } from '../../shared/attachments.js';
import { MASTER_HEARTBEAT_MARK, masterMessageHeader, type HeartbeatAdmission } from '../../shared/master.js';
import { normalizeSessionTitle } from '../../shared/session-title.js';
import type { CreateSessionRequest, MessageAttachments, Provider, Run, RunInstructions, RunOrigin, Session } from '../../shared/types.js';
import { PROVIDERS } from '../providers/discovery.js';
import { requestedEffort, requestedModel } from '../providers/models.js';
import { AttachmentStore } from '../stores/attachments.js';
import type { TriggerAdmissionLink } from '../triggers/storage-commands.js';
import { creationReviewer } from './approval-policy.js';
import { heartbeatRunProtected } from './continuations.js';
import type { LimitContinuations } from './limit-resume.js';
import type { LiveTurns } from './live-turns.js';
import type { RetentionGate } from './retention-gate.js';
import { admissionUncertain, assertResumable, MAX_PROMPT, MAX_QUEUED, notAdmitted, RunError, shown } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { RunView } from './run-view.js';
import { UUID } from './saved-state.js';
import { masterRefOf } from './subscription.js';
import { checkedInstructions } from './turn-notes.js';

/** Internal admission data is never accepted from the public message endpoint. */
export interface RunAdmission {
  /** Only local session triggers; committed with the fresh run and the runs receipt. */
  triggerLink?: TriggerAdmissionLink;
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

export interface AdmissionOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  trustWorkspace?: (provider: Provider, cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
  executable(provider: Provider): Promise<string | undefined>;
}

/** What a new conversation and a message into an existing one do differently on the way to their run (see `admit`). */
interface Submission {
  sessionId: string;
  cwd: string;
  prompt: string;
  attachments: MessageAttachments;
  /** The last wait before the request is looked at again. */
  ready(): Promise<void>;
  /** Looks again at what only this kind of request needs, and records what else belongs with the run. */
  register(run: Run): void;
  /** Once the run is registered, before it is saved. */
  registered?(): Promise<void>;
  /** The run was certainly not saved. */
  undo(run: Run, error: unknown): Promise<void> | void;
}

/**
 * Turns requests into queued runs. A request is refused before anything of it exists, or it is durable: its files, its
 * conversation and its run are saved together before anything may start it.
 */
export class Admission {
  private readonly staged: AttachmentStore;
  /** Files of requests under way: not swept. */
  private readonly incoming = new Set<readonly string[]>();
  constructor(private readonly table: RunTable, private readonly live: LiveTurns, private readonly view: RunView, private readonly retention: RetentionGate, private readonly limits: LimitContinuations, private readonly options: AdmissionOptions) {
    this.staged = new AttachmentStore(join(options.stateDir, 'auto-prompt-staging'));
  }

  create(input: CreateSessionRequest, internal: RunAdmission): Promise<{ session: Session; run: Run }> {
    return this.keeping(input.attachmentIds, async () => {
      if (internal.triggerLink) throw notAdmitted(new RunError('Atomic trigger admission only continues local sessions.', 'forbidden'));
      if (internal.heartbeat) throw notAdmitted(new RunError('Heartbeat cannot create sessions.', 'forbidden'));
      this.validateCorrelation(internal.autoPromptId);
      if (input.attachmentIds?.length && !internal.autoPromptId) throw new RunError('새 세션의 첨부 파일은 Auto Prompt로 보내세요.');
      this.validate(input.prompt, Boolean(input.attachments?.length || input.attachmentIds?.length));
      if (!PROVIDERS.includes(input.provider)) throw new RunError('Claude 또는 Codex를 선택하세요.');
      const model = requestedModel(input.model), effort = requestedEffort(input.effort, input.provider);
      const approvalsReviewer = creationReviewer(input, internal.origin);
      if (typeof input.cwd !== 'string' || input.cwd.includes('\0') || input.cwd.length > 4096) throw new RunError('작업 폴더의 절대 경로를 입력하세요.');
      const cwd = input.cwd === '~' || input.cwd.startsWith('~/') ? join(homedir(), input.cwd.slice(1)) : input.cwd;
      if (!isAbsolute(cwd)) throw new RunError('작업 폴더의 절대 경로를 입력하세요.');
      const title = input.title === undefined ? '' : normalizeSessionTitle(input.title);
      await this.requireCli(input.provider, 'before creating a session');
      if (internal.createFolder === false) {
        // best-effort: a folder that cannot be looked at is one the run could not use.
        if (!(await stat(cwd).then(info => info.isDirectory(), () => false))) throw new RunError('The working folder does not exist. It was not created.', 'not-found');
      } else {
        // A folder that does not exist yet is created, like `mkdir -p` before starting the CLI there.
        try { await mkdir(cwd, { recursive: true }); if (!(await stat(cwd)).isDirectory()) throw new Error(); }
        catch { throw new RunError('작업 폴더를 만들 수 없습니다. 경로와 권한을 확인하세요.'); }
      }
      const uuid = randomUUID(), id = `${input.provider}:${input.provider === 'codex' ? 'monitor-' : ''}${uuid}`;
      const run = await this.admit({ sessionId: id, cwd, prompt: input.prompt, attachments: input,
        ready: async () => { await internal.refresh?.(); },
        register: run => {
          Object.assign(run, { output: 'Queued — preparing to create this conversation.', ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approvalsReviewer ? { codexApprovalsReviewer: approvalsReviewer } : {}) });
          // Provenance commits with the session identity, before any provider starts.
          this.table.registry.add({ ...input, cwd }, id, input.provider === 'claude' ? uuid : '', run, title, run.origin!, internal.untrustedInput === true);
        },
        // The run is already registered, so a concurrent request with the same ID is refused while this waits.
        // Only an admitted request answers the native trust prompt; a refused one leaves settings untouched.
        // best-effort: without the answer the CLI treats the folder as it always did.
        registered: async () => { if (internal.trustWorkspace !== false) await this.options.trustWorkspace?.(input.provider, cwd, { ...process.env, ...this.options.env }).catch(() => {}); },
        // No provider starts until both records commit. Keep failure visible; never leave an unacknowledged request
        // queued for a later polling cycle.
        undo: async (run, error) => { this.table.fail(run, error); await this.table.flush(); },
      }, internal);
      this.table.wake();
      return { session: this.view.session(id)!, run: shown(run) };
    });
  }

  enqueue(sessionId: string, prompt: string, request: MessageAttachments, internal: RunAdmission): Promise<Run> {
    return this.keeping(request.attachmentIds, async () => {
      this.validateCorrelation(internal.autoPromptId);
      sessionId = this.view.monitorId(sessionId);
      // Maintenance may start again while anything here yields.
      const available = async () => { while (this.retention.shut(sessionId)) await this.retention.enter(sessionId); };
      await available();
      this.validate(prompt, Boolean(request.attachments?.length || request.attachmentIds?.length));
      const session = this.view.session(sessionId);
      assertResumable(session);
      // External content only enters conversations Tower created and can keep marked.
      if (internal.untrustedInput && !this.table.registry.has(sessionId)) throw new RunError('External trigger content can only continue a conversation Tower created for it.', 'conflict');
      const model = requestedModel(request.model), effort = requestedEffort(request.effort, session.provider);
      await this.requireCli(session.provider, 'before sending instructions');
      let replaced: Run[] = [];
      const run = await this.admit({ sessionId, cwd: session.cwd, prompt, attachments: request, ready: available,
        register: run => {
          assertResumable(this.view.session(sessionId));
          if (internal.heartbeat) {
            this.validateHeartbeat(sessionId, prompt, internal.heartbeat);
            run.heartbeat = structuredClone(internal.heartbeat); run.heartbeatRootRunId = run.id;
          }
          Object.assign(run, { output: this.live.waitReason(session), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
          // Recorded before the run exists: once external content is queued, the session stays marked.
          if (internal.untrustedInput) this.table.registry.markUntrusted(sessionId);
          if (internal.triggerLink) this.table.history.linkTrigger(run.id, internal.triggerLink);
          // Only what waits by now gives way: a limit reached from here on ends work this message was sent beside.
          replaced = this.limits.replacedBy(run);
        },
        undo: run => { this.table.history.forgetTrigger(run.id); this.table.remove(run.id); this.table.changed(); },
      }, internal);
      // An accepted instruction replaces the continuation the agent planned; its next turn can schedule again.
      // Tower's own continuation after an update is not the agent's plan: it runs first, then this instruction. One that
      // waits for a usage limit gives way only to the owner's own words (`replaced`).
      for (const other of this.table.runs.values()) if (other.sessionId === sessionId && other.status === 'queued' && !other.handedToApp && other.scheduled
        && (other.scheduled.resume === 'limit' ? replaced.includes(other) : other.scheduled.resume !== 'update' || other.permissionRequestIds?.length)) this.table.supersede(other, 'A newer instruction was sent before the scheduled time.');
      this.table.wake();
      return shown(run);
    });
  }

  /**
   * Copies the request's files, looks at it again after that wait, and in the same step registers its run, which is
   * saved before anything may start it. A save whose outcome is not known keeps everything until its receipt is read.
   */
  private async admit(request: Submission, internal: RunAdmission): Promise<Run> {
    const { sessionId } = request, id = randomUUID(), marked = this.masterSender(internal, request.cwd, id, request.prompt);
    const { attachments, createdIds } = await this.prepareAttachments(sessionId, request.attachments, internal.autoPromptId);
    const run: Run = { id, sessionId, origin: internal.origin ?? { kind: 'unknown' }, ...(internal.delegation ? { delegation: { ...internal.delegation } } : {}), ...(internal.hostTodo ? { hostTodo: { ...internal.hostTodo } } : {}),
      ...marked.fields, prompt: marked.prompt, status: 'queued', createdAt: '', output: '', ...(internal.unattended ? { unattended: true } : {}), ...(attachments.length ? { attachments } : {}),
      ...(internal.autoPromptId ? { autoPromptId: internal.autoPromptId } : {}), ...(internal.request ? { request: internal.request } : {}) };
    try {
      if (internal.instructions) run.instructions = checkedInstructions(internal.instructions);
      await request.ready();
      run.createdAt = new Date().toISOString();
      this.validate(run.prompt, attachments.length > 0);
      this.validateCorrelation(internal.autoPromptId);
      internal.validate?.();
      request.register(run);
    } catch (error) { await this.table.attachments.rollback(createdIds); throw error; }
    this.table.admitting.add(id);
    this.table.add(run);
    const uncertain = (error: unknown): boolean => { const unknown = admissionUncertain(error); if (unknown) this.table.markUncertain(id, { createdIds, sessionId }); return unknown; };
    try { await request.registered?.(); await this.table.flush(); }
    catch (error) {
      if (uncertain(error)) throw error;
      try { await request.undo(run, error); } catch (failure) { uncertain(failure); throw failure; }
      await this.table.attachments.rollback(createdIds);
      throw error;
    } finally { if (!this.table.uncertain(id)) this.table.admitting.delete(id); }
    await this.table.retainAttachments(run);
    return run;
  }

  private async keeping<T>(ids: unknown, admit: () => Promise<T>): Promise<T> {
    const incoming = Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
    this.incoming.add(incoming);
    try { return await admit(); } finally { this.incoming.delete(incoming); }
  }

  private async prepareAttachments(sessionId: string, request: MessageAttachments, autoPromptId?: string) {
    if (!autoPromptId || !request.attachmentIds?.length) return this.table.attachments.prepare(sessionId, request);
    if (!Array.isArray(request.attachmentIds) || !Array.isArray(request.attachments ?? []) || request.attachmentIds.length + (request.attachments?.length ?? 0) > MAX_ATTACHMENTS) throw new RunError(`첨부 파일은 최대 ${MAX_ATTACHMENTS}개까지 보낼 수 있습니다.`);
    const imported = await this.table.attachments.import(sessionId, this.staged, autoPromptId, request.attachmentIds);
    try {
      const prepared = await this.table.attachments.prepare(sessionId, { attachments: request.attachments, attachmentIds: imported.attachments.map(item => item.id) });
      return { attachments: prepared.attachments, createdIds: [...imported.createdIds, ...prepared.createdIds] };
    } catch (error) { await this.table.attachments.rollback(imported.createdIds); throw error; }
  }

  /** Deletes files no request, run or continuation refers to (see AttachmentSweep). */
  sweepAttachments(): Promise<void> {
    const protectedIDs = new Set(this.table.all().filter(run => !this.table.admitting.has(run.id)).flatMap(run => run.attachments?.map(item => item.id) ?? []));
    return this.table.attachments.sweepPending(protectedIDs, new Set(), { isProtected: id =>
      this.table.all().some(run => run.attachments?.some(item => item.id === id))
      || [...this.incoming].some(ids => ids.includes(id)) });
  }

  private validate(prompt: string, hasAttachments: boolean): void {
    if (this.table.storageHeld) throw notAdmitted(new RunError('Storage is unavailable; no instructions were admitted.', 'unavailable'));
    if (!this.table.started || this.table.stopping) throw notAdmitted(new RunError('The task runner is not accepting instructions.', 'unavailable'));
    if (typeof prompt !== 'string' || (!prompt.trim() && !hasAttachments)) throw new RunError('Enter an instruction or attach a file first.');
    if (prompt.length > MAX_PROMPT) throw new RunError(`Instructions must be at most ${MAX_PROMPT.toLocaleString()} characters.`, 'too-large');
    if (this.table.all().filter(run => run.status === 'queued' && !run.scheduled).length >= MAX_QUEUED) throw notAdmitted(new RunError('The task queue is full. Wait for a task to finish.', 'rate-limited'));
  }

  private async requireCli(provider: Provider, when: string): Promise<void> {
    if (!(await this.options.executable(provider))) throw new RunError(`Install the ${provider} CLI and ensure it is in PATH ${when}.`, 'unavailable');
  }

  private validateCorrelation(id: string | undefined): void {
    if (id === undefined) return;
    if (!UUID.test(id)) throw new RunError('Invalid Auto Prompt request ID.');
    if (this.table.all().some(run => run.autoPromptId === id)) throw new RunError('This Auto Prompt already has an execution task.', 'conflict');
  }

  private validateHeartbeat(sessionId: string, prompt: string, guard: HeartbeatAdmission): void {
    const latestOf = (turns: Run[]) => [...turns].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    const session = this.view.session(sessionId), turns = this.view.list(sessionId), latest = latestOf(turns);
    const unfinished = (run: Run) => run.status === 'running' || run.status === 'queued';
    const protectedTarget = guard.sessionIds.some(id => {
      const targetTurns = this.view.list(this.view.monitorId(id));
      return !this.view.session(id) || heartbeatRunProtected(targetTurns, latestOf(targetTurns)) || targetTurns.some(run => unfinished(run) && run.approvals?.length);
    });
    if (protectedTarget || !session || !guard.sessionIds.includes(sessionId) || !prompt.startsWith(MASTER_HEARTBEAT_MARK) || !this.view.master(session) || this.live.isWorking(session) || this.live.occupies(sessionId)
      || turns.some(run => unfinished(run) || run.approvals?.length)
      || session.updatedAt !== guard.updatedAt || session.lastRequestAt !== guard.lastRequestAt || latest?.id !== guard.latestRunId
      || heartbeatRunProtected(turns, latest) || turns.some(run => run.prompt.includes(`(check ${guard.checkId})`))) {
      throw notAdmitted(new RunError('Heartbeat preconditions changed; nothing was submitted.', 'conflict'));
    }
  }

  /**
   * How a request the master host sent is marked. In an ordinary conversation the master's mark is for display. What
   * reaches a master's own conversation through the host is the owner's (spoken words it relays) or Tower's (reports),
   * unmarked; only another master's own tool call is marked there, with which master it was, and its words start with
   * a line saying so (and the request id `master_reply` answers it by), so that master's model knows too. Never the
   * owner's word (server/master/session.ts `ownerMessage`).
   */
  private masterSender(internal: RunAdmission, cwd: string, runId: string, prompt: string): { fields: Pick<Run, 'sender' | 'senderMaster'>; prompt: string } {
    if (internal.sender !== 'master') return { fields: {}, prompt };
    const target = masterRefOf(this.options.stateDir, cwd);
    if (!target) return { fields: { sender: 'master' }, prompt };
    if (!internal.senderMaster || internal.senderMaster === target) return { fields: {}, prompt };
    return { fields: { sender: 'master', senderMaster: internal.senderMaster }, prompt: `${masterMessageHeader(internal.senderMaster, runId)}\n\n${prompt}` };
  }
}
