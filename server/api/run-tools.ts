import { thisBuild } from '../ipc/launch.js';
import { inMasterFolder, subscriptionOnly, todoMasterTaskId } from '../runs/subscription.js';
import type { Run, Session } from '../../shared/types.js';
import { browserTools, type BrowserEnvironment, type BrowserTools } from '../browser/tools.js';
import type { RunManager } from '../runs/manager.js';
import { CALLER_CAPABILITY_ENV, type RunToolResolver, type RunTools, type SessionMcpServers } from '../runs/session-mcp.js';
import type { SlackService } from '../slack/service.js';
import type { ToolEndpoint } from '../mcp/endpoint.js';
import { MASTER_TOOLS_SERVER } from '../master/mcp.js';
import { OWNER_TOOLS_SERVER } from '../owner-mcp/tools.js';
import type { GitHubCoordinator } from '../triggers/github-coordinator.js';
import type { Capability, CapabilityRegistry } from './mcp.js';
import type { SecretRuntime } from '../secrets/runtime.js';
import { SESSION_TOOLS_SERVER } from './session-tools.js';
import { TODO_TOOLS_SERVER } from '../todo/agent-tools.js';
import { HOST_TODO_SERVER } from '../todo/host-tools.js';

/** The browsers a turn in this conversation gets; a conversation that holds outside content gets fewer (see browser/tools.ts). */
export function sessionBrowsers(stateDir: string, runs: Pick<RunManager, 'sessionOrigin'>, session: Session, environment?: BrowserEnvironment): BrowserTools {
  return browserTools(thisBuild(), stateDir, session.provider, runs.sessionOrigin(session.id)?.untrustedInput === true, environment);
}

/**
 * Which tools a turn receives. Every turn in a session that may use secrets (see secrets/access.ts) gets its own secret
 * broker, whoever started it; nothing else follows from that. Slack coordinator turns get their conversation tools. A turn
 * the owner started from Tower, here or from a controlling computer, gets Tower's tools, unless its conversation holds
 * outside content or its origin cannot be proven; a controlling computer's turn then sees only what that computer may see.
 * Trigger, Slack and ordinary agent-started turns never get Tower's tools. A trusted local heartbeat run receives only
 * two scoped master tools, without the generic lookups, browsers or owner capability below. Other turns started here get the read-only session
 * lookups, which Claude Code and Codex elsewhere on this computer get from their user configuration. The owner's turns in
 * the master's folder, and in an issue master's folder, also get the master's page tools. Those other turns, whoever started them, get the browsers
 * (see browser/tools.ts) and the Todo tools (todo/agent-tools.ts), a controlling computer's turns too. Work that computer
 * sent for one of its own todos also gets that todo's tools (todo/host-tools.ts).
 *
 * All but the browsers are served by this worker (`endpoint`; see turn-tools.ts for what answers them), each opened by a
 * credential of this run alone: a later turn, even in the same conversation, gets its own. `toolPort` is that of the turn
 * host the turn's process is about to be started on, whose address it is then given; a turn of this worker's own has none.
 */
export function runToolResolver(options: { stateDir: string; runs: Pick<RunManager, 'sessionOrigin'>; endpoint: Pick<ToolEndpoint, 'server'> & Partial<Pick<ToolEndpoint, 'port' | 'through'>>; slack?: Pick<SlackService, 'sessionWorkflow' | 'sessionThread'>; github?: Pick<GitHubCoordinator, 'sessionWorkflow'>; capabilities: CapabilityRegistry; secrets?: Pick<SecretRuntime, 'initialized' | 'subject'>; browsers?: () => BrowserEnvironment }): RunToolResolver {
  /** The one place that says at which address a turn reaches a server. */
  const servedAt = (toolPort?: number) => (name: string, capability: Capability): SessionMcpServers => ({ [name]: options.endpoint.server(name, options.capabilities.issue(capability), toolPort) });
  type Served = ReturnType<typeof servedAt>;
  /**
   * What every turn but the heartbeat gets, whatever started it: the browsers and the todo tools. The owner opened the
   * todos to every agent Tower runs, outside input and controlling computers' turns included; a Slack conversation's
   * turns link the tasks they add to its thread.
   */
  const withBrowsers = (served: Served, run: Run, session: Session, tools: RunTools): RunTools => {
    const browsers = sessionBrowsers(options.stateDir, options.runs, session, options.browsers?.());
    const slackThread = options.slack?.sessionThread(session.id);
    const todos = served(TODO_TOOLS_SERVER, { kind: 'todo-tools', runId: run.id, sessionId: session.id, ...(slackThread ? { slackThread } : {}) });
    return { ...tools, servers: { ...tools.servers, ...browsers.servers, ...todos }, claudeChrome: browsers.claudeChrome };
  };
  /**
   * The secret broker. A new conversation's first turn gets it too; its secrets wait for the creation to be confirmed.
   * Without a vault only the owner's own turns get it, so one the owner creates meanwhile works there.
   * Connection notices follow what was composed (runs/tool-notices.ts).
   */
  const secretTools = (served: Served, run: Run, session: Session): SessionMcpServers => {
    const subject = options.secrets?.subject(session, run, 'issue').mode;
    if (!subject || subject === 'none' || (subject !== 'owner' && !options.secrets!.initialized())) return {};
    return served('tower_secrets', { kind: 'secret-run', runId: run.id, sessionId: session.id });
  };
  const compose = (run: Run, session: Session, toolPort?: number): RunTools => {
    const served = servedAt(toolPort);
    const provenance = options.runs.sessionOrigin(session.id);
    const secrets = secretTools(served, run, session);
    if (run.heartbeat?.targets?.length && run.sessionId === session.id && !run.ownerStopped && run.origin?.kind === 'agent' && !run.origin.controllerId
      && !provenance?.untrustedInput && (!provenance || provenance.kind === 'owner') && subscriptionOnly(options.stateDir, session.cwd) && !todoMasterTaskId(options.stateDir, session.cwd)) {
      return { servers: { ...served(MASTER_TOOLS_SERVER, { kind: 'caller-run', runId: run.id, sessionId: run.sessionId }), ...secrets }, required: true };
    }
    const tools = resolve(served, run, session, secrets);
    if (run.origin?.controllerId) {
      const remote = withBrowsers(served, run, session, tools);
      return run.hostTodo ? { ...remote, servers: { ...remote.servers, ...served(HOST_TODO_SERVER, { kind: 'host-todo', runId: run.id, sessionId: session.id }) } } : remote;
    }
    const caller: Capability = { kind: 'caller-run', runId: run.id, sessionId: run.sessionId };
    // The owner's own registration of these tools knows no calling turn; this one takes its place, only where owner tools
    // already belong. A master has its own, which report the work it hands out, and nothing in its folder gets these.
    const local = tools.towerTools === 'attached' && !inMasterFolder(options.stateDir, session.cwd) ? served(OWNER_TOOLS_SERVER, caller) : {};
    // Given here too, so they work even where the user configuration does not name them.
    const lookups = served(SESSION_TOOLS_SERVER, { kind: 'session-tools', runId: run.id, sessionId: session.id });
    return withBrowsers(served, run, session, { ...tools, env: { [CALLER_CAPABILITY_ENV]: options.capabilities.issue(caller) }, servers: { ...tools.servers, ...local, ...lookups } });
  };
  return Object.assign(compose, { endpoint: options.endpoint, credentials: options.capabilities });
  /** `secrets` joins whatever else the turn gets; a turn that gains only them never waits or fails for them (`required` unchanged). */
  function resolve(served: Served, run: Run, session: Session, secrets: SessionMcpServers): RunTools {
    const origin = run.origin;
    const bound = { runId: run.id, sessionId: session.id };
    const slack = options.slack?.sessionWorkflow(session.id);
    const coordinated = options.github?.sessionWorkflow(session.id);
    // Remote work never receives a coordinator's tools, whatever conversation it lands in.
    if (origin?.controllerId && (slack || coordinated)) return { servers: secrets, required: false, towerTools: 'remote' };
    if (slack) return { servers: { ...served('tower_slack', { kind: 'slack-workflow', workflowId: slack, ...bound }), ...secrets }, required: true };
    // A GitHub coordinator conversation gets its conversation tools, whoever started the turn.
    if (coordinated) return { servers: { ...served('tower_github', { kind: 'github-workflow', workflowId: coordinated, ...bound }), ...secrets }, required: true };
    if (origin?.kind !== 'owner') return { servers: secrets, required: false };
    const provenance = options.runs.sessionOrigin(session.id);
    if (provenance?.untrustedInput) return { servers: secrets, required: false, towerTools: 'external-input' };
    if (provenance && provenance.kind !== 'owner') return { servers: secrets, required: false, towerTools: 'not-owner-session' };
    const servers: SessionMcpServers = { ...served('tower', { kind: 'owner-run', ...bound }), ...secrets };
    if (!origin.controllerId && subscriptionOnly(options.stateDir, session.cwd)) {
      const taskId = todoMasterTaskId(options.stateDir, session.cwd);
      // An issue master's turn names its todo, so the master host answers as that master, with the main master's own powers.
      Object.assign(servers, served(MASTER_TOOLS_SERVER, { kind: 'master-tools', ...bound, ...(taskId ? { instance: `todo:${taskId}` } : {}) }));
    }
    // The owner's own top-level conversation waits for its secrets rather than starting without them, as it always has.
    const child = session.isSubagent || session.launchedByAgent || session.parentId || session.launchedBy;
    return { servers, required: Boolean(secrets.tower_secrets && !child && options.secrets?.initialized()), towerTools: 'attached' };
  }
}
