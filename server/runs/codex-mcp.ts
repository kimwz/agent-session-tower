import { TOWER_TOOL_TIMEOUT_SECONDS, type SessionMcpServers, type StdioMcpServer } from './session-mcp.js';
import { MASTER_APPROVED_TOOLS, MASTER_TOOL_TIMEOUT_SECONDS } from './subscription.js';
import { TODO_TOOL_NAMES, TODO_TOOLS_SERVER } from '../todo/agent-tools.js';

/** A tool server as Codex's `mcp_servers` config takes it, with the settings Tower adds for its own servers. */
export type CodexMcpServer = (StdioMcpServer | { url: string; http_headers: Record<string, string> }) & {
  tool_timeout_sec?: number;
  tools?: Record<string, { approval_mode: 'approve' }>;
};
export type CodexMcpServers = Record<string, CodexMcpServer>;

/**
 * Tower's tools that Codex calls without an approval review, by the server that offers them. The owner's order
 * (2026-10-16): looking up sessions, asking for a permission and listing secret names must never be stopped by the
 * provider's reviewer. What they lead to stays Tower's to decide: a requested rule or run goes through Tower's own
 * review, a secret's use through its broker. Claude turns get the same tools from the owner's saved rules.
 */
export const CODEX_APPROVED_TOWER_TOOLS: Readonly<Record<string, readonly string[]>> = {
  tower: ['sessions_list', 'sessions_read', 'sessions_search', 'permissions_request', 'permissions_list', 'permissions_run', 'permissions_runResult', 'secrets_list'],
  tower_sessions: ['sessions_list', 'sessions_read', 'sessions_search'],
  tower_secrets: ['secrets_list'],
  // The owner opened the todos to every agent (2026-10-17): reading and changing them needs no review.
  [TODO_TOOLS_SERVER]: TODO_TOOL_NAMES,
};

/**
 * The servers a Codex turn is given. Codex reads per-tool approval only beside a server's definition, so it is added
 * here rather than in the user's Codex config, where it would name a server that has no command outside Tower. Tower's
 * own servers get the time their calls need (TOWER_TOOL_TIMEOUT_SECONDS, a master's tools MASTER_TOOL_TIMEOUT_SECONDS), and
 * a master's turn hands work out without review (MASTER_APPROVED_TOOLS).
 */
export function codexMcpServers(servers: SessionMcpServers | undefined, master: boolean): CodexMcpServers | undefined {
  if (!servers) return undefined;
  return Object.fromEntries(Object.entries(servers).map(([name, server]): [string, CodexMcpServer] => {
    const approved = [...(Object.hasOwn(CODEX_APPROVED_TOWER_TOOLS, name) ? CODEX_APPROVED_TOWER_TOOLS[name]! : []),
      ...(master && Object.hasOwn(MASTER_APPROVED_TOOLS, name) ? MASTER_APPROVED_TOOLS[name]! : [])];
    return [name, {
      ...('url' in server ? { url: server.url, http_headers: server.headers,
        tool_timeout_sec: master && name === 'tower_master' ? MASTER_TOOL_TIMEOUT_SECONDS : TOWER_TOOL_TIMEOUT_SECONDS } : server),
      ...(approved.length ? { tools: Object.fromEntries(approved.map(tool => [tool, { approval_mode: 'approve' as const }])) } : {}),
    }];
  }));
}
