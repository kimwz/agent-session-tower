import { randomUUID } from 'node:crypto';
import { OPERATIONS, type OperationName } from '../../shared/api/operations.js';
import { TowerError } from '../../shared/errors.js';
import type { ManagedSection } from '../../shared/managed.js';
import type { SecretShareNotice } from '../../shared/secrets.js';
import type { WorkerStorageStatus } from '../../shared/storage.js';
import type { Run } from '../../shared/types.js';
import { CapabilityRegistry, handleMcpRequest, type Capability } from '../api/mcp.js';
import { runToolResolver } from '../api/run-tools.js';
import type { TowerApi } from '../api/tower-api.js';
import { heldByTurn, turnTools } from '../api/turn-tools.js';
import type { AutoPromptManager } from '../auto-prompt/manager.js';
import type { WorkerSqlSettings } from '../backup/payload.js';
import { processIdentity } from '../instance/process-start.js';
import { acquireStateLock } from '../instance/state-lock.js';
import { localHost, readJson, sendReply } from '../ipc/host.js';
import { openToolEndpoint, type ToolEndpoint } from '../mcp/endpoint.js';
import type { PublicAgentService } from '../public-agents/service.js';
import type { RemoteExclusionStore } from '../remote/exclusions.js';
import type { RemoteRequestLedger } from '../remote/request-ledger.js';
import { SECRET_TOOLS, type SecretRuntime } from '../secrets/runtime.js';
import type { SessionCompactions } from '../sessions/compaction/service.js';
import type { PageSearch } from '../sessions/page-search.js';
import type { RetentionArchive } from '../sessions/retention/archive.js';
import type { RetentionService } from '../sessions/retention/service.js';
import type { SessionService } from '../sessions/service.js';
import type { SessionTasks } from '../sessions/tasks.js';
import type { SkillService } from '../skills/service.js';
import type { SlackService } from '../slack/service.js';
import type { ClosedSessionStore } from '../stores/closed-sessions.js';
import type { TemporaryCollector } from '../temporary/directories.js';
import type { GitHubCoordinator } from '../triggers/github-coordinator.js';
import type { TriggerService } from '../triggers/service.js';
import type { SuccessorCommand } from './handoff.js';
import type { RunManager } from './manager.js';
import { runnerContext, type RunnerContext } from './runner-context.js';
import { MAX_RPC_BYTES, RUNNER_PROTOCOL, runnerPaths, type RunnerReply, type SecretBlockNotice } from './runner-protocol.js';
import { WorkerHandover } from './worker-handover.js';
import { refuseHeldWrite, workerRpc } from './worker-rpc.js';
import type { Exit, HoldReason } from './worker-services.js';

export interface RunnerHostOptions {
  storage?: () => WorkerStorageStatus;
  /** A host started before the runs and Auto Prompt jobs are restored; `activate` ends it. */
  restoring?: true;
  retryStorage?: () => Promise<WorkerStorageStatus>;
  storageRecovery?: (action: string, input: Record<string, unknown>) => Promise<unknown>;
  /** Must finish the thread close/exit before any path releases the runtime lock. */
  closeStorage?: () => Promise<void>;
  onCloseFailure?: (error: unknown) => void;
  stateDir: string;
  runs: RunManager;
  sessions: SessionService;
  closedSessions?: ClosedSessionStore;
  retention?: { service: RetentionService; archive: RetentionArchive; temporary?: TemporaryCollector };
  retentionUnavailable?: string;
  autoPrompts?: AutoPromptManager;
  slack?: SlackService;
  /** Coordinator conversations for GitHub issue events. */
  github?: GitHubCoordinator;
  triggers?: TriggerService;
  settingsBackup?: () => Promise<WorkerSqlSettings>;
  /** Pages the owner published for outside visitors. */
  publicAgents?: PublicAgentService;
  /** The owner's skills and the advisor that proposes new ones. */
  skills?: SkillService;
  /** Task summaries put on the listed sessions; a new summary is a new snapshot. */
  sessionTasks?: SessionTasks;
  /** Compactions the owner asked for: a conversation summarized into a new session. */
  compactions?: SessionCompactions;
  /** Searches what conversations say for the owner's page; the agents' own search is `api`'s. */
  pageSearch?: PageSearch;
  api?: TowerApi;
  secrets?: SecretRuntime;
  idleMs?: number;
  onIdle?: () => void | Promise<void>;
  /** Startup owns this lock before loading any engine state. */
  releaseStateLock?: () => Promise<void>;
  /** Whether anything besides runs and Auto Prompt jobs must end before the worker leaves in this way. */
  busy?: (exit: Exit) => boolean;
  /** Stops the services this reason concerns from starting new work, until it is released. */
  hold?: (reason: HoldReason) => void;
  release?: (reason: HoldReason) => void;
  /** Delegated work of a Slack or GitHub workflow: a forced update neither wraps it up nor resumes it. */
  delegated?: (run: Run) => boolean;
  /** Before the turns lose their tools: what the worker does by itself and may take longer than a write ends, and begins no more. */
  settle?: () => Promise<void>;
  /** Pauses automatic intake and saves pending writes at a quiet moment. Nothing is cancelled or closed. */
  quiesce?: () => Promise<void>;
  /** Undoes `settle` and `quiesce`, also one that failed or never ran, when the handoff does not happen: the worker stays fully in service. */
  resume?: () => void;
  startSuccessor?: (command: SuccessorCommand, nonce: string, carry?: Buffer) => void;
  /** State only the successor may receive (the open vault key), taken right before it is started. */
  handoffCarry?: () => Buffer | undefined;
  /** Secret uses refused lately, reported to the web for the owner's notifications. */
  secretBlocks?: () => SecretBlockNotice[];
  /** Secret requests of computers that follow this Tower, for the owner's share notifications. */
  secretShares?: () => SecretShareNotice[];
  onHandedOff?: () => void;
  handoffHoldMs?: number;
  /** Whether a restore waits for the next worker's start. */
  restoreWaits?: () => boolean;
  /** The proof a predecessor gave this worker when it started it. */
  handoffNonce?: string;
  capabilities?: CapabilityRegistry;
  /** Makes a remote controller's retried request run once. */
  ledger?: RemoteRequestLedger;
  /** The remote-sharing exclusion list the web process saves; reloaded with every refresh. */
  exclusions?: RemoteExclusionStore;
  /**
   * Tests only: runs the worker's periodic handoff and idle checks in place of `everySecond`, returning how to stop
   * them, so a test can count completed rounds instead of waiting seconds. No production caller sets it.
   */
  scheduleChecks?: (checks: WorkerChecks) => () => void;
  /**
   * Settings sections kept in step with the followed Tower ("호스트 설정 따르기", see link/managed-settings.ts): each
   * owning module exports its section on the controlling Tower and applies it on a computer that follows one.
   */
  managed?: ReadonlyMap<ManagedSection, WorkerManagedSection>;
}

/** The worker's periodic checks: hand off to a newer worker at a quiet moment, and close when idle long enough. */
export interface WorkerChecks {
  /** Settles once this attempt has handed off, been held back or failed (a failure is logged, never thrown). */
  handoff(): Promise<void>;
  idle(): void;
}

/** How often the worker checks for a handoff and for idleness. */
export const WORKER_CHECK_MS = 1000;

/** The production schedule: each check on its own once-a-second timer, neither keeping the process alive. */
export function everySecond(checks: WorkerChecks): () => void {
  const handoffTimer = setInterval(() => { void checks.handoff(); }, WORKER_CHECK_MS);
  handoffTimer.unref();
  const idleTimer = setInterval(() => checks.idle(), WORKER_CHECK_MS);
  idleTimer.unref();
  return () => { clearInterval(handoffTimer); clearInterval(idleTimer); };
}

/** One settings section the web relays between Towers; it lives in this worker's stores. */
export interface WorkerManagedSection {
  export(): Promise<unknown>;
  apply(value: unknown, context: { hostId: string }): Promise<void>;
}

/** What the tools of the turns are answered with; made again when a diagnostic host gets its services. */
function toolContext(options: RunnerHostOptions, capabilities: CapabilityRegistry, publicChain: ReturnType<typeof workerRpc>['publicChain']) {
  const { api, secrets, slack, github, runs } = options;
  return {
    capabilities, publicChain,
    api: api && new Proxy(api, { get(target, property, receiver) {
      if (property !== 'call') return Reflect.get(target, property, receiver);
      return (...args: Parameters<TowerApi['call']>) => {
        const operation = args[0] as OperationName;
        if (typeof operation !== 'string' || !Object.hasOwn(OPERATIONS, operation)) throw new TowerError('invalid', 'Unknown API operation.');
        const previous = args[4];
        const validate = () => { previous?.validate?.(); refuseHeldWrite(options, operation); };
        validate();
        return target.call(args[0], args[1], args[2], args[3], { ...previous, validate });
      };
    } }),
    secretTools: secrets && SECRET_TOOLS,
    secretAuthorize: secrets && ((capability: Extract<Capability, { kind: 'secret-run' }>) => secrets.authorizeCapability(capability)),
    secretTool: secrets && ((capability: Extract<Capability, { kind: 'secret-run' }>, name: string, args: Record<string, unknown>) => secrets.tool(capability, name, args)),
    slackTool: slack && ((workflowId: string, name: string, args: Record<string, unknown>) => slack.tool(workflowId, name, args)),
    githubTool: github && ((workflowId: string, name: string, args: Record<string, unknown>) => github.tool(workflowId, name, args)),
    heartbeatAllowed: (run: Run) => { const origin = runs.sessionOrigin(run.sessionId); return !origin?.untrustedInput && (!origin || origin.kind === 'owner'); },
    run: (runId: string) => runs.servingRun(runId),
  };
}

/** Hosts an already-started engine, including one adopted during an in-place upgrade. */
export async function startRunnerHost(options: RunnerHostOptions) {
  let capabilities = options.capabilities ?? new CapabilityRegistry(heldByTurn(options.runs));
  const [paths, self] = await Promise.all([runnerPaths(options.stateDir), processIdentity(process.pid)]);
  const release = options.releaseStateLock ?? await acquireStateLock(paths.runtime, 0);
  let context: RunnerContext | undefined;
  try {
    if (options.autoPrompts) { context = await runnerContext(options); options.autoPrompts.updateContext(context); }
  } catch (error) { await Promise.all([options.runs.pauseAttachmentCleanup(), options.autoPrompts?.pauseAttachmentCleanup()]); await options.closeStorage?.(); await release(); throw error; }
  const instance = randomUUID();
  let lastRequest = Date.now();
  let toolCalls = 0;
  let toolEndpoint: ToolEndpoint | undefined;
  let stopChecks: (() => void) | undefined;
  const handover: WorkerHandover = new WorkerHandover(options, {
    instance, runtime: paths.runtime, stateDir: paths.stateDir,
    pending: () => host.pending() + toolCalls, lastRequest: () => lastRequest, changed: () => rpc.changed(),
    toolPort: () => toolEndpoint!.port, toolsSettled: ms => toolEndpoint!.settled(ms),
    shut: async () => {
      stopChecks?.();
      for (const source of sources()) source?.off('change', rpc.changed);
      await host.close();
      await toolEndpoint?.close();
      tools.close();
      await release();
    },
  });
  const rpc = workerRpc(options, { instance, process: self, handover, capabilities: () => capabilities, context });
  /** Whose changes make a new snapshot. */
  const sources = () => [options.runs, options.sessions, options.autoPrompts, options.triggers, options.publicAgents, options.sessionTasks, options.slack];
  const follow = () => { for (const source of sources()) { source?.off('change', rpc.changed); source?.on('change', rpc.changed); } };
  const mcp = toolContext(options, capabilities, rpc.publicChain);
  /** One tool request answered with a credential: a turn's own (over the endpoint) or a tool server process's (over the socket). */
  const answerTool = async (credential: string, body: { method?: unknown; name?: unknown; arguments?: unknown }): Promise<unknown> => {
    toolCalls++; lastRequest = Date.now();
    try {
      const storage = options.storage?.();
      if (storage && !storage.admissionOpen && body.method !== 'tools/list') {
        const operation = typeof body.name === 'string' ? (Object.keys(OPERATIONS) as OperationName[]).find(name => name.replace('.', '_') === body.name) : undefined;
        if (!operation || OPERATIONS[operation].write || !storage.sessionsAvailable && operation.startsWith('sessions.')) throw new TowerError('unavailable', storage.reason, { disposition: 'not-admitted' });
      }
      return await handleMcpRequest(mcp, credential, body) ?? null;
    } finally { toolCalls--; }
  };
  const tools = turnTools({ stateDir: options.stateDir, context: mcp, hostTodo: rpc.hostTodo, ask: answerTool });
  const giveTools = (endpoint: ToolEndpoint) => options.runs.setRunToolResolver(runToolResolver({ stateDir: options.stateDir, runs: options.runs, endpoint, slack: options.slack, github: options.github, capabilities, secrets: options.secrets }));
  const host = localHost<RunnerReply>({
    label: 'Runner', files: paths, identity: { protocol: RUNNER_PROTOCOL, stateDir: paths.stateDir, instance }, maxBytes: MAX_RPC_BYTES, requestTimeoutMs: 65_000, refusing: () => handover.closing,
    // A tool server process holds a capability, not the worker credential; it opens only /mcp.
    guest: async (req, res) => {
      const capability = req.headers.authorization?.match(/^Capability ([a-f\d]{64})$/)?.[1];
      if (!capability) return false;
      // Nor before the runs are restored: their credentials would be refused as if their turns had ended.
      const away = handover.closing || handover.draining || options.restoring;
      if (away || req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(away ? 503 : 404); res.end(); return true; }
      sendReply(res, await readJson(req, 1_000_000, 'Tool request too large.').then(body => answerTool(capability, body as Parameters<typeof answerTool>[1]))
        .then(result => ({ result }), error => ({ error: { message: error instanceof Error ? error.message : 'Tool failed.' } })));
      return true;
    },
    accepts: request => Array.isArray(request.args) && (!request.instance || request.instance === instance),
    run: ({ method, args }) => { lastRequest = Date.now(); return rpc.dispatch(method, args as unknown[]); },
    complete: (reply, request, failure) => {
      if (reply.error) {
        const value = failure as { disposition?: string; code?: unknown; commitDisposition?: 'committed' | 'not-committed' | 'unknown'; identity?: { commandId: string; sha256: string } };
        // Only Tower's own named refusals travel; a system error's code (ENOENT) stays here.
        const code = failure instanceof TowerError && typeof value.code === 'string' && /^[a-z][a-z-]{0,63}$/.test(value.code) ? value.code : undefined;
        Object.assign(reply.error, { ...(value.disposition ? { disposition: value.disposition } : {}), ...(code ? { code } : {}), ...(value.identity ? { admission: value.identity } : {}), ...(value.commitDisposition ? { commitDisposition: value.commitDisposition } : {}) });
      }
      const snapshot = rpc.snapshotWith(request, Boolean(reply.error));
      if (snapshot) reply.snapshot = snapshot;
    },
  });
  follow();
  try {
    // Before this worker takes any run. One that cannot open it does not start, as without its socket: its turns would miss
    // their tools without a word, while every page shows that there is no worker.
    const endpoint = toolEndpoint = await openToolEndpoint(tools.open);
    giveTools(endpoint);
    await host.open();
    stopChecks = (options.scheduleChecks ?? everySecond)({
      handoff: () => handover.attempt().catch(error => console.error('Worker handoff remains held:', error)),
      idle: () => handover.closeIdle(),
    });
    // An adopted engine keeps running after its previous host closes, which paused these timers.
    if (!options.storage || options.storage().admissionOpen) {
      options.runs.resumeAttachmentCleanup();
      options.autoPrompts?.resumeAttachmentCleanup();
    }
    return { instance, socketPath: paths.socket, close: (idle?: boolean) => handover.close(idle), changed: rpc.changed,
      /** The start is done: this diagnostic host now serves everything `next` has, on the same socket. */
      activate: (next: RunnerHostOptions) => {
        Object.assign(options, { restoring: undefined }, next);
        capabilities = options.capabilities ?? capabilities;
        Object.assign(mcp, toolContext(options, capabilities, rpc.publicChain));
        giveTools(endpoint);
        follow();
        rpc.changed();
      } };
  } catch (error) { await handover.close(); throw error; }
}
