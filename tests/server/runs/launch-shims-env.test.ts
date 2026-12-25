import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { RunManager } from './sql-fixture.js';
import type { CodexStdioOptions } from '../../../server/runs/codex-stdio.js';
import type { RunTools } from '../../../server/runs/session-mcp.js';
import { turnEnv } from '../../../server/runs/turn-env.js';

test('every Claude and Codex turn finds the launch shims first in its PATH and knows where their marks go', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-shim-env-'));
  const stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
  const envs: NodeJS.ProcessEnv[] = [];
  const codex: CodexStdioOptions[] = [];
  const launchMarks = { shims: join(stateDir, 'runtime', 'launch-shims'), marks: join(stateDir, 'launch-marks') };
  const manager = new RunManager({ stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, launchMarks,
    env: { PATH: `/usr/bin${delimiter}${launchMarks.shims}${delimiter}/bin`, CLAUDE_CODE_SESSION_ID: 'the-parent-of-tower' },
    findExecutable: async provider => `/fixture/${provider}`,
    spawnProcess: ((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => { envs.push(options.env); throw new Error('Fixtures never start providers.'); }) as never,
    openCodexStdio: async options => { codex.push(options); throw new Error('Fixtures never start providers.'); } });
  await manager.start();
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const settled = async (id: string) => { for (let i = 0; i < 200 && manager.list().find(run => run.id === id)?.status === 'queued'; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  const claude = await manager.create({ provider: 'claude', cwd: directory, prompt: 'x' }, { origin: { kind: 'owner' } });
  await settled(claude.run.id);
  const other = await manager.create({ provider: 'codex', cwd: directory, prompt: 'x' }, { origin: { kind: 'owner' } });
  await settled(other.run.id);
  for (const env of [envs[0]!, codex[0]!.env!]) {
    const path = env.PATH!.split(delimiter);
    assert.equal(path[0], launchMarks.shims);
    assert.equal(path.filter(dir => dir === launchMarks.shims).length, 1);
    assert.equal(env.TOWER_LAUNCH_MARKS, launchMarks.marks);
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined, 'a turn never claims to be started by whatever started Tower');
  }
});

test('a turn keeps long background commands and other accounts\' conversations going, unless the owner set otherwise', t => {
  // This test may itself run in a Tower turn, which has them.
  for (const name of ['BASH_DEFAULT_BACKGROUND_TIMEOUT_MS', 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG', 'CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR']) {
    const own = process.env[name];
    delete process.env[name];
    t.after(() => { if (own !== undefined) process.env[name] = own; });
  }
  const tools = { env: {} } as unknown as RunTools;
  const env = turnEnv({}, false, tools, undefined);
  assert.equal(env.BASH_DEFAULT_BACKGROUND_TIMEOUT_MS, '7200000');
  assert.equal(env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, '1');
  assert.equal(env.CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR, '1');
  assert.equal(turnEnv({}, true, tools, undefined).BASH_DEFAULT_BACKGROUND_TIMEOUT_MS, '7200000', 'the master\'s turns too');
  assert.equal(turnEnv({ BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: '60000' }, false, tools, undefined).BASH_DEFAULT_BACKGROUND_TIMEOUT_MS, '60000');
});

test('a turn reaches the worker\'s own tool servers past the owner\'s proxy, and keeps the owner\'s own exceptions', () => {
  const served = { servers: { tower: { url: 'http://127.0.0.1:1/mcp/tower', headers: {} } }, required: false }, program = { servers: { browser: { command: 'x', args: [] } }, required: false };
  const exceptions = (base: NodeJS.ProcessEnv, tools: RunTools = served) => { const env = turnEnv({ NO_PROXY: undefined, no_proxy: undefined, ...base }, false, tools, undefined); return [env.NO_PROXY, env.no_proxy].filter(value => value !== undefined); };
  assert.deepEqual(exceptions({}), ['127.0.0.1']);
  assert.deepEqual(exceptions({ NO_PROXY: 'corp.example, 10.0.0.0/8' }), ['corp.example,10.0.0.0/8,127.0.0.1']);
  assert.deepEqual(exceptions({ no_proxy: 'corp.example' }), ['corp.example,127.0.0.1', 'corp.example,127.0.0.1']);
  assert.deepEqual(exceptions({ NO_PROXY: 'a', no_proxy: 'b' }), ['a,127.0.0.1', 'b,127.0.0.1']);
  assert.deepEqual([exceptions({ NO_PROXY: '*' }), exceptions({ NO_PROXY: 'localhost,127.0.0.1' })], [['*'], ['localhost,127.0.0.1']]);
  assert.deepEqual(exceptions({ NO_PROXY: 'corp.example' }, program), ['corp.example'], 'a turn without such servers is left as it is');
});

test('a command Tower runs for a conversation gets the shims and the conversation’s bare native id', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-shim-env-'));
  const stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
  const launchMarks = { shims: join(stateDir, 'runtime', 'launch-shims'), marks: join(stateDir, 'launch-marks') };
  const manager = new RunManager({ stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, launchMarks,
    findExecutable: async provider => `/fixture/${provider}`,
    spawnProcess: (() => { throw new Error('Fixtures never start providers.'); }) as never,
    openCodexStdio: async () => { throw new Error('Fixtures never start providers.'); } });
  await manager.start();
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const created = await manager.create({ provider: 'claude', cwd: directory, prompt: 'x' }, { origin: { kind: 'owner' } });
  const session = manager.getSession(created.run.sessionId)!;
  const env = manager.launchEnv(session.id, { PATH: '/usr/bin' });
  assert.equal(env.PATH!.split(delimiter)[0], launchMarks.shims);
  assert.equal(env.TOWER_LAUNCH_MARKS, launchMarks.marks);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, session.nativeId);
  assert.ok(!env.CLAUDE_CODE_SESSION_ID!.includes(':'), 'bare, as the provider itself sets it');
});
