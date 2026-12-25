import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { INTERRUPTED } from '../../../server/runs/run-history.js';
import type { HttpMcpServer } from '../../../server/runs/session-mcp.js';
import { turnHostPaths } from '../../../server/turns/host.js';
import { TowerError } from '../../../shared/errors.js';
import { callTool } from '../../helpers/tool-endpoint.js';
import { until } from '../../helpers/until.js';
import { asks, asksForm, asksPin, begins, codexOf, codexWorld, completes, goal, picture, says, SESSION, START, TURN, working } from './fixtures/hosted-codex.js';
import { toolsOf } from './fixtures/hosted-tools.js';
import { OWNER, type World } from './fixtures/hosted-worker.js';

/** Codex's turns in the turn host: what of them is not as with Claude's (see hosted-turns.test.ts) or is their own. */
const opened = async (t: TestContext, options?: { host?: boolean }): Promise<World> => { const world = await codexWorld(t, options); await world.worker(); return world; };
/** The worker dies once it has handled all there is; another one takes over. */
const change = async (world: World): Promise<void> => { await world.caughtUp(); world.now.kill(); await world.worker(); };

const silent = (disposition: 'uncertain' | 'not-admitted') => new TowerError('unavailable', 'No answer came.', { disposition });

// ---- Starting, and who counts it -------------------------------------------------------------------------------------

test('a turn counts as this worker\'s work until its request left; one that never got it is started again, and asks once', async t => {
  const world = await opened(t), run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER), first = await codexOf(world);
  await first.answer('initialize', {});
  await first.got(line => line.method === 'thread/resume');
  await world.reached(manager => manager.get(run.id)?.status === 'running');
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork()], [true, true], 'the next worker would start it again');
  await change(world);
  assert.equal(world.manager.get(run.id)!.status, 'queued');
  const second = await codexOf(world, 2);
  assert.equal(first.gone, true, 'the first is gone before another writes in the conversation');
  await second.open();
  await world.caughtUp();
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork(), world.manager.busy()], [true, false, true]);
  second.say(picture, says('m1', 'Done.'), completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  await until(() => !world.manager.busy());
  assert.deepEqual([world.manager.outlives(run.id), first.asked('turn/start'), second.gone, [...world.ends]], [false, false, true, [[run.id, 1]]]);
});

test('a process whose start was not noted yet is taken for never asked by every later worker, also when the one that stops it dies at once', async t => {
  const world = await opened(t), { client } = world.now;
  // The first worker dies between the start of the process and its first step.
  client.record = async () => new Promise(() => {});
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER), first = await codexOf(world);
  await until(async () => (await world.held()).length);
  world.now.kill();
  const next = world.add();
  next.saves = false;
  const started = next.start();
  await until(() => first.gone);
  next.kill();
  await started;
  await world.worker();
  const second = await codexOf(world, 2);
  await second.open();
  await world.reached(manager => manager.get(run.id)?.status === 'running');
  second.say(completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  assert.deepEqual([world.claudes.length, first.lines, second.lines.filter(line => line.method === 'turn/start').length, world.ends.get(run.id)], [2, [], 1, 1]);
});

test('a turn stopped before its request left is over, whoever hears that its process ended', async t => {
  const world = await opened(t), run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER), codex = await codexOf(world);
  await codex.got(line => line.method === 'initialize');
  await world.caughtUp();
  world.now.saves = false;
  // Nobody hears of this worker's stop any more.
  void world.manager.cancel(run.id).catch(() => {});
  await world.now.manager['hosted'].recorded();
  world.now.kill();
  await until(() => codex.gone);
  await world.worker();
  await world.reached(manager => manager.get(run.id)?.status === 'cancelled');
  await world.forgotten();
  assert.deepEqual([world.claudes.length, world.saved(run.id)!.status, world.ends.get(run.id)], [1, 'cancelled', 1]);
});

test('without a turn host a turn runs in the worker, and ends with it as ever', async t => {
  const world = await opened(t, { host: false }), { run, codex } = await working(world);
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork()], [false, true]);
  codex.say(picture, says('m1', 'Done.'), completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  assert.deepEqual([codex.gone, world.saved(run.id)!.turn, world.manager.ownsWork()], [true, undefined, false]);
});

test('a start the host surely did not take is made in the worker, unless the turn was stopped meanwhile; a program that cannot be started is that error', async t => {
  const world = await opened(t), { client } = world.now, start = client.start.bind(client);
  let refuse!: () => void;
  client.start = () => new Promise((_, reject) => { refuse = () => reject(silent('not-admitted')); });
  const stopped = await world.manager.enqueue(SESSION, 'Do not', {}, OWNER);
  await until(() => refuse);
  const stopping = world.manager.cancel(stopped.id);
  refuse();
  await stopping;
  assert.deepEqual([world.manager.get(stopped.id)!.status, world.claudes.length], ['cancelled', 0]);

  client.start = async () => { throw silent('not-admitted'); };
  const { run, codex } = await working(world);
  assert.equal(world.manager.outlives(run.id), false);
  codex.say(completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');

  client.start = start;
  world.executable = '/nonexistent/codex';
  const failed = await world.manager.enqueue(SESSION, 'Do more', {}, OWNER);
  await world.reached(manager => manager.get(failed.id)?.status === 'error');
  assert.match(world.manager.get(failed.id)!.error!, /ENOENT/);
  assert.deepEqual([world.claudes.length, [...world.ends.values()]], [1, [1, 1, 1]]);
});

test('a new conversation keeps the identity Codex gave it, and its next message goes there', async t => {
  const native = '50000000-0000-4000-8000-0000000000aa', world = await opened(t);
  const { session, run } = await world.manager.create({ provider: 'codex', cwd: world.session.cwd, prompt: 'Begin' }, OWNER), codex = await codexOf(world);
  await codex.answer('initialize', {});
  await codex.answer('thread/start', { thread: { id: native, status: { type: 'idle' } }, approvalsReviewer: 'auto_review' });
  await codex.answer('turn/start', { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [] } });
  await change(world);
  assert.deepEqual([world.manager.get(run.id)!.status, world.manager.nativeSessionId(session.id)], ['running', `codex:${native}`]);
  codex.say({ method: 'turn/completed', params: { threadId: native, turn: { id: TURN, status: 'completed', items: [] } } });
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  await world.manager.enqueue(session.id, 'Go on', {}, OWNER);
  const next = await codexOf(world, 2);
  await next.answer('initialize', {});
  assert.equal((await next.got(line => line.method === 'thread/resume')).params.threadId, native);
});

// ---- What the owner says ---------------------------------------------------------------------------------------------

test('an answer is given once it left; one that did not is refused, and the turn ends as it lost its connection', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  codex.say(asks('ask'));
  const [approval] = await world.reached(manager => manager.get(run.id)?.approvals);
  codex.do({ deaf: true });
  await codex.has('deaf');
  await assert.rejects(world.manager.respondToApproval(run.id, approval.id, 'allow'), /ended before it took this answer/);
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  assert.match(world.manager.get(run.id)!.error!, /EPIPE.* Codex may have received the request/);
});

test('an answer nobody can say was taken is refused and not sent again: the turn is lost with its host', async t => {
  const world = await opened(t), { client } = world.now, { run, codex } = await working(world);
  codex.say(asks('ask'));
  const [approval] = await world.reached(manager => manager.get(run.id)?.approvals), record = client.record.bind(client);
  client.record = async (id, step) => { if (step.key.startsWith('let-go')) return record(id, step); throw silent('uncertain'); };
  await assert.rejects(world.manager.respondToApproval(run.id, approval.id, 'allow'), /ended before it took this answer/);
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  await until(() => codex.gone);
  await world.forgotten();
  assert.deepEqual([world.manager.get(run.id)!.error, world.ends.get(run.id), codex.lines.some(line => line.id === 'ask')], [INTERRUPTED, 1, false]);
});

test('a message Codex refused after its worker died waits again and becomes a turn of its own; one it never answered is not sent again', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  const insert = async (prompt: string, n: number) => {
    const { id } = await world.manager.enqueue(SESSION, prompt, {}, OWNER);
    // Who waited for it is gone with this worker.
    void world.manager.steer(id).catch(() => {});
    await until(() => codex.lines.filter(line => line.method === 'turn/steer').length === n);
    return id;
  };
  const refused = await insert('And this', 1);
  await change(world);
  assert.deepEqual([world.manager.get(refused)!.steering?.state, world.manager.get(run.id)!.status], ['sending', 'running']);
  codex.say({ id: codex.lines.at(-1)!.id, error: { code: -32600, message: 'No active turn to steer.' } });
  await world.reached(manager => manager.get(refused)?.status === 'queued');
  const unanswered = await insert('And that', 2);
  await change(world);
  codex.say(completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  assert.deepEqual([world.manager.get(unanswered)!.steering?.state, world.manager.get(unanswered)!.status], ['uncertain', 'error']);
  const next = await codexOf(world, 2);
  await next.open();
  assert.equal(next.lines.find(line => line.method === 'turn/start')!.params.input[0].text, 'And this');
});

test('a message that surely did not reach Codex waits again and becomes a turn of its own', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  codex.do({ deaf: true });
  await codex.has('deaf');
  const { id } = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  void world.manager.steer(id).catch(() => {});
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  const next = await codexOf(world, 2);
  await next.open();
  assert.equal(next.lines.find(line => line.method === 'turn/start')!.params.input[0].text, 'And this');
});

test('a stop asked for again after a change of workers interrupts nothing twice, and is answered by the same end', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  void world.manager.cancel(run.id).catch(() => {});
  await codex.got(line => line.method === 'turn/interrupt');
  await change(world);
  const stopping = world.manager.cancel(run.id);
  await codex.answer('turn/interrupt', {});
  await world.caughtUp();
  codex.say(completes({ status: 'interrupted' }));
  await stopping;
  assert.deepEqual([world.manager.get(run.id)!.status, codex.lines.filter(line => line.method === 'turn/interrupt').length], ['cancelled', 1]);
});

test('a turn whose run another release ended meanwhile is interrupted, and the run stays as it was', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  await world.caughtUp();
  world.now.kill();
  // What a release that knows no turn host, or no journal of Codex's, does with a run it finds running.
  world.put({ ...world.saved(run.id)!, status: 'error', error: INTERRUPTED, finishedAt: new Date().toISOString() });
  await world.worker();
  await codex.answer('turn/interrupt', {});
  codex.say(completes({ status: 'interrupted' }));
  await until(() => codex.gone);
  await world.forgotten();
  assert.deepEqual([world.manager.get(run.id)!.status, world.manager.get(run.id)!.error], ['error', INTERRUPTED]);
});

// ---- A goal, and an update of Tower ----------------------------------------------------------------------------------

test('a goal goes on in its next turns while Tower changes its worker for an update: nobody asks the turn to wrap up, or waits for it', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  world.manager.holdGoalFollowing(true);
  world.manager.beginUpdateDrain(Date.now() - 1, () => false);
  world.manager.driveUpdateDrain();
  assert.deepEqual([world.manager.updateDrainStatus()?.running, world.manager.ownsWork()], [0, false]);
  codex.say(goal('active'), completes());
  await world.caughtUp();
  await world.manager.pauseTurns();
  codex.say(begins('turn-2'), says('m2', 'Next.', 'turn-2'));
  world.now.kill();
  await world.worker();
  await world.reached(manager => manager.get(run.id)?.output.includes('Next.'));
  codex.say(goal('complete'), completes({ id: 'turn-2', completedAt: START + 20 }));
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  assert.deepEqual([codex.asked('turn/interrupt'), codex.asked('turn/steer'), world.manager.get(run.id)!.finishedAt], [false, false, new Date((START + 20) * 1000).toISOString()]);
});

test('a goal gives way at its next turn\'s end once a new worker that waits for every turn has waited too long', async t => {
  const world = await opened(t), { run, codex } = await working(world);
  world.manager.awaitEveryTurn(true);
  codex.say(goal('active'), completes(), begins('turn-2'), says('m2', 'Next.', 'turn-2'));
  await world.reached(manager => manager.get(run.id)?.output.includes('Next.'));
  world.manager.holdGoalFollowing(true);
  codex.say(completes({ id: 'turn-2', completedAt: START + 20 }));
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
});

// ---- Tools, and what is the owner's alone ----------------------------------------------------------------------------

test('a turn keeps its tools across workers; neither their credentials nor what the owner answered privately is in the journal or the rows', async t => {
  const world = await codexWorld(t);
  await toolsOf(t, world.add(), 'first');
  await world.manager.start();
  const { run, codex } = await working(world);
  const { tower_todos: { url, http_headers: headers } } = codex.lines.find(line => line.method === 'thread/resume')!.params.config.mcp_servers, todos: HttpMcpServer = { url, headers };
  assert.deepEqual(await callTool(todos, 'any'), { value: { by: 'first' } });
  codex.say(asksPin('pin'), asksForm('form'));
  await world.reached(manager => manager.get(run.id)?.approvals?.length === 2);
  await world.manager.respondToApproval(run.id, world.manager.get(run.id)!.approvals![0].id, { answers: { pin: { answers: ['4711-private'] } } });
  await world.caughtUp();
  assert.deepEqual(Object.keys((await world.held())[0]!.meta as object), ['credentials'], 'the host is told no more than the next worker needs');
  world.now.kill();

  await toolsOf(t, world.add(), 'second');
  await world.manager.start();
  assert.deepEqual(await callTool(todos, 'any'), { value: { by: 'second' } });
  await world.manager.respondToApproval(run.id, world.manager.get(run.id)!.approvals![0].id, { action: 'accept', content: { code: '0815-private' } });
  assert.deepEqual((await codex.got(line => line.id === 'form')).result.content, { code: '0815-private' });
  await world.caughtUp();
  const journal = readFileSync(join((await turnHostPaths(world.stateDir)).journals, `${run.id}.jsonl`), 'utf8'), rows = JSON.stringify(world.storage.rows);
  assert.match(journal, /Do the work/);
  for (const secret of [headers.Authorization.slice('Bearer '.length), '4711-private', '0815-private']) assert.deepEqual([journal.includes(secret), rows.includes(secret)], [false, false], secret);
  codex.say(completes());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
});
