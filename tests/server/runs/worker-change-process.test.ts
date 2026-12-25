import assert from 'node:assert/strict';
import { mkdir, rmdir } from 'node:fs/promises';
import test from 'node:test';
import { handoffPath } from '../../../server/runs/handoff.js';
import { callTool } from '../../helpers/tool-endpoint.js';
import { says as codexSays } from './fixtures/hosted-codex.js';
import { asks, devServer, OWNER, result, says, type FakeClaude, type Frame } from './fixtures/hosted-worker.js';
import { CodexTurn, NO_HOST, RealWorkers, toolsOf } from './fixtures/real-workers.js';

// Changes of real worker processes over a real turn host, with everything that can be under way at once. The next worker
// starts only when the test lets it, so what happens "while nobody serves" does happen then.
const TALKS = '50000000-0000-4000-8000-00000000000a', ASKS = '50000000-0000-4000-8000-00000000000b', ENDS = '50000000-0000-4000-8000-00000000000c',
  STAYS = '50000000-0000-4000-8000-00000000000d', SLEEPS = '50000000-0000-4000-8000-00000000000e';
/** Codex's. */
const HOSTED = '60000000-0000-4000-8000-000000000001', ALONE = '60000000-0000-4000-8000-000000000002';
/** Claude has a prompt delivered to it later; it reports in how many seconds that is. */
const wakes = (prompt: string, seconds: number): Frame[] => [{ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture-1', content: [{ type: 'tool_use', id: 'call-wakeup', name: 'ScheduleWakeup', input: { delaySeconds: 1200, prompt } }] } },
  { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-wakeup', content: `Next wakeup scheduled for 19:52:00 (in ${seconds}s).` }] } }];
/** Claude replays what was put into its turn: it has taken it. */
const takesIn = (claude: FakeClaude) => claude.say(...claude.lines.filter(line => line.type === 'user').slice(1).map(line => ({ ...line, isReplay: true, parent_tool_use_id: null })));
/** Its last words: Tower ends its input after the answer, and it ends. */
const finishes = async (claude: FakeClaude, ...last: Frame[]) => { claude.say(...last, result()); await claude.has('ended'); claude.exit(); };
const serving = (all: RealWorkers) => all.web['snapshot']!.process!.pid;

test('a change of workers with turns under way', { timeout: 240_000 }, async t => {
  const logged = t.mock.method(console, 'log', () => {}), all = await RealWorkers.open(t, [TALKS, ASKS, ENDS, STAYS, SLEEPS]);
  const [talks, asked, ends, stays, sleeps] = await Promise.all([all.working(TALKS), all.working(ASKS), all.working(ENDS), all.working(STAYS), all.working(SLEEPS)]);
  const runs = (native: string) => all.web.list().filter(run => run.sessionId === `claude:${native}`);
  const hosted = await all.codex(HOSTED), alone = await all.codex(ALONE, NO_HOST);
  hosted.codex.say(codexSays('m1', 'Codex began.'));
  stays.claude.say(...devServer, says('It runs.'), result());
  await finishes(sleeps.claude, ...wakes('Look again.', 3600));
  await Promise.all([all.ended(stays.run.id), all.ended(sleeps.run.id)]);
  const later = await all.sees(() => runs(SLEEPS).find(run => run.scheduled));
  asked.claude.say(asks('ask-1'), asks('ask-2'));
  talks.claude.say(says('First half.'));
  await all.sees(() => all.run(asked.run.id).approvals?.length === 2 && all.run(talks.run.id).output?.includes('First half.'));
  const queued = await all.web.enqueue(`claude:${TALKS}`, 'Next', {}, OWNER);
  // Claude has it, and has not said so yet.
  const inserted = [await all.insert(TALKS, talks.run, 'Before')];
  await all.sees(() => talks.claude.messages().includes('Before'));

  await t.test('a turn that the turn host did not take keeps the worker until it ends', async () => {
    assert.equal(await all.web.requestHandoff(true), true);
    await all.sees(web => web.heldUp());
    assert.deepEqual([all.web.endingTurns(), all.workers.length], [1, 1]);
    await alone.codex.finish('Codex is done.');
  });

  // The last one had closed everything before it started this one: nobody serves from here on, and the turns do not notice.
  const next = await all.worker(2);
  ends.claude.say(...wakes('Look again.', 1), says('All done.'), result());
  talks.claude.say(says('Second half.'));
  hosted.codex.say(codexSays('m2', 'Codex went on.'));
  const called = callTool(toolsOf(talks.claude).tower_todos!, 'todos_add', { text: 'Tell nobody' });
  const [during, answered] = [all.insert(TALKS, talks.run, 'During'), all.web.respondToApproval(asked.run.id, 'ask-1', 'allow')];
  assert.deepEqual([all.todos.length, talks.claude.messages(), all.workers.length], [0, ['Do the work', 'Before'], 2]);
  next.start();
  inserted.push(await during, await all.insert(TALKS, talks.run, 'After'));

  await t.test('a turn that ended during the change is told once, and what it scheduled starts once', async () => {
    await ends.claude.has('ended');
    ends.claude.exit();
    const run = await all.ended(ends.run.id), again = await all.takes(ENDS, 2, 'Look again.');
    assert.deepEqual([run.status, run.output, all.shown.get(run.id)], ['completed', '[ScheduleWakeup]\nAll done.\n\n', ['running', 'completed']]);
    await finishes(again, says('Still done.'));
    const second = await all.sees(() => runs(ENDS).find(({ id, status }) => id !== run.id && status === 'completed'));
    assert.deepEqual([second.prompt, second.output, runs(ENDS).length, all.claudes(ENDS).length], ['Look again.', 'Still done.\n\n', 2, 2]);
  });
  await t.test('a todo call made while no worker serves is answered by the next one', async () => {
    assert.deepEqual(await called, { value: { added: 1 } });
    assert.equal(all.todos.length, 1);
  });
  await t.test('an approval that waits stays open under the same ID and is answered by the next worker, as is one answered during the change', async () => {
    const { id } = asked.run, open = () => all.run(id).approvals?.length ?? 0;
    await answered;
    await all.sees(() => open() === 1);
    await all.web.respondToApproval(id, 'ask-2', 'deny');
    await all.sees(() => open() === 0);
    await finishes(asked.claude, says('Pushed one.'));
    await all.ended(id);
    assert.deepEqual(asked.claude.lines.filter(line => line.type === 'control_response').map(({ response }) => [response.request_id, response.response.behavior]), [['ask-1', 'allow'], ['ask-2', 'deny']]);
    // Both cards were there all along.
    const shown = all.shown.get(id)!;
    assert.deepEqual(shown.slice(shown.indexOf('running ask-1 ask-2')), ['running ask-1 ask-2', 'running ask-2', 'running', 'completed']);
  });
  await t.test('a message inserted before, during or after the change arrives once', async () => {
    await all.sees(() => talks.claude.messages().includes('After'));
    assert.deepEqual(talks.claude.messages(), ['Do the work', 'Before', 'During', 'After']);
    takesIn(talks.claude);
    await all.sees(() => inserted.every(({ id }) => all.run(id).steering?.state === 'delivered'));
  });
  await t.test('a hosted Claude turn goes on through a change of workers', async () => {
    await finishes(talks.claude);
    const run = await all.ended(talks.run.id);
    assert.deepEqual([run.status, run.output, all.shown.get(run.id)], ['completed', 'First half.\n\nSecond half.\n\n', ['running', 'completed']]);
  });
  await t.test('a hosted Codex turn goes on through a change of workers, and is told what is put into it then', async () => {
    const { run, codex } = hosted, { id } = await all.web.enqueue(run.sessionId, 'And this', {}, OWNER);
    const [{ steering }, told] = await Promise.all([all.web.steer(id, { targetRunId: run.id }), codex.told()]);
    await codex.finish('Codex ends.');
    const { output } = await all.ended(run.id);
    assert.deepEqual([told, steering?.state, output, all.shown.get(run.id)], ['And this', 'delivered', 'Codex began.\n\nCodex went on.\n\nCodex ends.\n\n', ['running', 'completed']]);
    assert.equal(codex.process.lines.filter(line => line.method === 'turn/start').length, 1);
  });
  await t.test('a process kept for background work survives the change', async () => {
    const more = await all.web.enqueue(`claude:${STAYS}`, 'And now?', {}, OWNER);
    await all.sees(() => stays.claude.messages().includes('And now?'));
    takesIn(stays.claude);
    stays.claude.say(says('It still runs.'), result());
    assert.match((await all.ended(more.id)).output, /^It still runs\./);
    assert.deepEqual([all.claudes(STAYS).length, stays.claude.messages()], [1, ['Do the work', 'And now?']]);
  });
  await t.test('queued and scheduled runs start once on the next worker', async () => {
    await finishes(await all.takes(TALKS, 2, 'Next'), says('Next is done.'));
    assert.equal((await all.ended(queued.id)).output, 'Next is done.\n\n');
    assert.deepEqual([all.claudes(TALKS).length, all.claudes(SLEEPS).length], [2, 1]);
    assert.deepEqual(runs(SLEEPS).map(run => [run.id, run.status, run.scheduled?.at]), [[sleeps.run.id, 'completed', undefined], [later.id, 'queued', later.scheduled!.at]]);
  });
  await t.test('the log says how long nobody served, and how the turns came over', () => {
    const lines = logged.mock.calls.map(({ arguments: [line] }) => String(line)).filter(line => line.startsWith('Execution worker replaced'));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /answered \d+ ms after .* Running turns left to it: 4, of which it could not go on with 0\./);
  });
  await all.sees(() => all.workers[0]!.gone);
  assert.deepEqual([(await all.ended(alone.run.id)).status, all.run(alone.run.id).output.trim(), serving(all), all.workers.length], ['completed', 'Codex is done.', next.pid, 2]);
});

test('changes of workers that do not go as asked', { timeout: 240_000 }, async t => {
  const all = await RealWorkers.open(t, [TALKS]), { run, claude } = await all.working(TALKS);
  const record = handoffPath(await all.runtime), calls = async (text: string) => (await callTool(toolsOf(claude).tower_todos!, 'todos_add', { text })).value;

  await t.test('a worker that cannot write its record goes on with the hosted turn', async () => {
    // Nothing can be put in the record's place.
    await mkdir(record);
    assert.equal(await all.web.requestHandoff(true), true);
    await all.sees(() => all.workers[0]!.said.includes('staying in service'));
    claude.say(says('Still here.'));
    assert.deepEqual(await calls('One'), { added: 1 });
    await all.sees(() => all.run(run.id).output?.includes('Still here.'));
    assert.deepEqual([all.workers.length, serving(all), all.shown.get(run.id)], [1, all.workers[0]!.pid, ['running']]);
  });

  const alone = await all.codex(ALONE, NO_HOST);
  await t.test('update now asks only the turns that end with the worker', async () => {
    await rmdir(record);
    // Asked by the web of a newer build, which this one is only for this request.
    const options = all.web['options'], version = options.version;
    options.version = '99.0.0';
    try { await all.web.forceUpdate(); } finally { options.version = version; }
    assert.match(await alone.codex.told(), /update/i);
    claude.say(says('Nobody asked me.'));
    await alone.codex.finish('Wrapped up.');
    assert.equal((await all.ended(alone.run.id)).status, 'completed');
    const refused = await all.worker(2);
    assert.deepEqual([claude.messages(), claude.gone], [['Do the work'], false]);

    // The worker's own successor does not start. Its silence is over at once.
    options.successorTimeoutMs = 1;
    refused.refuse();
  });
  await t.test('a successor that does not start: the worker the web starts goes on with the turn', async () => {
    const third = await all.worker(3);
    claude.say(says('Still working.'));
    const called = calls('Two');
    third.start();
    assert.deepEqual(await called, { added: 2 });
    await finishes(claude);
    const { status, output } = await all.ended(run.id);
    assert.deepEqual([status, output, all.shown.get(run.id)], ['completed', 'Still here.\n\nNobody asked me.\n\nStill working.\n\n', ['running', 'completed']]);
    // The turn that was asked to wrap up goes on there, once.
    const again = await CodexTurn.take(all, 2, ALONE);
    await again.finish('Finished.');
    const goesOn = () => all.web.list().filter(({ scheduled }) => scheduled?.resume === 'update');
    await all.sees(() => goesOn()[0]?.status === 'completed');
    assert.deepEqual(goesOn().map(item => [item.scheduled!.afterRunId, item.output.trim()]), [[alone.run.id, 'Finished.']]);
    assert.deepEqual([serving(all), all.claudes(TALKS).length, all.workers.length], [third.pid, 1, 3]);
  });
});
