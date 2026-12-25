import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { openCodexBridgeRun, type CodexBridgeOptions, type CodexBridgeRun } from '../../../server/runs/codex-bridge.js';
import { settle, until } from '../../helpers/until.ts';
import { openFakeApp as fixture, type FakeApp as Fake, type FakeTurn, type QueueItem, type Request } from './fixtures/codex-app.js';

async function open(fake: Fake, runId = 'monitor-run', imagePaths?: string[], model?: string, effort?: string, extra: Partial<CodexBridgeOptions> = {}) {
  const started: string[] = [];
  const output: string[] = [];
  const finished: Parameters<CodexBridgeOptions['onFinished']>[0][] = [];
  const bridge = await openCodexBridgeRun({ codexHome: fake.codexHome, threadId: 'thread', cwd: '/conversation', runId, prompt: 'Exact prompt: $(never execute)\n새 요청', imagePaths, model, effort, ...extra, onStarted: id => { started.push(id); }, onOutput: text => { output.push(text); }, onFinished: result => { finished.push(result); } });
  assert.ok(bridge);
  return { bridge, started, output, finished };
}

/** Hands the request to the app, and waits until the app has answered the first look at what became of it: begun, behind another turn, or not in the queue. */
async function begin(fake: Fake, bridge: CodexBridgeRun): Promise<void> {
  const answered = (method: string) => fake.asked(method).some(request => fake.answered.has(request.id));
  await bridge.start();
  await until(() => answered('thread/queue/start') || fake.active && answered('thread/read') || answered('thread/items/list'));
  await fake.arrived();
}

test('a question the app\'s turn asks is reported once, under its message\'s ID', async t => {
  const fake = await fixture(t);
  const asked: [string, unknown][] = [];
  const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { onQuestions: (id, questions) => { asked.push([id, questions]); } });
  t.after(() => run.bridge.close());
  await begin(fake, run.bridge);
  const item = { type: 'agentMessage', id: 'call_question', text: 'Which colour?', questions: [{ title: 'Which colour?', options: null }] };
  for (let time = 0; time < 2; time++) fake.notice('item/completed', { threadId: 'thread', turnId: fake.turns[0].id, item });
  fake.complete(fake.turns[0], 'Done.'); await run.bridge.done;
  assert.deepEqual(asked, [['call_question', [{ title: 'Which colour?', options: null }]]]);
});

test('explicit model is acknowledged before queue admission and omission preserves native settings', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method === 'thread/settings/update') { fake.reply(request, {}); return true; }
  });
  const run = await open(fake, 'model-override', undefined, 'native-model');
  t.after(() => run.bridge.close());
  await begin(fake, run.bridge);
  const methods = fake.requests.map(request => request.method);
  assert.ok(methods.indexOf('thread/settings/update') < methods.indexOf('thread/queue/add'));
  assert.deepEqual(fake.requests.find(request => request.method === 'thread/settings/update')?.params, { threadId: 'thread', model: 'native-model' });
  fake.complete(fake.turns[0], 'used explicit model'); await run.bridge.done;
});

test('explicit effort is applied with the thread settings before queue admission', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method === 'thread/settings/update') { fake.reply(request, {}); return true; }
  });
  const run = await open(fake, 'effort-override', undefined, undefined, 'high');
  t.after(() => run.bridge.close());
  await begin(fake, run.bridge);
  const methods = fake.requests.map(request => request.method);
  assert.ok(methods.indexOf('thread/settings/update') < methods.indexOf('thread/queue/add'));
  assert.deepEqual(fake.requests.find(request => request.method === 'thread/settings/update')?.params, { threadId: 'thread', effort: 'high' });
  fake.complete(fake.turns[0], 'used explicit effort'); await run.bridge.done;
});

test('the automatic reviewer is set on the desktop thread before queue admission', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method === 'thread/settings/update') { fake.reply(request, {}); return true; }
  });
  const run = await open(fake, 'auto-review', undefined, 'native-model', undefined, { approvalsReviewer: 'auto_review' });
  t.after(() => run.bridge.close());
  await begin(fake, run.bridge);
  const methods = fake.requests.map(request => request.method);
  const updates = fake.requests.filter(request => request.method === 'thread/settings/update').map(request => request.params);
  assert.deepEqual(updates, [{ threadId: 'thread', model: 'native-model' }, { threadId: 'thread', approvalsReviewer: 'auto_review' }]);
  assert.ok(methods.lastIndexOf('thread/settings/update') < methods.indexOf('thread/queue/add'));
  fake.complete(fake.turns[0], 'reviewed automatically'); await run.bridge.done;
  assert.equal(run.output.join(''), 'reviewed automatically\n\n');
});

test('a desktop app that refuses the automatic reviewer still gets the prompt, and the turn says so once it starts', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method === 'thread/settings/update') { fake.error(request, 'unknown field approvalsReviewer'); return true; }
  });
  const run = await open(fake, 'auto-review-refused', undefined, undefined, undefined, { approvalsReviewer: 'auto_review' });
  t.after(() => run.bridge.close());
  await begin(fake, run.bridge);
  assert.equal(fake.queue.length + fake.turns.length, 1);
  await until(() => run.started.length === 1 ? true : undefined);
  fake.complete(fake.turns[0], 'asked the app'); await run.bridge.done;
  assert.equal(run.finished[0].status, 'completed');
  assert.match(run.output[0], /^\[Tower\] The Codex app did not accept Auto approval review\. Approval requests will wait for you in the Codex app\.\n$/);
  assert.match(run.output.join(''), /asked the app/);
});

test('model update rejection or connection loss never admits the prompt', async t => {
  for (const lost of [false, true]) {
    await t.test(lost ? 'lost acknowledgement' : 'provider rejected model', async t => {
      const fake = await fixture(t, (request, fake) => {
        if (request.method !== 'thread/settings/update') return;
        if (lost) fake.socket.terminate(); else fake.error(request, 'private raw model error');
        return true;
      });
      const run = await open(fake, 'model-failure', undefined, 'native-model');
      await run.bridge.start().catch(() => {}); await run.bridge.done;
      assert.equal(run.finished[0].status, 'error');
      assert.equal(fake.requests.some(request => request.method === 'thread/queue/add'), false);
      assert.equal(fake.turns.length, 0);
      assert.doesNotMatch(run.finished[0].error || '', /private/);
    });
  }
});

test('native queue input preserves image paths as localImage blocks in the same thread', async t => {
  const fake = await fixture(t);
  const paths = ['/private/owned upload/image one.png', '/private/owned upload/두번째.jpg'];
  const run = await open(fake, 'images', paths);
  await begin(fake, run.bridge);
  const added = fake.requests.find(request => request.method === 'thread/queue/add');
  assert.equal(added!.params.threadId, 'thread');
  assert.deepEqual(added!.params.input.slice(1), paths.map(path => ({ type: 'localImage', path })));
  fake.complete(fake.turns[0], 'Both images received');
  await run.bridge.done;
  assert.equal(run.finished[0].status, 'completed');
});

test('opening is read-only and never resumes or creates an unloaded thread', async t => {
  const fake = await fixture(t);
  fake.loaded = [];
  const bridge = await openCodexBridgeRun({ codexHome: fake.codexHome, threadId: 'thread', cwd: '/conversation', runId: 'monitor-run', prompt: 'unused', onStarted() {}, onOutput() {}, onFinished() {} });
  assert.equal(bridge, undefined);
  assert.deepEqual(fake.requests.map(request => request.method), ['initialize', 'initialized', 'thread/loaded/list']);
});

test('existing writer receives the exact queued prompt and output/completion correlate to its turn', async t => {
  const fake = await fixture(t);
  const { bridge, output, started, finished } = await open(fake);
  t.after(() => bridge.close());
  assert.equal(fake.requests.some(request => request.method === 'thread/resume'), false);
  await begin(fake, bridge);
  assert.deepEqual(fake.requests.find(request => request.method === 'thread/resume')?.params, { threadId: 'thread', excludeTurns: true });
  assert.deepEqual(fake.requests.find(request => request.method === 'thread/queue/add')?.params.input, [{ type: 'text', text: 'Exact prompt: $(never execute)\n새 요청', text_elements: [] }]);
  assert.equal(fake.requests.some(request => ['thread/start', 'thread/fork', 'turn/start', 'turn/steer', 'command/exec'].includes(request.method)), false);
  assert.equal(fake.requests.some(request => request.method === 'thread/settings/update'), false);
  fake.notice('item/agentMessage/delta', { threadId: 'another-thread', turnId: 'turn-monitor-run', itemId: 'wrong', delta: 'SECRET OTHER THREAD' });
  fake.notice('turn/completed', { threadId: 'thread', turn: { id: 'other-turn', status: 'completed', items: [] } });
  fake.complete(fake.turns[0], 'Answer from the existing writer');
  await bridge.done;
  assert.deepEqual(started, ['turn-monitor-run']);
  assert.equal(output.join(''), 'Answer from the existing writer\n\n');
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('a turn that completes before queue/start responds retains its early output and completion', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start') return;
    const turn = fake.createTurn(request.params.queuedSubmissionId, false);
    fake.notice('item/agentMessage/delta', { threadId: 'thread', turnId: turn.id, itemId: 'early', delta: 'Fast answer' });
    fake.notice('turn/completed', { threadId: 'thread', turn: { ...turn, status: 'completed', items: [] } });
    fake.notice('item/started', { threadId: 'thread', turnId: turn.id, item: turn.items[0] });
    fake.reply(request, { turn });
    return true;
  });
  const { bridge, output, started, finished } = await open(fake);
  t.after(() => bridge.close());
  await bridge.start(); await bridge.done;
  assert.deepEqual(started, ['turn-monitor-run']);
  assert.equal(output.join(''), 'Fast answer');
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('busy start races wait without steering or resending the queued prompt', async t => {
  let busy = true;
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start' || !busy) return;
    busy = false; fake.error(request, 'thread already has an active or pending turn'); return true;
  });
  const { bridge, started, finished } = await open(fake);
  t.after(() => bridge.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await begin(fake, bridge);
  assert.deepEqual(started, []);
  fake.notice('thread/status/changed', { threadId: 'thread', status: { type: 'idle' } });
  t.mock.timers.tick(1000);
  await settle(() => started.length === 1);
  fake.complete(fake.turns[0], 'Done'); await bridge.done;
  assert.equal(fake.requests.filter(request => request.method === 'thread/queue/add').length, 1);
  assert.equal(fake.requests.filter(request => request.method === 'thread/queue/start').length, 2);
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('the desktop may start the queued prompt first and its clientId still identifies the owned turn', async t => {
  const fake = await fixture(t); fake.active = true;
  const { bridge, started, output } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  const turn = fake.createTurn('queue-monitor-run');
  fake.complete(turn, 'Started by desktop'); await bridge.done;
  assert.equal(fake.requests.some(request => request.method === 'thread/queue/start'), false);
  assert.deepEqual(started, [turn.id]);
  assert.equal(output.join(''), 'Started by desktop\n\n');
});

test('queued cancellation deletes only this request and leaves the existing turn and other queue items alone', async t => {
  const fake = await fixture(t); fake.active = true;
  fake.queue.push({ id: 'someone-else', clientUserMessageId: 'external', input: [] });
  const { bridge, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge); await bridge.cancel(); await bridge.done;
  assert.deepEqual(fake.queue.map(item => item.id), ['someone-else']);
  assert.deepEqual(fake.requests.find(request => request.method === 'thread/queue/delete')?.params, { threadId: 'thread', queuedSubmissionId: 'queue-monitor-run' });
  assert.equal(fake.requests.some(request => request.method === 'turn/interrupt'), false);
  assert.deepEqual(finished, [{ status: 'cancelled' }]);
});

test('a stop pressed while the app is asked to begin the turn waits for that answer and stops the turn', async t => {
  let asked: Request | undefined;
  const fake = await fixture(t, request => { if (request.method !== 'thread/queue/start') return; asked = request; return true; });
  const { bridge, finished } = await open(fake);
  t.after(() => bridge.close());
  await bridge.start();
  await until(() => asked);
  const cancelled = bridge.cancel();
  fake.handle(asked!);
  await cancelled;
  assert.deepEqual([fake.asked('thread/queue/delete').length, fake.asked('turn/interrupt').map(({ params }) => params.turnId), finished], [0, ['turn-monitor-run'], [{ status: 'cancelled' }]]);
});

test('cancel racing a desktop start recovers its clientId and interrupts only the matching turn', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/delete') return;
    fake.createTurn(request.params.queuedSubmissionId, false);
    fake.reply(request, { deleted: false }); return true;
  });
  fake.active = true;
  fake.turns.push({ id: 'external-turn', status: 'completed', items: [{ type: 'userMessage', id: 'external-user', clientId: 'external' }] });
  const { bridge, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge); await bridge.cancel(); await bridge.done;
  assert.deepEqual(fake.requests.find(request => request.method === 'turn/interrupt')?.params, { threadId: 'thread', turnId: 'turn-monitor-run' });
  assert.deepEqual(finished, [{ status: 'cancelled' }]);
});

test('connection loss after queue submission is reported once without retry or a second writer', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/add') return;
    fake.socket.terminate(); return true;
  });
  const { bridge, finished } = await open(fake);
  await bridge.start(); await bridge.done;
  assert.equal(fake.requests.filter(request => request.method === 'thread/queue/add').length, 1);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'error');
  assert.match(finished[0].error!, /자동으로 다시 보내지 않았습니다/);
});

test('an app that answers nonsense, or not at all, ends the bridge with its own words and is asked nothing again', async t => {
  for (const [mode, error] of [
    ['nonsense', 'Codex 데스크톱이 올바르지 않은 응답을 보냈습니다.'],
    ['silence', 'Codex thread/queue/add 응답을 확인하지 못했습니다. 요청을 다시 보내지 않았습니다. 원래 앱에서 확인하세요.'],
  ] as const) await t.test(mode, async t => {
    const fake = await fixture(t, (request, fake) => {
      if (request.method !== 'thread/queue/add') return;
      if (mode === 'nonsense') fake.socket.send('not json');
      return true;
    });
    const run = await open(fake);
    // The answer deadline runs on a fake clock from the start; the socket stays real.
    if (mode === 'silence') t.mock.timers.enable({ apis: ['setTimeout'] });
    const start = run.bridge.start();
    if (mode === 'silence') {
      await settle(() => fake.requests.some(request => request.method === 'thread/queue/add'));
      t.mock.timers.tick(15_000);
    }
    await start; await run.bridge.done;
    assert.deepEqual(run.finished, [{ status: 'error', error }]);
    await until(() => fake.socket.readyState === fake.socket.CLOSED);
    assert.equal(fake.requests.at(-1)!.method, 'thread/queue/add');
  });
});

test('a request of the app\'s own (an approval) is left to the app, and a notification without parameters is passed over', async t => {
  const fake = await fixture(t);
  const run = await open(fake);
  await begin(fake, run.bridge);
  const turn = fake.turns[0];
  fake.socket.send(JSON.stringify({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: turn.id, itemId: 'tool', command: 'true' } }));
  // Not even one that looks like news of this turn.
  fake.socket.send(JSON.stringify({ id: 2, method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: turn.id, itemId: 'asked', delta: 'From a request.' } }));
  fake.socket.send(JSON.stringify({ method: 'skills/changed' }));
  fake.complete(turn, 'Done'); await run.bridge.done;
  assert.equal(run.finished[0].status, 'completed');
  assert.equal(run.output.join(''), 'Done\n\n');
  assert.ok(fake.requests.every(request => request.method), 'Tower only ever sent requests of its own');
});

test('closing the bridge only disconnects and never sends an interrupt or approval response', async t => {
  const fake = await fixture(t);
  const { bridge, finished } = await open(fake);
  await begin(fake, bridge);
  fake.socket.send(JSON.stringify({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: 'turn-monitor-run' } }));
  await delay(20);
  bridge.close(); await bridge.done;
  assert.equal(fake.requests.some(request => request.method === 'turn/interrupt' || request.id === 900), false);
  assert.equal(fake.turns[0].status, 'inProgress');
  assert.equal(finished[0].status, 'error');
});

test('missing notifications recover a desktop-started completed turn and its full output from history', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/add') return;
    const queued = { id: 'queue-monitor-run', clientUserMessageId: request.params.clientUserMessageId, input: request.params.input };
    fake.queue.push(queued);
    const turn = fake.createTurn(queued.id, false);
    turn.status = 'completed'; fake.active = false;
    turn.items.push({ type: 'agentMessage', id: 'persisted-answer', text: 'Complete answer from persisted history' });
    fake.reply(request, { queuedSubmission: queued });
    return true;
  });
  const { bridge, started, output, finished } = await open(fake);
  t.after(() => bridge.close());
  await bridge.start(); await bridge.done;
  assert.deepEqual(started, ['turn-monitor-run']);
  assert.equal(output.join(''), 'Complete answer from persisted history\n\n');
  assert.deepEqual(finished, [{ status: 'completed' }]);
  assert.equal(fake.requests.some(request => request.method === 'thread/queue/start'), false);
});

test('a turn the usage limit ended asks the app once when it resets, however often the end is reported', async t => {
  let asked: Request | undefined;
  const fake = await fixture(t, (request, _fake) => { if (request.method === 'account/rateLimits/read') { asked = request; return true; } });
  const { bridge, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  const turn = fake.turns[0];
  Object.assign(turn, { status: 'failed', error: { message: 'fixture limit', codexErrorInfo: 'usageLimitExceeded' } }); fake.active = false;
  fake.notice('turn/completed', { threadId: 'thread', turn });
  await until(() => asked);
  assert.equal(bridge.canSteer!(), false, 'the turn is over');
  fake.notice('turn/completed', { threadId: 'thread', turn });
  fake.reply(asked!, { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1789520000 }, secondary: null } });
  await bridge.done;
  assert.deepEqual(finished, [{ status: 'error', error: 'fixture limit', limit: { resetsAt: 1789520000_000, progressed: false } }]);
  assert.equal(fake.requests.filter(request => request.method === 'account/rateLimits/read').length, 1);
});

test('a turn stopped while the app is asked when the limit resets ends as the limit ended it', async t => {
  let asked = false;
  const fake = await fixture(t, request => { if (request.method === 'account/rateLimits/read') return asked = true; });
  const { bridge, finished } = await open(fake);
  await begin(fake, bridge);
  const turn = fake.turns[0];
  Object.assign(turn, { status: 'failed', error: { message: 'fixture limit', codexErrorInfo: 'usageLimitExceeded' } }); fake.active = false;
  fake.notice('turn/completed', { threadId: 'thread', turn });
  await until(() => asked);
  await bridge.cancel();
  assert.deepEqual(finished, [{ status: 'error', error: 'fixture limit' }]);
  assert.equal(fake.requests.some(request => request.method === 'turn/interrupt'), false, 'there is no turn left to stop');
});

test('a thread unloaded after opening is not resumed by start and no prompt is submitted', async t => {
  const fake = await fixture(t);
  const { bridge, finished } = await open(fake);
  fake.loaded = [];
  await assert.rejects(bridge.start(), /새 writer를 만들지 않았습니다/);
  await bridge.done;
  assert.equal(fake.requests.some(request => ['thread/resume', 'thread/queue/add'].includes(request.method)), false);
  assert.equal(finished[0].status, 'error');
});

test('repeated start calls still add only one prompt', async t => {
  const fake = await fixture(t);
  const { bridge } = await open(fake);
  t.after(() => bridge.close());
  await Promise.all([bridge.start(), begin(fake, bridge)]);
  fake.complete(fake.turns[0], 'One task'); await bridge.done;
  assert.equal(fake.requests.filter(request => request.method === 'thread/queue/add').length, 1);
});

test('a stale interrupted turn in queue/start response cannot claim or finish the new request', async t => {
  const previous = { id: 'previous-interrupted', status: 'interrupted', items: [{ id: 'old-user', type: 'userMessage', clientId: 'previous-run' }] };
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start') return;
    fake.createTurn(request.params.queuedSubmissionId, false);
    fake.notice('turn/completed', { threadId: 'thread', turn: previous });
    fake.reply(request, { turn: previous });
    return true;
  });
  const { bridge, started, output, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  assert.deepEqual(started, []);
  assert.deepEqual(finished, []);
  const own = fake.turns[0];
  fake.notice('item/started', { threadId: 'thread', turnId: own.id, item: own.items[0] });
  fake.notice('turn/completed', { threadId: 'thread', turn: previous });
  fake.complete(own, 'New request actually completed');
  await bridge.done;
  assert.deepEqual(started, [own.id]);
  assert.equal(output.join(''), 'New request actually completed\n\n');
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('cancellation after an uncorrelated start response recovers the clientId before interrupting', async t => {
  const previous = { id: 'unrelated-active', status: 'inProgress', items: [{ id: 'other-user', type: 'userMessage', clientId: 'other-run' }] };
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start') return;
    fake.createTurn(request.params.queuedSubmissionId, false);
    fake.turns.push(previous);
    fake.reply(request, { turn: previous });
    return true;
  });
  const { bridge, started, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  assert.deepEqual(started, []);
  await bridge.cancel(); await bridge.done;
  assert.deepEqual(started, ['turn-monitor-run']);
  assert.deepEqual(fake.requests.find(request => request.method === 'turn/interrupt')?.params, { threadId: 'thread', turnId: 'turn-monitor-run' });
  assert.equal(previous.status, 'inProgress');
  assert.deepEqual(finished, [{ status: 'cancelled' }]);
});

test('a start response without the clientId waits for persisted ownership evidence', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start') return;
    const own = fake.createTurn(request.params.queuedSubmissionId, false);
    fake.reply(request, { turn: { ...own, items: [] } });
    return true;
  });
  const { bridge, started, finished } = await open(fake);
  t.after(() => bridge.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await begin(fake, bridge);
  assert.deepEqual(started, []);
  t.mock.timers.tick(1000);
  await settle(() => started.length === 1);
  assert.deepEqual(started, ['turn-monitor-run']);
  fake.complete(fake.turns[0], 'Verified from persisted client ID'); await bridge.done;
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('a new clientId temporarily attached to the previous interrupted turn waits for a new turn ID', async t => {
  const previous: FakeTurn = { id: 'previous-interrupted', status: 'interrupted', items: [{ id: 'old-user', type: 'userMessage', clientId: 'previous-run' }] };
  let admitted!: QueueItem;
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/add') return;
    admitted = { id: 'queue-monitor-run', clientUserMessageId: request.params.clientUserMessageId, input: request.params.input };
    previous.items.push({ id: 'new-user', type: 'userMessage', clientId: request.params.clientUserMessageId });
    fake.reply(request, { queuedSubmission: admitted });
    return true;
  });
  fake.turns.push(previous);
  const { bridge, started, output, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  assert.deepEqual(started, []);
  assert.deepEqual(finished, []);
  fake.notice('item/started', { threadId: 'thread', turnId: previous.id, item: previous.items[1] });
  fake.notice('turn/completed', { threadId: 'thread', turn: previous });
  await delay(20);
  assert.deepEqual(started, []);
  assert.deepEqual(finished, []);
  fake.queue.push(admitted);
  const own = fake.createTurn(admitted.id);
  fake.complete(own, 'New turn after cancellation completed');
  await bridge.done;
  assert.deepEqual(started, [own.id]);
  assert.equal(output.join(''), 'New turn after cancellation completed\n\n');
  assert.deepEqual(finished, [{ status: 'completed' }]);
});

test('cancellation waits through temporary old-turn ownership until the new queued turn appears', async t => {
  const previous: FakeTurn = { id: 'previous-interrupted', status: 'interrupted', items: [{ id: 'old-user', type: 'userMessage', clientId: 'previous-run' }] };
  let admitted!: QueueItem;
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/queue/start') return;
    admitted = fake.queue.splice(fake.queue.findIndex(item => item.id === request.params.queuedSubmissionId), 1)[0];
    previous.items.push({ id: 'new-user', type: 'userMessage', clientId: admitted.clientUserMessageId });
    fake.reply(request, { turn: previous });
    return true;
  });
  fake.turns.push(previous);
  const { bridge, started, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  let returned = false;
  const cancellation = bridge.cancel().then(() => { returned = true; });
  await until(() => fake.requests.some(request => request.method === 'thread/items/list'));
  await delay(20);
  assert.equal(returned, false);
  assert.deepEqual(started, []);
  assert.deepEqual(finished, []);
  fake.queue.push(admitted);
  fake.createTurn(admitted.id);
  await cancellation; await bridge.done;
  assert.deepEqual(fake.requests.find(request => request.method === 'turn/interrupt')?.params, { threadId: 'thread', turnId: 'turn-monitor-run' });
  assert.deepEqual(finished, [{ status: 'cancelled' }]);
});

test('an interrupt acknowledgement stays pending until the matching turn confirms interruption', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'turn/interrupt') return;
    fake.reply(request, {}); return true;
  });
  const { bridge, finished } = await open(fake);
  t.after(() => bridge.close());
  await begin(fake, bridge);
  let returned = false;
  const cancellation = bridge.cancel().then(() => { returned = true; });
  await until(() => fake.requests.some(request => request.method === 'turn/interrupt'));
  await delay(30);
  assert.equal(returned, false);
  assert.equal(fake.turns[0].status, 'inProgress');
  assert.deepEqual(finished, []);
  fake.notice('turn/completed', { threadId: 'thread', turn: { id: 'external-turn', status: 'interrupted', items: [] } });
  await delay(10);
  assert.deepEqual(finished, []);
  fake.complete(fake.turns[0], '', 'interrupted');
  await cancellation; await bridge.done;
  assert.deepEqual(finished, [{ status: 'cancelled' }]);
});

test('an acknowledged interrupt followed by connection loss rejects cancellation and retains unknown status', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'turn/interrupt') return;
    fake.reply(request, {});
    setTimeout(() => fake.socket.terminate(), 10);
    return true;
  });
  const { bridge, finished } = await open(fake);
  await begin(fake, bridge);
  await assert.rejects(bridge.cancel(), /연결이 끊겼습니다/);
  await bridge.done;
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'error');
  assert.equal(fake.turns[0].status, 'inProgress');
});

test('closing during cancellation reports unknown completion instead of confirming cancellation', async t => {
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'turn/interrupt') return;
    fake.reply(request, {}); return true;
  });
  const { bridge, finished } = await open(fake);
  await begin(fake, bridge);
  const rejected = assert.rejects(bridge.cancel(), /원래 앱에서 계속 실행될 수 있습니다/);
  await until(() => fake.requests.some(request => request.method === 'turn/interrupt'));
  bridge.close();
  await rejected; await bridge.done;
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'error');
  assert.equal(fake.turns[0].status, 'inProgress');
});

test('an acknowledged interrupt times out without marking a still-running turn cancelled', async t => {
  let acknowledged = false;
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'turn/interrupt') return;
    fake.reply(request, {}); acknowledged = true; return true;
  });
  const { bridge, finished } = await open(fake);
  // The bridge's own deadlines and polls run on a fake clock from its start; the socket stays real.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await begin(fake, bridge);
  const cancelled = assert.rejects(bridge.cancel(), /12초 안에 Codex 작업 종료를 확인하지 못했습니다/);
  await settle(() => acknowledged);
  t.mock.timers.tick(11_999);
  await settle();
  assert.equal(finished.length, 0, 'not given up before the deadline');
  t.mock.timers.tick(1);
  await cancelled;
  await bridge.done;
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'error');
  assert.equal(fake.turns[0].status, 'inProgress');
});

for (const mode of ['ok', 'rejected', 'mismatch', 'lost', 'timeout']) {
  test(`bridge steering ${mode} stays on the correlated active turn`, async t => {
    const fake = await fixture(t, (request, fake) => {
      if (request.method !== 'turn/steer') return;
      if (mode === 'timeout') return true;
      if (mode === 'lost') fake.socket.terminate();
      else if (mode === 'rejected') fake.error(request, 'active turn mismatch');
      else fake.reply(request, { turnId: mode === 'mismatch' ? 'other-turn' : fake.turns[0].id });
      return true;
    });
    const run = await open(fake);
    t.after(() => run.bridge.close());
    assert.equal(run.bridge.canSteer!(), false);
    await assert.rejects(run.bridge.steer!({ id: 'queued', prompt: 'later' }), { disposition: 'rejected' });
    // The 15 s answer deadline and the bridge's polls run on a fake clock from its start; the socket stays real.
    if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    await begin(fake, run.bridge);
    assert.equal(run.bridge.canSteer!(), true);
    const result = run.bridge.steer!({ id: 'queued', prompt: 'New instruction', imagePaths: ['/tmp/image path.png'] });
    assert.equal(run.bridge.canSteer!(), false);
    await assert.rejects(run.bridge.steer!({ id: 'duplicate', prompt: 'later' }), { disposition: 'rejected' });
    if (mode === 'timeout') {
      await settle(() => fake.requests.some(request => request.method === 'turn/steer'));
      // Only the steer is left unanswered (begin() awaited every other answer), so only its deadline can pass.
      assert.deepEqual(fake.unanswered('turn/steer'), []);
      t.mock.timers.tick(15_000);
    }
    if (mode === 'ok') await result;
    else await assert.rejects(result, { disposition: mode === 'rejected' ? 'rejected' : 'uncertain' });
    assert.deepEqual(fake.requests.find(request => request.method === 'turn/steer')?.params, {
      threadId: 'thread', expectedTurnId: 'turn-monitor-run', clientUserMessageId: 'queued',
      input: [{ type: 'text', text: 'New instruction', text_elements: [] }, { type: 'localImage', path: '/tmp/image path.png' }],
    });
    assert.equal(fake.requests.filter(request => request.method === 'thread/queue/add').length, 1);
    assert.equal(fake.requests.some(request => request.method === 'turn/interrupt'), false);
    if (mode !== 'lost') {
      assert.equal(run.finished.length, 0);
      assert.equal(run.bridge.canSteer!(), true);
      fake.complete(fake.turns[0], 'Original turn continued');
    }
    await run.bridge.done;
    assert.equal(run.bridge.canSteer!(), false);
    await assert.rejects(run.bridge.steer!({ id: 'late', prompt: 'later' }), { disposition: 'rejected' });
    assert.equal(fake.requests.filter(request => request.method === 'turn/steer').length, 1);
  });
}

test('a refusal by the reviewer in the Codex app is reported for the owner\'s own turn', async t => {
  const fake = await fixture(t);
  const denied: string[] = [];
  const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { onDenied: denial => { denied.push(`${denial.id} ${denial.detail} ${denial.cwd}`); } });
  await begin(fake, run.bridge);
  const review = (reviewId: string, turnId: string, status = 'denied') => fake.notice('item/autoApprovalReview/completed', { threadId: 'thread', turnId, reviewId, review: { status, rationale: 'No.' }, action: { type: 'command', source: 'shell', command: `touch ${reviewId}`, cwd: '/w' } });
  review('other', 'another-turn'); review('fine', fake.turns[0]!.id, 'approved'); review('mine', fake.turns[0]!.id);
  await until(() => denied.length > 0);
  assert.deepEqual(denied, ['mine touch mine /w']);
  fake.complete(fake.turns[0]!, 'Done');
  await run.bridge!.done;
});

test('a turn under way is told anew from its history with what came since: nothing twice, from its middle, or before it is complete', async t => {
  const said = (id: string, text: string) => ({ type: 'agentMessage', id, text }), command = { type: 'commandExecution', id: 'command', command: 'ls' };
  const history = [{ item: { type: 'userMessage', id: 'user', clientId: 'monitor-run' } }, { item: said('first', 'First.'), startedAtMs: 1, completedAtMs: 2 }, { item: { ...command, status: 'inProgress' } },
    { item: said('half', 'Ha'), startedAtMs: 3, completedAtMs: null }, { item: { type: 'userMessage', id: 'inserted', clientId: 'insert' }, startedAtMs: null, completedAtMs: null }].map(entry => ({ turnId: 'turn', ...entry }));
  let look: (() => void) | undefined;
  const fake = await fixture(t, (request, fake) => {
    if (request.method === 'thread/turns/list' && !look) { look = () => fake.handle(request); return true; }
    if (request.method !== 'thread/items/list') return;
    const from = Number(request.params.cursor ?? 0);
    fake.reply(request, { data: history.slice(from, from + 2), nextCursor: from + 2 < history.length ? String(from + 2) : null });
    return true;
  });
  const turn: FakeTurn = { id: 'turn', status: 'inProgress', items: [] }, taken: string[] = [];
  fake.turns = [turn]; fake.active = true;
  const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { from: { after: null, turnId: 'turn' }, onTaken: id => { taken.push(id); } });
  t.after(() => run.bridge.close());
  void run.bridge.start();
  await until(() => look);
  // Subscribed already, while the history is still being read.
  fake.completeItem(turn, said('first', 'First.'));
  fake.delta(turn, 'half', 'lf');
  fake.begins(turn, 'since', 'Sin');
  look!();
  await until(() => run.output.length > 1);
  assert.deepEqual([run.started, run.output, taken], [['turn'], ['First.\n\n', 'Sin'], ['monitor-run', 'insert']]);
  fake.delta(turn, 'half', ' way');
  fake.completeItem(turn, said('since', 'Since then.'));
  fake.delta(turn, 'since', 'late');
  fake.completeItem(turn, said('half', 'Half way.'));
  fake.completeItem(turn, { ...command, status: 'completed', aggregatedOutput: 'README.md' });
  fake.end(turn);
  await run.bridge.done;
  assert.equal(run.output.join(''), 'First.\n\nSince then.\n\nHalf way.\n\n$ ls\nREADME.md\n');
  assert.deepEqual(run.finished, [{ status: 'completed' }]);
  assert.deepEqual(fake.requests.filter(request => /queue|steer|interrupt/.test(request.method)), []);
});

/** A turn under way that is connected to; whatever `meanwhile` tells is told while its history is being read, and whatever `then` tells once that is asked for again. */
async function attached(t: Parameters<typeof fixture>[0], meanwhile: (fake: Fake, turn: FakeTurn) => void, then?: (fake: Fake, turn: FakeTurn) => void) {
  const turn: FakeTurn = { id: 'turn', status: 'inProgress', items: [{ type: 'userMessage', id: 'user', clientId: 'monitor-run' }] }, denied: string[] = [];
  let reads = 0;
  const fake = await fixture(t, (request, fake) => {
    if (request.method !== 'thread/items/list') return;
    if (++reads === 2) then?.(fake, turn);
    if (reads > 1) return;
    // The history as it was before any of that.
    const data = turn.items.map(item => ({ turnId: turn.id, item }));
    meanwhile(fake, turn);
    fake.reply(request, { data, nextCursor: null });
    return true;
  });
  fake.turns = [turn]; fake.active = true;
  const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { from: { after: null, turnId: 'turn' }, onDenied: denial => { denied.push(denial.id); } });
  t.after(() => run.bridge.close());
  await run.bridge.start();
  return { fake, turn, run, denied };
}
const review = (fake: Fake, turn: FakeTurn, reviewId: string) => fake.notice('item/autoApprovalReview/completed', { threadId: 'thread', turnId: turn.id, reviewId, review: { status: 'denied', rationale: 'No.' }, action: { type: 'command', source: 'shell', command: 'git push', cwd: '/w' } });

test('what was too much to keep while a turn\'s history was read is read there before the turn ends', async t => {
  const long = `${'x'.repeat(600_000)}the end`;
  const { run } = await attached(t, (fake, turn) => {
    fake.completeItem(turn, { type: 'commandExecution', id: 'command', command: 'make', status: 'completed', aggregatedOutput: long });
    fake.end(turn);
  });
  await run.bridge.done;
  assert.deepEqual([run.output.join(''), run.finished], [`$ make\n${long.slice(-4000)}\n`, [{ status: 'completed' }]]);
});

test('a message part of which was too much to keep is not told on from its middle, only whole, and once; a refusal is always kept', async t => {
  const words = Array.from({ length: 300 }, (_, index) => `${index} `);
  const { run, fake, turn, denied } = await attached(t, (fake, turn) => {
    fake.begins(turn, 'long', '');
    for (const word of words) fake.delta(turn, 'long', word);
    review(fake, turn, 'refused');
  });
  await until(() => denied.length > 0);
  fake.delta(turn, 'long', 'and on');
  fake.item(turn, { type: 'agentMessage', id: 'long', text: `${words.join('')}and on` });
  // One that begins since is told as it comes.
  fake.begins(turn, 'next', 'Next');
  await until(() => run.output.at(-1) === 'Next');
  fake.completeItem(turn, { type: 'agentMessage', id: 'next', text: 'Next.' });
  fake.end(turn);
  await run.bridge.done;
  assert.equal(run.output.join(''), `${words.join('')}and on\n\nNext.\n\n`);
  assert.deepEqual([denied, run.finished], [['refused'], [{ status: 'completed' }]]);
});

for (const [name, more] of [['little', 1], ['too much again', 300]] as const) test(`what comes while the rest is read from the history is told after it, ${name}`, async t => {
  const words = Array.from({ length: 300 }, (_, index) => `${index} `), next = Array.from({ length: more }, (_, index) => `next ${index} `);
  const { run, fake, turn } = await attached(t, (fake, turn) => {
    fake.begins(turn, 'long', '');
    for (const word of words) fake.delta(turn, 'long', word);
    fake.completeItem(turn, { type: 'agentMessage', id: 'long', text: words.join('') });
  }, (fake, turn) => {
    fake.begins(turn, 'next', '');
    for (const word of next) fake.delta(turn, 'next', word);
  });
  await until(() => fake.asked('thread/items/list').length > (more > 1 ? 2 : 1));
  fake.completeItem(turn, { type: 'agentMessage', id: 'next', text: next.join('') });
  fake.end(turn);
  await run.bridge.done;
  assert.equal(run.output.join(''), `${words.join('')}\n\n${next.join('')}\n\n`);
  assert.deepEqual(run.finished, [{ status: 'completed' }]);
});

test('a request looked for again is not taken for the turn before it, which can show its ID for a moment', async t => {
  const fake = await fixture(t), user = { id: 'user', type: 'userMessage', clientId: 'monitor-run' };
  fake.turns = [{ id: 'before', status: 'completed', items: [user] }];
  const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { from: { after: 'before' } });
  t.after(() => run.bridge.close());
  const found = run.bridge.start();
  await until(() => fake.asked('thread/items/list').length > 0);
  await fake.arrived();
  assert.deepEqual([run.started, run.finished], [[], []]);
  fake.turns = [{ id: 'own', status: 'completed', items: [user, { type: 'agentMessage', id: 'answer', text: 'Done.' }] }, { id: 'before', status: 'completed', items: [] }];
  await found; await run.bridge.done;
  assert.deepEqual([run.started, run.output, run.finished], [['own'], ['Done.\n\n'], [{ status: 'completed' }]]);
});

test('what goes wrong while a request is looked for is told to whoever looks for it, who asks again, and does not end the request', async t => {
  for (const method of ['thread/resume', 'thread/queue/list', 'thread/items/list']) await t.test(method, async t => {
    const fake = await fixture(t, (request, fake) => { if (request.method === method) { fake.drop(); return true; } }), finished: unknown[] = [];
    const options = { codexHome: fake.codexHome, threadId: 'thread', cwd: '/conversation', runId: 'monitor-run', prompt: 'unused', from: { after: null }, onStarted() {}, onOutput() {}, onFinished: (result: unknown) => { finished.push(result); } };
    await assert.rejects(async () => (await openCodexBridgeRun(options))!.start(), /연결이 끊겼습니다/);
    assert.deepEqual(finished, []);
  });
});

test('where a request can be found again is noted before it goes out, and it does not go out when that cannot be', async t => {
  for (const [name, noted] of [['noted', async () => true], ['stopped meanwhile', async () => false], ['not noted', async () => { throw new Error('disk is full'); }]] as const) await t.test(name, async t => {
    const fake = await fixture(t), requests: unknown[] = [], queued: string[] = [];
    fake.turns = [{ id: 'newest', status: 'completed', items: [] }, { id: 'older', status: 'completed', items: [] }]; fake.active = true;
    const run = await open(fake, 'monitor-run', undefined, undefined, undefined, { onSending: async request => { requests.push(request, fake.asked('thread/queue/add').length); return noted(); }, onQueued: id => { queued.push(id); } });
    t.after(() => run.bridge.close());
    await run.bridge.start().catch(() => {});
    assert.deepEqual(requests, [{ after: 'newest' }, 0]);
    assert.deepEqual([queued, fake.asked('thread/queue/add').length], name === 'noted' ? [['queue-monitor-run'], 1] : [[], 0]);
    assert.deepEqual(run.finished, name === 'noted' ? [] : name === 'not noted' ? [{ status: 'error', error: 'disk is full' }] : [{ status: 'cancelled' }]);
  });
});
