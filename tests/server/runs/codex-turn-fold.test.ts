import assert from 'node:assert/strict';
import test from 'node:test';
import { CHILD, playCodex, ROOT, settled, START, TURN, type FakeCodex, type Played } from './fixtures/fake-codex.js';
import { randomCodex } from './fixtures/random-codex.js';
import { seeded } from './fixtures/random-turn.js';
import { noteOf } from './fixtures/recorded-codex.js';

/**
 * A run of Tower's own Codex is what its turn's journal says, and nothing else: that lets another worker go on with it.
 * `check` rebuilds the turn and its run after every entry and goes on from there. The adapter's own tests do the same with
 * every scenario they have (see fixtures/recorded-codex.ts).
 */
const SEEDS = 1000;
const delta = (codex: FakeCodex, itemId: string, text: string): void => codex.notice('item/agentMessage/delta', { itemId, delta: text });
const completed = (codex: FakeCodex, item: object): void => codex.notice('item/completed', { item });
const reviewed = (codex: FakeCodex, reviewId: string): void => codex.notice('item/autoApprovalReview/completed', { reviewId, targetItemId: 'item', startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent',
  review: { status: 'denied', riskLevel: 'high', userAuthorization: 'low', rationale: 'Not asked for.' }, action: { type: 'command', source: 'shell', command: `touch /${reviewId}`, cwd: '/w' } });
const kinds = async (played: Played): Promise<string[]> => (await played.journal.entries()).map(noteOf).flatMap(note => note ? [note.kind] : []);

test('an owner\'s turn: its text, a question, a request answered, a refusal retried and a message inserted', async t => {
  const played = await playCodex(t), { codex, run, turn } = played;
  await codex.begins();
  delta(codex, 'm1', 'Hello '); completed(codex, { id: 'm1', type: 'agentMessage', text: 'Hello there' });
  completed(codex, { id: 'q1', type: 'agentMessage', text: 'Which colour?', questions: [{ title: 'Which colour?', options: ['Red'] }] });
  codex.asks('first'); codex.asks('second');
  assert.equal(run.approvals?.length, 2);
  await turn.answer!(run.approvals![0].id, 'allow');
  reviewed(codex, 'r1'); reviewed(codex, 'r2');
  const retried = turn.approveDenied!('r1'); codex.answer('thread/approveGuardianDeniedAction', { result: {} }); await retried;
  const inserted = turn.steer({ id: 'more', prompt: 'And this' }); codex.answer('turn/steer', { result: { turnId: TURN } }); await inserted;
  completed(codex, { id: 'c1', type: 'commandExecution', command: 'make', aggregatedOutput: 'done' });
  assert.deepEqual([run.output, run.asked?.map(({ id }) => id), run.approvals?.length, run.denied?.map(({ id, retry }) => [id, retry])],
    ['Hello there\n\nWhich colour?\n\n$ make\ndone\n', ['q1'], 1, [['r1', 'approved'], ['r2', undefined]]]);
  assert.equal(run.startedAt, new Date(START * 1000).toISOString());
  codex.completes(); codex.exits(null, 'SIGTERM');
  assert.equal(run.status, 'completed'); assert.equal(run.approvals, undefined);
  await played.check();
});

test('a master\'s turn has its replies with the times they came at, and takes no goal\'s next turn', async t => {
  const played = await playCodex(t, { master: true }), { codex, run } = played;
  await codex.begins();
  delta(codex, 'm1', 'One '); await new Promise(resolve => setImmediate(resolve)); delta(codex, 'm1', 'moment.'); completed(codex, { id: 'm1', type: 'agentMessage', text: 'One moment.' });
  completed(codex, { id: 'm2', type: 'agentMessage', text: 'Done.' });
  codex.notice('thread/goal/updated', { goal: { status: 'active' } });
  codex.completes(); codex.exits(null, 'SIGTERM');
  assert.deepEqual(run.replies?.map(({ id, text, done }) => [id, text, done]), [['m1:0', 'One moment.', true], ['m2:0', 'Done.', true]]);
  assert.ok(run.replies!.every(({ firstAt, completedAt }) => firstAt! <= completedAt!));
  await played.check();
});

test('a new conversation gets its message once its identity is saved; a turn whose message never left does not go on', async t => {
  let save!: (saved: boolean) => void;
  const played = await playCodex(t, { creating: true, saved: () => new Promise(resolve => { save = resolve; }) }), { codex, session } = played;
  codex.answer('initialize', { result: {} }); codex.opens(); await settled();
  assert.equal(session.nativeId, ROOT); assert.equal(codex.has('turn/start'), false);
  save(true); await settled();
  codex.answer('turn/start', { result: { turn: { id: TURN, status: 'inProgress', items: [] } } });
  codex.completes(); codex.exits(0);
  await played.check();
  const unsaved = await playCodex(t, { creating: true, saved: async () => { throw new Error('The disk is full.'); } });
  unsaved.codex.answer('initialize', { result: {} }); unsaved.codex.opens(); await settled();
  assert.equal(unsaved.codex.has('turn/start'), false);
  unsaved.codex.exits(null, 'SIGTERM');
  assert.match(JSON.stringify(unsaved.exits), /Cannot save the new conversation identity, so no message was submitted: The disk is full/);
  await unsaved.check();
});

test('a turn that got no answer in time because no process was ever started is started again; one that was stopped is over', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const waiting = await playCodex(t);
  t.mock.timers.tick(15_000);
  assert.ok(waiting.codex.stopped, 'it gave up on Codex'); assert.deepEqual(waiting.exits, []);
  waiting.codex.neverWas();
  assert.deepEqual([waiting.exits.map(({ kind }) => kind), waiting.run.status], [['unstarted'], 'queued']);

  for (const [after, status] of [[0, 'cancelled'], [15_000, 'error']] as const) {
    const stopping = await playCodex(t);
    t.mock.timers.tick(after);
    void stopping.turn.stop().catch(() => {});
    stopping.codex.neverWas();
    assert.deepEqual([stopping.exits.map(({ kind }) => kind), stopping.run.status], [['codex'], status]);
  }
});

test('a goal\'s turns: each next one is taken or not as the runs say, and what was refused before it is over', async t => {
  const may = [true, true, true, false];
  const played = await playCodex(t, { mayContinue: () => may.shift()! }), { codex, run } = played;
  await codex.begins();
  codex.notice('item/started', { item: { id: 'c0', type: 'commandExecution', command: 'x' } });
  reviewed(codex, 'r1');
  codex.notice('thread/goal/updated', { goal: { status: 'active' } }); codex.completes();
  assert.equal(run.denied?.length, 1);
  codex.notice('turn/started', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'inProgress', startedAt: START + 10 } });
  assert.equal(run.denied, undefined);
  codex.notice('item/completed', { turnId: 'turn-1', item: { id: 'm1', type: 'agentMessage', text: 'Next.' } });
  codex.notice('turn/completed', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed', completedAt: START + 20, items: [] } });
  codex.notice('turn/started', { turnId: 'turn-2', turn: { id: 'turn-2', status: 'inProgress' } });
  assert.deepEqual(may, []); assert.ok(codex.stopped);
  codex.exits(null, 'SIGTERM');
  assert.deepEqual(played.exits.map(exit => 'result' in exit && exit.result), [{ status: 'completed', finishedAt: new Date((START + 20) * 1000).toISOString() }]);
  await played.check();
});

test('a goal whose next turn comes before the submitted one is confirmed is asked about in order', async t => {
  const played = await playCodex(t), { codex, run } = played;
  codex.answer('initialize', { result: {} }); codex.opens(); await settled();
  codex.notice('thread/goal/updated', { goal: { status: 'active' } });
  completed(codex, { id: 'm0', type: 'agentMessage', text: 'First.' }); codex.completes();
  codex.notice('turn/started', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'inProgress' } });
  codex.notice('item/completed', { turnId: 'turn-1', item: { id: 'm1', type: 'agentMessage', text: 'Second.' } });
  codex.answer('turn/start', { result: { turn: { id: TURN, status: 'completed', items: [] } } });
  assert.equal(run.output, 'First.\n\nSecond.\n\n');
  codex.notice('thread/goal/cleared', {});
  codex.notice('turn/completed', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed', items: [] } });
  await played.check();
});

test('what follows the confirmation of a turn that is over already is part of it, and its own end says how it ended', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const over = async (turn: object = { status: 'completed' }): Promise<Played> => {
    const played = await playCodex(t), { codex } = played;
    codex.answer('initialize', { result: {} }); codex.opens(); await settled();
    codex.notice('thread/goal/updated', { goal: { status: 'active' } });
    codex.answer('turn/start', { result: { turn: { id: TURN, items: [], ...turn } } });
    return played;
  };
  const ends = async ({ codex, run, exits, check }: Played, result: object, output: string): Promise<void> => {
    if (!codex.over) codex.exits(null, 'SIGTERM');
    assert.deepEqual(exits.map(exit => 'result' in exit && exit.result), [result]); assert.equal(run.output, output);
    await check();
  };
  const told = await over();
  assert.equal(told.turn.canSteer(), false, 'nothing goes into it any more');
  completed(told.codex, { id: 'm1', type: 'agentMessage', text: 'Done.' });
  told.codex.notice('thread/goal/cleared', {}); told.codex.completes();
  assert.ok(told.codex.stopped, 'its own end is not waited for twice');
  await ends(told, { status: 'completed', finishedAt: new Date((START + 9) * 1000).toISOString() }, 'Done.\n\n');

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const next = await over();
  next.codex.completes(); next.codex.notice('turn/started', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'inProgress' } });
  t.mock.timers.tick(5000);
  assert.deepEqual([next.codex.stopped, next.turn.canSteer()], [false, true], 'its goal goes on in another turn');
  next.codex.notice('thread/goal/cleared', {}); next.codex.notice('turn/completed', { turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed', items: [] } });
  await ends(next, { status: 'completed', finishedAt: undefined }, '');

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const untold = await over();
  untold.codex.notice('thread/goal/cleared', {});
  const stopped = untold.turn.stop(); await settled();
  assert.equal(untold.codex.has('turn/interrupt'), false, 'there is nothing to interrupt');
  t.mock.timers.tick(999); completed(untold.codex, { id: 'm1', type: 'agentMessage', text: 'At last.' }); assert.equal(untold.codex.stopped, false);
  t.mock.timers.tick(1); assert.ok(untold.codex.stopped, 'and none that never comes for long');
  const end = ends(untold, { status: 'completed', finishedAt: undefined }, 'At last.\n\n');
  await stopped; await end;

  // No more can come of one that is gone, nor another turn of its goal.
  for (const [turn, result] of [[{ status: 'completed' }, { status: 'completed', finishedAt: undefined }],
    [{ status: 'failed', error: { message: 'Limit.', codexErrorInfo: 'usageLimitExceeded' } }, { status: 'error', error: 'Limit.', finishedAt: undefined, limit: { progressed: false } }]] as const) {
    const gone = await over(turn);
    gone.codex.exits(0, null, 'a warning');
    await ends(gone, result, '');
  }
});

test('a child\'s request, looked up while others come, is held for the owner under a name of its own', async t => {
  const played = await playCodex(t), { codex, run, turn } = played;
  await codex.begins();
  codex.say({ id: 7, method: 'item/fileChange/requestApproval', params: { threadId: CHILD, turnId: 'child-turn', itemId: 'patch' } });
  codex.asks('own');
  codex.answer('thread/read', { result: { thread: { id: CHILD, parentThreadId: ROOT, agentNickname: 'Faraday' } } });
  codex.answer('thread/turns/list', { result: { data: [{ id: 'child-turn', status: 'inProgress', startedAt: START + 1 }] } });
  codex.answer('thread/items/list', { result: { data: [], nextCursor: 'more' } });
  codex.answer('thread/items/list', { result: { data: [{ turnId: 'child-turn', item: { id: 'patch', type: 'fileChange', changes: [{ path: '/child', diff: '+' }] } }] } });
  assert.deepEqual(run.approvals?.map(({ toolName, origin }) => [toolName, origin?.agentName]), [['Codex command', undefined], ['Codex file changes', 'Faraday']]);
  assert.equal(new Set(run.approvals!.map(({ id }) => id)).size, 2);
  await turn.answer!(run.approvals![1].id, 'deny');
  assert.deepEqual(codex.sent.find(({ frame }) => frame.id === 7)?.frame.result, { decision: 'decline' });
  await played.check();
});

test('a turn the usage limit ended ends once Codex says when that resets', async t => {
  const played = await playCodex(t), { codex } = played;
  await codex.begins();
  codex.completes({ status: 'failed', error: { message: 'Limit reached.', codexErrorInfo: 'usageLimitExceeded' } });
  assert.equal(codex.stopped, false);
  codex.answer('account/rateLimits/read', { result: { rateLimits: { primary: { usedPercent: 100, resetsAt: START + 3600 } } } });
  assert.ok(codex.stopped);
  await played.check();
  assert.deepEqual(played.exits.map(exit => 'result' in exit && exit.result.limit), [{ resetsAt: (START + 3600) * 1000, progressed: false }]);
});

test('what Codex is asked about a line that was read long after it came has its whole time from then, also in the next worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const limited = await playCodex(t);
  await limited.codex.begins();
  limited.codex.late = 60_000;
  limited.codex.completes({ status: 'failed', error: { message: 'Limit reached.', codexErrorInfo: 'usageLimitExceeded' } });
  t.mock.timers.tick(4_999); assert.equal(limited.codex.stopped, false, 'it still waits for the limits');
  limited.codex.answer('account/rateLimits/read', { result: { rateLimits: { primary: { usedPercent: 100, resetsAt: START + 3600 } } } });

  const asking = await playCodex(t);
  await asking.codex.begins();
  asking.codex.late = 60_000;
  asking.codex.asks('patch', 'item/fileChange/requestApproval', { threadId: CHILD, turnId: 'child-turn', itemId: 'patch' });
  t.mock.timers.tick(14_999); assert.ok(!asking.codex.sent.some(({ frame }) => frame.id === 'patch'), 'whose it is, is still looked up');
  t.mock.timers.tick(1); assert.ok(asking.codex.sent.find(({ frame }) => frame.id === 'patch')?.frame.error);

  const stopping = await playCodex(t);
  stopping.codex.answer('initialize', { result: {} }); stopping.codex.opens(); await settled();
  void stopping.turn.stop().catch(() => {});
  stopping.codex.late = 60_000;
  stopping.codex.answer('turn/start', { result: { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [] } } });
  t.mock.timers.tick(11_000); assert.equal(stopping.codex.stopped, false, 'it is still being interrupted');
  stopping.codex.answer('turn/interrupt', { result: {} }); stopping.codex.completes({ status: 'interrupted' });

  t.mock.timers.reset();
  for (const played of [limited, asking, stopping]) await played.check();
  assert.deepEqual(limited.exits.map(exit => 'result' in exit && exit.result.limit), [{ resetsAt: (START + 3600) * 1000, progressed: false }]);
  assert.equal(stopping.run.status, 'cancelled');
});

test('no credential of a tool server and no private answer is in the journal, and the turn is rebuilt without them', async t => {
  const token = 'a-token-of-this-turn-only';
  const servers = { tower_todos: { url: 'http://127.0.0.1:1/mcp/tower_todos', headers: { Authorization: `Bearer ${token}` } }, tower_browser: { command: '/node', args: ['serve'], env: { KEY: token } } };
  const played = await playCodex(t, { servers }), { codex, run, turn } = played;
  codex.answer('initialize', { result: {} });
  codex.answer('thread/resume', { error: { message: 'url is not supported for stdio\nin `mcp_servers.tower_todos`' } });
  codex.answer('thread/resume', { error: { message: 'unknown approvals_reviewer' } });
  const [first, second, third] = codex.sent.filter(({ frame }) => frame.method === 'thread/resume').map(({ frame }) => frame.params);
  assert.ok(JSON.stringify(first).includes(token)); assert.deepEqual(second.config.mcp_servers.tower_todos_turn, first.config.mcp_servers.tower_todos); assert.equal(third.approvalsReviewer, undefined);
  codex.opens(); await settled();
  codex.answer('turn/start', { result: { turn: { id: TURN, status: 'inProgress', items: [] } } });
  codex.asks('q', 'item/tool/requestUserInput', { itemId: 'q', questions: [{ id: 'pin', header: 'PIN', question: 'The PIN?', isOther: true, isSecret: true, options: null }] });
  codex.say({ id: 'form', method: 'mcpServer/elicitation/request', params: { threadId: ROOT, turnId: null, mode: 'form', serverName: 'bank', message: 'Your code', requestedSchema: { type: 'object', properties: { code: { type: 'string' } } } } });
  await assert.rejects(turn.answer!(run.approvals![0].id, 'allow'), { kind: 'invalid' });
  await turn.answer!(run.approvals![0].id, { answers: { pin: { answers: ['4711-private'] } } });
  await turn.answer!(run.approvals![0].id, { action: 'accept', content: { code: '0815-private' } });
  assert.deepEqual(codex.sent.slice(-2).map(({ frame }) => frame.result), [{ answers: { pin: { answers: ['4711-private'] } } }, { action: 'accept', content: { code: '0815-private' }, _meta: null }]);
  for (const secret of [token, '4711-private', '0815-private']) assert.ok(!played.journal.lines.some(line => line.includes(secret)), secret);
  assert.equal((await kinds(played)).filter(kind => kind === 'answered').length, 2, 'an answer that is none is not noted');
  await played.check();
});

test('a stop interrupts the turn once Codex confirmed it, answers what is open, and waits for its end', async t => {
  const early = await playCodex(t), { codex } = early;
  codex.answer('initialize', { result: {} }); codex.opens(); await settled();
  const stopped = early.turn.stop(); await settled();
  assert.equal(codex.has('turn/interrupt'), false);
  codex.answer('turn/start', { result: { turn: { id: TURN, status: 'inProgress', items: [] } } });
  codex.answer('turn/interrupt', { result: {} }); codex.completes({ status: 'interrupted' }); codex.exits(null, 'SIGTERM');
  await stopped; assert.equal(early.run.status, 'cancelled');
  await early.check();

  const asking = await playCodex(t);
  await asking.codex.begins(); asking.codex.asks('open');
  const end = assert.rejects(asking.turn.stop(), /no longer/);
  assert.equal(asking.run.approvals, undefined);
  assert.deepEqual(asking.codex.sent.slice(-2).map(({ frame }) => frame.result ?? frame.method), [{ decision: 'decline' }, 'turn/interrupt']);
  asking.codex.answer('turn/interrupt', { error: { message: 'The turn is no longer active.' } }); asking.codex.exits(null, 'SIGTERM');
  await end; await asking.check();

  const opening = await playCodex(t);
  void opening.turn.stop(); assert.ok(opening.codex.stopped, 'nothing was submitted');
  await opening.check(); assert.equal(opening.run.status, 'cancelled');
});

test('a stop refuses what is still being looked up too: once, in the words of what was asked, and before it interrupts', async t => {
  const played = await playCodex(t), { codex, run, turn } = played, unknown = '10000000-0000-4000-8000-000000000003', command = 'item/commandExecution/requestApproval';
  const child = { thread: { id: CHILD, parentThreadId: ROOT } }, found = { data: [{ id: 'child-turn', status: 'inProgress', startedAt: START + 1 }] };
  await codex.begins();
  codex.asks('patch', 'item/fileChange/requestApproval', { threadId: CHILD, turnId: 'child-turn', itemId: 'patch' });
  codex.answer('thread/read', { result: child }); codex.answer('thread/turns/list', { result: found });
  assert.ok(codex.waiting('thread/items/list'));
  const asked: [method: string, params: object, refusal: object | string][] = [
    [command, { command: 'make' }, { decision: 'decline' }], [command, { command: 'make', availableDecisions: ['accept', 'cancel', 'decline'] }, { decision: 'decline' }],
    [command, { command: 'make', availableDecisions: ['accept', 'cancel'] }, { decision: 'cancel' }],
    ['item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, { permissions: {}, scope: 'turn' }],
    ['item/tool/requestUserInput', { questions: [] }, { answers: {} }], ['mcpServer/elicitation/request', { mode: 'url' }, { action: 'decline', content: null, _meta: null }],
    [command, { command: 'make', availableDecisions: ['accept'] }, 'refused'], ['item/other', {}, 'refused']];
  for (const [index, [method, params]] of asked.entries()) codex.asks(index, method, { threadId: unknown, turnId: 'their-turn', itemId: 'item', ...params });
  assert.equal(run.approvals, undefined);
  const before = codex.sent.length, stopped = turn.stop(), sent = codex.sent.slice(before);
  assert.deepEqual(sent.map(({ frame }) => [frame.id, frame.method ?? frame.result ?? (frame.error && 'refused')]).slice(0, -1), [['patch', { decision: 'decline' }], ...asked.map(([, , refusal], index) => [index, refusal])]);
  assert.equal(sent.at(-1)!.frame.method, 'turn/interrupt'); assert.equal(new Set(sent.map(({ key }) => key)).size, 1, 'all in one step');
  codex.answer('thread/items/list', { result: { data: [{ turnId: 'child-turn', item: { id: 'patch', type: 'fileChange', changes: [{ path: '/child', diff: '+' }] } }] } });
  while (codex.waiting('thread/read')) codex.answer('thread/read', { error: { message: 'No such thread.' } });
  assert.equal(codex.sent.length, before + sent.length, 'what is found late changes nothing'); assert.equal(run.approvals, undefined);
  codex.answer('turn/interrupt', { result: {} }); codex.completes({ status: 'interrupted' }); codex.exits(null, 'SIGTERM');
  await stopped; assert.equal(run.status, 'cancelled');
  await played.check();
});

test('an answer that did not reach Codex is not called given, and the turn ends as it lost its connection', async t => {
  const played = await playCodex(t), { codex, run, turn } = played;
  await codex.begins(); codex.asks('open');
  codex.broken = true;
  await assert.rejects(turn.answer!(run.approvals![0].id, 'allow'), /ended before it took this answer/);
  codex.exits(1);
  assert.match(JSON.stringify(played.exits), /write EPIPE Codex may have received the request/);
  await played.check();
  const gone = await playCodex(t);
  await gone.codex.begins(); gone.codex.asks('open'); reviewed(gone.codex, 'r1');
  assert.deepEqual([gone.turn.canSteer(), gone.turn.canApproveDenied!('r1')], [true, true]);
  gone.codex.leaves(1);
  assert.deepEqual([gone.turn.canSteer(), gone.turn.canApproveDenied!('r1')], [false, false]);
  await assert.rejects(gone.turn.answer!(gone.run.approvals![0].id, 'allow'), { kind: 'conflict' });
  gone.codex.exits(1, null, 'codex: out of memory');
  assert.match(JSON.stringify(gone.exits), /codex: out of memory Codex may have received the request/);
  await gone.check();
});

test('what surely did not reach Codex is not said to have, and a message inserted then may be sent again', async t => {
  const alone = await playCodex(t);
  await alone.codex.begins(); alone.codex.broken = true;
  await assert.rejects(alone.turn.steer({ id: 'insert', prompt: 'And this' }), { disposition: 'rejected' });
  alone.codex.exits(1); await alone.check();

  const behind = await playCodex(t);
  await behind.codex.begins(); behind.codex.asks('open'); reviewed(behind.codex, 'r1'); behind.codex.broken = true;
  const [answer, insert, retry] = await Promise.allSettled([behind.turn.answer!(behind.run.approvals![0].id, 'allow'), behind.turn.steer({ id: 'insert', prompt: 'And this' }), behind.turn.approveDenied!('r1')]);
  assert.match(String((answer as PromiseRejectedResult).reason), /ended before it took this answer/);
  assert.equal((insert as PromiseRejectedResult).reason.disposition, 'rejected', 'as nothing after a line that was lost arrives');
  assert.match(String((retry as PromiseRejectedResult).reason), /ended before it took the retry/);
  behind.codex.exits(1); await behind.check();

  const arrived = await playCodex(t);
  await arrived.codex.begins(); arrived.codex.asks('open');
  const inserted = arrived.turn.steer({ id: 'insert', prompt: 'And this' });
  await settled(); arrived.codex.broken = true;
  void arrived.turn.answer!(arrived.run.approvals![0].id, 'allow').catch(() => {});
  await assert.rejects(inserted, { disposition: 'uncertain' }, 'it had left before');
  arrived.codex.exits(1); await arrived.check();

  const unasked = await playCodex(t);
  unasked.codex.answer('initialize', { result: {} }); unasked.codex.opens(); unasked.codex.broken = true;
  await settled(); unasked.codex.exits(1);
  assert.doesNotMatch(JSON.stringify(unasked.exits), /may have received/);
  await unasked.check();
});

test('a message that did not leave leaves nothing to go on with', async t => {
  const played = await playCodex(t), { codex } = played;
  codex.answer('initialize', { result: {} }); codex.broken = true; codex.opens(); await settled();
  codex.exits(1);
  await played.check();
});

test('Codex gone while something of it holds its output open: its last words are told once it closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  const played = await playCodex(t), { codex } = played;
  await codex.begins(); codex.leaves(3); await settled();
  t.mock.timers.tick(99); assert.equal(codex.stopped, false);
  delta(codex, 'm1', 'Last words');
  t.mock.timers.tick(1); assert.ok(codex.stopped, 'what it started is stopped'); assert.equal(played.exits.length, 0);
  codex.exits(3, null, 'codex: fell over\n');
  assert.equal(played.run.output, 'Last words');
  assert.match(JSON.stringify(played.exits), /codex: fell over Codex may have received the request/);
  await played.check();
});

test('whatever order things happen in, the journal alone makes the same turn and the same run', async t => {
  const seen = new Set<string>(), results = new Set<unknown>();
  for (let seed = 1; seed <= SEEDS; seed++) {
    try {
      const played = await randomCodex(t, seeded(seed));
      t.mock.timers.reset();
      await played.check();
      for (const kind of await kinds(played)) seen.add(kind);
      for (const exit of played.exits) if ('result' in exit) results.add(exit.result.status);
    } catch (error) { t.mock.timers.reset(); throw new Error(`Seed ${seed}: ${(error as Error).message}`, { cause: error }); }
  }
  // `closed` is what the adapter's own tests end with.
  assert.deepEqual([...seen].sort(), ['answered', 'asked late', 'broke', 'codex started', 'due', 'heard', 'inserted', 'retried', 'stopped']);
  assert.deepEqual([...results].sort(), ['cancelled', 'completed', 'error']);
});
