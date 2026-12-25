import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import type { EffortOption, ModelOption } from '../../shared/types.js';
import { providerDirectories } from './discovery.js';
import { CLAUDE_EFFORT_LEVELS, validModelId } from './models.js';

const MAX_OUTPUT = 2 * 1024 * 1024;
/** Usually well under a second; a loaded computer has taken eight. Nothing waits for it. */
const READ_TIMEOUT = 20_000;
/** Claude Code refreshes its own model catalog about hourly. */
const REREAD_AFTER = 60 * 60_000;
const RETRY_AFTER = 10 * 60_000;
/** Claude Code takes a few seconds to end when the network is slow: it may be saving a renewed sign-in. */
const END_WITHIN = 5_000;
type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;

// `claude --effort` levels. Claude Code silently lowers a level the resolved model cannot use.
export const CLAUDE_EFFORTS: readonly EffortOption[] = CLAUDE_EFFORT_LEVELS.map(id => ({ id }));
/**
 * The aliases `claude --model` always takes, each naming the latest model of its family. No versions here: which model an
 * alias selects changes with Claude Code and its catalog, so a version is only ever shown as Claude Code reports it.
 */
export const CLAUDE_ALIASES: readonly ModelOption[] = [['opus', 'Opus'], ['fable', 'Fable'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']]
  .map(([id, label]) => ({ id: id!, label: label!, efforts: [...CLAUDE_EFFORTS] }));
/**
 * The models Claude Code offers, without its "default" row and the older ones it folds away; every alias stays listed.
 * Claude Code does not say a model's default effort here, so none is claimed.
 */
export function parseClaudeModels(response: unknown): ModelOption[] {
  const entries = object(response)?.models;
  const models = new Map<string, ModelOption>();
  for (const entry of Array.isArray(entries) ? entries.slice(0, 100) : []) {
    const item = object(entry);
    if (!item || item.overflow === true || item.value === 'default' || !validModelId(item.value) || typeof item.displayName !== 'string' || !item.displayName.trim()) continue;
    const levels = item.supportsEffort === true && Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels : [];
    const efforts = CLAUDE_EFFORTS.filter(effort => levels.includes(effort.id));
    models.set(item.value, { id: item.value, label: item.displayName.trim().slice(0, 160),
      ...(typeof item.description === 'string' ? { description: item.description.slice(0, 300) } : {}), efforts });
  }
  if (!models.size) throw new Error('Claude Code listed no models.');
  // An alias the environment points elsewhere (ANTHROPIC_DEFAULT_OPUS_MODEL) is left out of the list but still works.
  return [...models.values(), ...CLAUDE_ALIASES.filter(alias => !models.has(alias.id))];
}

/**
 * Asks Claude Code for its model list as the Agent SDK does: the `initialize` control request, and no prompt, so no tokens
 * and no conversation. Safe mode keeps the owner's hooks, plugins and MCP servers from starting; sign-in and model
 * settings still apply. `signal` bounds the wait.
 */
export async function readClaudeModels(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ModelOption[]> {
  signal.throwIfAborted();
  env = { ...env, PATH: providerDirectories(env).join(delimiter) };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  const child = spawn(executable, ['-p', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    // Outside any project, whose settings could name other models.
    { cwd: tmpdir(), env, stdio: 'pipe', shell: false, detached: true });
  child.stderr.resume(); // Native diagnostics can contain private account details.
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  // The whole group: `claude` can be a wrapper script, whose own child would keep the pipes open.
  const end = (signal: NodeJS.Signals) => {
    try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal); else child.kill(signal); } catch { /* best-effort: already exited. */ }
  };
  let aborted: (() => void) | undefined;
  try {
    return await new Promise<ModelOption[]>((resolve, reject) => {
      aborted = () => reject(new Error('Claude Code did not answer in time.'));
      signal.addEventListener('abort', aborted, { once: true });
      child.once('error', reject);
      child.stdin.on('error', reject);
      child.once('close', () => reject(new Error('Claude Code ended without its model list.')));
      let buffer = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data: string) => {
        buffer += data;
        if (buffer.length > MAX_OUTPUT) { reject(new Error('Claude Code answered too much.')); return; }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let event: Json | undefined;
          // The line itself stays out of the message, which is logged.
          try { event = object(JSON.parse(line)); } catch { reject(new Error('Claude Code did not answer in JSON.')); return; }
          try {
            const response = event?.type === 'control_response' ? object(event.response) : undefined;
            if (response?.request_id !== 'tower-models') continue;
            if (response.subtype !== 'success') throw new Error('Claude Code refused to list its models.');
            resolve(parseClaudeModels(response.response));
          } catch (error) { reject(error); }
        }
      });
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'tower-models', request: { subtype: 'initialize' } })}\n`);
    });
  } finally {
    if (aborted) signal.removeEventListener('abort', aborted);
    child.stdin.end();
    end('SIGTERM');
    const kill = setTimeout(() => end('SIGKILL'), END_WITHIN); kill.unref();
    await closed;
    clearTimeout(kill);
  }
}

type Reader = typeof readClaudeModels;
/**
 * The list to show now, read in the background so a slow Claude Code holds nothing else up. Read again after an hour.
 * Another Claude Code build or account forgets the names at once, as they may be wrong there, and is read when allowed.
 */
export class ClaudeModelCatalog {
  models: readonly ModelOption[] = CLAUDE_ALIASES;
  /** The build and account `models` belongs to. */
  private key?: string;
  private next = 0;
  private reading?: Promise<void>;
  private readonly stopping = new AbortController();
  constructor(private readonly options: { onChange: () => void; read?: Reader; now?: () => number;
    /** Runs the reading unless Claude Code is being updated; undefined then. */
    unlessUpdating?: <T>(read: () => Promise<T>) => Promise<T | undefined> }) {}

  /**
   * Reads when due, and only if `mayStart` lets Claude Code start now; a call during a reading joins it, and the next one
   * looks at its own build and account.
   */
  refresh(executable: string, account: string | undefined, env: NodeJS.ProcessEnv, mayStart = true): Promise<void> {
    return this.reading ??= this.readIfDue(executable, account, env, mayStart).finally(() => { this.reading = undefined; });
  }

  private async readIfDue(executable: string, account: string | undefined, env: NodeJS.ProcessEnv, mayStart: boolean): Promise<void> {
    const key = JSON.stringify([await buildOf(executable), account]);
    const signal = this.stopping.signal;
    if (signal.aborted) return;
    if (key !== this.key) { this.key = key; this.next = 0; this.show(CLAUDE_ALIASES); }
    const now = (this.options.now ?? Date.now)();
    // A clock set back never stretches the wait.
    if (!mayStart || now < this.next && this.next - now <= REREAD_AFTER) return;
    try {
      const read = () => (this.options.read ?? readClaudeModels)(executable, env, AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT)]));
      const models = await (this.options.unlessUpdating ?? (read => read()))(read);
      if (!models || signal.aborted) return;
      this.next = now + REREAD_AFTER;
      this.show(models);
    } catch (error) {
      if (signal.aborted) return;
      console.warn(`Claude Code's model list could not be read: ${error instanceof Error ? error.message : String(error)}`);
      this.next = now + RETRY_AFTER;
    }
  }

  private show(models: readonly ModelOption[]): void {
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    if (changed) this.options.onChange();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await this.reading;
  }
}

/** The installed file behind the command; an update replaces it or points the command at another one. */
async function buildOf(executable: string): Promise<string> {
  try { const path = await realpath(executable); return `${path}:${(await stat(path)).mtimeMs}`; }
  catch { return executable; } // best-effort: an unreadable path only means the hourly reading decides
}
