import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { openCodexBridgeRun } from '../../../server/runs/codex-bridge.js';
import { HANDED_TO_APP_NOT_RESTARTED, restoreRuns } from '../../../server/runs/run-history.js';
import type { Run } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';
import { openFakeApp, type FakeTurn, type Hook } from './fixtures/codex-app.js';
import { FINISHED, OWNER, World } from './fixtures/hosted-worker.js';

const NATIVE = '60000000-0000-4000-8000-000000000001', SESSION = `codex:${NATIVE}`;
const REFUSED = '[Tower] The Codex app did not accept Auto approval review. Approval requests will wait for you in the Codex app.\n';

/** A conversation the Codex app has open, and the workers that come and go meanwhile. */
async function open(t: TestContext, hook?: Hook) {
  const world = await World.open(t, { host: false }), app = await openFakeApp(t, hook, NATIVE);
  Object.assign(world.session, { id: SESSION, nativeId: NATIVE, provider: 'codex', activeProcess: true });
  const known = new Set([SESSION]);
  const worker = () => world.worker({ turnHost: undefined, getSession: id => known.has(id) ? world.session : undefined,
    openCodexBridge: config => openCodexBridgeRun({ codexHome: app.codexHome, ...config }) });
  /** The worker is gone at once, and its connections with it. */
  const die = () => { world.now.kill(); app.drop(); };
  /** It leaves for the next one, as WorkerHandover has it. */
  const leave = async () => {
    await until(() => !world.manager.ownsWork());
    await world.manager.pauseTurns();
    await world.manager.flushState();
    die();
  };
  const send = (prompt = 'Do the work') => world.manager.enqueue(SESSION, prompt, {}, OWNER);
  /** The app was asked this, by whatever worker. */
  const heard = (method: string, times = 1) => until(() => app.asked(method).length >= times);
  const turnOf = (run: Run): Promise<FakeTurn> => until(() => app.turns.find(turn => turn.id === `turn-${run.id}`));
  const running = async () => {
    const run = await send(), turn = await turnOf(run);
    await world.reached(manager => manager.get(run.id)!.status === 'running');
    return { run, turn };
  };
  /** The run as its worker keeps it, with what pages do not see. */
  const kept = (run: Run) => world.manager['table'].find(run.id);
  const queued = (run: Run) => world.reached(() => Boolean(kept(run).app?.queueId));
  /** The next worker, once it has found the request where the app has it now. */
  const next = async (run: Run) => {
    const looks = app.asked('thread/queue/list').length;
    await worker();
    if (FINISHED.has(kept(run).status)) return;
    if (app.turns.length) await world.reached(manager => manager['live'].get(run.id)?.canSteer() ?? true); else await heard('thread/queue/list', looks + 1);
  };
  const over = (run: Run) => world.reached(manager => { const now = manager.get(run.id)!; return FINISHED.has(now.status) && now; });
  return { world, app, known, worker, next, die, leave, send, heard, turnOf, running, kept, queued, over };
}

// ---- One turn, whenever its worker goes ------------------------------------------------------------------------------

/** How the worker goes at a step of the turn: after it, or before it, so that nobody is there while it happens. */
const HOWS = ['replaced', 'killed', 'killed before any of it was saved', 'gone while it happens'] as const;
type How = typeof HOWS[number];
const QUESTIONS = [{ title: 'Which colour?', options: null }];

/** Everything a turn in the app can do, with one change of workers in it. */
async function play(t: TestContext, cut?: { at: string; how: How }): Promise<{ steps: [string, readonly How[]][]; outcome: unknown }> {
  const f = await open(t, (request, fake) => { if (request.method === 'thread/settings/update') { fake.error(request, 'unknown field approvalsReviewer'); return true; } });
  const { world, app } = f, steps: [string, readonly How[]][] = [];
  // Someone else's turn runs in the app, so the request waits in its queue.
  app.active = true;
  await f.worker();
  let run!: Run, second!: Run, turn!: FakeTurn;
  const step = async (name: string, does: () => unknown, seen: (run: Run) => unknown, hows: readonly How[] = HOWS) => {
    steps.push([name, hows]);
    const how = cut?.at === name ? cut.how : undefined;
    if (how === 'gone while it happens') { await world.manager.flushState(); f.die(); await does(); await f.next(run); }
    else {
      if (how === 'killed before any of it was saved') { await world.manager.flushState(); world.now.saves = false; }
      await does();
      await world.reached(() => Boolean(seen(f.kept(run))));
      if (how === 'killed') await world.manager.flushState();
      if (how === 'replaced') await f.leave(); else if (how) f.die();
      if (how) await f.next(run);
    }
  };
  const output = (text: string) => (now: Run) => now.output.includes(text);
  // What asks the worker for something waits for its saves, so these end with it all saved.
  const asking = ['replaced', 'killed'] as const;
  await step('in the app\'s queue', async () => { run = await f.send(); }, now => app.queue.length === 1 && now.app?.queueId, asking);
  await step('begun', () => { turn = app.createTurn(app.queue[0]!.id); }, now => now.status === 'running');
  await step('in the middle of a message', () => { app.begins(turn, 'looking', 'Look'); }, output('Look'));
  await step('after a message', () => { app.delta(turn, 'looking', 'ing.'); app.completeItem(turn, { type: 'agentMessage', id: 'looking', text: 'Looking.' }); }, output('Looking.\n\n'));
  await step('after a command', () => app.item(turn, { type: 'commandExecution', id: 'command', command: 'ls', aggregatedOutput: 'README.md', status: 'completed' }), output('README.md'));
  await step('after a question', () => app.item(turn, { type: 'agentMessage', id: 'question', text: 'Which colour?', questions: QUESTIONS }), now => now.asked);
  // The app tells a refusal once and keeps it nowhere, so only what a worker saved of it is known later.
  await step('after a refusal', () => app.notice('item/autoApprovalReview/completed', { threadId: NATIVE, turnId: turn.id, reviewId: 'refused', review: { status: 'denied', rationale: 'No.' }, action: { type: 'command', source: 'shell', command: 'git push', cwd: '/w' } }), now => now.denied, asking);
  await step('after an insert', async () => {
    second = await f.send('And this');
    await world.manager.steer(second.id);
    app.item(turn, { type: 'userMessage', id: 'second', clientId: second.id });
  }, () => world.manager.get(second.id)!.steering?.state === 'delivered', asking);
  await step('in the middle of the last message', () => { app.begins(turn, 'done', 'All'); }, output('All'));
  await step('ended', () => { app.completeItem(turn, { type: 'agentMessage', id: 'done', text: 'All done.' }); app.end(turn); }, now => FINISHED.has(now.status));
  await f.over(run);
  await world.manager.flushState();
  assert.deepEqual([...world.ends], [[run.id, 1], [second.id, 1]], 'each run ends once');
  assert.deepEqual(world.manager.list().map(item => item.id).sort(), [run.id, second.id].sort(), 'nothing follows');
  const asked = (method: string) => app.asked(method).length;
  const { status, error, output: text, asked: questions, denied, startedAt } = world.saved(run.id)!, { status: with_, steering } = world.saved(second.id)!;
  assert.ok(startedAt);
  return { steps, outcome: { status, error, text, questions: questions?.map(({ id, questions }) => [id, questions]), denied: denied?.map(({ id }) => id), second: [with_, steering?.state],
    sent: { adds: asked('thread/queue/add'), steers: asked('turn/steer'), stops: asked('turn/interrupt') + asked('thread/queue/delete') } } };
}

test('a turn in the Codex app is the same whenever its worker is replaced or dies', { concurrency: 8 }, async t => {
  const { steps, outcome } = await play(t);
  assert.deepEqual(outcome, { status: 'completed', error: undefined, text: `${REFUSED}Looking.\n\n$ ls\nREADME.md\nWhich colour?\n\nAll done.\n\n`, questions: [['question', [{ title: 'Which colour?' }]]], denied: ['refused'],
    second: ['completed', 'delivered'], sent: { adds: 1, steers: 1, stops: 0 } });
  await Promise.all(steps.flatMap(([at, hows]) => hows.map(how => t.test(`${at}: ${how}`, async t => { assert.deepEqual((await play(t, { at, how })).outcome, outcome); }))));
});

// ---- The request on its way ------------------------------------------------------------------------------------------

test('a request that surely never went out waits in the queue again, and goes out once', async t => {
  let cut = true;
  const f = await open(t, request => { if (cut && request.method === 'thread/turns/list') { cut = false; f.die(); return true; } }), { world, app } = f;
  await f.worker();
  const run = await f.send();
  await until(() => !cut);
  assert.deepEqual([world.saved(run.id)!.handedToApp, world.saved(run.id)!.app], [true, {}]);
  await f.worker();
  app.complete(await f.turnOf(run), 'Done.');
  assert.equal((await f.over(run)).status, 'completed');
  assert.equal(app.asked('thread/queue/add').length, 1);
});

test('a request the app has, though its answer never came, is found by the ID it was sent with', async t => {
  for (const begun of [false, true]) await t.test(begun ? 'begun since' : 'in the app\'s queue', async t => {
    const f = await open(t, (request, fake) => {
      if (request.method !== 'thread/queue/add') return;
      fake.queue.push({ id: 'queued', clientUserMessageId: request.params.clientUserMessageId, input: request.params.input });
      if (begun) fake.createTurn('queued'); else fake.active = true;
      f.die();
      return true;
    }), { world, app } = f;
    app.turns.push({ id: 'earlier', status: 'completed', items: [] });
    await f.worker();
    const run = await f.send();
    await until(() => !world.now.alive);
    assert.deepEqual(world.saved(run.id)!.app, { after: 'earlier' });
    await f.worker();
    if (!begun) { await f.queued(run); assert.equal(f.kept(run).status, 'queued'); app.createTurn('queued'); }
    app.complete(await f.turnOf(run), 'Done.');
    assert.deepEqual([(await f.over(run)).output, app.asked('thread/queue/add').length], ['Done.\n\n', 1]);
  });
});

test('a request the app does not have ends with that word after a while, and is not sent again', async t => {
  let sent: string | undefined;
  const f = await open(t, request => { if (request.method === 'thread/queue/add') { sent = request.params.clientUserMessageId; f.die(); return true; } }), { world, app } = f;
  await f.worker();
  const run = await f.send();
  await until(() => sent);
  await f.worker();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // It was missed the first time by the second look.
  await f.heard('thread/items/list', 2);
  assert.deepEqual([world.manager.get(run.id)!.status, world.manager.ownsWork()], ['queued', true], 'it is not known yet where the next worker would find it');
  t.mock.timers.tick(10_001);
  const { status, error } = await f.over(run);
  assert.equal(status, 'error');
  assert.match(error!, /대기 중이거나 실행 중일 수 있어 자동으로 다시 보내지 않았습니다/);
  assert.equal(app.asked('thread/queue/add').length, 1);
});

// ---- Leaving, and staying after all ----------------------------------------------------------------------------------

test('a worker need not stay for a turn the app has; until that is known, and while a stop or an insert waits for its answer, it does', async t => {
  let owed: (() => void) | undefined;
  const f = await open(t, (request, fake) => {
    if (!['thread/queue/add', 'turn/steer', 'turn/interrupt'].includes(request.method)) return;
    owed = () => { owed = undefined; fake.handle(request); };
    return true;
  }), { world, app } = f;
  await f.worker();
  const state = () => [world.manager.outlives(run.id), world.manager.ownsWork()];
  const run = await f.send();
  await until(() => owed);
  assert.deepEqual(state(), [false, true], 'the app has not said that it has the request');
  owed!();
  const turn = await f.turnOf(run);
  await until(() => !world.manager.ownsWork());
  assert.deepEqual([...state(), world.manager.busy()], [true, false, true]);
  const second = await f.send('And this');
  await world.reached(manager => manager.get(second.id)!.canSteer);
  const steered = world.manager.steer(second.id);
  await until(() => owed);
  assert.deepEqual(state(), [true, true]);
  owed!();
  await steered;
  await until(() => !world.manager.ownsWork());
  app.item(turn, { type: 'userMessage', id: 'second', clientId: second.id });
  const stopped = world.manager.cancel(run.id);
  await until(() => owed);
  assert.deepEqual(state(), [true, true]);
  owed!();
  await stopped;
  await until(() => !world.manager.busy());
  assert.deepEqual([...state(), world.manager.get(run.id)!.status], [false, false, 'cancelled']);
});

test('a paused worker changes no run any more; it goes on from what the app did meanwhile when it stays after all', async t => {
  const f = await open(t), { world, app } = f;
  await f.worker();
  const { run, turn } = await f.running();
  app.begins(turn, 'looking', 'Look');
  await world.reached(manager => manager.get(run.id)!.output === 'Look');
  await world.manager.pauseTurns();
  const before = JSON.stringify(world.manager.list());
  await until(() => app.socket.readyState === app.socket.CLOSED);
  app.completeItem(turn, { type: 'agentMessage', id: 'looking', text: 'Looking.' });
  await world.manager.flushState();
  assert.equal(JSON.stringify(world.manager.list()), before);
  // One that failed halfway is taken back the same way, also twice.
  world.manager.resumeTurns();
  world.manager.resumeTurns();
  await world.reached(manager => manager.get(run.id)!.output === 'Looking.\n\n');
  assert.equal(app.asked('thread/resume').length, 2);
  app.complete(turn, 'Done.');
  assert.deepEqual([(await f.over(run)).output, app.asked('thread/queue/add').length], ['Looking.\n\nDone.\n\n', 1]);
});

test('"update now" neither waits for, asks, takes back nor stops what the app has, begun or not', async t => {
  for (const begun of [true, false]) await t.test(begun ? 'begun' : 'in its queue', async t => {
    const f = await open(t), { world, app } = f;
    app.active = !begun;
    await f.worker();
    const run = await f.send();
    await (begun ? world.reached(() => f.kept(run).status === 'running') : f.queued(run));
    const behind = await f.send('And after that');
    const asked = () => app.requests.filter(({ method }) => ['turn/interrupt', 'turn/steer', 'thread/queue/delete', 'thread/queue/add'].includes(method)).length;
    world.manager.beginUpdateDrain(Date.now() + 60_000, () => false);
    world.manager.driveUpdateDrain();
    assert.equal(world.manager.updateDrainStatus()!.running, 0);
    // At its deadline, which passes at once here.
    world.manager.beginUpdateDrain(Date.now(), () => false);
    world.manager.driveUpdateDrain();
    await f.leave();
    assert.equal(asked(), 1, 'the request itself, once');
    await f.worker();
    const turn = begun ? await f.turnOf(run) : app.createTurn(app.queue[0]!.id);
    app.complete(turn, 'Done.');
    assert.equal((await f.over(run)).status, 'completed');
    app.complete(await f.turnOf(behind), 'That too.');
    assert.equal((await f.over(behind)).status, 'completed', 'what waited behind it goes on waiting, and has its turn');
    assert.equal(world.manager.list().length, 2, 'the update carries nothing on, as it ended nothing');
  });
});

// ---- Inserts and stops the worker did not hear about -----------------------------------------------------------------

test('an insert whose answer was lost is delivered once the turn shows it, and uncertain when the turn ends without; it is never sent again', async t => {
  for (const [name, status] of [['shown', 'completed'], ['shown while nobody was there', 'completed'], ['never shown', 'error']] as const) await t.test(name, async t => {
    const f = await open(t, request => request.method === 'turn/steer'), { world, app } = f;
    await f.worker();
    const { run, turn } = await f.running(), second = await f.send('And this');
    await world.reached(manager => manager.get(second.id)!.canSteer);
    void world.manager.steer(second.id).catch(() => {});
    await f.heard('turn/steer');
    f.die();
    const shown = () => app.item(turn, { type: 'userMessage', id: 'second', clientId: second.id });
    if (name === 'shown while nobody was there') shown();
    await f.worker();
    assert.equal(world.manager.get(second.id)!.status, 'running');
    if (name === 'shown') shown();
    if (name !== 'never shown') await world.reached(manager => manager.get(second.id)!.steering?.state === 'delivered');
    app.complete(turn, 'Done.');
    assert.equal((await f.over(run)).status, 'completed');
    const ended = await f.over(second);
    assert.deepEqual([ended.status, ended.steering?.state], [status, status === 'completed' ? 'delivered' : 'uncertain']);
    if (status === 'error') assert.match(ended.error!, /Delivery could not be confirmed/);
    await world.manager.flushState();
    assert.deepEqual([world.ends.get(run.id), world.ends.get(second.id), app.asked('turn/steer').length, app.asked('thread/queue/add').length], [1, 1, 1, 1]);
  });
});

test('a stop its worker did not see through is made by the next one', async t => {
  await t.test('the app was asked and had not confirmed', async t => {
    let deaf = true;
    const f = await open(t, request => deaf && request.method === 'turn/interrupt'), { world, app } = f;
    await f.worker();
    const { run } = await f.running();
    void world.manager.cancel(run.id).catch(() => {});
    await f.heard('turn/interrupt');
    f.die(); deaf = false;
    await f.worker();
    assert.equal((await f.over(run)).status, 'cancelled');
    await world.manager.flushState();
    assert.deepEqual([app.asked('turn/interrupt').length, world.ends.get(run.id)], [2, 1]);
  });
  await t.test('only the owner\'s word was saved, and the request still waits in the app', async t => {
    const f = await open(t), { world, app } = f;
    app.active = true;
    await f.worker();
    const run = await f.send();
    await f.queued(run);
    await world.manager.flushState();
    f.die();
    world.put({ ...world.saved(run.id)!, ownerStopped: true });
    // Nothing keeps it from starting there any more.
    app.active = false;
    await f.worker();
    assert.equal((await f.over(run)).status, 'cancelled');
    assert.deepEqual([app.queue, app.turns, app.asked('thread/queue/start').length], [[], [], 0]);
  });
});

test('a stop pressed while the app is still looked for reaches the turn once it is found', async t => {
  const f = await open(t), { world, app } = f;
  await f.worker();
  const { run } = await f.running();
  await world.manager.flushState();
  f.die();
  let answer: (() => void) | undefined;
  app.hook = (request, fake) => { if (request.method !== 'initialize') return; app.hook = undefined; answer = () => fake.reply(request, {}); return true; };
  await f.worker();
  await until(() => answer);
  const stopped = world.manager.cancel(run.id);
  assert.equal(world.manager.ownsWork(), true);
  answer!();
  await stopped;
  assert.equal(world.manager.get(run.id)!.status, 'cancelled');
});

// ---- The usage limit -------------------------------------------------------------------------------------------------

test('a turn the usage limit ended is carried on once, also when its worker goes while the app is asked when the limit resets', async t => {
  for (const how of ['killed', 'replaced', 'stayed'] as const) await t.test(how, async t => {
    let silent = true;
    const f = await open(t, (request, fake) => {
      if (request.method !== 'account/rateLimits/read') return;
      if (!silent) fake.reply(request, { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.round(Date.now() / 1000) + 3600 }, secondary: null } });
      return true;
    }), { world, app } = f;
    await f.worker();
    const { run, turn } = await f.running();
    app.item(turn, { type: 'agentMessage', id: 'looking', text: 'Looking.' });
    app.end(turn, 'failed', { message: 'fixture limit', codexErrorInfo: 'usageLimitExceeded' });
    await f.heard('account/rateLimits/read');
    assert.equal(world.manager.get(run.id)!.status, 'running');
    if (how === 'stayed') await world.manager.pauseTurns(); else if (how === 'replaced') await f.leave(); else { await world.manager.flushState(); f.die(); }
    silent = false;
    if (how === 'stayed') world.manager.resumeTurns(); else await f.worker();
    const ended = await f.over(run);
    assert.deepEqual([ended.status, ended.error, ended.output], ['error', 'fixture limit', 'Looking.\n\n']);
    await world.manager.flushState();
    assert.deepEqual(world.manager.list().filter(item => item.id !== run.id).map(({ status, scheduled }) => [status, scheduled?.resume, scheduled?.afterRunId]), [['queued', 'limit', run.id]]);
    assert.equal(world.ends.get(run.id), 1);
  });
});

// ---- An app that is slow, or gone ------------------------------------------------------------------------------------

test('a slow app holds up neither the worker\'s start nor the next change of workers; its run shows as running, and messages wait', async t => {
  const f = await open(t), { world, app } = f;
  await f.worker();
  const { run, turn } = await f.running();
  await f.leave();
  app.hook = request => request.method === 'initialize';
  for (let change = 0; change < 2; change++) {
    await f.worker();
    await f.heard('initialize', change + 2);
    assert.equal(world.manager.get(run.id)!.status, 'running');
    await f.leave();
  }
  app.hook = undefined;
  await f.worker();
  const next = await f.send('And after that');
  app.complete(turn, 'Done.');
  assert.equal((await f.over(run)).status, 'completed');
  app.complete(await f.turnOf(next), 'That too.');
  assert.equal((await f.over(next)).status, 'completed');
  assert.deepEqual([world.ends.get(run.id), app.asked('thread/queue/add').length], [1, 2]);
});

test('an app that is gone is looked for for half a minute, then its runs end as when its connection is lost', async t => {
  for (const how of ['quit', 'the conversation is not open in it'] as const) await t.test(how, async t => {
    const f = await open(t), { world, app } = f;
    await f.worker();
    const { run } = await f.running();
    await world.manager.flushState();
    f.die();
    if (how === 'quit') await app.quit(); else app.loaded = [];
    const { length } = app.requests;
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    await f.worker();
    assert.equal(world.manager.get(run.id)!.status, 'running');
    t.mock.timers.tick(30_000);
    const { status, error } = await f.over(run);
    assert.equal(status, 'error');
    assert.match(error!, /대기 중이거나 실행 중일 수 있어 자동으로 다시 보내지 않았습니다/);
    assert.deepEqual([...new Set(app.requests.slice(length).map(({ method }) => method))], how === 'quit' ? [] : ['initialize', 'initialized', 'thread/loaded/list'], 'a conversation nobody has open is not opened');
    assert.equal(world.manager.busy(), false);
  });
});

test('an app that comes back in time is found again', async t => {
  const f = await open(t), { app } = f;
  await f.worker();
  const { run, turn } = await f.running();
  f.die();
  await app.quit();
  await f.worker();
  app.complete(turn, 'Done.');
  await app.listen();
  assert.deepEqual([(await f.over(run)).status, (await f.over(run)).output], ['completed', 'Done.\n\n']);
});

test('a request in the app\'s queue waits there also while the next worker does not know its conversation yet', async t => {
  const f = await open(t), { world, app, known } = f;
  app.active = true;
  await f.worker();
  const run = await f.send();
  await f.queued(run);
  await f.leave();
  known.clear();
  await f.worker();
  await world.manager['queue'].pump();
  assert.equal(world.manager.get(run.id)!.status, 'queued');
  known.add(SESSION);
  app.complete(app.createTurn(app.queue[0]!.id), 'Done.');
  assert.deepEqual([(await f.over(run)).status, app.asked('thread/queue/add').length], ['completed', 1]);
});

// ---- Other builds ----------------------------------------------------------------------------------------------------

test('a run an earlier build gave to the app ends as before; one of this build ends so in an earlier one, and pages see nothing of it', async t => {
  const f = await open(t), { world, app } = f;
  world.put({ id: 'earlier', sessionId: SESSION, prompt: 'Do the work', output: '', status: 'queued', createdAt: new Date(0).toISOString(), origin: { kind: 'owner' }, handedToApp: true });
  await f.worker();
  assert.deepEqual([world.manager.get('earlier')!.status, world.manager.get('earlier')!.error, app.requests], ['cancelled', HANDED_TO_APP_NOT_RESTARTED, []]);
  app.active = true;
  const run = await f.send();
  await f.queued(run);
  assert.equal('app' in world.manager.get(run.id)!, false);
  await world.manager.flushState();
  const [restored] = restoreRuns([world.saved(run.id)], new Map()).runs;
  assert.deepEqual([restored!.status, restored!.error], ['cancelled', HANDED_TO_APP_NOT_RESTARTED]);
});
