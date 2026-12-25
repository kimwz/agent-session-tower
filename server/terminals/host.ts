import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { APP_VERSION } from '../../shared/app-identity.js';
import { acquireStateLock } from '../instance/state-lock.js';
import { localHost } from '../ipc/host.js';
import { hostLock, outliveWeb } from '../ipc/launch.js';
import { MAX_RPC_BYTES, RUNNER_PROTOCOL, runnerPaths } from '../runs/runner-protocol.js';
import { WorkspaceTerminals, type TerminalOwner } from '../workspace-terminals.js';
import { TowerError, statusOf } from '../../shared/errors.js';
import { sseSink } from '../http/sinks.js';

/** The terminal host shares the worker's owner-only socket directory but has its own lock, socket and credential. */
export async function terminalHostPaths(stateDir: string) {
  const runner = await runnerPaths(stateDir);
  return { stateDir: runner.stateDir, socket: join(runner.directory, 'terminals.sock'), token: join(runner.directory, 'terminals-token'), runtime: join(runner.stateDir, 'terminal-runtime') };
}

/**
 * What the terminal host does, as a number raised only when its own code changes in a way the web relies on (what it
 * answers, how shells run, when it exits). A host keeps running across Tower updates while shells are open; one with
 * this revision is up to date whatever release it came with, so an update does not wait on it.
 */
// 2: a private node-pty copy macOS's temporary cleanup removed is copied again (1.188.1).
// 3: a socket or socket folder that was deleted is opened again, so its shells stay reachable.
export const TERMINAL_HOST_REVISION = 3;

export interface TerminalHostReply {
  protocol: number;
  stateDir: string;
  instance: string;
  version: string;
  /** Absent from hosts before revisions were kept: those are older than every revision. */
  revision?: number;
  result?: unknown;
  error?: { message: string; statusCode: number };
}

export interface TerminalHostOptions {
  stateDir: string;
  terminals: WorkspaceTerminals;
  idleMs?: number;
  onIdle?: () => void | Promise<void>;
  releaseStateLock?: () => Promise<void>;
  /** How often the socket and credential are checked (tests only). */
  keepIntervalMs?: number;
}

/**
 * Owns interactive shells so the execution worker can be replaced without closing them.
 * Only the authenticated web process talks to it; it exits once no shell is left and no web has called for a while.
 */
export async function startTerminalHost(options: TerminalHostOptions) {
  const paths = await terminalHostPaths(options.stateDir);
  const release = options.releaseStateLock ?? await acquireStateLock(paths.runtime, 0);
  const instance = randomUUID();
  let lastRequest = Date.now();
  let closing = false;
  const dispatch = async (method: string, args: unknown[]) => {
    switch (method) {
      case 'ping': return { active: options.terminals.hasActive() };
      case 'create': return options.terminals.create(args[0] as string, args[1], args[2], args[3] as TerminalOwner | undefined);
      case 'list': return options.terminals.list();
      case 'input': return options.terminals.input(args[0] as string, args[1]);
      case 'resize': return options.terminals.resize(args[0] as string, args[1], args[2]);
      case 'close': return options.terminals.close(args[0] as string);
    }
    throw new TowerError('invalid', 'Unknown terminal operation.');
  };
  const host = localHost<TerminalHostReply>({
    label: 'Terminal', files: paths, identity: { protocol: RUNNER_PROTOCOL, stateDir: paths.stateDir, instance, version: APP_VERSION, revision: TERMINAL_HOST_REVISION },
    maxBytes: MAX_RPC_BYTES, keepIntervalMs: options.keepIntervalMs, refusing: () => closing, accepts: request => Array.isArray(request.args),
    stream: (req, res) => {
      const events = req.method === 'GET' && req.url?.match(/^\/terminals\/([0-9a-f-]{36})\/events$/);
      if (!events) return false;
      lastRequest = Date.now();
      const cursor = req.headers['last-event-id'];
      try {
        if (Array.isArray(cursor)) throw new TowerError('invalid', 'Invalid terminal cursor.');
        options.terminals.attach(events[1], sseSink(res), cursor);
      } catch (error) { res.writeHead(statusOf(error) || 500); res.end(); }
      return true;
    },
    run: async ({ method, args }) => {
      const input = args as unknown[];
      // Asking what runs here (a version check, a list) is not using a shell: it never keeps an idle host from exiting.
      // Except the ping that comes before opening a shell: the host must not leave between it and the shell.
      const use = (method !== 'ping' && method !== 'list') || (method === 'ping' && input[0] === 'opening');
      if (use) lastRequest = Date.now();
      try { return await dispatch(method, input) ?? null; } finally { if (use) lastRequest = Date.now(); }
    },
  });
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  const close = async (idle = false) => {
    if (closing) return;
    closing = true;
    clearInterval(idleTimer);
    await host.close();
    try { if (idle) await options.onIdle?.(); } finally { await release(); }
  };
  try {
    await host.open();
    if (options.onIdle) {
      idleTimer = setInterval(() => {
        if (closing || host.pending() || options.terminals.hasActive() || Date.now() - lastRequest < (options.idleMs ?? 30_000)) return;
        void close(true).catch(error => { console.error('Terminal host idle cleanup failed:', error); });
      }, 1000);
      idleTimer.unref();
    }
    return { instance, socketPath: paths.socket, close };
  } catch (error) { await close(); throw error; }
}

export async function runTerminalHost(stateDir: string): Promise<void> {
  const paths = await terminalHostPaths(stateDir);
  const release = await hostLock(paths.runtime);
  if (!release) return;
  const terminals = new WorkspaceTerminals({ keepAliveOnDisconnect: true });
  try {
    await startTerminalHost({ stateDir, terminals, releaseStateLock: release, onIdle: () => { terminals.dispose(); } });
    outliveWeb();
  } catch (error) { terminals.dispose(); await release(); throw error; }
}
