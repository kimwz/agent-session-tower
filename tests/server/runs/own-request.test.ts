import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import '../../helpers/skip-fsync.js';
import { statusOf } from '../../../shared/errors.js';
import type { Run, Session } from '../../../shared/types.js';
import type { CodexStdioOptions } from '../../../server/runs/codex-stdio.js';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { noteHanded, OwnRequests, requestedRun } from '../../../server/runs/own-requests.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { startRunnerHost } from '../../../server/runs/worker-host.js';
import { SessionService } from '../../../server/sessions/service.js';
import type { SlackService } from '../../../server/slack/service.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.js';
import { externalStorageFixture } from '../remote/external-storage-fixture.js';
import { importFixtureRuns, RunManager } from './sql-fixture.js';

const OWNER = { kind: 'owner' as const };
const own = () => ({ origin: OWNER, requestId: randomUUID() });
const refused = (disposition: string) => (error: { disposition?: string }) => statusOf(error) === 409 && error.disposition === disposition;
/** What the fake Codex does with a turn: says it began, takes the prompt without a word, or cannot be opened. */
type Codex = 'starts' | 'silent' | 'broken';

/** A worker over a real database with a fake Codex, asked the way the web asks it; `restart` puts the next worker over what it saved. */
async function worker(t: TestContext) {
  const directory = await temporaryFixture('tower-own-request-'), stateDir = join(directory, 'state');
  const session = (id: string): Session => ({ id: `codex:${id}`, nativeId: id, provider: 'codex', title: 'fixture', cwd: directory, project: 'fixture', status: 'idle', statusReason: '',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true });
  const known = [1, 2, 3, 4].map(index => session(`10000000-0000-4000-8000-00000000000${index}`));
  const sessions = new SessionService({ codexHome: join(directory, 'codex'), claudeHome: join(directory, 'claude'),
    inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  sessions.list = () => known.map(item => ({ ...item }));
  sessions.get = id => sessions.list().find(item => item.id === id);
  let serving: Awaited<ReturnType<typeof serve>> | undefined;
  const paths = await runnerPaths(stateDir);
  // Hooks run in the order they were added: this one ends what writes before the storage's own closes it.
  t.after(async () => { await serving?.close(); sessions.stop(); });
  const sql = await externalStorageFixture(t, stateDir);
  t.after(async () => { await rm(paths.directory, { recursive: true, force: true }); await removeTemporaryFixture(directory); });
  await importFixtureRuns(sql.storage);
  const prompts: string[] = [];
  let codex: Codex = 'starts';
  const openCodexStdio = async (options: CodexStdioOptions) => {
    if (codex === 'broken') throw new Error('Codex cannot be opened.');
    const says = codex === 'starts';
    let over = () => {};
    const done = new Promise<void>(resolve => { over = resolve; });
    const end = () => { options.onFinished({ status: 'cancelled' }); over(); };
    return { done, close: over, cancel: async () => end(), respondToApproval: async () => {}, start: async () => {
      await options.onSession?.(options.threadId ?? randomUUID());
      prompts.push(options.prompt);
      if (says) options.onStarted?.('turn', new Date().toISOString());
    } };
  };
  /** Messages whose Slack approval was read; each time could send something. */
  const approvals: string[] = [];
  const slack = { on: () => undefined, off: () => undefined, sessionWorkflow: () => undefined, sessionThread: () => undefined, coordinatorSessionIds: () => [], withOwnerTurnAdmission: <T>(run: () => Promise<T>) => run(),
    ownerChat: async (_id: string, message: string) => { approvals.push(message); return { prompt: message }; } } as unknown as SlackService;
  const serve = async () => {
    const runs = new RunManager({ stateDir, storage: sql.storage, getSession: id => sessions.get(id), refreshSessions: async () => {}, pollMs: 10, findExecutable: async () => '/fixture/codex',
      spawnProcess: () => { throw new Error('No process starts in this fixture.'); }, openCodexStdio });
    await runs.start();
    const host = await startRunnerHost({ stateDir, sessions, runs, slack }), client = new DurableRunManager({ stateDir, pollMs: 10 });
    await client.start();
    return { runs, client, close: async () => { await client.close(); await host.close(); await runs.close(); } };
  };
  serving = await serve();
  return {
    ids: known.map(item => item.id), directory, prompts, approvals,
    get client() { return serving!.client; },
    get runs() { return serving!.runs; },
    /** From here on Codex behaves this way. */
    with(next: Codex) { codex = next; },
    async restart() { await serving!.close(); serving = undefined; serving = await serve(); },
    run: (id: string) => serving!.runs.list().find(item => item.id === id)!,
  };
}

test('a message sent twice, at the same time or later, is one run, one prompt and one reading of its Slack approval', async t => {
  const f = await worker(t), [chat] = f.ids, asked = own();
  const [first, second] = await Promise.all([f.client.enqueue(chat, 'hello', {}, asked), f.client.enqueue(chat, 'hello', {}, asked)]);
  await until(() => f.run(first.id).startedAt);
  const third = await f.client.enqueue(chat, 'hello', {}, asked);
  assert.deepEqual([second.id, third.id, third.status], [first.id, first.id, 'running']);
  assert.deepEqual([f.prompts, f.approvals, f.runs.list().length], [['hello'], ['hello'], 1]);
  for (const run of [first, third, ...f.client.list(), f.run(first.id)]) assert.equal('request' in run, false, 'the ID stays in the worker');
});

test('an ID names one request of one caller', async t => {
  const f = await worker(t), [chat, other] = f.ids, asked = own();
  const first = await f.client.enqueue(chat, 'hello', {}, asked);
  await assert.rejects(f.client.enqueue(chat, 'something else', {}, asked), refused('not-admitted'));
  await assert.rejects(f.client.enqueue(other, 'hello', {}, asked), refused('not-admitted'));
  await assert.rejects(f.client.create({ provider: 'codex', cwd: f.directory, prompt: 'hello' }, asked), refused('not-admitted'));
  await assert.rejects(f.client.enqueue(chat, 'hello', {}, { ...asked, origin: { kind: 'agent' } }), refused('not-admitted'), 'nobody else is answered with the owner’s run');
  assert.deepEqual(f.runs.list().map(run => run.id), [first.id]);
});

test('without an ID the same words are another message, as before', async t => {
  const f = await worker(t), [chat] = f.ids;
  const first = await f.client.enqueue(chat, 'hello', {}, { origin: OWNER }), second = await f.client.enqueue(chat, 'hello', {}, { origin: OWNER });
  assert.notEqual(first.id, second.id);
});

test('a new session started twice is one session', async t => {
  const f = await worker(t), asked = own(), input = { provider: 'codex' as const, cwd: f.directory, prompt: 'begin' };
  const [first, second] = await Promise.all([f.client.create(input, asked), f.client.create(input, asked)]);
  await until(() => f.run(first.run.id).startedAt);
  const third = await f.client.create(input, asked);
  assert.deepEqual([second, third].map(item => [item.session.id, item.run.id]), [[first.session.id, first.run.id], [first.session.id, first.run.id]]);
  assert.deepEqual(f.prompts, ['begin']);
});

test('what never reached Codex is sent anew, and what may have is not', async t => {
  const f = await worker(t), [failing, stopped, silent] = f.ids;
  f.with('broken');
  const broken = own(), failed = await f.client.enqueue(failing, 'hello', {}, broken);
  await until(() => f.run(failed.id).status === 'error');
  f.with('starts');
  const again = await f.client.enqueue(failing, 'hello', {}, broken);
  assert.notEqual(again.id, failed.id);
  assert.equal((await f.client.enqueue(failing, 'hello', {}, broken)).id, again.id, 'from then on that one is the request');

  const holding = await f.client.enqueue(stopped, 'first', {}, own());
  await until(() => f.run(holding.id).startedAt);
  const waiting = own(), queued = await f.client.enqueue(stopped, 'next', {}, waiting);
  await f.client.cancel(queued.id);
  assert.equal(f.run(queued.id).status, 'cancelled');
  assert.notEqual((await f.client.enqueue(stopped, 'next', {}, waiting)).id, queued.id, 'stopped while it waited');

  f.with('silent');
  const lost = own(), taken = await f.client.enqueue(silent, 'deploy', {}, lost);
  await until(() => f.prompts.includes('deploy'));
  assert.equal((await f.client.enqueue(silent, 'deploy', {}, lost)).id, taken.id, 'while it runs it is that run');
  await f.client.cancel(taken.id);
  await until(() => f.run(taken.id).status === 'cancelled');
  assert.equal(f.run(taken.id).startedAt, undefined);
  await assert.rejects(f.client.enqueue(silent, 'deploy', {}, lost), refused('uncertain'));
  assert.equal(f.prompts.filter(prompt => prompt === 'deploy').length, 1);
});

test('a message taken back is the answer to its request, sent again late, and the next worker does not start it', async t => {
  const f = await worker(t), [chat, silent] = f.ids, asked = own();
  const holding = await f.client.enqueue(chat, 'first', {}, own());
  await until(() => f.run(holding.id).startedAt);
  const waiting = await f.client.enqueue(chat, 'next', {}, asked);
  await until(() => f.client.list().find(run => run.id === waiting.id)?.editable);
  assert.equal((await f.client.takeBack(waiting.id)).status, 'cancelled');
  assert.equal((await f.client.takeBack(waiting.id)).status, 'cancelled', 'the same answer for one that was lost');
  assert.deepEqual([(await f.client.enqueue(chat, 'next', {}, asked)).id, f.run(waiting.id).status], [waiting.id, 'cancelled'], 'its words are in a composer: they do not wait a second time');
  await f.restart();
  assert.equal(f.run(waiting.id).status, 'cancelled');
  assert.equal((await f.client.takeBack(waiting.id)).status, 'cancelled', 'the next worker answers the same');
  assert.equal((await f.client.enqueue(chat, 'next', {}, asked)).id, waiting.id);
  assert.deepEqual(f.prompts, ['first']);
  const corrected = await f.client.enqueue(chat, 'next', {}, own());
  await until(() => f.run(corrected.id).startedAt);
  assert.deepEqual([corrected.id === waiting.id, f.prompts], [false, ['first', 'next']]);

  // Codex took this one without a word and it was stopped then: it may have run, so it was not taken back.
  f.with('silent');
  const lost = await f.client.enqueue(silent, 'deploy', {}, own());
  await until(() => f.prompts.includes('deploy'));
  await f.client.cancel(lost.id);
  await until(() => f.run(lost.id).status === 'cancelled');
  await assert.rejects(f.client.takeBack(lost.id), error => statusOf(error) === 409);
});

test('a restarted worker still knows them, and does nothing again that the restart cut off', async t => {
  const f = await worker(t), [running, silent, waiting] = f.ids, asked = { running: own(), silent: own(), waiting: own(), created: own() };
  const input = { provider: 'codex' as const, cwd: f.directory, prompt: 'begin' };
  const first = await f.client.enqueue(running, 'hello', {}, asked.running), created = await f.client.create(input, asked.created);
  await until(() => f.run(first.id).startedAt && f.run(created.run.id).startedAt);
  const holding = await f.client.enqueue(waiting, 'first', {}, own());
  await until(() => f.run(holding.id).startedAt);
  const queued = await f.client.enqueue(waiting, 'next', {}, asked.waiting);
  f.with('silent');
  await f.client.enqueue(silent, 'deploy', {}, asked.silent);
  await until(() => f.prompts.includes('deploy'));
  await f.restart();
  f.with('starts');
  await assert.rejects(f.client.enqueue(running, 'hello', {}, asked.running), refused('uncertain'));
  await assert.rejects(f.client.create(input, asked.created), refused('uncertain'));
  await assert.rejects(f.client.enqueue(silent, 'deploy', {}, asked.silent), refused('uncertain'));
  assert.notEqual((await f.client.enqueue(waiting, 'next', {}, asked.waiting)).id, queued.id, 'it only waited, and the restart ended it');
});

/** The latest run a request made, as its record says it ended. */
const made = (fields: Partial<Run>, handed?: true): Run => ({ id: 'run', sessionId: 'codex:1', prompt: 'x', status: 'error', createdAt: '', output: '', request: { id: 'asked', content: '', ...(handed ? { handed } : {}) }, ...fields });
const at = '2026-12-01T00:00:00.000Z', steering = { targetRunId: 'other', requestedAt: at };
for (const [name, run, answer] of [
  ['waits', made({ status: 'queued' }), 'run'],
  ['waits in the open Codex app', made({ status: 'queued', handedToApp: true }, true), 'run'],
  ['runs', made({ status: 'running' }, true), 'run'],
  ['completed', made({ status: 'completed', startedAt: at }, true), 'run'],
  ['started and failed', made({ startedAt: at }, true), 'uncertain'],
  ['started and was stopped', made({ status: 'cancelled', startedAt: at }, true), 'uncertain'],
  ['was inserted, and it is not known whether that arrived', made({ startedAt: at, steering: { ...steering, state: 'uncertain' } }, true), 'uncertain'],
  ['was handed over without a sign of a start', made({ status: 'cancelled' }, true), 'uncertain'],
  ['was stopped in the queue', made({ status: 'cancelled' }), 'new'],
  ['failed before its start', made({}), 'new'],
] as const) test(`the same request again, when its run ${name}, is answered: ${answer}`, () => {
  const ask = () => requestedRun([made({ id: 'earlier', status: 'cancelled' }), run, { ...run, id: 'another', request: { id: 'else', content: '' } }], 'asked', () => false);
  if (answer === 'uncertain') assert.throws(ask, refused('uncertain'));
  else assert.equal(ask()?.id, answer === 'run' ? 'run' : undefined);
  assert.throws(() => requestedRun([run], 'asked', () => true), refused('uncertain'), 'a save nobody confirmed');
});

test('a run is handed over while it runs or waits in the Codex app, and not once it is back in the queue', () => {
  const run = made({ status: 'running' });
  noteHanded(run);
  assert.equal(run.request!.handed, true);
  noteHanded(Object.assign(run, { status: 'cancelled' }));
  assert.equal(run.request!.handed, true, 'its end changes nothing');
  noteHanded(Object.assign(run, { status: 'queued' }));
  assert.equal(run.request!.handed, undefined);
  noteHanded(Object.assign(run, { handedToApp: true }));
  assert.equal(run.request!.handed, true, 'the open Codex app may take it at any moment');
  delete run.handedToApp;
  noteHanded(run);
  assert.equal(run.request!.handed, undefined);
});

test('a refused request leaves nothing behind, and a run whose session is gone is not started again', async () => {
  const runs: Run[] = [], requests = new OwnRequests(id => runs.find(run => run.request?.id === id)), asked = { origin: OWNER, requestId: 'asked' };
  await assert.rejects(requests.once(asked, 'x', async () => { throw new Error('refused'); }, () => 'again'), /refused/);
  assert.equal(await requests.once(asked, 'x', async once => { runs.push(made({ status: 'queued', request: once.request })); return 'ran'; }, () => 'again'), 'ran');
  assert.equal(await requests.once(asked, 'x', async () => 'ran', () => 'again'), 'again');
  await assert.rejects(requests.once(asked, 'x', async () => 'ran', () => undefined), refused('uncertain'));
});
