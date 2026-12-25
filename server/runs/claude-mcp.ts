import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPrivateTemporary } from '../temporary/directories.js';
import { TOWER_TOOL_TIMEOUT_SECONDS, type SessionMcpServers } from './session-mcp.js';
import { MASTER_TOOL_TIMEOUT_SECONDS } from './subscription.js';

/** The servers a turn is given, as Claude Code's `--mcp-config` takes them. A server's `timeout` wins over MCP_TOOL_TIMEOUT. */
function claudeMcpServers(servers: SessionMcpServers, master: boolean): Record<string, unknown> {
  const timeout = (master ? MASTER_TOOL_TIMEOUT_SECONDS : TOWER_TOOL_TIMEOUT_SECONDS) * 1000;
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, 'url' in server ? { type: 'http', ...server, timeout } : server]));
}

/**
 * The servers hold the turn's credentials, which an argument would show in the process list, so their configuration goes
 * to a private file (0600 in its own 0700 folder) that lives only as long as the turn.
 */
export async function privateMcpConfig(servers: SessionMcpServers, master: boolean): Promise<{ path: string; bindConsumer(pid: number): Promise<void>; remove: () => Promise<void> }> {
  const temporary = await createPrivateTemporary('mcp');
  const { directory } = temporary;
  const remove = () => temporary.release();
  try {
    await chmod(directory, 0o700);
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify({ mcpServers: claudeMcpServers(servers, master) }), { mode: 0o600, flag: 'wx' });
    return { path, bindConsumer: pid => temporary.bindConsumer(pid), remove };
  } catch (error) { await remove(); throw error; }
}
