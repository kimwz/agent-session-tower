import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { APP_VERSION } from '../../../shared/app-identity.js';
import { statusOf } from '../../../shared/errors.js';
import { stillRuns } from '../../../server/instance/process-start.js';
import { TurnHostClient, turnHostVersions } from '../../../server/turns/client.js';
import { startTurnHost, TURN_HOST_REVISION, turnHostPaths, type StepRequest, type TurnHostOptions } from '../../../server/turns/host.js';
import type { JournalEntry } from '../../../server/turns/journal.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { post } from '../../helpers/tool-endpoint.js';
import { until } from '../../helpers/until.ts';

const PROVIDER = fileURLToPath(new URL('./fixtures/provider.mjs', import.meta.url));
const SPEC = { command: process.execPath, args: [PROVIDER], env: { PATH: process.env.PATH }, cwd: '/' };
let keys = 0;
/** One step, by its parts; every line for the provider is an object it understands. */
const step = (seen: number, ...parts: Array<object | 'end' | 'stop'>): StepRequest => ({ seen, key: `key-${++keys}`,
  step: parts.map(part => part === 'end' ? { end: true } : part === 'stop' ? { stop: true } : 'note' in part ? { note: part.note } : { in: JSON.stringify(part) }) });
type Failure = Error & { disposition?: string; hostAbsent?: boolean };
const failure = (work: Promise<unknown>) => work.then(() => assert.fail('it was refused'), (error: Failure) => ({ status: statusOf(error), disposition: error.disposition }));

async function fixture(t: TestContext, options: Omit<TurnHostOptions, 'stateDir'> = {}) {
  const stateDir = await temporaryFixture('tower-turn-host-');
  const host = await startTurnHost({ stateDir, killMs: 1, ...options });
  const clients: TurnHostClient[] = [], pids = new Set<number>();
  t.after(async () => {
    for (const client of clients) client.dispose();
    for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch { /* it has ended */ } }
    await host.close();
    await removeTemporaryFixture(stateDir);
  });
  /** One worker; `instance` names it. */
  const worker = async (instance: string) => {
    const client = new TurnHostClient({ stateDir, instance, hostEntry: '/nonexistent/must-not-spawn.js', patienceMs: 5000, ...(options.revision !== undefined ? { revision: options.revision } : {}) });
    clients.push(client);
    await client.attach();
    return client;
  };
  const start = async (client: TurnHostClient, id: string, spec = {}) => { const started = await client.start(id, { ...SPEC, ...spec }); pids.add(started.pid); return started; };
  return { stateDir, host, worker, start, pids, paths: await turnHostPaths(stateDir, options.revision) };
}
/** Reads a process's journal as it grows: `said` are the lines the provider wrote. */
function follow(client: TurnHostClient, id: string, from = 0) {
  const entries: JournalEntry[] = [];
  let failed: Failure | undefined;
  const done = (async () => { for await (const entry of client.read(id, from)) entries.push(entry); })().catch(error => { failed = error; });
  const said = () => entries.flatMap(entry => 'out' in entry ? [JSON.parse(entry.out)] : []);
  const exit = () => entries.flatMap(entry => 'exit' in entry ? [entry.exit] : [])[0];
  return { entries, said, exit, done, failure: () => failed, has: (key: string) => until(() => said().some(line => key in line)), over: () => until(exit) };
}

test('a turn from its first line to its end, and a worker that comes later finds all of it', async t => {
  const f = await fixture(t), first = await f.worker('first');
  assert.ok((await f.start(first, 'run-1', { meta: { run: 'run-1', tools: 'token' } })).pid > 0);
  assert.deepEqual(await f.start(first, 'run-1'), { pid: (await first.list())[0]!.pid, already: true });
  const live = follow(first, 'run-1');
  await live.has('ready');
  await first.record('run-1', step(1, { note: { kind: 'start' } }, { id: 'prompt', lines: 2, stderr: 'a warning' }));
  await until(() => live.said().length === 4);
  first.dispose();

  const next = await f.worker('next');
  await next.record('run-1', step(5, 'end'));
  const all = follow(next, 'run-1');
  assert.deepEqual(await all.over(), { code: 7, signal: null, stderr: 'a warning' });
  assert.deepEqual(all.said(), [{ ready: true }, { took: 'prompt' }, { n: 1 }, { n: 2 }, { ended: true }]);
  assert.deepEqual(all.entries.map(entry => entry.n), all.entries.map((_, at) => at + 1));
  const [held] = await next.list();
  assert.deepEqual({ meta: held!.meta, entries: held!.entries, seen: held!.seen, code: held!.exit?.code }, { meta: { run: 'run-1', tools: 'token' }, entries: all.entries.length, seen: [1, 5], code: 7 });
  await next.forget('run-1');
  await all.done;
  assert.equal(all.failure(), undefined, 'the journal ended');
  assert.deepEqual([await next.list(), readdirSync(f.paths.journals)], [[], []]);
  await next.forget('run-1');
});

test('a step is done once though it is sent twice, also when its answer was lost', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run'), first = step(0, { id: 'once' });
  await live.has('ready');
  await client.record('run', first);
  await client.record('run', first);
  // The first try of `a` does not leave, so `b` would overtake it; and of each, one answer is lost though it was taken.
  const inner = client as unknown as { exchange(...args: unknown[]): Promise<unknown> }, exchange = inner.exchange.bind(client);
  const fates = ['unsent', 'lost', 'answered', 'lost'];
  inner.exchange = async (...args) => {
    const fate = fates.shift();
    if (fate === 'unsent') throw new Error('connect EAGAIN');
    const reply = await exchange(...args);
    if (fate === 'lost') throw Object.assign(new Error('socket hang up'), { sent: true });
    return reply;
  };
  await Promise.all([client.record('run', step(1, { id: 'a' })), client.record('run', step(1, { id: 'b' }, 'end'))]);
  await live.over();
  assert.deepEqual(live.said().map(line => line.took).filter(Boolean), ['once', 'a', 'b']);
  assert.equal((await client.list())[0]!.seen.length, 3);
});

test('a step the host does not answer holds up its own process only', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'one');
  await f.start(client, 'two');
  const inner = client as unknown as { exchange(method: string, args: unknown[]): Promise<unknown> }, exchange = inner.exchange.bind(client);
  let answer = () => {};
  const silent = new Promise<void>(resolve => { answer = resolve; });
  inner.exchange = async (method, args) => { if (args[0] === 'one') await silent; return exchange(method, args); };
  const waits = [client.record('one', step(0, { id: 'a' })), client.record('one', step(0, { id: 'b' }))];
  let stopped = false;
  void client.record('two', step(0, 'stop')).then(() => { stopped = true; });
  // What waited is let go in any case, so a broken order fails here and does not hang.
  try { await until(() => stopped); } finally { answer(); }
  await Promise.all(waits);
});

test('what a failed call says: surely not taken, or unknown', async t => {
  const f = await fixture(t), client = await f.worker('w');
  const refused = { disposition: 'not-admitted' };
  assert.deepEqual(await failure(client.record('nobody', step(0, 'stop'))), { status: 404, ...refused });
  assert.deepEqual(await failure(client.start('run', { ...SPEC, command: '/nonexistent/provider' })), { status: 422, ...refused });
  assert.deepEqual(await client.list(), [], 'without a process there is nothing to hold');
  await f.start(client, 'run');
  assert.deepEqual(await failure(client.record('run', { seen: 0, key: 'x', step: [{ later: true } as never] })), { status: 400, ...refused });
  assert.deepEqual(await failure(client.forget('run')), { status: 409, ...refused });
  const inner = client as unknown as { exchange(...args: unknown[]): Promise<unknown> }, exchange = inner.exchange.bind(client);
  inner.exchange = async (...args) => { await exchange(...args); await f.host.close(); inner.exchange = exchange; throw Object.assign(new Error('socket hang up'), { sent: true }); };
  const lost = await client.record('run', step(0, { id: 'last' })).then(() => assert.fail(), (error: Failure) => error);
  assert.deepEqual([lost.disposition, lost.hostAbsent], ['uncertain', true]);
  const never = await client.record('run', step(0, { id: 'never' })).then(() => assert.fail(), (error: Failure) => error);
  assert.deepEqual([never.disposition, never.hostAbsent], ['not-admitted', true]);
  assert.equal(await client.attach(), undefined);
});

test('the time a call goes on trying counts from its first failure, and a step is tried longest', async t => {
  const f = await fixture(t), client = await f.worker('w');
  let clock = 0, calls = 0;
  t.mock.method(performance, 'now', () => clock);
  const inner = client as unknown as { exchange(...args: unknown[]): Promise<unknown> }, exchange = inner.exchange.bind(client);
  // As when the computer slept while it was asked.
  inner.exchange = async () => { clock += 60_000; inner.exchange = exchange; throw new Error('Turn host response timed out.'); };
  assert.deepEqual(await client.list(), []);
  inner.exchange = async () => { calls++; clock += 1000; throw new Error('Turn host response timed out.'); };
  await assert.rejects(client.list());
  const list = calls;
  await assert.rejects(client.record('run', step(0, 'stop')));
  assert.deepEqual([list, calls - list], [6, 31]);
});

test('a start whose host ended is not done by the next one, where nothing is known of a first process', async t => {
  const f = await fixture(t), client = await f.worker('w');
  const inner = client as unknown as { exchange(...args: unknown[]): Promise<{ result: { pid: number } }> }, exchange = inner.exchange.bind(client);
  let next: Awaited<ReturnType<typeof startTurnHost>> | undefined;
  inner.exchange = async (...args) => {
    inner.exchange = exchange;
    f.pids.add((await exchange(...args)).result.pid);
    await until(() => existsSync(join(f.paths.journals, 'run.jsonl')));
    await f.host.close();
    next = await startTurnHost({ stateDir: f.stateDir });
    // Another turn of this worker attached meanwhile.
    await client.attach();
    throw Object.assign(new Error('socket hang up'), { sent: true });
  };
  t.after(() => next?.close());
  assert.deepEqual(await failure(client.start('run', SPEC)), { status: 404, disposition: 'uncertain' });
  assert.deepEqual(await client.list(), []);
  await f.start(client, 'run');
});

test('lines that no longer reach the process come back as failed, with those behind them, before its end', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await client.record('run', step(0, { id: 'deaf', deaf: true, stay: true }));
  await live.has('deaf');
  // Larger than a pipe holds on any system, so it cannot be taken by the time the next lines are given.
  const lines = step(3, { id: 'x'.repeat(5_000_000) }, { id: 'behind' }), after = step(3, 'end', { id: 'after the end' }, 'stop');
  await client.record('run', lines);
  await client.record('run', after);
  assert.equal((await live.over()).signal, 'SIGKILL');
  const failed = live.entries.flatMap(entry => 'failed' in entry ? [entry.failed] : []);
  assert.deepEqual(new Set(failed.map(line => `${line.key} ${line.line}`)), new Set([`${lines.key} 0`, `${lines.key} 1`, `${after.key} 1`]));
  assert.equal(failed.length, 3);
  assert.ok('exit' in live.entries.at(-1)!);
});

test('of lines given together, the ones the process took before it closed its input are not told as failed', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await live.has('ready');
  // The first is on its way while the others are given, which a pipe would then write at once.
  const lines = step(1, { id: 'x'.repeat(5_000_000) }, { id: 'taken', deaf: 'closed', stay: true }, { id: 'y'.repeat(5_000_000) });
  await client.record('run', lines);
  await live.has('deaf');
  await until(() => live.entries.some(entry => 'sent' in entry));
  assert.deepEqual(live.entries.flatMap(entry => 'failed' in entry ? [entry.failed] : []), [{ key: lines.key, line: 2 }]);
  await client.record('run', step(1, 'stop'));
  await live.over();
});

test('the input is closed and the process stopped in one step; one that ignores SIGTERM ends though the caller is gone', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await client.record('run', step(0, { id: 'stay', stay: true }));
  await live.has('took');
  await client.record('run', step(2, { note: 'limit' }, 'end', 'stop'));
  client.dispose();
  const all = follow(await f.worker('next'), 'run');
  assert.deepEqual(await all.over(), { code: null, signal: 'SIGKILL', stderr: '' });
  assert.deepEqual(all.entries.flatMap(entry => 'step' in entry ? [entry.step] : [])[1], [{ note: 'limit' }, { end: true }, { stop: true }]);
});

test('a stop reaches what the process leaves behind in its group, once its time is over', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, { killMs: 3000 }), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await client.record('run', step(0, { id: 'parent', child: 'beside' }));
  const child = await until(() => live.said().find(line => line.child)?.child as number | undefined);
  f.pids.add(child);
  await client.record('run', step(1, 'stop'));
  assert.equal((await live.over()).code, 0, 'the process itself minds SIGTERM');
  assert.equal(await stillRuns({ pid: child }), true);
  t.mock.timers.tick(3000);
  await until(async () => !await stillRuns({ pid: child }));
});

test('a stopped process has ended though one that left its group still holds its output', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await client.record('run', step(0, { id: 'parent', child: 'apart' }));
  f.pids.add(await until(() => live.said().find(line => line.child)?.child as number | undefined));
  await client.record('run', step(1, 'stop'));
  await live.over();
  await client.forget('run');
});

test('only the worker that attached last is served, and one before it does not come back', async t => {
  const f = await fixture(t), older = await f.worker('older');
  await f.start(older, 'run');
  const reading = follow(older, 'run'), taken = step(0, { id: 'taken' });
  await older.record('run', taken);
  await reading.has('took');
  const newer = await f.worker('newer');
  await reading.done;
  assert.equal(statusOf(reading.failure()), 410, 'its reading ended too');
  const gone = { status: 410, disposition: 'not-admitted' };
  for (const refused of [() => older.attach(), () => older.open(), () => older.start('other', SPEC), () => older.record('run', step(0, 'stop')), () => older.list(), () => older.forget('run'), () => older.serve(1)]) assert.deepEqual(await failure(refused()), gone);
  await older.record('run', taken);
  const live = follow(newer, 'run');
  await newer.record('run', step(3, { id: 'newer' }, 'end'));
  await live.over();
  assert.deepEqual(live.said().flatMap(line => line.took ?? []), ['taken', 'newer']);
});

test('a journal goes on after a broken connection where it stopped', async t => {
  const f = await fixture(t), client = await f.worker('w');
  await f.start(client, 'run');
  const live = follow(client, 'run');
  await live.has('ready');
  const now = performance.now.bind(performance);
  let hours = 0;
  t.mock.method(performance, 'now', () => now() + hours * 3_600_000);
  const { host } = client as unknown as { host: { streams: Set<{ destroy(): void }> } };
  for (const [round, id] of ['a', 'b'].entries()) {
    // Nothing happened for an hour, as while a turn waits for its owner: how long the host may be away counts from now.
    hours++;
    for (const stream of host.streams) stream.destroy();
    await client.record('run', step(0, { id, lines: 1 }));
    await until(() => live.said().length === 3 + 2 * round);
  }
  assert.deepEqual(live.entries.map(entry => entry.n), live.entries.map((_, at) => at + 1));
  const resumed = follow(client, 'run', 4);
  await until(() => resumed.entries.length > 0);
  assert.equal(resumed.entries[0]!.n, 5);
});

test('tool calls reach the worker that serves through one address, and the next one after it', async t => {
  const f = await fixture(t), first = await f.worker('first');
  const serve = async (listener: RequestListener) => {
    const server = createServer(listener);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    return (server.address() as AddressInfo).port;
  };
  const answers = (by: string): RequestListener => (_req, res) => { res.setHeader('connection', 'close').end(JSON.stringify({ by })); };
  const { toolPort } = await first.open();
  const call = () => post({ url: `http://127.0.0.1:${toolPort}/mcp/tower`, headers: {} }, {});
  await first.serve(await serve(answers('first')));
  assert.deepEqual((await call()).body, { by: 'first' });
  // From the moment another worker has the turns, a call waits for it, though the one before said nothing.
  const next = await f.worker('next'), held = call();
  assert.equal((await next.open()).toolPort, toolPort);
  await next.serve(await serve(answers('next')));
  assert.deepEqual((await held).body, { by: 'next' });
});

test('nothing secret is in the journal, nor in what the host says about itself', async t => {
  const f = await fixture(t), client = await f.worker('w');
  const logged = t.mock.method(console, 'error', () => {});
  await f.start(client, 'run', { env: { ...SPEC.env, TOKEN: 'SECRET-env' }, meta: { token: 'SECRET-meta' } });
  const live = follow(client, 'run');
  await client.record('run', { seen: 0, key: 'k', step: [{ in: JSON.stringify({ id: 'thread', token: 'SECRET-line' }), kept: '{"id":"thread"}' }, { end: true }] });
  await live.over();
  assert.deepEqual(live.entries.flatMap(entry => 'step' in entry ? [entry.step] : []), [[{ in: '{"id":"thread"}' }, { end: true }]]);
  const path = join(f.paths.journals, 'run.jsonl');
  assert.doesNotMatch(readFileSync(path, 'utf8'), /SECRET/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(f.paths.journals).mode & 0o777, 0o700);
  assert.equal(logged.mock.callCount(), 0);
});

test('a host no worker has attached to yet says so, and not that another one has the turns', async t => {
  const f = await fixture(t), client = new TurnHostClient({ stateDir: f.stateDir, instance: 'w' });
  t.after(() => client.dispose());
  for (const early of [() => client.list(), () => client.record('run', step(0, 'stop')), () => client.forget('run')]) assert.deepEqual(await failure(early()), { status: 404, disposition: 'not-admitted' });
  const reading = follow(client, 'run');
  await reading.done;
  assert.equal(statusOf(reading.failure()), 404);
});

test("an older revision's host keeps its processes and their journals beside a new one, and both versions stay in use", async t => {
  const older = await fixture(t, { revision: TURN_HOST_REVISION - 1 });
  assert.deepEqual(await turnHostVersions(older.stateDir), [APP_VERSION]);
  const left = await older.worker('w');
  await older.start(left, 'run');
  await follow(left, 'run').has('ready');
  const host = await startTurnHost({ stateDir: older.stateDir });
  t.after(() => host.close());
  const client = new TurnHostClient({ stateDir: older.stateDir, instance: 'w' });
  t.after(() => client.dispose());
  await client.attach();
  assert.deepEqual([(await client.list()).length, (await left.list()).map(held => held.id)], [0, ['run']]);
  assert.deepEqual(readdirSync(older.paths.journals), ['run.jsonl']);
  assert.deepEqual(await turnHostVersions(older.stateDir), [APP_VERSION, APP_VERSION]);
  await host.close();
  assert.deepEqual(await turnHostVersions(older.stateDir), [APP_VERSION]);
  assert.deepEqual((await left.list()).map(held => held.id), ['run']);
});

test('the version of the worker that started a process stays in use for as long as the host holds it', async t => {
  const f = await fixture(t), client = await f.worker('w');
  const inner = client as unknown as { exchange(method: string, args: unknown[]): Promise<unknown> }, exchange = inner.exchange.bind(client);
  // As a worker of another release sends it.
  inner.exchange = (method, args) => exchange(method, method === 'start' ? args.map(value => value === APP_VERSION ? '9.9.9' : value) : args);
  await f.start(client, 'run');
  assert.deepEqual(await turnHostVersions(f.stateDir), [APP_VERSION, '9.9.9']);
  await client.record('run', step(0, 'stop'));
  await follow(client, 'run').over();
  await client.forget('run');
  assert.deepEqual(await turnHostVersions(f.stateDir), [APP_VERSION]);
});

test('the host ends only once it holds nothing, and what a dead one left is removed by the next', async t => {
  const stateDir = await temporaryFixture('tower-turn-idle-');
  t.after(() => removeTemporaryFixture(stateDir));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { journals } = await turnHostPaths(stateDir), { journals: others } = await turnHostPaths(stateDir, TURN_HOST_REVISION + 1);
  for (const folder of [journals, others]) { mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'old.jsonl'), '{}'); }
  const host = await startTurnHost({ stateDir, idleMs: 0 });
  t.after(() => host.close());
  assert.deepEqual([readdirSync(journals), existsSync(others)], [[], false], "another revision's too");
  const client = new TurnHostClient({ stateDir, instance: 'w' });
  t.after(() => client.dispose());
  await client.attach();
  await client.start('run', SPEC);
  const live = follow(client, 'run');
  await live.has('ready');
  t.mock.timers.tick(1000);
  await client.record('run', step(1, 'end'));
  await live.over();
  t.mock.timers.tick(1000);
  assert.equal((await client.status())!.processes, 1, 'its result is not saved yet');
  await client.forget('run');
  t.mock.timers.tick(1000);
  // While it ends it refuses at the door.
  await until(() => client.status().then(status => status === null, () => false));
});
