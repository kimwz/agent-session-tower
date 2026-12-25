import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateMcpConfig, removeMcpConfig } from '../../../server/runs/claude-mcp.js';
import { codexMcpServers } from '../../../server/runs/codex-mcp.js';
import { awaitToolServers } from '../../../server/runs/session-mcp.js';

async function folder(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-tool-servers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('a turn waits for a tool server script that is being rebuilt', async t => {
  const entry = join(await folder(t), 'entry.js');
  setTimeout(() => void writeFile(entry, ''), 60);
  await awaitToolServers({ servers: { browser: { command: '/fixture/node', args: [entry, 'general', '/state'] } }, required: false }, { intervalMs: 10 });
  assert.ok(existsSync(entry));
});

test('a browser whose script never appears fails no turn, whatever else that turn cannot do without', async t => {
  const servers = { browser: { command: '/fixture/node', args: [join(await folder(t), 'missing.js'), 'general', '/state'] }, tower_slack: { url: 'http://127.0.0.1:1/mcp/tower_slack', headers: {} } };
  for (const required of [true, false]) await awaitToolServers({ servers, required }, { timeoutMs: 30, intervalMs: 10 });
});

test('only absolute script paths are checked, and never a server of the worker\'s own', async () => {
  await awaitToolServers({ servers: { browser: { command: '/fixture/node', args: ['entry.mjs', '/state'] } }, required: true }, { timeoutMs: 0 });
  await awaitToolServers({ servers: { tower: { url: 'http://127.0.0.1:1/mcp/tower', headers: {} } }, required: true }, { timeoutMs: 0 });
  await awaitToolServers({ required: true }, { timeoutMs: 0 });
});

test('Claude Code and Codex give a server the same time for a call: long, but for a master’s own page tools', async () => {
  const servers = Object.fromEntries(['tower', 'tower_master', 'tower_secrets', 'tower_todos'].map(name => [name, { url: `http://127.0.0.1:1/mcp/${name}`, headers: {} }]));
  for (const master of [true, false]) {
    const config = await privateMcpConfig(servers, master);
    const claude = JSON.parse(await readFile(config.path, 'utf8')).mcpServers as Record<string, { timeout: number }>;
    await config.remove();
    const codex = codexMcpServers(servers, master)!;
    const expected = { tower: 1800, tower_master: master ? 300 : 1800, tower_secrets: 1800, tower_todos: 1800 };
    assert.deepEqual(Object.fromEntries(Object.entries(claude).map(([name, { timeout }]) => [name, timeout / 1000])), expected);
    assert.deepEqual(Object.fromEntries(Object.entries(codex).map(([name, { tool_timeout_sec }]) => [name, tool_timeout_sec])), expected);
  }
});

test('a private configuration that cannot be removed is reported, and holds up nothing', async t => {
  const reports = t.mock.method(console, 'error', () => {}), parent = await folder(t), path = join(parent, 'mcp', 'config.json');
  await mkdir(join(parent, 'mcp'));
  await writeFile(path, '{}');
  await chmod(parent, 0o500);
  await removeMcpConfig(path);
  await chmod(parent, 0o700);
  assert.deepEqual([existsSync(join(parent, 'mcp')), reports.mock.callCount()], [true, 1]);
  await removeMcpConfig(path);
  assert.deepEqual([existsSync(join(parent, 'mcp')), reports.mock.callCount()], [false, 1]);
});
