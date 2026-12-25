import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { listTools } from '../../helpers/tool-endpoint.js';
import { until } from '../../helpers/until.js';
import { asks, completes, HostedCodex, says, START, TURN } from './fixtures/hosted-codex.js';
import { NATIVE, OWNER, World } from './fixtures/hosted-worker.js';

/** Codex is also started for other questions, which nobody answers here beyond the greeting. */
class Greeting extends HostedCodex { constructor(socket: Socket) { super(socket); void this.answer('initialize', {}).catch(() => { /* it was not even asked that */ }); } }

test('a real worker killed while Codex waits for an approval is replaced, and the turn goes on: same process, same approval, same tools, one end', { timeout: 120_000 }, async t => {
  const world = await World.open(t, { host: false, provider: 'codex', Process: Greeting }), directory = world.session.cwd, home = join(directory, 'home');
  await mkdir(home);
  await mkdir(join(directory, 'tmp'));
  // Nothing of this computer's own programs, homes or updates.
  await writeFile(join(directory, 'claude'), '#!/bin/sh\nexit 1\n');
  await chmod(join(directory, 'claude'), 0o700);
  const env = { ...world.env, PATH: `${directory}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), TMPDIR: join(directory, 'tmp'), TOWER_AUTO_UPDATE: 'off' };
  const workers: { child: ChildProcess; closed: Promise<void> }[] = [], paths = await runnerPaths(world.stateDir);
  const web = new DurableRunManager({ stateDir: world.stateDir, pollMs: 10, successorTimeoutMs: 50, startupTimeoutMs: 60_000, spawn: () => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../../server/index.ts', import.meta.url)), '--runner-worker', world.stateDir], { stdio: ['ignore', 'inherit', 'inherit'], env });
    workers.push({ child, closed: new Promise(resolve => child.once('close', () => resolve())) });
  } });
  t.after(() => rm(paths.directory, { recursive: true, force: true }));
  /** Asked again while the worker there is still starting, which it says. */
  const once = <T>(ask: () => Promise<T>) => until(() => ask().catch((error: { disposition?: string }) => { if (error.disposition !== 'not-admitted') throw error; return undefined; }));
  /** Known only as the parent of the process it started for this test, and looked at again before it is ended. */
  let host: number | undefined;
  const ps = (what: 'ppid' | 'command', pid: number) => { try { return execFileSync('ps', ['-ww', '-o', `${what}=`, '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; /* it has ended */ } };
  const turns = () => world.claudes.filter(process => process.lines.some(line => line.method === 'thread/start')) as HostedCodex[];
  try {
    await web.start();
    const { run } = await once(() => web.create({ provider: 'codex', cwd: directory, prompt: 'Do the work' }, OWNER)), codex = await until(() => turns()[0]);
    host = Number(ps('ppid', codex.pid));
    assert.match(ps('command', host), /--turn-host /, 'its process is the turn host\'s');
    const { config } = await codex.answer('thread/start', { thread: { id: NATIVE, status: { type: 'idle' } }, approvalsReviewer: 'auto_review' });
    await codex.answer('turn/start', { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [] } });
    codex.say(says('m1', 'Looking.'), asks('ask'));
    const shown = () => web.list().find(({ id }) => id === run.id)!, served = () => (web as unknown as { snapshot: { process: { pid: number } } }).snapshot.process.pid;
    const [approval] = await until(() => shown().approvals);

    const seen = new Set<string>();
    web.on('change', () => seen.add(`${shown().status}, ${shown().approvals?.length ?? 0} asked`));
    workers[0]!.child.kill('SIGKILL');
    await workers[0]!.closed;
    codex.say(says('m2', 'Meanwhile.'));
    // Codex notices nothing of it: a tool it calls now answers once the next worker is there.
    const { url, http_headers: headers } = config.mcp_servers.tower_sessions;
    assert.ok((await listTools({ url, headers })).length);
    await until(() => workers[1] && served() === workers[1].child.pid);
    await once(() => web.respondToApproval(run.id, approval!.id, 'allow'));
    assert.deepEqual([...seen], ['running, 1 asked', 'running, 0 asked'].slice(0, seen.size), 'the page never sees it interrupted');
    assert.deepEqual((await codex.got(line => line.id === 'ask')).result, { decision: 'accept' });
    codex.say(says('m3', 'Deployed.'), completes());
    await until(() => shown().status === 'completed');
    assert.equal(shown().output, 'Looking.\n\nMeanwhile.\n\nDeployed.\n\n');
    await until(() => codex.gone);
    assert.deepEqual([workers.length, turns().length, codex.lines.filter(line => line.method === 'turn/start').length], [2, 1, 1]);
  } finally {
    // Before the folders they use are removed. The turn host outlives the workers.
    await web.close();
    for (const { child, closed } of workers) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; }
    if (host && ps('command', host).includes(`--turn-host ${world.stateDir}`)) process.kill(host, 'SIGKILL');
  }
});
