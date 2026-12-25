import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Run, Session } from '../../shared/types.js';
import { MASTER_TOOL_TIMEOUT_SECONDS } from './subscription.js';

export const CALLER_CAPABILITY_ENV = 'TOWER_CALLER_CAPABILITY';
export const CALLER_CAPABILITY_HEADER = 'X-Tower-Run-Capability';

/** A tool server the provider starts as a program of its own and speaks to over stdio. */
export interface StdioMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
/** One of Tower's own servers, served by this worker over loopback (see mcp/endpoint.ts). */
export interface HttpMcpServer {
  url: string;
  /** Carry the run's capability; never logged. */
  headers: Record<string, string>;
}
/**
 * How long one call to a tool server of the worker may take: Claude Code's own limit for a silent call over stdio, as
 * these once were. Without it Claude Code (2.1.355) and Codex (0.178.0) both end a silent call over HTTP after five
 * minutes, too short for a command run with a secret or a wait for the owner.
 */
export const TOWER_TOOL_TIMEOUT_SECONDS = 1800;
/** What a turn is told for one of these servers, whichever CLI runs it: only a master's page tools have a limit of their own. */
export function toolTimeoutSeconds(server: string, master: boolean): number {
  return master && server === 'tower_master' ? MASTER_TOOL_TIMEOUT_SECONDS : TOWER_TOOL_TIMEOUT_SECONDS;
}
/** Trusted worker configuration; never accepted from a public session request. */
export type SessionMcpServer = StdioMcpServer | HttpMcpServer;
export type SessionMcpServers = Record<string, SessionMcpServer>;

/**
 * Tools Tower attaches to one run. Required tools must reach the turn, so a Codex thread
 * held by the desktop app waits instead of being forwarded there without them.
 * Optional tools are dropped when the turn is forwarded to the desktop app.
 */
export interface RunTools {
  servers?: SessionMcpServers;
  /** Run-scoped reporting credentials, inherited by the provider's command tools. Never persisted. */
  env?: Record<string, string>;
  required: boolean;
  /** For an owner turn: whether Tower's own tools are attached, and if not, why. */
  towerTools?: 'attached' | 'external-input' | 'not-owner-session' | 'remote';
  /** Claude turns: whether Claude in Chrome is this turn's strong-defense browser (`--chrome`); otherwise `--no-chrome`. */
  claudeChrome?: boolean;
}
export const NO_RUN_TOOLS: RunTools = { required: false };

/**
 * Composes the tools of a run; `toolPort` is that of the turn host its process will run in. The worker's own resolver also
 * has what the turns in that host need beyond this worker: where their calls go, and the credentials they were given.
 */
export interface RunToolResolver {
  (run: Run, session: Session, toolPort?: number): RunTools;
  readonly endpoint?: { readonly port?: number; through?(toolPort: number): void };
  readonly credentials?: { ofRun(runId: string): unknown; restore(saved: unknown): void };
}

/** The script a tool server runs, if any (the browsers'; Tower's own are served by this worker); its program is the running Node itself or a packaged build. */
function serverFiles(server: SessionMcpServer): string[] {
  return 'url' in server ? [] : server.args.filter(arg => isAbsolute(arg) && /\.[cm]?[jt]s$/.test(arg));
}

/**
 * Waits while a tool server's script is missing, as it briefly may be while this build is replaced, so a turn does not
 * start with tools that cannot connect. A turn goes on without one that stays missing, and its provider says so: what a
 * turn cannot do without (`required`) is served by this worker.
 */
export async function awaitToolServers(tools: RunTools, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
  const files = [...new Set(Object.values(tools.servers ?? {}).flatMap(serverFiles))];
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  for (;;) {
    if (files.every(file => existsSync(file)) || Date.now() >= deadline) return;
    await delay(options.intervalMs ?? 250);
  }
}
