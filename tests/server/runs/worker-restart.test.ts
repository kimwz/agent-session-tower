import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { processIdentity, stillRuns, type ProcessIdentity } from '../../../server/instance/process-start.js';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.ts';
import { startLegacyRunner } from './fixtures/legacy-runner.ts';

type Command = { execPath: string; args: string[] };
type WebOptions = ConstructorParameters<typeof DurableRunManager>[0];
type Content = Parameters<typeof startLegacyRunner>[1];
const EMPTY = { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] };
/** What the web waits before it looks whether its worker has ended; long, so only the test's own clock passes it. */
const SILENCE_MS = 20_000;

/** A process that only stands for a worker's: its pid lives until the test ends it. */
async function stand(t: TestContext): Promise<{ identity: ProcessIdentity; end: () => Promise<void> }> {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  t.after(async () => { child.kill('SIGKILL'); await closed; });
  await new Promise<void>(resolve => child.stdout.once('data', () => resolve()));
  const identity = await processIdentity(child.pid!);
  assert.ok(identity.started, 'the system tells when the stand-in started');
  return { identity, end: async () => { child.kill('SIGKILL'); await closed; } };
}

/**
 * A state folder with fake workers that answer as `process` says, and webs whose waits are read from a clock only the
 * test moves. A web's start command is recorded, and `onSpawn` decides what it starts.
 */
async function fixture(t: TestContext) {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const directory = await temporaryFixture('tower-worker-restart-');
  const stateDir = join(directory, 'state');
  const workers: { close(): Promise<void> }[] = [];
  const webs: DurableRunManager[] = [];
  t.after(async () => {
    await Promise.all(webs.map(web => web.close()));
    await Promise.all(workers.map(worker => worker.close()));
    await removeTemporaryFixture(directory);
  });
  const worker = async (identity?: ProcessIdentity, content: Partial<Content> = {}) => {
    const started = await startLegacyRunner(stateDir, { ...EMPTY, ...(identity ? { process: identity } : {}), ...content });
    workers.push(started);
    return started;
  };
  const web = async (onSpawn: () => void = () => {}, options: Partial<WebOptions> = {}) => {
    const spawned: Command[] = [];
    const client = new DurableRunManager({ stateDir, pollMs: 5, successorTimeoutMs: SILENCE_MS, startupTimeoutMs: 200, ...options, spawn: command => { spawned.push(command); onSpawn(); } });
    webs.push(client);
    const internals = client as unknown as { poll(): Promise<void>; polling: boolean; unreachableSince?: number; recovery?: { nextAt: number }; snapshot?: { instance: string } };
    let polls = 0;
    const poll = internals.poll.bind(client);
    internals.poll = async () => { await poll(); polls++; };
    await client.start();
    return { client, spawned, attached: () => internals.snapshot?.instance, recovery: () => internals.recovery,
      /** The web has noticed the silence, and its clock starts. */
      silent: () => until(() => internals.unreachableSince !== undefined),
      /** The poll underway, if any, has finished. */
      settled: () => until(() => !internals.polling),
      /** The web has looked this many more times. */
      looked: async (count = 5) => { const target = polls + count; await until(() => polls >= target); } };
  };
  return { stateDir, worker, web, pass: (ms: number) => { clock += ms; } };
}

test('a worker whose process has ended is replaced once it has been silent long enough', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  let next: Awaited<ReturnType<typeof f.worker>> | undefined;
  const web = await f.web(() => { void f.worker().then(worker => { next = worker; }); });
  await standIn.end();
  await crashed.close();
  await web.silent();
  await web.looked();
  assert.equal(web.spawned.length, 0, 'a handoff gets its time first');
  f.pass(SILENCE_MS);
  await until(() => next && web.attached() === next.instance);
  assert.equal(web.spawned.length, 1);
  assert.deepEqual(web.spawned[0].args.slice(-2), ['--runner-worker', await realpath(f.stateDir)]);
  await web.looked();
  assert.equal(web.spawned.length, 1, 'the new worker answers: nothing more is started');
});

test('a worker that lives but does not answer is never replaced, however long it is silent', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const hung = await f.worker(standIn.identity);
  const web = await f.web();
  await hung.close();
  await web.silent();
  f.pass(24 * 60 * 60_000);
  await web.looked();
  assert.equal(web.spawned.length, 0);
  assert.equal(web.attached(), hung.instance, 'the web still belongs to that worker');
  await standIn.end();
  await until(() => web.spawned.length === 1);
});

test('a pid that now belongs to a process started at another time proves the worker ended', async t => {
  const f = await fixture(t);
  const other = await stand(t);
  const crashed = await f.worker({ pid: other.identity.pid, started: 'Thu Jan  1 00:00:00 1970' });
  const web = await f.web();
  await crashed.close();
  await web.silent();
  f.pass(SILENCE_MS);
  await until(() => web.spawned.length === 1);
});

test('without proof the worker is left alone: one that never said which process it is, or a start time that cannot be told', async t => {
  const other = await stand(t);
  for (const identity of [undefined, { pid: other.identity.pid }]) await t.test(identity ? 'no start time' : 'an older worker', async t => {
    const f = await fixture(t);
    const worker = await f.worker(identity);
    const web = await f.web();
    await worker.close();
    await web.silent();
    f.pass(24 * 60 * 60_000);
    await web.looked();
    assert.equal(web.spawned.length, 0);
  });
});

test('whether a process still runs: gone, taken over, or not to be told', async t => {
  const standIn = await stand(t);
  assert.equal(await stillRuns(standIn.identity), true);
  assert.equal(await stillRuns({ pid: standIn.identity.pid }), true, 'a pid alone says nothing against it');
  assert.equal(await stillRuns({ ...standIn.identity, started: 'Thu Jan  1 00:00:00 1970' }), false);
  assert.equal(await stillRuns(standIn.identity, async () => undefined), true, 'an unreadable start time proves nothing');
  await standIn.end();
  assert.equal(await stillRuns(standIn.identity), false);
  assert.equal(await stillRuns({ pid: standIn.identity.pid }), false);
});

test('while an update is tried, the worker started in place of one that ended is the previous version’s', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  const web = await f.web(() => {}, { handoffHeld: async () => true, heldWorkerEntry: async () => '/versions/1.0.0/bin/tower.mjs' });
  await standIn.end();
  await crashed.close();
  await web.silent();
  f.pass(SILENCE_MS);
  await until(() => web.spawned.length === 1);
  assert.deepEqual(web.spawned[0].args, ['/versions/1.0.0/bin/tower.mjs', '--runner-worker', await realpath(f.stateDir)]);
});

test('a start that ends before the worker answers is tried again after a pause', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  let next: Awaited<ReturnType<typeof f.worker>> | undefined;
  const web = await f.web(() => { if (web.spawned.length === 2) void f.worker().then(worker => { next = worker; }); });
  await standIn.end();
  await crashed.close();
  await web.silent();
  f.pass(SILENCE_MS);
  await until(() => web.spawned.length === 1);
  f.pass(200);
  await until(() => (web.recovery()?.nextAt ?? 0) > Date.now());
  await web.looked();
  assert.equal(web.spawned.length, 1, 'no second start before the pause');
  f.pass(1000);
  await until(() => next && web.attached() === next.instance);
  assert.equal(web.spawned.length, 2);
});

test('until a new worker answers, pages and the master keep the last state instead of an empty list', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity, { settled: ['run-1'] });
  let next: Awaited<ReturnType<typeof f.worker>> | undefined;
  const web = await f.web(() => { if (web.spawned.length === 2) void f.worker().then(worker => { next = worker; }); });
  await standIn.end();
  await crashed.close();
  await web.silent();
  f.pass(SILENCE_MS);
  await until(() => web.spawned.length === 1);
  assert.equal(web.attached(), crashed.instance);
  assert.deepEqual([...web.client.settledRunIds()], ['run-1']);
  assert.equal(web.client.runnerVersion(), '1.12.3');
  // That start fails after its 200 ms, and the next try is planned.
  f.pass(200);
  await until(() => web.recovery()!.nextAt > 0);
  f.pass(60_000);
  await until(() => next && web.attached() === next.instance);
  assert.deepEqual([...web.client.settledRunIds()], []);
});

test('"update now" reaches only the worker the owner saw, never one that took its place meanwhile', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const capabilities: Content['capabilities'] = ['handoff', 'forceUpdate'];
  const old = await f.worker(standIn.identity, { capabilities });
  let hold: (() => void) | undefined, asked = false;
  const web = await f.web(() => {}, { version: '2.0.0', handoffHeld: () => asked ? new Promise(resolve => { hold = () => resolve(false); }) : Promise.resolve(true) });
  asked = true;
  const forced = assert.rejects(web.client.forceUpdate(), { kind: 'conflict', message: 'Incompatible runner request.' });
  await until(() => hold);
  const release = hold!;
  asked = false;
  await standIn.end();
  await old.close();
  await web.silent();
  const other = await f.worker(undefined, { capabilities });
  await until(() => web.attached() === other.instance);
  release();
  await forced;
});

test('a worker that keeps ending soon after it answers is started again less and less often', async t => {
  const f = await fixture(t);
  const start = async () => { const standIn = await stand(t); return { standIn, worker: await f.worker(standIn.identity) }; };
  // Undefined from the moment a worker is started until it runs: the web keeps the last one's state meanwhile.
  let current: Awaited<ReturnType<typeof start>> | undefined = await start();
  const web = await f.web(() => { current = undefined; void start().then(started => { current = started; }); });
  const attached = async () => { await until(() => current && web.attached() === current.worker.instance); await web.settled(); return current!; };
  /** The attached worker ends; how long after the silence time the next one is started. */
  const pauseAfterEnd = async (starts: number) => {
    const { standIn, worker } = await attached();
    await web.looked();
    await standIn.end();
    await worker.close();
    await web.silent();
    f.pass(SILENCE_MS);
    await until(() => web.spawned.length === starts || web.recovery());
    const pause = web.spawned.length === starts ? 0 : web.recovery()!.nextAt - Date.now();
    f.pass(pause);
    await until(() => web.spawned.length === starts);
    return pause;
  };
  assert.deepEqual([await pauseAfterEnd(1), await pauseAfterEnd(2), await pauseAfterEnd(3)], [0, 2000, 4000]);
  await attached();
  f.pass(60 * 60_000);
  assert.equal(await pauseAfterEnd(4), 0, 'one that served for long is replaced at once again');
});

test('a second web takes the worker another web started in place of the one that ended', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  const web = await f.web();
  await standIn.end();
  await crashed.close();
  await web.silent();
  const started = await f.worker(undefined, { capabilities: ['handoff'] });
  await until(() => web.attached() === started.instance);
  assert.equal(web.spawned.length, 0);
  await until(() => started.methods.includes('requestHandoff'));
});

test('a web that is closing starts no worker', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  const web = await f.web();
  await standIn.end();
  await crashed.close();
  await web.silent();
  // Closed in the middle of the poll that finds the worker ended.
  const internals = web.client as unknown as { credential(): Promise<string> };
  const credential = internals.credential.bind(web.client);
  let closed = false;
  await web.settled();
  internals.credential = async () => { await web.client.close(); closed = true; return credential(); };
  f.pass(SILENCE_MS);
  await until(() => closed);
  await web.settled();
  assert.equal(web.spawned.length, 0);
});

test('a web closed while it looks up which worker to start starts none', async t => {
  const f = await fixture(t);
  const standIn = await stand(t);
  const crashed = await f.worker(standIn.identity);
  let answer: ((entry: undefined) => void) | undefined;
  const web = await f.web(() => {}, { heldWorkerEntry: () => new Promise(resolve => { answer = resolve; }) });
  await standIn.end();
  await crashed.close();
  await web.silent();
  f.pass(SILENCE_MS);
  await until(() => answer);
  await web.client.close();
  answer!(undefined);
  await web.settled();
  assert.equal(web.spawned.length, 0);
});

test('a process that ended but was not collected by its parent has ended', { skip: process.platform !== 'linux' && 'only Linux tells it apart here' }, async t => {
  // The shell's child ends after the shell became another program, which never collects it.
  const parent = spawn('/bin/sh', ['-c', 'sh -c "read line" & echo $!; exec sleep 1000'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<void>(resolve => parent.once('close', () => resolve()));
  t.after(async () => { parent.kill('SIGKILL'); await closed; });
  const pid = Number(await new Promise(resolve => parent.stdout.once('data', data => resolve(String(data).trim()))));
  await until(async () => (await readFile(`/proc/${pid}/stat`, 'utf8')).includes(') Z '));
  const boot = (await processIdentity(process.pid)).started!.split(':')[0];
  const ticks = (await readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1].split(' ')[19];
  assert.equal(await stillRuns({ pid, started: `${boot}:${ticks}` }), false);
});

test('a real worker killed mid-turn is replaced without restarting the web; its turn ends there and is not sent again', { timeout: 120_000 }, async t => {
  const directory = await temporaryFixture('tower-worker-killed-');
  const stateDir = join(directory, 'state');
  for (const name of ['home', 'codex', 'claude']) await mkdir(join(directory, name));
  const paths = await runnerPaths(stateDir);
  const entry = fileURLToPath(new URL('./fixtures/durable-process.ts', import.meta.url));
  const children: { child: ChildProcess; closed: Promise<void> }[] = [];
  const client = new DurableRunManager({ stateDir, pollMs: 10, successorTimeoutMs: 50, startupTimeoutMs: 60_000, spawn: () => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry, '--runner-worker', stateDir], { detached: true, stdio: 'ignore',
      env: { ...process.env, HOME: join(directory, 'home'), CODEX_HOME: join(directory, 'codex'), CLAUDE_CONFIG_DIR: join(directory, 'claude'), FIXTURE_PROVIDER: 'codex', FIXTURE_ROOT: directory } });
    children.push({ child, closed: new Promise(resolve => child.once('close', () => resolve())) });
  } });
  t.after(async () => {
    await client.close();
    for (const { child, closed } of children) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await closed; }
    await removeTemporaryFixture(directory);
    await rm(paths.directory, { recursive: true, force: true });
  });
  await client.start();
  const first = (client as unknown as { snapshot: { instance: string; process: ProcessIdentity } }).snapshot;
  assert.equal(first.process.pid, children[0].child.pid, 'the worker says which process it is');
  const run = await client.enqueue(client.sessionList()[0].id, 'approval-before-crash');
  await until(() => client.list().find(value => value.id === run.id)?.approvals?.length);
  children[0].child.kill('SIGKILL');
  await children[0].closed;
  assert.ok(existsSync(paths.socket), 'a killed worker leaves its socket, credential and lock behind');
  // An error, or cancelled when the kill came before the start of the turn was saved.
  await until(() => ['error', 'cancelled'].includes(client.list().find(value => value.id === run.id)?.status ?? ''), 30_000);
  assert.equal(children.length, 2);
  assert.equal((client as unknown as { snapshot: { process: ProcessIdentity } }).snapshot.process.pid, children[1].child.pid);
  assert.equal((await readFile(join(directory, 'provider-pids.jsonl'), 'utf8')).trim().split('\n').length, 1, 'the turn is not started again');
});
