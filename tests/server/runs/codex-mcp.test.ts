import { TODO_TOOLS_SERVER, todoToolList } from '../../../server/todo/agent-tools.js';
import { HOST_TODO_SERVER, HostTodoRequests } from '../../../server/todo/host-tools.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { towerTools } from '../../../server/api/mcp.js';
import { SESSION_TOOL_OPERATIONS, SESSION_TOOLS_SERVER } from '../../../server/api/session-tools.js';
import { CODEX_APPROVED_TOWER_TOOLS, codexMcpServers } from '../../../server/runs/codex-mcp.js';
import { SECRET_TOOLS } from '../../../server/secrets/runtime.js';
import { TOWER_TOOL_TIMEOUT_SECONDS } from '../../../server/runs/session-mcp.js';
import { MASTER_APPROVED_TOOLS, MASTER_TOOL_TIMEOUT_SECONDS } from '../../../server/runs/subscription.js';
import { MASTER_TOOLS } from '../../../server/master/tools.js';
import { HEARTBEAT_TOOLS } from '../../../server/master/heartbeat-tools.js';

const headers = { Authorization: `Bearer ${'a'.repeat(64)}` };
const server = (name: string) => ({ url: `http://127.0.0.1:1/mcp/${name}`, headers });
/** The same server as Codex takes it. */
const given = (name: string, tool_timeout_sec = TOWER_TOOL_TIMEOUT_SECONDS) => ({ url: `http://127.0.0.1:1/mcp/${name}`, http_headers: headers, tool_timeout_sec });
const approved = (...tools: string[]) => Object.fromEntries(tools.map(tool => [tool, { approval_mode: 'approve' }]));

test('Codex calls Tower lookups, permission requests and secret listings without an approval review, and nothing else', () => {
  const servers = codexMcpServers({ tower: server('tower'), tower_sessions: server('sessions'), tower_secrets: server('secrets'), tower_slack: server('slack'), tower_local: server('local'), browser: { command: '/fixture/node', args: ['browser'] } }, false);
  assert.deepEqual(servers, {
    tower: { ...given('tower'), tools: approved('sessions_list', 'sessions_read', 'sessions_search', 'permissions_request', 'permissions_list', 'permissions_run', 'permissions_runResult', 'secrets_list') },
    tower_sessions: { ...given('sessions'), tools: approved('sessions_list', 'sessions_read', 'sessions_search') },
    // Using a secret (secrets_run and the rest) keeps Codex's review.
    tower_secrets: { ...given('secrets'), tools: approved('secrets_list') },
    tower_slack: given('slack'),
    tower_local: given('local'),
    // A program of its own keeps Codex's own limit.
    browser: { command: '/fixture/node', args: ['browser'] },
  });
});

test('the master\'s own tools keep their own time limit, and a turn without tools gets no servers', () => {
  assert.deepEqual(codexMcpServers({ tower_master: server('master') }, true), { tower_master: { ...given('master', MASTER_TOOL_TIMEOUT_SECONDS), tools: approved('session_start', 'session_message', 'master_reply') } });
  assert.deepEqual(codexMcpServers({ tower_master: server('master') }, false), { tower_master: given('master') });
  assert.equal(codexMcpServers(undefined, true), undefined);
});

test('a master\'s Codex turn hands work out without review; the same servers elsewhere keep it', () => {
  const servers = { tower: server('tower'), tower_master: server('master') };
  const lookups = CODEX_APPROVED_TOWER_TOOLS.tower!;
  const master = codexMcpServers(servers, true)!;
  assert.deepEqual(master.tower_master!.tools, approved('session_start', 'session_message', 'master_reply'));
  assert.deepEqual(master.tower!.tools, approved(...lookups, 'autoPrompt_submit'));
  const other = codexMcpServers(servers, false)!;
  assert.equal(other.tower_master!.tools, undefined);
  assert.deepEqual(other.tower!.tools, approved(...lookups));
});

test('every tool a master turn calls without review is one its server offers', () => {
  const offered: Record<string, string[]> = { tower: towerTools().map(tool => tool.name), tower_master: MASTER_TOOLS.map(tool => tool.name) };
  for (const [server, tools] of Object.entries(MASTER_APPROVED_TOOLS)) for (const tool of tools) assert.ok(offered[server]?.includes(tool), `${server} offers ${tool}`);
  assert.ok(!HEARTBEAT_TOOLS.some(tool => MASTER_APPROVED_TOOLS.tower_master!.includes(tool.name)), 'the heartbeat keeps its own two tools');
});

test('every tool Codex calls without review is one its server offers, so a renamed tool cannot fall out silently', async () => {
  const hostTodo = await new HostTodoRequests({ run: () => undefined, excluded: async () => true }).bridge('run', () => true).listTools() as { name: string }[];
  const offered: Record<string, string[]> = {
    tower: towerTools().map(tool => tool.name),
    [SESSION_TOOLS_SERVER]: towerTools(SESSION_TOOL_OPERATIONS).map(tool => tool.name),
    tower_secrets: SECRET_TOOLS.map(tool => tool.name),
    [TODO_TOOLS_SERVER]: todoToolList().map(tool => (tool as { name: string }).name),
    [HOST_TODO_SERVER]: hostTodo.map(tool => tool.name),
  };
  assert.deepEqual(Object.keys(CODEX_APPROVED_TOWER_TOOLS).sort(), Object.keys(offered).sort());
  for (const [server, tools] of Object.entries(CODEX_APPROVED_TOWER_TOOLS)) for (const tool of tools) assert.ok(offered[server]!.includes(tool), `${server} offers ${tool}`);
});
