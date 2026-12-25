import type { TestContext } from 'node:test';
import { CapabilityRegistry, type Capability } from '../../../../server/api/mcp.js';
import { heldByTurn } from '../../../../server/api/turn-tools.js';
import { openToolEndpoint } from '../../../../server/mcp/endpoint.js';
import type { Run, Session } from '../../../../shared/types.js';
import type { Worker } from './hosted-worker.js';

/** A worker's own tools as run-tools.ts composes them: each answers with the worker's name. */
export async function toolsOf(t: TestContext, worker: Worker, name: string): Promise<void> {
  const { manager } = worker, credentials = new CapabilityRegistry(heldByTurn(manager));
  const kinds: Record<string, Capability['kind']> = { tower_todos: 'todo-tools', tower_secrets: 'secret-run' };
  const endpoint = await openToolEndpoint((server, credential) => credentials.usable(credential)?.kind === kinds[server] ? { name: server, listTools: async () => [], callTool: async () => ({ by: name }) } : undefined);
  t.after(() => endpoint.close());
  manager.setRunToolResolver(Object.assign((run: Run, session: Session, toolPort?: number) => ({ required: false, servers: Object.fromEntries(Object.entries(kinds).map(([server, kind]) =>
    [server, endpoint.server(server, credentials.issue({ kind, runId: run.id, sessionId: session.id } as Capability), toolPort)])) }), { endpoint, credentials }));
}
