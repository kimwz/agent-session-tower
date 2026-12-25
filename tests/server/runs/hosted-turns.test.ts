import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { stillRuns } from '../../../server/instance/process-start.js';
import { INTERRUPTED } from '../../../server/runs/run-history.js';
import type { HttpMcpServer } from '../../../server/runs/session-mcp.js';
import { turnHostPaths } from '../../../server/turns/host.js';
import { TowerError } from '../../../shared/errors.js';
import { callTool, post } from '../../helpers/tool-endpoint.js';
import { tickUntil, until } from '../../helpers/until.js';
import { toolsOf } from './fixtures/hosted-tools.js';
import { asks, init, OWNER, result, says, SESSION, taken, World } from './fixtures/hosted-worker.js';

const silent = (disposition: 'uncertain' | 'not-admitted') => new TowerError('unavailable', 'No answer came.', { disposition });

// ---- What goes on, and what is told once -----------------------------------------------------------------------------

test('a process kept for a server outlives workers: its run is told ended once, stays listed, takes the next message and can be stopped', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  // The worker sends what comes of the answer, and dies before the run's end is saved.
  world.now.saves = false;
  claude.say({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture-1', content: [{ type: 'tool_use', id: 'call-server', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } },
    { type: 'system', subtype: 'task_started', task_id: 'server', task_type: 'local_bash', tool_use_id: 'call-server', description: 'npm run dev' }, says('It runs.'), result());
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  await world.caughtUp();
  world.now.kill();
  assert.equal(world.saved(run.id)!.status, 'running');

  // A hundred runs that ended later do not push out the one whose process lives.
  const later = new Date(Date.now() + 60_000).toISOString();
  for (let i = 0; i < 120; i++) world.put({ id: `other-${i}`, sessionId: 'claude:other', prompt: '', output: '', createdAt: later, finishedAt: later, status: 'completed' });
  await world.worker();
  assert.equal(world.manager.get(run.id)?.status, 'completed');
  assert.match(world.manager.get(run.id)!.output, /It runs\.[^]*1 background task keeps running/);
  assert.equal(world.ends.get(run.id), 1);
  assert.deepEqual([world.manager.keepsProcess(), world.manager.outlives(run.id), world.manager.busy(), world.manager.ownsWork()], [true, true, true, false]);

  // The next message is a turn of its own there, whichever worker sends it and whichever hears of it.
  const next = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await claude.got(line => line.uuid === next.id);
  await world.caughtUp();
  world.now.kill();
  await world.worker();
  assert.deepEqual([world.manager.get(next.id)!.status, world.manager.servingRun(run.id)?.id], ['running', next.id]);
  claude.say(taken(next.id, 'And this'), says('Done too.'), result());
  await world.reached(manager => manager.get(next.id)?.status === 'completed');
  assert.match(world.manager.get(next.id)!.output, /^Done too\./);
  world.now.kill();
  await world.worker();
  await world.manager.cancel(next.id);
  await until(() => claude.gone);
  await world.forgotten();
  assert.deepEqual([[...world.ends], world.claudes.length], [[[run.id, 1], [next.id, 1]], 1]);
  await until(() => !world.manager.busy());
});

test('a stop that was taken ends the process, also when the worker dies at once and the process ignores it', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  claude.do({ stubborn: true });
  await claude.has('stubborn');
  await world.manager.cancel(run.id);
  world.now.kill();
  await until(() => claude.gone);
  await world.worker();
  await world.forgotten();
  assert.deepEqual([world.manager.get(run.id)!.status, world.saved(run.id)!.turn?.ended, world.ends.get(run.id)], ['cancelled', true, 1]);
});

test('a turn whose run another release ended meanwhile is stopped, and the run stays as it was', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  await world.caughtUp();
  world.now.kill();
  // What a release that knows no turn host does with a run it finds running.
  world.put({ ...world.saved(run.id)!, status: 'error', error: INTERRUPTED, finishedAt: new Date().toISOString() });
  await world.worker();
  await until(() => claude.gone);
  await world.forgotten();
  assert.deepEqual([world.manager.get(run.id)!.status, world.manager.get(run.id)!.error], ['error', INTERRUPTED]);
});

test('a message behind a turn that goes on waits also while the next worker does not know the conversation yet', async t => {
  const world = await World.open(t);
  await world.worker();
  const { claude } = await world.working(), waits = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await world.caughtUp();
  world.now.kill();
  let known = false;
  await world.worker({ getSession: id => known && id === SESSION ? world.session : undefined });
  await world.manager['queue'].pump();
  assert.equal(world.manager.get(waits.id)!.status, 'queued');
  known = true;
  claude.say(says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  const next = await world.claude(2);
  await next.open();
  assert.deepEqual(next.messages(), ['And this']);
});

test('a scheduled continuation and a message that wait for a conversation go on waiting while its turn does, however late', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  const waits = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await world.caughtUp();
  world.now.kill();
  const at = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const { sessionId, createdAt } = world.saved(run.id)!;
  world.put({ id: 'late', sessionId, createdAt, prompt: 'Look again', output: '', status: 'queued', origin: { kind: 'owner' }, scheduled: { at, afterRunId: run.id } });
  await world.worker();
  assert.deepEqual([world.manager.get(waits.id)!.status, world.manager.get('late')!.status], ['queued', 'queued']);
  claude.say(says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  const next = await world.claude(2);
  await next.open();
  assert.deepEqual(next.messages(), ['And this']);
});

test('a scheduled continuation keeps to its time again once the worker that took it over takes work itself', async t => {
  const world = await World.open(t), AFTER = randomUUID();
  await world.worker();
  world.put({ id: 'later', sessionId: SESSION, createdAt: new Date().toISOString(), prompt: 'Look again', output: '', status: 'queued', origin: { kind: 'owner' }, scheduled: { at: new Date(Date.now() + 3_600_000).toISOString(), afterRunId: AFTER } });
  world.now.kill();
  const kept = () => (world.saved('later') as unknown as { keepQueued?: boolean }).keepQueued;
  const { manager } = world.add();
  // As a worker starts: until its storage is released, another one may still have to take its place.
  manager.holdStorage();
  await world.now.start();
  assert.equal(kept(), true);
  manager.releaseStorage();
  await manager.flushState();
  assert.equal(kept(), undefined);
  world.now.kill();
  // This computer was off for hours meanwhile.
  world.put({ ...world.saved('later')!, scheduled: { at: new Date(Date.now() - 5 * 3_600_000).toISOString(), afterRunId: AFTER } });
  await world.worker();
  assert.equal(world.manager.get('later')!.status, 'cancelled');
});

test('a picture goes to Claude and is not in the journal, from which the next worker goes on all the same', async t => {
  const world = await World.open(t);
  await world.worker();
  const data = Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(3 << 20)]).toString('base64');
  const run = await world.manager.enqueue(SESSION, 'Look at this', { attachments: [{ name: 'picture.jpg', mimeType: 'image/jpeg', data }] }, OWNER), claude = await world.claude();
  await claude.open();
  assert.equal(claude.lines.at(-1)!.message.content[1].source.data === data, true);
  await world.caughtUp();
  world.now.kill();
  await world.worker();
  claude.say(init, taken('prompt'), says('A picture.'));
  await world.reached(manager => manager.get(run.id)!.output.includes('A picture.'));
  const journal = readFileSync(join((await turnHostPaths(world.stateDir)).journals, `${run.id}.jsonl`), 'utf8');
  assert.match(journal, /Look at this/);
  assert.ok(journal.length < 10_000, `${journal.length} characters`);
  claude.say(result());
  await claude.has('ended');
  claude.exit();
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
});

test('a worker whose start is over shows all its turns had come to before it, also after their last step', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  await world.caughtUp();
  world.now.kill();
  const next = world.add(), read = next.client.read.bind(next.client);
  await next.client.attach();
  const { entries } = (await world.held())[0]!;
  claude.say(says('Looking.'), asks('ask-1'));
  await until(async () => (await world.held())[0]!.entries === entries + 2);
  // However slowly they come.
  next.client.read = async function* (id, from) { for await (const entry of read(id, from)) { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); yield entry; } };
  await next.start();
  assert.deepEqual([next.manager.get(run.id)!.output, next.manager.get(run.id)!.approvals?.map(({ id }) => id)], ['Looking.\n\n', ['ask-1']]);
});

test('a message Claude took while no worker was there is delivered, however long ago it was sent', async t => {
  const world = await World.open(t);
  await world.worker();
  // It has nothing else to do, so it is to say soon that it took this.
  const { claude } = await world.kept(), message = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await claude.got(line => line.uuid === message.id);
  await world.caughtUp();
  world.now.kill();
  const next = world.add(), read = next.client.read.bind(next.client), day = 86_400_000;
  await next.client.attach();
  const { entries } = (await world.held())[0]!;
  claude.say(taken(message.id, 'And this'));
  await until(async () => (await world.held())[0]!.entries === entries + 1);
  next.client.read = async function* (id, from) {
    for await (const entry of read(id, from)) {
      if (entry.n > entries) { await new Promise(resolve => setTimeout(resolve, 20)); yield entry; continue; }
      yield { ...entry, at: entry.at - day, ...('step' in entry ? { step: entry.step.map(part => 'note' in part ? { note: { ...part.note as { at: number }, at: (part.note as { at: number }).at - day } } : part) } : {}) };
    }
  };
  await next.start();
  claude.say(says('Done too.'), result());
  await world.reached(manager => manager.get(message.id)?.finishedAt);
  assert.deepEqual([next.manager.get(message.id)!.status, next.manager.get(message.id)!.error], ['completed', undefined]);
});

test('a request that never left waits again also when the worker that found that dies before it could save it', async t => {
  const world = await World.open(t);
  await world.worker();
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER), first = await world.claude();
  await first.request('initialize');
  await world.reached(manager => manager.get(run.id)?.status === 'running');
  await world.caughtUp();
  world.now.kill();
  const next = world.add(), forget = next.client.forget.bind(next.client), forgotten: string[] = [];
  next.saves = false;
  next.client.forget = id => { forgotten.push(world.saved(run.id)!.status); return forget(id); };
  const started = next.start();
  await until(() => first.gone);
  await new Promise(resolve => setTimeout(resolve, 300));
  next.kill();
  await started;
  assert.deepEqual(forgotten, []);
  await world.worker();
  await (await world.claude(2)).open();
  assert.deepEqual([world.claudes.map(item => item.messages()), world.manager.get(run.id)!.status], [[[], ['Do the work']], 'running']);
});

test('a process whose start was not noted yet is taken for never asked by every later worker, also when the one that stops it dies at once', async t => {
  const world = await World.open(t), { client } = await world.worker();
  // The first worker dies between the start of the process and its first step.
  client.record = async () => new Promise(() => {});
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER), first = await world.claude();
  await until(async () => (await world.held()).length);
  world.now.kill();
  const next = world.add();
  next.saves = false;
  const started = next.start();
  await until(() => first.gone);
  next.kill();
  await started;
  await world.worker();
  await (await world.claude(2)).open();
  assert.deepEqual([world.claudes.map(item => item.messages()), world.manager.get(run.id)!.status], [[[], ['Do the work']], 'running']);
});

test('a message accepted before the request had reached Claude waits behind it in the next worker too, whatever an unfinished write left', async t => {
  const world = await World.open(t);
  await world.worker();
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER);
  await (await world.claude()).request('initialize');
  await world.reached(manager => manager.get(run.id)?.status === 'running');
  const behind = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await world.caughtUp();
  world.now.kill();
  world.add().manager['table'].history['afterRetiredStage'] = true;
  await world.now.start();
  const claude = await world.claude(2);
  await claude.open();
  claude.say(init, taken('prompt'), says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  await (await world.claude(3)).open();
  assert.deepEqual([world.claudes.map(item => item.messages()), world.manager.get(run.id)!.status, world.manager.get(behind.id)!.status], [[[], ['Do the work'], ['And this']], 'completed', 'running']);
});

test('a message whose turn before it was over when the worker died, and that had not started yet, is started by the next worker, once', async t => {
  const world = await World.open(t);
  let looks: (() => void) | undefined;
  await world.worker({ refreshSessions: () => looks ? new Promise(() => looks!()) : Promise.resolve() });
  const { run, claude } = await world.working(), behind = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  const later = await world.manager.enqueue(SESSION, 'Then this', {}, OWNER);
  // The queue looks at the sessions before it starts anything, which takes this worker too long.
  await new Promise<void>(resolve => { looks = resolve; });
  claude.say(says('Done.'), result());
  claude.exit();
  await until(() => world.saved(run.id)!.turn?.ended);
  world.now.kill();
  await world.worker();
  const next = await world.claude(2);
  await next.open();
  assert.deepEqual([run, behind, later].map(({ id }) => world.manager.get(id)!.status), ['completed', 'running', 'queued']);
  assert.deepEqual(world.claudes.map(item => item.messages()), [['Do the work'], ['And this']]);
});

test('a run whose process nobody can name any more holds up nothing after its host is gone', async t => {
  const world = await World.open(t, { host: false });
  const at = new Date().toISOString();
  // Its worker died before it had read when the process began, so whatever has that number now may be another one.
  world.put({ id: 'before', sessionId: SESSION, prompt: 'Do the work', output: '', status: 'running', createdAt: at, startedAt: at, origin: { kind: 'owner' }, turn: { id: 'before', pid: process.pid } });
  await world.worker();
  assert.deepEqual([world.manager.get('before')!.error, world.saved('before')!.turn], [INTERRUPTED, { id: 'before', pid: process.pid, ended: true }]);
  await world.manager.enqueue(SESSION, 'Go on', {}, OWNER);
  await (await world.claude()).open();
});

// ---- What did not reach Claude ---------------------------------------------------------------------------------------

/** More than the pipe and Claude's own buffer take while it reads nothing. */
const LONG = 'word '.repeat(6000);

test('lines still in the host when the worker dies may fail later: the message waits again, and the request that got no answer ends the turn', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  claude.say(asks('ask-1'));
  await world.reached(manager => manager.get(run.id)?.approvals?.length);
  claude.do({ busy: true });
  await claude.has('busy');
  const messages: string[] = [];
  for (let i = 0; i < 8; i++) { const { id } = await world.manager.enqueue(SESSION, `${i} ${LONG}`, {}, OWNER); messages.push(id); await world.manager.steer(id); }
  const answered = assert.rejects(world.manager.respondToApproval(run.id, 'ask-1', 'allow'));
  await world.caughtUp();
  world.now.kill();
  await world.worker();
  // Written for all this worker knows; and as nobody can tell yet, nothing is over.
  assert.deepEqual(messages.map(id => world.manager.get(id)!.steering?.state), messages.map(() => 'sending'));
  assert.equal(world.manager.get(run.id)!.approvals, undefined);
  claude.do({ deaf: true });
  await world.reached(manager => manager.get(messages.at(-1)!)?.status === 'queued');
  claude.exit(1);
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  assert.match(world.manager.get(run.id)!.error!, /Claude Code disconnected while the permission response was being sent\. It was not sent again\./);
  // Those that had left may have been read: they are never sent again, and the others go out once each.
  const sent = messages.filter(id => world.manager.get(id)!.steering?.state === 'uncertain');
  assert.ok(sent.length < messages.length);
  const next = await world.claude(2);
  await next.open();
  assert.equal(next.messages()[0]!.slice(0, 2), `${sent.length} `);
  assert.equal(world.ends.get(run.id), 1);
  void answered;
});

test('a run that went into a kept process, whose message failed after its worker died, waits for a process of its own', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.kept();
  claude.do({ deaf: true });
  await claude.has('deaf');
  await world.caughtUp();
  // This worker dies knowing only that it sent the message.
  world.now.cut = { after: world.now.client.handled.get(run.id)! + 1, saved: true };
  const next = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
  await world.now.dead;
  assert.equal(world.saved(next.id)!.status, 'running');
  await world.worker();
  await world.reached(manager => manager.get(next.id)?.status === 'queued');
  await world.manager.flushState();
  assert.deepEqual([world.manager.servingRun(run.id)?.id, world.saved(run.id)!.status, world.saved(run.id)!.turn?.id, world.saved(next.id)!.turn], [run.id, 'completed', run.id, undefined]);
  claude.exit();
  await (await world.claude(2)).open();
  assert.deepEqual(world.claudes.map(item => item.messages()), [['Do the work'], ['And this']]);
  assert.deepEqual([...world.ends], [[run.id, 1]]);
});

for (const sent of ['a notice that is no run', 'a message whose end was saved']) test(`${sent} and that Claude never takes does not keep the turn of the next worker open`, async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working(), id = randomUUID(), live = world.manager['live'];
  if (sent.startsWith('a notice')) void live.get(run.id)!.steer({ id, prompt: 'A secret was connected.', notice: true }).catch(() => {});
  else {
    const message = await world.manager.enqueue(SESSION, 'And this', {}, OWNER);
    await world.manager.steer(message.id);
  }
  await claude.got(line => line.type === 'user' && line.uuid);
  claude.say(says('Done.'), result());
  await world.caughtUp();
  world.now.kill();
  // Saved, but the worker died before it could tell the turn.
  for (const other of world.manager.list()) if (other.steering) world.put({ ...world.saved(other.id)!, status: 'error', finishedAt: new Date().toISOString(), steering: { ...other.steering, state: 'uncertain' } });
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 20_000);
  await world.worker();
  await claude.has('ended');
  claude.exit();
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
});

for (const own of ['permissionNotice', 'updateWrapUp'] as const) test(`Tower's own words to a turn that do not reach it end there (${own}), and never wait for a turn of their own`, async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working(), at = new Date().toISOString();
  claude.do({ deaf: true });
  await claude.has('deaf');
  world.manager['table'].add({ id: own, sessionId: SESSION, prompt: 'Bring your work to an end.', output: '', status: 'queued', createdAt: at, origin: { kind: 'owner' }, ...(own === 'updateWrapUp' ? { updateWrapUp: true } : { permissionNotice: { targetRunId: run.id } }) });
  await world.manager.steer(own, { targetRunId: run.id });
  await until(() => world.manager.get(own)!.steering?.state !== 'sending');
  assert.deepEqual([world.manager.get(own)!.status, world.manager.get(own)!.steering?.state], ['error', 'uncertain']);
});

// ---- A host that cannot be had, or does not answer -------------------------------------------------------------------

test('without a turn host a turn runs in the worker, and ends with it as ever', async t => {
  const world = await World.open(t, { host: false });
  await world.worker();
  const { run, claude } = await world.working();
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork(), world.manager.get(run.id)!.status], [false, true, 'running']);
  claude.say(says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  assert.deepEqual([world.saved(run.id)!.turn, world.manager.ownsWork()], [undefined, false]);
});

test('a start the host surely did not take is made in the worker; one it may have taken is ended first, and the request goes out once', async t => {
  const world = await World.open(t);
  const { client } = await world.worker(), start = client.start.bind(client);
  client.start = async () => { throw silent('not-admitted'); };
  const direct = await world.working();
  assert.equal(world.manager.outlives(direct.run.id), false);
  direct.claude.say(says('Done.'), result());
  await direct.claude.has('ended');
  direct.claude.exit();
  await world.reached(manager => manager.get(direct.run.id)?.status === 'completed');

  const pids: number[] = [];
  client.start = async (...args) => {
    assert.equal(pids.length > 0 && await stillRuns({ pid: pids[0]! }), false, 'the first is gone before a second is asked for');
    const started = await start(...args);
    if (pids.push(started.pid) === 1) throw silent('uncertain');
    return started;
  };
  const run = await world.manager.enqueue(SESSION, 'Do more', {}, OWNER);
  const claude = await until(() => world.claudes.find(item => item.pid === pids[1]), 60_000);
  await claude.open();
  assert.deepEqual([pids.length, world.claudes.flatMap(item => item.messages()), world.manager.outlives(run.id)], [2, ['Do the work', 'Do more'], true]);
});

test('a program that cannot be started is that error, at once', async t => {
  const world = await World.open(t);
  world.executable = '/nonexistent/claude';
  await world.worker();
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER);
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  assert.match(world.manager.get(run.id)!.error!, /ENOENT/);
  assert.equal(world.claudes.length, 0);
});

test('a step nobody can say was taken ends the turn with one error; nothing is sent again', async t => {
  const world = await World.open(t);
  const { client } = await world.worker();
  const { run, claude } = await world.working();
  claude.say(asks('ask-1'));
  await world.reached(manager => manager.get(run.id)?.approvals?.length);
  const record = client.record.bind(client);
  client.record = async (id, step) => { if (step.key.startsWith('let-go')) return record(id, step); throw silent('uncertain'); };
  await assert.rejects(world.manager.respondToApproval(run.id, 'ask-1', 'allow'));
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  await until(() => claude.gone);
  await world.forgotten();
  assert.deepEqual([world.manager.get(run.id)!.error, world.ends.get(run.id), claude.lines.filter(line => line.type === 'control_response')], [INTERRUPTED, 1, []]);
});

test('a worker that finds the host silent waits for it, says so, and takes the turns over once it answers', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  await world.caughtUp();
  world.now.kill();
  const next = world.add(), attach = next.client.attach.bind(next.client), told: string[] = [];
  let asked = 0;
  next.client.attach = async () => { if (asked++) return attach(); throw silent('not-admitted'); };
  await next.manager.start({ waiting: () => { told.push(next.manager['table'].started ? 'ready' : 'waits'); } });
  assert.deepEqual([told, asked, next.manager.get(run.id)!.status], [['waits'], 2, 'running']);
  claude.say(says('Done.'), result());
  await world.reached(manager => /Done\./.test(manager.get(run.id)!.output));
});

test('a journal this build cannot read: the process hears that nothing more comes, the run ends as without a host, and the conversation waits for the process', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  await world.caughtUp();
  await world.now.client.record(run.id, { seen: 0, key: 'newer', step: [{ note: { at: 1, kind: 'thought of later' } }] });
  world.now.kill();
  await world.worker();
  assert.deepEqual([world.manager.get(run.id)!.status, world.manager.get(run.id)!.error], ['error', INTERRUPTED]);
  await claude.has('ended');
  const next = await world.manager.enqueue(SESSION, 'Go on', {}, OWNER);
  await until(() => world.manager.get(next.id)!.output);
  assert.equal(world.claudes.length, 1);
  claude.exit();
  await (await world.claude(2)).open();
  await until(async () => !(await world.held()).some(held => held.id === run.id));
});

// ---- Leaving, and staying after all ----------------------------------------------------------------------------------

test('a paused worker changes no run any more; what comes meanwhile is the next one\'s, once, or its own when it stays', async t => {
  const world = await World.open(t);
  await world.worker();
  const { run, claude } = await world.working();
  claude.say(asks('ask-1'));
  await world.reached(manager => manager.get(run.id)?.approvals?.length);
  await world.manager.pauseTurns();
  const before = JSON.stringify(world.manager.get(run.id));
  const { entries } = (await world.held())[0]!;
  claude.say({ type: 'control_cancel_request', request_id: 'ask-1' }, says('Without it, then.'));
  await until(async () => (await world.held())[0]!.entries >= entries + 2);
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(world.manager.get(run.id)), before);
  // One that failed halfway is taken back the same way, also twice.
  world.manager.resumeTurns();
  world.manager.resumeTurns();
  await world.reached(manager => /Without it, then\./.test(manager.get(run.id)!.output));
  assert.equal(world.manager.get(run.id)!.approvals, undefined);

  await world.manager.pauseTurns();
  await world.manager.flushState();
  claude.say(says('Done.'), result());
  claude.exit();
  await until(async () => (await world.held())[0]!.exit);
  assert.equal(world.manager.get(run.id)!.status, 'running');
  await world.manager.flushState();
  world.now.kill();
  await world.worker();
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  await world.forgotten();
  assert.equal(world.ends.get(run.id), 1);
});

test('a pause waits for the step under way, and a save for every step before it', async t => {
  const world = await World.open(t);
  const { client } = await world.worker();
  const { run, claude } = await world.working();
  await world.caughtUp();
  const record = client.record.bind(client);
  let take!: () => void;
  const taking = new Promise<void>(resolve => { take = resolve; });
  client.record = async (id, step) => { await taking; return record(id, step); };
  void world.manager.cancel(run.id);
  const done: string[] = [];
  const paused = world.manager.pauseTurns().then(() => { done.push('paused'); }), saved = world.manager.flushState().then(() => { done.push('saved'); });
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([done, world.manager.get(run.id)!.status, world.saved(run.id)!.status], [[], 'cancelled', 'running'], 'a saved run is never ahead of the journal');
  take();
  await Promise.all([paused, saved]);
  assert.equal(world.saved(run.id)!.status, 'cancelled');
  await until(() => claude.gone);
});

test('the stop of a process kept after its run is answered once the host has it', async t => {
  const world = await World.open(t);
  const { client } = await world.worker();
  const { run, claude } = await world.kept();
  await world.caughtUp();
  const record = client.record.bind(client);
  let take!: () => void, answered = false;
  const taking = new Promise<void>(resolve => { take = resolve; });
  client.record = async (id, step) => { await taking; return record(id, step); };
  const stopped = world.manager.cancel(run.id).then(() => { answered = true; });
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, false);
  take();
  await stopped;
  world.now.kill();
  await until(() => claude.gone);
});

test('a pause that gets no answer from the host is refused in time, and the turns go on here once it answers', async t => {
  const world = await World.open(t);
  const { client } = await world.worker();
  const { run, claude } = await world.working();
  claude.say(asks('ask-1'));
  await world.reached(manager => manager.get(run.id)?.approvals?.length);
  await world.caughtUp();
  const record = client.record.bind(client);
  let take!: () => void;
  const taking = new Promise<void>(resolve => { take = resolve; });
  client.record = async (id, step) => { await taking; return record(id, step); };
  const answered = world.manager.respondToApproval(run.id, 'ask-1', 'allow');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refused: Error | undefined;
  void world.manager.pauseTurns(3000).catch(error => { refused = error; });
  t.mock.timers.tick(2999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refused, undefined);
  t.mock.timers.tick(1);
  await until(() => refused);
  t.mock.timers.reset();
  world.manager.resumeTurns();
  take();
  await answered;
  assert.equal((await claude.got(line => line.type === 'control_response')).response.response.behavior, 'allow');
  assert.equal(world.manager.get(run.id)!.status, 'running');
});

test('ownsWork counts a start until Claude has its request, a turn of this worker, and nothing that goes on without it', async t => {
  const world = await World.open(t);
  await world.worker();
  assert.equal(world.manager.ownsWork(), false);
  const run = await world.manager.enqueue(SESSION, 'Do the work', {}, OWNER);
  const claude = await world.claude();
  await claude.request('initialize');
  await world.reached(manager => manager.get(run.id)?.status === 'running');
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork()], [true, true], 'the next worker would start it again');
  await claude.open();
  assert.deepEqual([world.manager.outlives(run.id), world.manager.ownsWork(), world.manager.busy()], [true, false, true]);
  claude.say(init, taken('prompt'), says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  await until(() => !world.manager.busy());
  assert.equal(world.manager.outlives(run.id), false);
});

// ---- Tools -----------------------------------------------------------------------------------------------------------

test('a turn keeps its tools across workers, by the same credentials and for these tools alone, until it has ended; and it still hears of a new secret', async t => {
  const world = await World.open(t), before = process.env.TMPDIR;
  // Its private configuration is not to be among this computer's own.
  process.env.TMPDIR = world.session.cwd;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  await toolsOf(t, world.add(), 'first');
  await world.manager.start();
  const { run, claude } = await world.working();
  const config = claude.args[claude.args.indexOf('--mcp-config') + 1]!, { mcpServers } = JSON.parse(readFileSync(config, 'utf8')) as { mcpServers: Record<string, HttpMcpServer> };
  const { tower_todos: todos, tower_secrets: secrets } = mcpServers as { tower_todos: HttpMcpServer; tower_secrets: HttpMcpServer };
  assert.deepEqual(await callTool(todos, 'any'), { value: { by: 'first' } });
  await world.caughtUp();
  world.now.kill();

  // Called while no worker is there, it waits for the next one, which takes calls once it is ready.
  await toolsOf(t, world.add({ holdUntilReady: true }), 'second');
  await world.manager.start();
  const waits = callTool(todos, 'any');
  world.manager.markReady();
  assert.deepEqual(await waits, { value: { by: 'second' } });
  assert.deepEqual([(await post({ ...todos, url: secrets.url }, {})).status, await callTool(secrets, 'any')], [403, { value: { by: 'second' } }]);

  // Held back for a change of workers, and taken again by one that stays; so is what a turn is to hear of its tools.
  await world.manager.serveTools(null);
  const held = callTool(todos, 'any');
  world.manager.beginUpdateDrain(Date.now() + 60_000, () => false);
  world.manager.notifyToolChange('A secret was connected.', SESSION);
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(claude.messages().length, 1);
  await world.manager.serveTools(Number(new URL((world.manager['options'].resolveRunTools!(run, world.session).servers!.tower_todos as HttpMcpServer).url).port));
  assert.deepEqual(await held, { value: { by: 'second' } });
  world.manager.endUpdateDrain();
  await claude.got(line => line.type === 'user' && line.message.content[0].text.includes('A secret was connected.'));

  // The credentials are in the host's memory alone.
  const token = todos.headers.Authorization!.slice('Bearer '.length), { journals } = await turnHostPaths(world.stateDir);
  await world.caughtUp();
  assert.deepEqual([readFileSync(join(journals, `${run.id}.jsonl`), 'utf8'), JSON.stringify(world.storage.rows)].map(text => text.includes(token)), [false, false]);
  claude.say(taken(claude.lines.at(-1)!.uuid, 'told'), says('Done.'), result());
  await claude.has('ended');
  claude.exit();
  await world.reached(manager => manager.get(run.id)?.status === 'completed');
  await world.forgotten();
  assert.deepEqual([(await post(todos, {})).status, existsSync(dirname(config))], [403, false]);
});

// ---- A host that ends --------------------------------------------------------------------------------------------------

test('a host that dies ends its turns with one error; their conversation is free once their processes are gone, for this worker and the next', { timeout: 120_000 }, async t => {
  const world = await World.open(t, { host: false }), hosts = new Set<number>();
  t.after(() => { for (const pid of hosts) try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ } });
  const hostOf = (pid: number) => { const host = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' })); assert.notEqual(host, process.pid); hosts.add(host); return host; };
  await world.worker({ ownHost: true });
  const { run, claude } = await world.working();
  // From here a later worker can tell this process from another one of the same number.
  const known = (id: string) => until(() => world.saved(id)?.turn?.started);
  await known(run.id);
  process.kill(hostOf(claude.pid), 'SIGKILL');
  await claude.has('ended');
  await world.reached(manager => manager.get(run.id)?.status === 'error');
  assert.deepEqual([world.manager.get(run.id)!.error, world.manager.outlives(run.id)], [INTERRUPTED, false]);
  // Without its pipes this one goes on for a while, and may write in the conversation.
  const next = await world.manager.enqueue(SESSION, 'Go on', {}, OWNER);
  await until(() => world.manager.get(next.id)!.output);
  world.now.kill();
  // Accepted while Tower switched workers, so the next one starts it.
  world.put(Object.assign(world.saved(next.id)!, { keepQueued: true }));
  await world.worker({ ownHost: true });
  await until(() => world.manager.get(next.id)!.output);
  assert.deepEqual([world.manager.get(next.id)!.status, world.claudes.length, world.ends.get(run.id)], ['queued', 1, 1]);
  claude.exit();
  const second = await world.claude(2);
  hostOf(second.pid);
  await second.open();
  assert.deepEqual(second.messages(), ['Go on']);
  await known(next.id);

  // The host and the worker end at once: the next worker finds a run that was running, no host, and its process.
  world.now.kill();
  process.kill(hostOf(second.pid), 'SIGKILL');
  await second.has('ended');
  await world.worker({ ownHost: true });
  assert.equal(world.manager.get(next.id)!.error, INTERRUPTED);
  const last = await world.manager.enqueue(SESSION, 'And now', {}, OWNER);
  await until(() => world.manager.get(last.id)!.output);
  assert.equal(world.claudes.length, 2);
  await world.manager.cancel(last.id);
  second.exit();
});
