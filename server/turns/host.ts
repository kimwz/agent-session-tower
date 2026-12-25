import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { APP_VERSION } from '../../shared/app-identity.js';
import { TowerError } from '../../shared/errors.js';
import { acquireStateLock } from '../instance/state-lock.js';
import { localHost, type HostReply } from '../ipc/host.js';
import { hostLock, outliveWeb } from '../ipc/launch.js';
import { MAX_RPC_BYTES, RUNNER_PROTOCOL, runnerPaths } from '../runs/runner-protocol.js';
import { Journal, lineSplitter, type ProcessExit, type StepPart } from './journal.js';
import { openToolPort } from './tool-port.js';

/**
 * What the turn host does, as a number raised when its functions or the journal's own kinds change; the notes in a
 * journal are the workers' business. A host whose processes still run is never replaced, so a worker of another
 * revision starts one of its own beside it: each revision has its own files.
 */
export const TURN_HOST_REVISION = 1;

/** The turn host shares the worker's owner-only socket directory; its lock and journals are in the state directory. */
export async function turnHostPaths(stateDir: string, revision = TURN_HOST_REVISION) {
  const runner = await runnerPaths(stateDir), runtime = join(runner.stateDir, 'turn-runtime', String(revision));
  return { stateDir: runner.stateDir, socket: join(runner.directory, `turns-${revision}.sock`), token: join(runner.directory, `turns-${revision}-token`), runtime, journals: join(runtime, 'journals') };
}

/** The revisions that have run with this state directory. */
export async function turnHostRevisions(stateDir: string): Promise<number[]> {
  const names = await readdir(dirname((await turnHostPaths(stateDir)).runtime)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return []; });
  return names.filter(name => /^\d+$/.test(name)).map(Number);
}

/** `meta` is what a worker needs to know of the process again, such as what its tools may do. */
export interface ProcessSpec { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string; meta?: unknown }
/** A step as a worker sends it: `kept` is what the journal has instead of a line that holds a secret or an image. */
export interface StepRequest { seen: number; key: string; step: Array<Exclude<StepPart, { in: string }> | { in: string; kept?: string }> }
/** `entries` is the journal's last entry, `seen` what each of its steps had seen (see `asHandled`). */
export interface HeldProcess { id: string; pid: number; meta?: unknown; entries: number; bytes: number; seen: number[]; exit?: ProcessExit }
/** `versions`: the releases whose files are in use here, the host's own first. */
export interface TurnHostStatus { versions: string[]; processes: number; memory: number }
export interface TurnHostReply extends HostReply { instance: string; version: string; revision: number }

/** The longest line a provider may write (Codex sends images); without an end it would take the host's memory, and with it every turn. */
const MAX_LINE = 64 * 1024 * 1024;

interface Held {
  child: ChildProcessWithoutNullStreams;
  meta: unknown;
  /** The release of the worker that started it: the process was given paths into that release's files. */
  version: string;
  journal: Journal;
  seen: number[];
  /** The steps taken, so none is done twice. */
  keys: Set<string>;
  /** Lines the pipe has not taken yet. */
  writing: Set<{ key: string; line: number }>;
  exit?: ProcessExit;
}

export interface TurnHostOptions {
  stateDir: string;
  releaseStateLock?: () => Promise<void>;
  /** Without it the host stays. */
  idleMs?: number;
  /** How long a stopped process has to end by itself, and which revision this one says it is (tests only). */
  killMs?: number;
  revision?: number;
}

/**
 * Holds the processes of all turns, their pipes and a journal of what went through them, so the execution worker can
 * end or be replaced while they run. It knows nothing of what the lines mean, and ends no process unless a worker says
 * so. It serves one worker, the last that attached.
 */
export async function startTurnHost(options: TurnHostOptions) {
  const { revision = TURN_HOST_REVISION } = options;
  const paths = await turnHostPaths(options.stateDir, revision);
  const release = options.releaseStateLock ?? await acquireStateLock(paths.runtime, 0);
  const held = new Map<string, Held>();
  const replaced = new Set<unknown>(), readers = new Set<ServerResponse>();
  let worker: unknown, lastUse = Date.now(), closing = false;

  const known = (id: string) => {
    const turn = held.get(id);
    if (!turn) throw new TowerError('not-found', 'The turn host does not hold this process.');
    return turn;
  };
  const start = async (id: string, { command, args, env, cwd, meta }: ProcessSpec, version: string) => {
    const running = held.get(id);
    if (running) return { pid: running.child.pid!, already: true };
    if (!/^[\w-]{1,100}$/.test(id)) throw new TowerError('invalid', 'Invalid process ID.');
    // A group of its own, so a stop reaches what the provider started too.
    const child = spawn(command, args, { cwd, env, detached: true, stdio: 'pipe', shell: false });
    if (child.pid === undefined) throw new TowerError('unprocessable', ((await once(child, 'error'))[0] as Error).message);
    const turn: Held = { child, meta, version, journal: new Journal(join(paths.journals, `${id}.jsonl`)), seen: [], keys: new Set(), writing: new Set() };
    held.set(id, turn);
    // A failed line is told by its own write, an end by `close`; an error nobody listens to would end every turn.
    for (const source of [child, child.stdin, child.stdout, child.stderr]) source.on('error', () => {});
    let stderr = '';
    const lines = lineSplitter((out, cut) => turn.journal.add({ out, ...(cut ? { cut } : {}) }), MAX_LINE);
    child.stdout.on('data', (chunk: Buffer) => lines.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    child.on('close', (code, signal) => {
      lines.end();
      for (const failed of turn.writing) turn.journal.add({ failed });
      turn.writing.clear();
      turn.exit = { code, signal, stderr };
      turn.journal.add({ exit: turn.exit });
    });
    return { pid: child.pid };
  };
  const write = ({ child: { stdin }, writing, journal }: Held, line: string, at: { key: string; line: number }) => {
    // Written after its end, the pipe would drop the lines it still holds as well.
    if (!stdin.writable) { journal.add({ failed: at }); return; }
    writing.add(at);
    stdin.write(`${line}\n`, error => { if (writing.delete(at) && error) journal.add({ failed: at }); });
  };
  /** Ours to the end, whatever becomes of the worker; and to that of the whole group, which may outlive the process itself. */
  const stop = ({ child, exit }: Held) => {
    if (exit) return;
    const signal = (name: NodeJS.Signals) => {
      try { process.kill(-child.pid!, name); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(name); }
    };
    signal('SIGTERM');
    setTimeout(() => {
      signal('SIGKILL');
      // One that left the group may still hold these; without this the process would never count as ended.
      child.stdout.destroy();
      child.stderr.destroy();
    }, options.killMs ?? 3000);
  };
  /** Taken once it is in the journal, and then carried out in order. */
  const record = (id: string, { key, seen, step }: StepRequest) => {
    const turn = known(id);
    if (!step.every(part => ('in' in part && typeof part.in === 'string') || 'note' in part || 'end' in part || 'stop' in part)) throw new TowerError('invalid', 'Unknown step.');
    turn.keys.add(key);
    turn.seen.push(seen);
    turn.journal.add({ seen, key, step: step.map(part => 'in' in part ? { in: part.kept ?? part.in } : part) });
    for (const [line, part] of step.entries()) {
      if ('in' in part) write(turn, part.in, { key, line });
      else if ('end' in part) turn.child.stdin.end();
      else if ('stop' in part) stop(turn);
    }
  };
  const list = (): HeldProcess[] => [...held].map(([id, { child, meta, journal, seen, exit }]) => ({ id, pid: child.pid!, meta, entries: journal.entries, bytes: journal.bytes, seen, ...(exit ? { exit } : {}) }));
  const forget = (id: string) => {
    const turn = held.get(id);
    if (!turn) return;
    if (!turn.exit) throw new TowerError('conflict', 'This process still runs.');
    turn.journal.remove();
    held.delete(id);
  };
  const attach = (instance: unknown) => {
    if (replaced.has(instance)) throw new TowerError('gone', REPLACED);
    if (instance !== worker) {
      if (worker) replaced.add(worker);
      worker = instance;
      tools.serve(null);
      for (const reader of readers) reader.destroy();
    }
    return { toolPort: tools.port };
  };

  const self = randomUUID();
  const host = localHost<TurnHostReply>({
    label: 'Turn', files: paths, identity: { protocol: RUNNER_PROTOCOL, stateDir: paths.stateDir, instance: self, version: APP_VERSION, revision },
    maxBytes: MAX_RPC_BYTES, refusing: () => closing, accepts: request => Array.isArray(request.args),
    stream: (req, res) => {
      const url = new URL(req.url ?? '', 'http://host'), id = req.method === 'GET' && /^\/journals\/([\w-]+)$/.exec(url.pathname)?.[1];
      if (!id) return false;
      const journal = held.get(id)?.journal, gone = worker !== undefined && url.searchParams.get('worker') !== worker;
      if (!journal || gone) { res.writeHead(gone ? 410 : 404).end(); return true; }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).flushHeaders();
      readers.add(res);
      pipeline(journal.read(Number(url.searchParams.get('from'))), res, () => { readers.delete(res); });
      return true;
    },
    run: async ({ method, args, instance }) => {
      const [id, input, version, holder] = args as [string, unknown, string, string];
      // Whoever asks what runs here does not use it.
      if (method === 'ping') return { versions: [...new Set([APP_VERSION, ...[...held.values()].map(turn => turn.version)])], processes: held.size, memory: process.memoryUsage.rss() } satisfies TurnHostStatus;
      lastUse = Date.now();
      if (method === 'attach') return attach(instance);
      // Asked before who asks: a worker that was replaced since then still learns that its step was taken.
      if (method === 'record' && held.get(id)?.keys.has((input as StepRequest).key)) return null;
      if (worker === undefined) throw new TowerError('not-found', 'No execution worker has attached to this turn host yet.');
      if (instance !== worker) throw new TowerError('gone', REPLACED);
      switch (method) {
        case 'start':
          if (holder !== self) throw new TowerError('not-found', 'The turn host this process was to start in has ended.');
          return start(id, input as ProcessSpec, version);
        case 'record': record(id, input as StepRequest); return null;
        case 'list': return list();
        case 'forget': forget(id); return null;
        case 'serve': tools.serve((args as [number | null])[0]); return null;
      }
      throw new TowerError('invalid', 'Unknown turn host operation.');
    },
  });
  let idle: ReturnType<typeof setInterval> | undefined;
  const tools = await openToolPort();
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(idle);
    await Promise.all([host.close(), tools.close()]);
    await release();
  };
  try {
    // Whatever is there was left by a host that ended, and its processes lost their pipes with it; so with any revision's.
    await rm(paths.journals, { recursive: true, force: true });
    for (const other of await turnHostRevisions(options.stateDir)) {
      const { runtime, journals } = await turnHostPaths(options.stateDir, other);
      // Its lock is held meanwhile, so none begins there. One that runs has it already, as this one does.
      // best-effort: a lock that a power loss left unreadable must not keep this host from starting.
      const free = await hostLock(runtime).catch(() => undefined);
      if (free) await rm(journals, { recursive: true, force: true }).finally(free);
    }
    await mkdir(paths.journals, { mode: 0o700 });
    await host.open();
  } catch (error) { await close(); throw error; }
  const { idleMs } = options;
  if (idleMs !== undefined) {
    idle = setInterval(() => {
      if (held.size || host.pending() || Date.now() - lastUse < idleMs) return;
      void close().catch(error => { console.error('Turn host idle cleanup failed:', error); });
    }, 1000);
    idle.unref();
  }
  return { close };
}
const REPLACED = 'Another execution worker has these turns now.';

/** `revision` is what the worker asks for: files replaced under one that runs may hold another by now, which it would not find. */
export async function runTurnHost(stateDir: string, revision: string): Promise<void> {
  if (revision !== String(TURN_HOST_REVISION)) throw new Error(`This build has revision ${TURN_HOST_REVISION} of the turn host, not ${revision}.`);
  const release = await hostLock((await turnHostPaths(stateDir)).runtime);
  if (!release) return;
  outliveWeb();
  await startTurnHost({ stateDir, releaseStateLock: release, idleMs: 30_000 });
}
