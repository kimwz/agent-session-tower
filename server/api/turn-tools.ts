import { MasterClient } from '../master/client.js';
import { MASTER_TOOLS_SERVER, masterBridge } from '../master/mcp.js';
import type { ToolBridge } from '../mcp/stdio.js';
import { OWNER_TOOLS_SERVER, ownerBridge, OwnerTools } from '../owner-mcp/tools.js';
import type { RunManager } from '../runs/manager.js';
import { todoBridge } from '../todo/agent-mcp.js';
import { TODO_TOOLS_SERVER } from '../todo/agent-tools.js';
import { HOST_TODO_SERVER, type HostTodoRequests } from '../todo/host-tools.js';
import type { Capability, McpContext } from './mcp.js';
import { SESSION_TOOLS_SERVER } from './session-tools.js';

export interface TurnToolsOptions {
  stateDir: string;
  context: Pick<McpContext, 'capabilities' | 'run'>;
  hostTodo: Pick<HostTodoRequests, 'bridge'>;
  /** One request the worker answers itself, by what the credential opens (see handleMcpRequest). */
  ask(credential: string, body: { method: string; name?: string; arguments?: Record<string, unknown> }): Promise<unknown>;
}

/**
 * Whether the turn a credential was issued for still has a provider process: its own, or one kept for background work,
 * whose credentials serve the run it takes next. A stopped turn's authority ends at once, though its process takes a
 * moment to go: what it still had waiting is not done.
 */
export function heldByTurn(runs: Pick<RunManager, 'servingRun' | 'holdsProcess'>): (capability: Capability) => boolean {
  return capability => {
    if (capability.kind === 'session-reader') return true;
    const run = runs.servingRun(capability.runId);
    if (run?.ownerStopped || run?.status === 'cancelled') return false;
    return run?.status === 'running' || run?.status === 'queued' || runs.holdsProcess(capability.runId);
  };
}

/** The servers whose tools the worker answers itself: the credential that opens each, and the name each gives itself. */
const WORKER_SERVERS: Readonly<Record<string, { kind: Capability['kind']; name: string }>> = {
  tower: { kind: 'owner-run', name: 'tower' },
  tower_github: { kind: 'github-workflow', name: 'tower' },
  tower_slack: { kind: 'slack-workflow', name: 'tower-slack-session' },
  tower_secrets: { kind: 'secret-run', name: 'tower-secrets' },
  [SESSION_TOOLS_SERVER]: { kind: 'session-tools', name: SESSION_TOOLS_SERVER },
};

/**
 * The tools behind Tower's own servers of a turn (run-tools.ts decides who gets which). `open` gives those a credential
 * opens on one server, while the turn it was issued for has a process. The worker answers most of them; the owner's tools
 * and the todos are asked of the web, the master's page tools of the master host, a controlling Tower's todo of that Tower.
 */
export function turnTools({ stateDir, context, hostTodo, ask }: TurnToolsOptions): { open(server: string, credential: string): ToolBridge | undefined; close(): void } {
  // One for every turn, made when a turn first calls: each call names its own turn.
  let owner: OwnerTools | undefined;
  const master = new MasterClient({ stateDir, credentials: () => undefined, attachOnly: true });
  return {
    open: (server, credential) => {
      const capability = context.capabilities.usable(credential);
      if (!capability) return undefined;
      const own = Object.hasOwn(WORKER_SERVERS, server) ? WORKER_SERVERS[server] : undefined;
      if (own) return capability.kind !== own.kind ? undefined : { name: own.name,
        listTools: async () => ((await ask(credential, { method: 'tools/list' })) as { tools: unknown[] }).tools,
        callTool: (name, args) => ask(credential, { method: 'tools/call', name, arguments: args }) };
      const live = () => context.capabilities.usable(credential) !== undefined;
      if (server === TODO_TOOLS_SERVER) return capability.kind === 'todo-tools' ? todoBridge(stateDir, capability.slackThread, undefined, live) : undefined;
      if (server === HOST_TODO_SERVER) return capability.kind === 'host-todo' ? hostTodo.bridge(capability.runId, live) : undefined;
      if (server === MASTER_TOOLS_SERVER && capability.kind === 'master-tools') return masterBridge(master, { instance: capability.instance });
      // Every turn here holds a reporting credential for its own commands; it opens these only for a turn that has them.
      const run = capability.kind === 'caller-run' ? context.run(capability.runId) : undefined;
      // The master host asks this worker at each call what the heartbeat covers.
      if (server === MASTER_TOOLS_SERVER && run?.heartbeat?.targets?.length) return masterBridge(master, { heartbeat: credential });
      if (server === OWNER_TOOLS_SERVER && run?.towerTools === 'attached') {
        return ownerBridge({ call: (name, args) => (owner ??= new OwnerTools(stateDir)).call(name, args, { credential, live }) });
      }
      return undefined;
    },
    close: () => { owner?.close(); master.dispose(); },
  };
}
