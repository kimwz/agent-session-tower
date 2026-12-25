import type { ManagedSection } from '../../shared/managed.js';
import type { HeartbeatAdmission } from '../../shared/master.js';
import { APP_VERSION } from '../../shared/app-identity.js';
import { OPERATIONS, type OperationName } from '../../shared/api/operations.js';
import { TowerError } from '../../shared/errors.js';
import type { AutoPromptInput, MessageAttachments, NewSessionInput, RunApprovalResponse, RunDelegation } from '../../shared/types.js';
import { callerDelegation, type CapabilityRegistry } from '../api/mcp.js';
import type { processIdentity } from '../instance/process-start.js';
import type { HostRequest } from '../ipc/host.js';
import { newWorkerSession } from '../models/worker.js';
import type { RemoteResult } from '../remote/request-ledger.js';
import type { RemoteSecretRequest, RemoteSecretResponse } from '../secrets/remote.js';
import type { SecretRuntime } from '../secrets/runtime.js';
import type { SessionService } from '../sessions/service.js';
import { HostTodoRequests } from '../todo/host-tools.js';
import { heartbeatRunProtected } from './continuations.js';
import type { RunAdmission } from './admission.js';
import { parseRunOrigin, parseRunSenderMaster } from './origin.js';
import { OwnRequests } from './own-requests.js';
import { shown } from './run-records.js';
import { runnerContext, type RunnerContext } from './runner-context.js';
import { RUNNER_CAPABILITIES, type RunnerSnapshot, type SessionHistoryPage } from './runner-protocol.js';
import { isSavedHostTodo } from './saved-state.js';
import type { WorkerHandover } from './worker-handover.js';
import type { RunnerHostOptions } from './worker-host.js';

const SNAPSHOT_FREE_OPERATIONS = new Set(['sessionHistory', 'sessionSearch', 'publicVisit', 'publicAgentsOverview', 'publicAgentsConversation', 'slackOverview', 'slackWorkflow', 'skillsOverview', 'skillsDetail', 'skillsSummary', 'skillsExport', 'skillsImportPlan', 'skillsBackup', 'triggersBackup', 'settingsBackup', 'secretCall', 'hostTodoCall', 'compactionGet', 'taskOutput']);
/** Whether a request is a Tower operation that only reads. */
const typedRead = (method: string, args: readonly unknown[]): boolean =>
  method === 'api' && typeof args[0] === 'string' && Object.hasOwn(OPERATIONS, args[0]) && !OPERATIONS[args[0] as OperationName].write;
/**
 * Whether a reply goes without a snapshot, which holds every session: the caller gets its answer, and what else changed
 * reaches the web with its next poll. The check of a joined computer's conversation (server/remote/router.ts) reads the
 * permission requests and then the runs, which must be as they are now.
 */
const withoutSnapshot = (method: string, args: readonly unknown[]): boolean =>
  SNAPSHOT_FREE_OPERATIONS.has(method) || typedRead(method, args) && args[0] !== 'permissions.overview';

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Only these read state; every other request is refused while the worker hands off, never half-accepted. */
const STORAGE_READS = new Set(['snapshot', 'requestHandoff', 'sessionHistory', 'sessionSearch', 'cancel', 'respondToApproval', 'compactionGet', 'stopTask', 'taskOutput']);
const READS_DURING_HANDOFF = new Set(['snapshot', 'sessionHistory', 'slackOverview', 'slackWorkflow', 'skillsOverview', 'skillsDetail', 'skillsSummary', 'compactionGet']);

/** Of a run whose worker is still starting: it may be one that is not read yet. */
const OF_A_RUN = new Set(['respondToApproval', 'cancel', 'stopTask', 'taskOutput']);

const unknownOperation = () => new TowerError('invalid', 'Unknown runner operation.');

/** Operations that write are refused while storage is held, whoever asks; asked again right before the write. */
export function refuseHeldWrite({ storage }: Pick<RunnerHostOptions, 'storage'>, operation: OperationName): void {
  const status = storage?.();
  if (OPERATIONS[operation].write && status && !status.admissionOpen) throw new TowerError('unavailable', status.reason, { disposition: 'not-admitted' });
}

/** What answering a request needs of the host. */
interface RpcHost {
  instance: string;
  process: Awaited<ReturnType<typeof processIdentity>>;
  handover: WorkerHandover;
  capabilities(): CapabilityRegistry;
  /** Titles, closed sessions and folders as the web saved them, once Auto Prompt needs them. */
  context?: RunnerContext;
}

/** The operations of the web: who may ask, what is refused now, and what each answers. */
export function workerRpc(options: RunnerHostOptions, host: RpcHost) {
  let revision = 1;
  let { context } = host;
  const { handover } = host;
  const changed = () => { revision++; };
  const snapshot = (): RunnerSnapshot => {
    const sessions = options.runs.sessionList(options.sessions.list());
    const secretBlocks = options.secretBlocks?.() ?? [];
    const secretShares = options.secretShares?.() ?? [];
    return { instance: host.instance, process: host.process, revision: ++revision, runs: options.runs.list(), sessions,
      nativeIds: Object.fromEntries(sessions.map(session => [session.id, options.runs.nativeSessionId(session.id)]).filter(([id, native]) => id !== native)),
      settled: [...options.runs.settledRunIds()], autoPrompts: options.autoPrompts?.list() ?? [], version: APP_VERSION,
      capabilities: RUNNER_CAPABILITIES.filter(capability => capability !== 'workerClosed' || !!options.closedSessions).filter(capability => capability !== 'retention' || !!options.retention)
        .filter(capability => capability !== 'sessionSearch' || !!options.pageSearch),
      ...(options.storage ? { storage: options.storage() } : {}),
      ...(options.restoring ? { restoring: true as const } : {}),
      ...(options.closedSessions ? { closedIds: [...options.closedSessions.closedIds()] } : {}),
      ...(options.retention ? { archiveRequestedIds: options.retention.service.requestedIds(), restoreProblems: options.retention.service.restoreProblems() } : {}),
      ...(options.handoffNonce ? { handoff: options.handoffNonce } : {}),
      ...(options.triggers ? { triggers: options.triggers.overview() } : {}),
      coordinators: [...new Set([...(options.slack?.coordinatorSessionIds() ?? []), ...(options.github?.coordinatorSessionIds() ?? [])])],
      endingTurns: handover.endingTurns(), heldUp: handover.heldUp(),
      ...(handover.wrappingUp ? { updateDrain: options.runs.updateDrainStatus() } : {}),
      ...(secretBlocks.length ? { secretBlocks } : {}),
      ...(secretShares.length ? { secretShares } : {}) };
  };
  const coordinator = (sessionId: string) => Boolean(options.slack?.coordinatorSessionIds().includes(sessionId) || options.github?.sessionWorkflow(sessionId));
  /** A paired controller's request: refused for coordinator conversations, and run once per request ID. */
  const remote = <T>(admitted: RunAdmission, operation: string, content: unknown, sessionId: string | undefined, execute: () => Promise<T>,
    record: (value: T) => RemoteResult, replay: (result: RemoteResult) => T | undefined): Promise<T> => {
    const controllerId = admitted.origin?.controllerId;
    if (!controllerId) return execute();
    if (sessionId && coordinator(options.runs.getSession(sessionId)?.id ?? sessionId)) throw new TowerError('not-found', 'Not found.');
    if (!options.ledger || !admitted.requestId) throw new TowerError('invalid', '원격 요청에는 요청 ID가 필요합니다.');
    return options.ledger.once(controllerId, operation, admitted.requestId, content, execute, record, replay);
  };
  const ownRequests = new OwnRequests(id => options.runs.requested(id));
  const findRun = (id: string) => options.runs.get(id);
  /** The run a calling-turn credential serves now: the one its Claude process serves (see RunManager.servingRun). */
  const callerRun = (id: string) => options.runs.servingRun(id);
  // Kept on each delegated turn when it is admitted, so its later turns keep their secret tools after its callers leave history.
  // Read at each use: a worker that started on its diagnostic host gets its secrets only when it is activated.
  const publicChain = (delegation: RunDelegation) => options.secrets?.publicChain(delegation);
  /** What turns here ask of a controlling Tower's todo; a file is sent only from a folder that is shared as it is asked. */
  const hostTodo = new HostTodoRequests({ run: callerRun, excluded: async path => { await options.exclusions?.reload(); return !options.exclusions || options.exclusions.excludesNow(path); } });
  let temporaryFailure: string | undefined;
  const temporaryOverview = () => {
    const overview = options.retention?.temporary?.overview();
    return overview && temporaryFailure ? { ...overview, failed: Math.max(overview.failed, 1), issues: [...overview.issues, temporaryFailure] } : overview;
  };
  let closureReady: Promise<void> | undefined;
  const admit = (value: unknown, targetSessionId?: string): RunAdmission => {
    const admitted = admission(value);
    const token = record(value).callerCapability;
    const heartbeatValidate = () => {
      if (admitted.heartbeat && (!options.api || options.api.heartbeatBlocked(admitted.heartbeat.sessionIds))) throw new TowerError('conflict', 'Heartbeat permission preconditions changed.', { disposition: 'not-admitted' });
    };
    if (token === undefined) return { ...admitted, ...(admitted.heartbeat ? { validate: heartbeatValidate } : {}) };
    if (typeof token !== 'string' || admitted.origin?.controllerId) throw new TowerError('forbidden', 'Invalid local calling-turn credential.');
    const capabilities = host.capabilities();
    const caller = capabilities.resolve(token);
    const callingRun = caller?.kind === 'caller-run' ? callerRun(caller.runId) : undefined;
    const corrective = callingRun?.heartbeat;
    const validate = () => {
      heartbeatValidate(); callerDelegation(capabilities, callerRun, token);
      if (corrective) {
        const current = findRun(callingRun!.id);
        const target = targetSessionId && options.runs.getSession(targetSessionId);
        const turns = target ? options.runs.list(target.id) : [];
        const latest = [...turns].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
        const selected = corrective.targets?.find(item => !item.node && item.sessionId === targetSessionId);
        if (!target || !current || current.origin?.kind !== 'agent' || current.origin.controllerId || current.ownerStopped || current.approvals?.length
          || !selected || latest?.id !== selected.latestRunId || target.lastRequestAt !== selected.lastRequestAt
          || heartbeatRunProtected(turns, latest) || turns.some(run => (run.status === 'running' || run.status === 'queued') && run.approvals?.length)
          || !options.api || options.api.heartbeatBlocked([current.sessionId, target.id])) {
          throw new TowerError('forbidden', 'Heartbeat corrective target is unavailable or protected.', { disposition: 'not-admitted' });
        }
      }
    };
    validate();
    return { ...admitted, ...(corrective ? { origin: { kind: 'agent' as const } } : {}), delegation: callerDelegation(capabilities, callerRun, token, publicChain), validate };
  };
  const retentionCall = async (args: unknown[]): Promise<unknown> => {
    if (!options.retention) throw new TowerError('unavailable', options.retentionUnavailable || '세션 보관 정책은 실행 워커 업데이트 후 사용할 수 있습니다.');
    const [action, value, extra] = args;
    const service = options.retention.service;
    if (action === 'overview') return { ...service.overview(), temporary: temporaryOverview(), targets: options.runs.sessionList(options.sessions.list()).filter(session => !session.master && (session.isSubagent || session.launchedByAgent && session.parentId)).map(session => ({ id: session.id, title: session.customTitle || session.title })) };
    if (action === 'check') {
      try { await options.retention.temporary?.cycle(); temporaryFailure = undefined; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        temporaryFailure = `Temporary cleanup failed: ${typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'unknown error'}`;
      }
      return { ...await service.cycle('check'), temporary: temporaryOverview() };
    }
    if (action === 'requestArchive' || action === 'withdrawRequest') {
      if (!Array.isArray(value) || !value.length || value.length > 500 || value.some(id => typeof id !== 'string' || !id || id.length > 4096)) throw new TowerError('invalid', 'Invalid retention archive request.');
      const ids = (value as string[]).map(id => options.runs.getSession(id)?.id ?? id);
      // Pages hide requested sessions (archiveRequestedIds) as soon as the service notes the intent, before a running
      // cycle lets it be written: the next snapshot shows it, and the one after the write too.
      const written = action === 'requestArchive' ? service.requestArchive(ids) : service.withdrawArchiveRequests(ids);
      changed();
      try { return await written; } finally { changed(); }
    }
    if (typeof value !== 'string' || !value || value.length > 4096) throw new TowerError('invalid', 'Invalid retention target.');
    if (action === 'archive') return service.archiveSession(value);
    if (action === 'backup') return service.backup(value);
    if (action === 'manifest') return options.retention.archive.manifest(value);
    if (action === 'read' && typeof extra === 'string') return options.retention.archive.read(value, extra);
    if (action === 'restore') { await service.restore(value); return service.overview(); }
    if (action === 'export' && typeof extra === 'string') { await service.exportBundle(value, extra); return { exported: true }; }
    if (action === 'import') { await service.importBundle(value); return service.overview(); }
    throw new TowerError('invalid', 'Unknown retention operation.');
  };
  const secretCall = async (secrets: SecretRuntime, args: unknown[]): Promise<unknown> => {
    const operation = args[0];
    if (operation === 'control') return secrets.control(String(args[1]), record(args[2]), args[3] ?? undefined);
    if (operation === 'peers') return secrets.peers();
    if (operation === 'device') return secrets.device();
    if (operation === 'poll') return secrets.poll(String(args[1]), args[2]);
    // "호스트 설정 따르기": this computer's vault opening by itself, trust with the host, and clones' folders.
    if (operation === 'status') return secrets.status();
    if (operation === 'machine-vault') return { vault: await secrets.machineVault() };
    if (operation === 'align') return secrets.align(args[1]);
    if (operation === 'shared-folders') return secrets.sharedFolders();
    if (operation === 'auto-share') return secrets.autoShare(args[1]);
    if (operation === 'peer-offline') { secrets.peerOffline(String(args[1])); return { forgotten: true }; }
    if (operation === 'answer') return secrets.answer(String(args[1]), args[2] as RemoteSecretRequest, record(args[3]).following === true);
    if (operation === 'deliver') { secrets.deliver(String(args[1]), args[2] as RemoteSecretResponse); return { delivered: true }; }
    if (operation === 'target' || operation === 'connection-notice' || operation === 'session-subject') {
      const session = options.runs.getSession(String(args[1]));
      if (!session || coordinator(session.id)) throw new TowerError('not-found', 'Not found.');
      await options.exclusions?.reload();
      if (options.exclusions && await options.exclusions.excludesNow(session.cwd)) throw new TowerError('not-found', 'Not found.');
      if (operation === 'session-subject') return secrets.sessionSubject(session.id, args[2] === true);
      if (operation === 'connection-notice') {
        const target = await secrets.peekTarget(session.id);
        if (!target || target.taskId !== args[2]) throw new TowerError('forbidden', 'Secret task no longer matches.');
        // The controller connected these keys: this session's own stop on them ends with that explicit choice.
        const secretIds = Array.isArray(args[3]) ? args[3].filter((id): id is string => typeof id === 'string') : [];
        try { if (secretIds.length) await secrets.reallowFromController(target, secretIds); }
        catch { console.warn('Tower could not lift this session\'s stop on the keys its controller connected; the controller\'s view still offers them.'); }
        secrets.notifyConnection(target);
        return { notified: true };
      }
      return secrets.remoteTarget(session.id, args[2] !== false);
    }
    if (operation === 'close-session') { await secrets.endSession(String(args[1])); return { closed: true }; }
    throw unknownOperation();
  };
  // Explicit dispatch prevents access to prototype methods or lifecycle controls.
  const dispatch = async (method: string, args: unknown[]) => {
    if (method === 'storageRecovery') {
      if (handover.draining) throw new TowerError('unavailable', 'Worker handoff is underway.');
      if (typeof args[0] !== 'string' || !options.storageRecovery) throw new TowerError('invalid', 'Unknown storage recovery action.');
      return options.storageRecovery(args[0], record(args[1]));
    }
    if (method === 'storageRetry') { if (handover.draining) throw new TowerError('unavailable', 'Worker handoff is underway.'); return options.retryStorage?.(); }
    const storage = options.storage?.();
    const reads = typedRead(method, args);
    if (storage && !storage.admissionOpen && (!STORAGE_READS.has(method) && !reads || reads && !storage.sessionsAvailable && (args[0] as string).startsWith('sessions.'))) {
      throw new TowerError('unavailable', storage.reason, { disposition: 'not-admitted' });
    }
    if (storage && !storage.sessionsAvailable && (method === 'sessionHistory' || method === 'sessionSearch')) throw new TowerError('unavailable', storage.reason);
    if (options.closedSessions) {
      // The predecessor's web may have completed a legacy closure write during startup.
      closureReady ??= options.closedSessions.start().then(() => { changed(); }).catch(error => {
        closureReady = undefined;
        console.error(`Session closure reload failed; execution controls remain available and the next request will retry: ${error instanceof Error ? error.message : String(error)}`);
      });
      await closureReady;
    }
    if (handover.draining && !READS_DURING_HANDOFF.has(method)) {
      throw new TowerError('unavailable', 'Tower is replacing its execution worker right now. Nothing was submitted; retry in a few seconds.', { disposition: 'handoff' });
    }
    // As in a change of workers, the web asks again: the turn the owner answers or stops may go on here in a moment.
    if (options.restoring && OF_A_RUN.has(method) && !options.runs.get(args[0] as string)) {
      throw new TowerError('unavailable', 'Tower is still reading its tasks. Nothing was submitted; retry in a few seconds.', { disposition: 'handoff' });
    }
    switch (method) {
      case 'snapshot': return undefined;
      case 'retention': return retentionCall(args);
      case 'setClosed': {
        if (!options.closedSessions) throw new TowerError('unavailable', 'Session closure is unavailable.');
        if (typeof args[0] !== 'string' || typeof args[1] !== 'boolean') throw new TowerError('invalid', 'Invalid session closure request.');
        // One still listed needs nothing brought back, whatever retention holds of it.
        if (!args[1] && options.retention && !(options.runs.getSession(args[0]) && options.sessions.get(options.runs.nativeSessionId(args[0])))) {
          try { await options.retention.service.restoreSession(args[0]); }
          finally { changed(); }
        }
        const session = options.runs.getSession(args[0]);
        if (!session) return undefined;
        if (!args[1]) {
          if (options.retention) await options.retention.service.cancelArchiveRequest(session.id);
          else if (options.retentionUnavailable) throw new TowerError('unavailable', options.retentionUnavailable);
        }
        const updated = await options.closedSessions.set(session, args[1]);
        if (!args[1]) await options.secrets?.reopenSession(session.id);
        changed();
        return updated;
      }
      case 'requestHandoff': return handover.request(args[0], args[1]);
      case 'forceHandoff': return handover.force(args[0], args[1]);
      case 'create': {
        const admitted = admit(args[1]);
        const create = async (once: RunAdmission) => options.runs.create(await newWorkerSession(options.stateDir, args[0] as NewSessionInput), once);
        if (!admitted.origin?.controllerId) return ownRequests.once(admitted, ['create', args[0]], create, run => {
          const session = options.runs.getSession(run.sessionId);
          return session && { session, run: shown(run) };
        });
        return remote(admitted, 'create', args[0], undefined, () => create(admitted),
          value => ({ kind: 'session', sessionId: value.session.id, runId: value.run.id }),
          result => {
            if (result.kind !== 'session') return undefined;
            const session = options.runs.getSession(result.sessionId), run = findRun(result.runId);
            return session && run ? { session, run } : undefined;
          });
      }
      case 'enqueue': {
        const admitted = admit(args[3], String(args[0]));
        if (admitted.origin?.controllerId) {
          return remote(admitted, 'enqueue', [args[0], args[1], args[2]], args[0] as string, () => options.runs.enqueue(args[0] as string, args[1] as string, args[2] as MessageAttachments, admitted),
            value => ({ kind: 'run', runId: value.id }), result => result.kind === 'run' ? findRun(result.runId) : undefined);
        }
        // Only the owner's own message may carry Slack send approval; the origin decides, never a correlation ID.
        const owner = admitted.origin?.kind === 'owner' && !admitted.delegation;
        const enqueueOwner = async (once: RunAdmission) => {
          const slackTurn = options.slack && owner ? await options.slack.ownerChat(args[0] as string, args[1] as string) : { prompt: args[1] as string };
          // The same holds in a GitHub coordinator conversation: only the owner's message can approve a comment.
          const turn = options.github && owner ? await options.github.ownerChat(args[0] as string, slackTurn.prompt) : slackTurn;
          // The receipts Tower adds reach the agent as instructions the conversation does not show, and never without them.
          const instructions = [slackTurn.instructions, turn === slackTurn ? undefined : turn.instructions].filter(Boolean).join('\n\n');
          return await options.runs.enqueue(args[0] as string, turn.prompt, args[2] as MessageAttachments, { ...once, ...(instructions ? { instructions: { text: instructions, required: true } } : {}) });
        };
        // Asked before the approval is read: once its run is saved, a message sent again approves nothing a second time.
        return ownRequests.once(admitted, ['enqueue', args[0], args[1], args[2]], once => options.slack && owner ? options.slack.withOwnerTurnAdmission(() => enqueueOwner(once)) : enqueueOwner(once), shown);
      }
      case 'steer': {
        const target = (args[1] as { targetRunId?: unknown } | undefined)?.targetRunId;
        if (target !== undefined && (typeof target !== 'string' || !target || target.length > 200)) throw new TowerError('invalid', 'Invalid target turn.');
        return options.runs.steer(args[0] as string, target === undefined ? {} : { targetRunId: target });
      }
      case 'cancel': return options.runs.cancel(args[0] as string);
      case 'takeBack': return options.runs.takeBack(args[0] as string);
      case 'resumeLimited': {
        const { runId, provider } = (args[0] ?? {}) as { runId?: unknown; provider?: unknown };
        if (typeof runId === 'string' && runId) return options.runs.resumeLimited(runId);
        if (provider !== 'claude' && provider !== 'codex') throw new TowerError('invalid', 'Invalid task.');
        return options.runs.resumeProviderLimits(provider);
      }
      case 'respondToApproval': return options.runs.respondToApproval(args[0] as string, args[1] as string, args[2] as RunApprovalResponse);
      case 'approveDenied': return options.runs.approveDenied(args[0] as string, args[1] as string);
      case 'stopTask': return options.runs.stopTask(args[0] as string, args[1] as string);
      case 'taskOutput': return options.runs.taskOutput(args[0] as string, args[1] as string);
      case 'sessionHistory': return sessionHistory(options.sessions, args);
      case 'sessionSearch':
        if (!options.pageSearch) break;
        return options.pageSearch.run(args[0]);
      case 'compactionStart': case 'compactionGet': case 'compactionCancel': {
        const compactions = options.compactions;
        if (!compactions) break;
        if (typeof args[0] !== 'string' || !args[0] || args[0].length > 512) throw new TowerError('invalid', 'Invalid session.');
        if (method === 'compactionGet') return compactions.get(args[0]) ?? null;
        if (method === 'compactionCancel') return compactions.cancel(args[0]);
        const admitted = admit(args[2]);
        // The owner's button only: never work an agent's turn asks for.
        if (admitted.delegation) throw new TowerError('forbidden', '세션 압축은 소유자만 할 수 있습니다.');
        const id = args[0];
        const input = record(args[1]);
        const title = typeof input.title === 'string' && input.title.length <= 200 ? input.title : undefined;
        // A controller's request runs once per request ID, however late it is sent again (and never for a coordinator
        // conversation); a retry answers with that compaction while it is still the conversation's latest.
        return remote(admitted, 'compaction', { sessionId: id }, id, async () => compactions.start(id, title ? { title } : {}, admitted),
          value => ({ kind: 'compaction', sessionId: value.sessionId, jobId: value.id }),
          result => { if (result.kind !== 'compaction') return undefined; const job = compactions.get(result.sessionId); return job?.id === result.jobId ? job : undefined; });
      }
      case 'submitAutoPrompt': if (options.autoPrompts) {
        const admitted = admit(args[1]);
        const autoPrompts = options.autoPrompts;
        const request = args[0] as AutoPromptInput;
        return remote(admitted, 'autoPrompt', request, undefined, async () => { context ??= await runnerContext(options); await context.refresh(); return autoPrompts.submit(request, { origin: admitted.origin, ...(admitted.delegation ? { delegation: admitted.delegation } : {}), ...(admitted.sender ? { sender: admitted.sender } : {}), ...(admitted.senderMaster ? { senderMaster: admitted.senderMaster } : {}), ...(admitted.hostTodo ? { hostTodo: admitted.hostTodo } : {}), ...(admitted.validate ? { validate: admitted.validate } : {}) }); },
          value => ({ kind: 'autoPrompt', jobId: value.id }), result => result.kind === 'autoPrompt' ? autoPrompts.get(result.jobId) : undefined);
      } break;
      case 'cancelAutoPrompt': if (options.autoPrompts) return options.autoPrompts.cancel(args[0] as string); break;
      case 'hostTodoCall': return hostTodo.relay(args[0], args[1], args[2], args[3], args[4]);
      case 'secretCall': if (options.secrets) return secretCall(options.secrets, args); break;
      case 'slackOverview': if (options.slack) {
        const { summary, etag } = record(args[0]);
        return summary === true ? options.slack.summary(typeof etag === 'string' ? etag : undefined) : options.slack.overview();
      } break;
      case 'slackWorkflow': if (options.slack) return options.slack.workflow(String(args[0]), typeof args[1] === 'string' ? args[1] : undefined); break;
      case 'slackMutate': if (options.slack) {
        // Read before the change so a disconnect is still recorded under the account it removed.
        const before = options.slack.projection();
        const change = [args[0] as string, args[1] as Record<string, unknown>] as const;
        const result = record(args[2]).answer === false ? await options.slack.change(...change) : await options.slack.mutate(...change);
        const projection = options.slack.projection() ?? before;
        if (projection && ['settings', 'rules', 'connect', 'disconnect'].includes(args[0] as string)) await options.triggers?.recordSlack({ kind: 'owner', via: 'ui' }, projection.id, `Slack ${args[0] as string} changed`);
        return result;
      } break;
      case 'api': if (options.api) {
        // The owner here, or the owner at a controlling computer: then it sees and changes only what is shared.
        const admitted = args[2] === undefined ? undefined : admit(args[2]);
        const controllerId = admitted?.origin?.controllerId;
        const operation = args[0] as OperationName;
        if (!Object.hasOwn(OPERATIONS, operation)) throw new TowerError('not-found', 'Unknown API operation.');
        const validate = () => { admitted?.validate?.(); refuseHeldWrite(options, operation); };
        validate();
        return options.api.call(args[0], args[1], controllerId ? { kind: 'owner', via: 'remote', controllerId } : { kind: 'owner', via: 'ui' }, admitted?.requestId, { delegation: admitted?.delegation, ...(admitted?.sender ? { sender: admitted.sender } : {}), ...(admitted?.senderMaster ? { senderMaster: admitted.senderMaster } : {}), validate });
      } break;
      case 'skillsOverview': if (options.skills) return options.skills.overview(record(args[0])); break;
      case 'skillsDetail': if (options.skills) return options.skills.detail(record(args[0])); break;
      case 'skillsSummary': if (options.skills) return options.skills.summary(); break;
      case 'skillsMutate': if (options.skills) return options.skills.mutate(String(args[0]), record(args[1])); break;
      case 'skillsExport': if (options.skills) return options.skills.exportBundle(record(args[0])); break;
      case 'skillsImportPlan': if (options.skills) return options.skills.importPlan(args[0]); break;
      case 'settingsBackup': if (options.settingsBackup) return options.settingsBackup(); break;
      case 'triggersBackup': if (options.triggers) return options.triggers.backup(); break;
      case 'skillsBackup': if (options.skills) return options.skills.backup(); break;
      case 'managed': {
        const section = options.managed?.get(args[0] as ManagedSection);
        if (!section) throw new TowerError('not-found', 'Unknown managed settings section.');
        if (args[1] === 'export') return section.export();
        const hostId = record(args[3]).hostId;
        if (args[1] === 'apply' && typeof hostId === 'string') { await section.apply(args[2], { hostId }); changed(); return { applied: true }; }
        throw new TowerError('invalid', 'Invalid managed settings request.');
      }
      case 'publicAgentsOverview': if (options.publicAgents) return options.publicAgents.overview(); break;
      case 'publicAgentsConversation': if (options.publicAgents) return options.publicAgents.conversation(args[0] as string, args[1] as string); break;
      case 'publicAgentsMutate': if (options.publicAgents) return options.publicAgents.mutate(args[0] as string, args[1] as Record<string, unknown>); break;
      // A visitor's request, passed on by the public listener: the slug, the visitor's cookie token and address.
      case 'publicVisit': if (options.publicAgents) {
        const action = args[0];
        if (action !== 'state' && action !== 'login' && action !== 'message' && action !== 'reset') break;
        const input = args[2] && typeof args[2] === 'object' ? args[2] as Record<string, unknown> : {};
        return options.publicAgents.visit(action, String(args[1]), { ip: typeof input.ip === 'string' ? input.ip : 'unknown', token: typeof input.token === 'string' ? input.token : undefined, password: input.password, text: input.text });
      } break;
    }
    throw unknownOperation();
  };
  return { changed, dispatch, publicChain, hostTodo,
    /** The reply to `request` brings the state along, unless the web has it already or asked for something that needs none. */
    snapshotWith: (request: HostRequest, failed: boolean): RunnerSnapshot | undefined =>
      failed || request.instance !== host.instance || (request.method === 'snapshot' ? request.revision !== revision : !withoutSnapshot(request.method, request.args as unknown[])) ? snapshot() : undefined };
}

/** Only the page fields leave the worker; the native file path stays private. */
async function sessionHistory(sessions: SessionService, [nativeId, before, limit, after]: unknown[]): Promise<SessionHistoryPage | undefined> {
  if (typeof nativeId !== 'string' || !nativeId || nativeId.length > 512) throw new TowerError('invalid', 'Invalid session history request.');
  const page = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const from = page(after);
  const history = from === undefined ? await sessions.detail(nativeId, page(before), page(limit)) : await sessions.following(nativeId, from, page(limit));
  if (!history) return undefined;
  return { messages: history.messages, hasMore: history.hasMore, ...(history.nextBefore !== undefined ? { nextBefore: history.nextBefore } : {}), ...(history.nextAfter !== undefined ? { nextAfter: history.nextAfter } : {}), ...(history.previousUser ? { previousUser: history.previousUser } : {}), ...(history.skipped !== undefined ? { skipped: history.skipped } : {}) };
}

/**
 * The web connection is the only RPC caller. It admits the owner's own requests, or work an owner
 * turn's agent asked for. Trigger and Slack origins are assigned inside the worker, never over RPC.
 */
function admission(value: unknown): RunAdmission {
  const input = value && typeof value === 'object' ? value as { autoPromptId?: string; origin?: unknown; requestId?: unknown; heartbeat?: unknown; sender?: unknown; senderMaster?: unknown; hostTodo?: unknown } : {};
  const origin = input.origin === undefined ? { kind: 'owner' as const } : parseRunOrigin(input.origin);
  if (!origin || (origin.kind !== 'owner' && origin.kind !== 'agent')) throw new TowerError('invalid', 'The web connection can only admit owner or agent work.');
  if (input.requestId !== undefined && (typeof input.requestId !== 'string' || !/^[a-f\d-]{36}$/i.test(input.requestId))) throw new TowerError('invalid', 'Invalid request ID.');
  // Only the verified master's requests are marked, and only for display.
  if (input.sender !== undefined && (input.sender !== 'master' || origin.controllerId)) throw new TowerError('invalid', 'Invalid sender.');
  // Which master's own tool call it was; only with the master's mark.
  const senderMaster = parseRunSenderMaster(input.senderMaster);
  if (input.senderMaster !== undefined && (!senderMaster || input.sender !== 'master')) throw new TowerError('invalid', 'Invalid sender master.');
  const hostTodo = input.hostTodo;
  if (hostTodo !== undefined && (!origin.controllerId || !isSavedHostTodo(hostTodo))) throw new TowerError('invalid', 'Only a controlling computer names its todo.');
  let heartbeat: HeartbeatAdmission | undefined;
  if (input.heartbeat !== undefined) {
    const value = record(input.heartbeat);
    if (origin.kind !== 'agent' || origin.controllerId || Object.keys(value).some(key => !['targets', 'checkId', 'sessionIds', 'latestRunId', 'updatedAt', 'lastRequestAt'].includes(key))
      || (value.targets !== undefined && (!Array.isArray(value.targets) || !value.targets.length || value.targets.length > 6 || value.targets.some(entry => {
        const target = record(entry);
        return Object.keys(target).some(key => !['taskId', 'sessionId', 'node', 'nativeRequestId', 'latestRunId', 'lastRequestAt'].includes(key)) || typeof target.taskId !== 'string' || !target.taskId || target.taskId.length > 200
          || (target.nativeRequestId !== undefined && (typeof target.nativeRequestId !== 'string' || !target.nativeRequestId || target.nativeRequestId.length > 200))
          || (target.latestRunId !== undefined && (typeof target.latestRunId !== 'string' || !target.latestRunId || target.latestRunId.length > 200))
          || (target.lastRequestAt !== undefined && (typeof target.lastRequestAt !== 'string' || !Number.isFinite(Date.parse(target.lastRequestAt))))
          || typeof target.sessionId !== 'string' || !target.sessionId || target.sessionId.length > 200 || (target.node !== undefined && (typeof target.node !== 'string' || !/^[a-f\d]{32}$/i.test(target.node)));
      })))
      || !Array.isArray(value.sessionIds) || !value.sessionIds.length || value.sessionIds.length > 7 || value.sessionIds.some(id => typeof id !== 'string' || id.length > 200)
      || typeof value.checkId !== 'string' || !/^[a-f\d-]{36}$/i.test(value.checkId)
      || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
      || (value.latestRunId !== undefined && (typeof value.latestRunId !== 'string' || value.latestRunId.length > 200))
      || (value.lastRequestAt !== undefined && (typeof value.lastRequestAt !== 'string' || !Number.isFinite(Date.parse(value.lastRequestAt))))) throw new TowerError('invalid', 'Invalid heartbeat admission.');
    heartbeat = value as unknown as HeartbeatAdmission;
  }
  return { ...(heartbeat ? { heartbeat } : {}), ...(input.autoPromptId !== undefined ? { autoPromptId: input.autoPromptId } : {}), origin,
    ...(typeof input.requestId === 'string' ? { requestId: input.requestId.toLowerCase() } : {}), ...(input.sender === 'master' ? { sender: 'master' as const } : {}), ...(senderMaster ? { senderMaster } : {}),
    ...(hostTodo ? { hostTodo: { assignment: hostTodo.assignment, todo: hostTodo.todo } } : {}) };
}
