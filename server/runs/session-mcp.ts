import { access } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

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

/** The script a tool server runs, if any; its program is the running Node itself or a packaged build. Tower's own servers run in this worker. */
function serverFiles(server: SessionMcpServer): string[] {
  return 'url' in server ? [] : server.args.filter(arg => isAbsolute(arg) && /\.[cm]?[jt]s$/.test(arg));
}

/**
 * Waits while a tool server's script is missing, as they briefly may be while this build is replaced, so a turn
 * does not start with tools that cannot connect. Required tools still missing afterwards fail the turn; optional
 * ones are attached anyway and the provider reports them unavailable.
 */
export async function awaitToolServers(tools: RunTools, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
  const files = [...new Set(Object.values(tools.servers ?? {}).flatMap(serverFiles))];
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  for (;;) {
    const missing = (await Promise.all(files.map(file => access(file).then(() => '', () => file)))).filter(Boolean);
    if (!missing.length) return;
    if (Date.now() >= deadline) {
      if (tools.required) throw new Error(`Tower's tools for this turn cannot start: ${missing.join(', ')} is missing.`);
      return;
    }
    await delay(options.intervalMs ?? 250);
  }
}
