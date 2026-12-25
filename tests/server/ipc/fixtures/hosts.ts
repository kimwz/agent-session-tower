import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpath, rename, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { MasterClient } from '../../../../server/master/client.js';
import { runMasterHost, startMasterHost } from '../../../../server/master/host.js';
import { DurableRunManager } from '../../../../server/runs/durable-runner.js';
import { runRunnerWorker } from '../../../../server/runs/worker.js';
import { startRunnerHost } from '../../../../server/runs/worker-host.js';
import type { SessionService } from '../../../../server/sessions/service.js';
import { TerminalHostClient } from '../../../../server/terminals/client.js';
import { runTerminalHost, startTerminalHost } from '../../../../server/terminals/host.js';
import { TurnHostClient } from '../../../../server/turns/client.js';
import { runTurnHost, startTurnHost, TURN_HOST_REVISION } from '../../../../server/turns/host.js';
import { WorkspaceTerminals } from '../../../../server/workspace-terminals.js';
import { RunManager } from '../../runs/sql-fixture.js';

export const WEB = { port: 1, token: 'a'.repeat(64), callerSecret: 'b'.repeat(64) };

/** One of the local hosts, as this build starts it and as its web side reaches it. */
export interface HostKind {
  name: string;
  /** Files in the hosts' shared folder, and the folder of its lock below the state directory. */
  files: { socket: string; token: string }; runtime: string;
  start(stateDir: string): Promise<{ close(): Promise<void> }>;
  /** The host's own process, in this one: returns at once when another process has its lock. */
  run(stateDir: string): Promise<void>;
  /** A request any build of this host answers, as its web sends it, and what the reply to it always says. */
  asked: { method: string; args: unknown; instance?: string }; answers: Record<string, unknown>;
  /** One request of this build's web side, and how it lets go; it never starts a host. */
  web(stateDir: string): { ask(): Promise<unknown>; close(): unknown };
  /** What that request is on the wire, and the status its caller gets when no host runs. */
  sent: Record<string, unknown>; absent: number;
}

export const HOSTS: HostKind[] = [{
  name: 'execution worker', files: { socket: 'rpc.sock', token: 'token' }, runtime: 'runner-runtime', sent: { method: 'snapshot', args: [] }, absent: 503,
  async start(stateDir) {
    const runs = new RunManager({ stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => undefined });
    await runs.start();
    const sessions = Object.assign(new EventEmitter(), { list: () => [] }) as unknown as SessionService;
    const host = await startRunnerHost({ stateDir, sessions, runs });
    return { close: async () => { await host.close(); await runs.close(); } };
  },
  run: runRunnerWorker, asked: { method: 'snapshot', args: [] }, answers: { protocol: 1 },
  web(stateDir) {
    const client = new DurableRunManager({ stateDir, pollMs: 60_000, startupTimeoutMs: 0, spawn: () => {} });
    return { ask: () => client.start().then(() => client.runnerVersion()), close: () => client.close() };
  },
}, {
  name: 'terminal host', files: { socket: 'terminals.sock', token: 'terminals-token' }, runtime: 'terminal-runtime', sent: { method: 'input', args: ['shell', 'x'] }, absent: 404,
  async start(stateDir) {
    const terminals = new WorkspaceTerminals({ keepAliveOnDisconnect: true, spawnPty: () => { throw new Error('No shell is opened here.'); } });
    const host = await startTerminalHost({ stateDir, terminals });
    return { close: async () => { await host.close(); terminals.dispose(); } };
  },
  run: runTerminalHost, asked: { method: 'ping', args: [] }, answers: { protocol: 1, result: { active: false } },
  web(stateDir) {
    const client = new TerminalHostClient({ stateDir, hostEntry: '/nonexistent/must-not-spawn.js' });
    return { ask: () => client.input('shell', 'x'), close: () => client.dispose() };
  },
}, {
  name: 'master host', files: { socket: 'master.sock', token: 'master-token' }, runtime: join('master', 'runtime'), sent: { method: 'ping', args: {}, web: WEB }, absent: 503,
  start: stateDir => startMasterHost({ stateDir, idleMs: 60_000 }),
  run: runMasterHost, asked: { method: 'ping', args: {} }, answers: { protocol: 1, result: { busy: false, streams: 0 } },
  web(stateDir) {
    const client = new MasterClient({ stateDir, credentials: () => WEB, attachOnly: true });
    return { ask: () => client.call('ping'), close: () => client.dispose() };
  },
}, {
  name: 'turn host', files: { socket: 'turns-1.sock', token: 'turns-1-token' }, runtime: join('turn-runtime', '1'), sent: { method: 'list', args: [], instance: 'worker' }, absent: 503,
  start: stateDir => startTurnHost({ stateDir }),
  run: stateDir => runTurnHost(stateDir, String(TURN_HOST_REVISION)), asked: { method: 'attach', args: [], instance: 'worker' }, answers: { protocol: 1, revision: 1 },
  web(stateDir) {
    const client = new TurnHostClient({ stateDir, instance: 'worker', hostEntry: '/nonexistent/must-not-spawn.js', patienceMs: 0 });
    return { ask: () => client.list(), close: () => client.dispose() };
  },
}];

/** Where every released build looks for a host, worked out here instead of asked from the code under test. */
export async function filesOf(kind: HostKind, stateDir: string) {
  const canonical = await realpath(stateDir);
  const directory = `/tmp/tower-runner-${process.getuid!()}-${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
  return { canonical, directory, socket: join(directory, kind.files.socket), token: join(directory, kind.files.token), runtime: join(canonical, kind.runtime) };
}

/** One raw request over a connection of its own, so nothing here depends on a client of this build. */
export function send(socketPath: string, authorization: string | undefined, body: unknown, path = '/rpc'): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path, agent: false, headers: { 'content-type': 'application/json', ...(authorization === undefined ? {} : { authorization }) } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode!, text })).on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** Follows one of a host's streams over a connection opened now; gives the text heard so far, and fails if it ever ends early. */
export function follow(t: TestContext, socketPath: string, credential: string, path: string): () => string {
  let text = '', ended = false;
  const req = request({ socketPath, path, agent: false, headers: { authorization: `Bearer ${credential}` } }, res => {
    res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('close', () => { ended = true; });
  });
  req.on('error', () => { ended = true; });
  req.end();
  t.after(() => { req.destroy(); });
  return () => { if (ended) throw new Error(`The stream ended: ${text}`); return text; };
}

/** Deletes a hosts' folder at once, as `rm -rf` does but never half done when a host looks. */
export async function vanish(directory: string): Promise<void> {
  await rename(directory, `${directory}.gone`);
  await rm(`${directory}.gone`, { recursive: true });
}
