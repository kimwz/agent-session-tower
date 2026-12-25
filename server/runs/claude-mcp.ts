import { chmod, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createPrivateTemporary } from '../temporary/directories.js';
import { toolTimeoutSeconds, type SessionMcpServers } from './session-mcp.js';

/** The servers a turn is given, as Claude Code's `--mcp-config` takes them. */
function claudeMcpServers(servers: SessionMcpServers, master: boolean): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, 'url' in server ? { type: 'http', ...server, timeout: toolTimeoutSeconds(name, master) * 1000 } : server]));
}

/**
 * The servers hold the turn's credentials, which an argument would show in the process list, so their configuration goes
 * to a private file (0600 in its own 0700 folder) that lives only as long as the turn.
 */
export async function privateMcpConfig(servers: SessionMcpServers, master: boolean): Promise<{ path: string; bindConsumer(pid: number): Promise<void>; remove: () => Promise<void> }> {
  const temporary = await createPrivateTemporary('mcp');
  const { directory } = temporary;
  // best-effort: `release` told what failed, and cleaning up must not hide why the turn did not start or how it ended.
  const remove = () => temporary.release().catch(() => {});
  try {
    await chmod(directory, 0o700);
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify({ mcpServers: claudeMcpServers(servers, master) }), { mode: 0o600, flag: 'wx' });
    return { path, bindConsumer: pid => temporary.bindConsumer(pid), remove };
  } catch (error) { await remove(); throw error; }
}

/**
 * For a turn an earlier worker started; that worker's record of the folder goes with the next collection (see
 * TemporaryCollector), as does a folder that cannot be removed now: how the turn ended is told all the same.
 */
export const removeMcpConfig = (path: string): Promise<void> => rm(dirname(path), { recursive: true, force: true })
  .catch(error => { console.error('The private tool configuration of a turn could not be removed:', error); });
