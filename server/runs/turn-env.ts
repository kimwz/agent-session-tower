import { delimiter } from 'node:path';
import type { Session } from '../../shared/types.js';
import { providerDirectories } from '../providers/discovery.js';
import { LAUNCH_MARKS_ENV } from '../sessions/launch-marks.js';
import { CALLER_CAPABILITY_ENV, type RunTools } from './session-mcp.js';
import { withoutKeys } from './subscription.js';

/**
 * Folder of the `claude`/`codex` shims put first in every turn's PATH, and where their marks go: a helper the turn starts
 * notes who started it, so it is never shown as the owner's own session even when detached (see launch-marks.ts).
 */
export interface LaunchMarks { shims: string; marks: string }

/** Puts the launch shims first in `env`'s PATH and tells them where to leave their marks. */
export function markLaunches(env: NodeJS.ProcessEnv, launch: LaunchMarks | undefined): void {
  if (!launch) return;
  env.PATH = [launch.shims, ...(env.PATH ?? '').split(delimiter).filter(dir => dir && dir !== launch.shims)].join(delimiter);
  env[LAUNCH_MARKS_ENV] = launch.marks;
}

/**
 * The environment a command run for a conversation gets, so a `claude`/`codex` it starts is recorded as that
 * conversation's own run, as if its agent had started it: the launch shims first on PATH, and the conversation's id.
 */
export function sessionEnv(env: NodeJS.ProcessEnv, session: Session | undefined, launch: LaunchMarks | undefined): NodeJS.ProcessEnv {
  const next = { ...env };
  markLaunches(next, launch);
  // The id the provider itself sets for its own tools: the bare native id, as the shims expect it.
  if (session?.nativeId) next[session.provider === 'codex' ? 'CODEX_THREAD_ID' : 'CLAUDE_CODE_SESSION_ID'] = session.nativeId;
  return next;
}

/**
 * Defaults for Claude Code (2.1.285 and later) under Tower; what the owner set wins.
 * - A background command (a dev server, a long test) is stopped after 30 minutes; this makes it two hours, the most
 *   Claude Code takes without raising the foreground limit too.
 * - A conversation begun with another of the owner's accounts goes on: Tower switches accounts itself.
 * - A finished answer is not a failed turn because automatic mode could not check one of its actions; that action was
 *   refused, and the answer says so.
 */
const CLAUDE_DEFAULTS = { BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: '7200000', CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1', CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: '1' };

/**
 * Keeps a provider's calls to this worker's own tool servers out of the owner's proxy: Claude Code and Codex send even a
 * loopback address there unless it is named. Where both spellings are set, which one is read differs by program.
 */
function withoutProxy(env: NodeJS.ProcessEnv): void {
  for (const [name, other] of [['NO_PROXY', 'no_proxy'], ['no_proxy', 'NO_PROXY']] as const) {
    const hosts = (env[name] ?? env[other] ?? '').split(',').map(host => host.trim()).filter(Boolean);
    if (!hosts.includes('*') && !hosts.includes('127.0.0.1')) env[name] = [...hosts, '127.0.0.1'].join(',');
  }
}

/**
 * A provider turn's environment, the same for Codex and Claude: the provider's folders on PATH, the launch shims first,
 * a caller capability only from the turn's own tools, and no marker of a provider this worker itself may run inside.
 * The master's turns never see API keys (see subscription.ts).
 */
export function turnEnv(base: NodeJS.ProcessEnv | undefined, master: boolean, tools: RunTools, launch: LaunchMarks | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...CLAUDE_DEFAULTS, ...(master ? withoutKeys({ ...process.env, ...base }) : { ...process.env, ...base }) };
  env.PATH = providerDirectories(env).join(delimiter);
  markLaunches(env, launch);
  if (Object.values(tools.servers ?? {}).some(server => 'url' in server)) withoutProxy(env);
  delete env[CALLER_CAPABILITY_ENV];
  Object.assign(env, tools.env);
  // The web server may itself have been started from inside Claude Code.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  return env;
}
