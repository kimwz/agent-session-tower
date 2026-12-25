import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import type { HttpMcpServer } from '../../../server/runs/session-mcp.js';
import { listTools } from '../../helpers/tool-endpoint.js';
import { endTurnHost } from '../../helpers/turn-host.js';
import { until } from '../../helpers/until.js';
import { asks, init, NATIVE, OWNER, result, says, SESSION, taken, World } from './fixtures/hosted-worker.js';

/** Real processes start here, which a busy computer takes its time for; no wait of a passing test lasts that long. */
const LIMIT = 60_000;

test('a real worker killed while Claude waits for an approval is replaced, and the turn goes on: same process, same approval, same tools, one end', { timeout: 2 * LIMIT }, async t => {
  const world = await World.open(t, { host: false }), directory = world.session.cwd, home = join(directory, 'home'), transcripts = join(home, '.claude', 'projects', 'fixture');
  await mkdir(transcripts, { recursive: true });
  await mkdir(join(directory, 'tmp'));
  const said = { sessionId: NATIVE, cwd: directory, timestamp: new Date().toISOString(), isSidechain: false, version: '2.1.322' };
  await writeFile(join(transcripts, `${NATIVE}.jsonl`), [{ ...said, type: 'user', uuid: 'said-1', parentUuid: null, message: { role: 'user', content: 'Hello' } },
    { ...said, type: 'assistant', uuid: 'said-2', parentUuid: 'said-1', message: { role: 'assistant', model: 'claude-fixture-1', content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn' } }].map(line => `${JSON.stringify(line)}\n`).join(''));
  // Nothing of this computer's own programs, homes or updates.
  await writeFile(join(directory, 'codex'), '#!/bin/sh\nexit 1\n');
  await chmod(join(directory, 'codex'), 0o700);
  const env = { ...world.env, PATH: `${directory}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), TMPDIR: join(directory, 'tmp'), TOWER_AUTO_UPDATE: 'off' };
  const workers: { child: ChildProcess; closed: Promise<void> }[] = [], paths = await runnerPaths(world.stateDir);
  const web = new DurableRunManager({ stateDir: world.stateDir, pollMs: 10, successorTimeoutMs: 50, startupTimeoutMs: 60_000, spawn: () => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../../server/index.ts', import.meta.url)), '--runner-worker', world.stateDir], { stdio: ['ignore', 'inherit', 'inherit'], env });
    workers.push({ child, closed: new Promise(resolve => child.once('close', () => resolve())) });
  } });
  t.after(() => rm(paths.directory, { recursive: true, force: true }));
  /** Asked again while the worker there is still starting, which it says. */
  const once = <T>(ask: () => Promise<T>) => until(() => ask().catch((error: { disposition?: string }) => { if (error.disposition !== 'not-admitted') throw error; return undefined; }), LIMIT);
  try {
    await web.start();
    await until(() => web.sessionList().some(session => session.id === SESSION), LIMIT);
    const run = await once(() => web.enqueue(SESSION, 'Do the work', {}, OWNER)), claude = await world.claude();
    await claude.open();
    claude.say(init, taken('prompt'), says('Looking.'), asks('ask-1'));
    const shown = () => web.list().find(({ id }) => id === run.id)!, served = () => (web as unknown as { snapshot: { process: { pid: number } } }).snapshot.process.pid;
    await until(() => shown().approvals?.length, LIMIT);

    const seen = new Set<string>();
    web.on('change', () => seen.add(`${shown().status}, ${shown().approvals?.[0]?.id ?? 'nothing'} asked`));
    workers[0]!.child.kill('SIGKILL');
    await workers[0]!.closed;
    // Claude notices nothing of it: a tool it calls now answers once the next worker is there.
    const { mcpServers } = JSON.parse(readFileSync(claude.args[claude.args.indexOf('--mcp-config') + 1]!, 'utf8')) as { mcpServers: Record<string, HttpMcpServer> };
    assert.ok((await listTools(mcpServers.tower_sessions!)).length);
    await until(() => workers[1] && served() === workers[1].child.pid, LIMIT);
    await once(() => web.respondToApproval(run.id, 'ask-1', 'allow'));
    assert.deepEqual([...seen], ['running, ask-1 asked', 'running, nothing asked'].slice(0, seen.size), 'the page never sees it interrupted');
    assert.equal((await claude.got(line => line.type === 'control_response')).response.response.behavior, 'allow');
    claude.say(says('Pushed.'), result());
    await claude.has('ended');
    claude.exit();
    await until(() => shown().status === 'completed', LIMIT);
    assert.equal(shown().output, 'Looking.\n\nPushed.\n\n');
    assert.deepEqual([workers.length, claude.messages(), world.claudes.filter(({ args }) => args.includes('--resume')).length], [2, ['Do the work'], 1]);
  } finally {
    // Before the folders they use are removed. The turn host outlives the workers.
    await web.close();
    for (const { child, closed } of workers) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; }
    await endTurnHost(world.stateDir);
  }
});
