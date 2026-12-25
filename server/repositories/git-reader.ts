import { spawn } from 'node:child_process';
import { findExecutable } from '../providers/discovery.js';

/** `limit` ended a longer output: `output` is its start. */
export interface GitRead { output: Buffer; cut: boolean }
export type ReadOnlyGit = (args: string[], options?: { input?: Buffer; limit?: number }) => Promise<GitRead>;

export class GitReadError extends Error {
  constructor(message: string, readonly reason: 'failed' | 'timeout' | 'cancelled') { super(message); }
}

const TIMEOUT_MS = 10_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
/** What of the owner's own git environment stays: where git and its configuration are, never which repository to use. */
const KEPT = new Set(['GIT_EXEC_PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES']);

function run(file: string, args: string[], env: NodeJS.ProcessEnv, options: { input?: Buffer; limit: number; timeoutMs: number; signal?: AbortSignal }): Promise<GitRead> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new GitReadError('git cancelled', 'cancelled')); return; }
    const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0, stderr = '', stopped: 'cut' | 'timeout' | 'cancelled' | undefined;
    const stop = (why: NonNullable<typeof stopped>) => { stopped ??= why; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const cancelled = () => stop('cancelled');
    options.signal?.addEventListener('abort', cancelled, { once: true });
    const settle = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', cancelled); };
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopped) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > options.limit) stop('cut');
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { if (stderr.length < 8192) stderr += chunk; });
    // best-effort: a git that ended without reading its input says why with its exit status.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
    child.once('error', error => { settle(); reject(new GitReadError(error.message, 'failed')); });
    child.once('close', code => {
      settle();
      if (stopped === 'timeout' || stopped === 'cancelled') reject(new GitReadError(`git ${stopped}`, stopped));
      else if (stopped === 'cut') resolve({ output: Buffer.concat(chunks, size).subarray(0, options.limit), cut: true });
      else if (code === 0) resolve({ output: Buffer.concat(chunks, size), cut: false });
      else reject(new GitReadError(stderr.trim() || `git exited with ${code}`, 'failed'));
    });
  });
}

/**
 * Git for looking at a folder and nothing else, whatever that folder's own configuration asks for: it takes no optional
 * locks, never reaches the network (a partial clone would fetch what is missing), and runs no command the repository
 * names: no fsmonitor, no hooks, no clean, smudge or process filter. Callers that ask for content add `--no-ext-diff
 * --no-textconv`. With its filters off, a filtered file's content is what is on disk, not what git would store.
 */
export async function openReadOnlyGit(cwd: string, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ReadOnlyGit> {
  const source = options.env ?? process.env;
  const file = await findExecutable('git', source) ?? 'git';
  const base: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(source).filter(([name]) => !name.startsWith('GIT_') || KEPT.has(name))),
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C' };
  const safe = ['-C', cwd, '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];
  const git = (extra: string[], env: NodeJS.ProcessEnv): ReadOnlyGit => (args, { input, limit = OUTPUT_LIMIT } = {}) =>
    run(file, [...safe, ...extra, ...args], env, { ...(input ? { input } : {}), limit, timeoutMs: options.timeoutMs ?? TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });

  const plain = git([], base);
  // Exit status 1 means that no filter is configured; what else goes wrong here (no repository) shows in the caller's own commands.
  const names = await plain(['config', '-z', '--name-only', '--get-regexp', '^filter\\.']).then(read => read.output.toString('utf8').split('\0').filter(Boolean),
    (error: GitReadError) => { if (error.reason !== 'failed') throw error; return [] as string[]; });
  const drivers = [...new Set(names.map(name => name.slice(0, name.lastIndexOf('.'))))];
  if (!drivers.length) return plain;
  // An empty command is no command. `-c` cannot carry a name with "=", and git before 2.31 does not know the variables,
  // so both say it, and git itself confirms below that no command is left.
  const settings = drivers.flatMap(driver => [[`${driver}.clean`, ''], [`${driver}.smudge`, ''], [`${driver}.process`, ''], [`${driver}.required`, 'false']] as const);
  const env = { ...base, GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([name, value], index) => [[`GIT_CONFIG_KEY_${index}`, name], [`GIT_CONFIG_VALUE_${index}`, value]])) };
  const quiet = git(settings.filter(([name]) => !name.includes('=')).flatMap(([name, value]) => ['-c', `${name}=${value}`]), env);
  const left = new Map<string, string>();
  for (const entry of (await quiet(['config', '-z', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'])).output.toString('utf8').split('\0').filter(Boolean)) {
    const at = entry.indexOf('\n');
    left.set(at < 0 ? entry : entry.slice(0, at), at < 0 ? '' : entry.slice(at + 1));
  }
  if ([...left.values()].some(Boolean)) throw new GitReadError('git filters cannot be turned off', 'failed');
  return quiet;
}
