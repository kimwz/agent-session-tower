import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCodexStdioRun, type CodexStdioOptions, type CodexStdioResult } from '../../../server/runs/codex-stdio.js';
import { goalResumption } from '../../../server/runs/codex-turn.js';
import { asksToKeepOpen, KEEP_OPEN } from '../../../server/triggers/text.js';
import { until } from '../../helpers/until.ts';
import { recordedCodex } from './fixtures/recorded-codex.js';

const ID = '10000000-0000-4000-8000-000000000001';
/** One native turn: whether it did work, the goal Codex reports before it ends, how it ends, and whether Codex starts the next. */
interface Turn { work?: boolean; silent?: boolean; goal?: string | null; status?: string; error?: string; next?: boolean; hold?: boolean }

/** Plays turns as Codex does (measured on 0.167): goal update, `turn/completed`, then at once the next `turn/started`. */
const PROVIDER = `
import readline from 'node:readline';
const turns = JSON.parse(process.env.TURNS); const resumed = process.env.RESUMED_GOAL;
const threadId = '${ID}';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const notice = (method, params) => send({ method, params: { threadId, ...params } });
let index = -1; let goal = resumed === 'none' ? undefined : resumed;
const play = () => {
  index++;
  const turn = turns[Math.min(index, turns.length - 1)]; const turnId = 't' + index;
  if (turn.work) notice('item/started', { turnId, item: { id: 'c' + index, type: 'commandExecution', command: 'x' } });
  if (!turn.silent) notice('item/completed', { turnId, item: { id: 'm' + index, type: 'agentMessage', text: 'reply ' + index } });
  if (turn.hold) return;
  if (turn.goal !== undefined) { if (turn.goal) notice('thread/goal/updated', { turnId, goal: { status: turn.goal } }); else notice('thread/goal/cleared', {}); }
  notice('turn/completed', { turn: { id: turnId, status: turn.status || 'completed', completedAt: 1789516801 + index, items: [], ...(turn.error ? { error: { message: 'fixture failure', codexErrorInfo: turn.error } } : {}) } });
  // Past the run's own turn cap nothing more can be needed; each turn gets its own tick so output is never lost to the stack.
  if (turn.next && index < 150) { notice('turn/started', { turn: { id: 't' + (index + 1), status: 'inProgress', startedAt: 1789516900, items: [] } }); setImmediate(play); }
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line); const reply = result => send({ id: request.id, result });
  if (request.method === 'initialize') return reply({});
  if (request.method === 'thread/resume') { reply({ thread: { id: threadId, status: { type: 'idle' } }, approvalPolicy: 'on-request' }); if (goal) notice('thread/goal/updated', { turnId: null, goal: { status: goal } }); return; }
  if (request.method === 'turn/start') { reply({ turn: { id: 't0', status: 'inProgress', startedAt: 1789516800, items: [] } }); index = -1; setTimeout(play, Number(process.env.START_DELAY || 0)); return; }
  if (request.method === 'account/rateLimits/read') { if (process.env.LIMITS === 'exit') process.exit(1); return reply(JSON.parse(process.env.LIMITS)); }
  if (request.method === 'thread/goal/get') return reply({ goal: goal ? { status: goal } : null });
  if (request.method === 'thread/goal/set') { goal = request.params.status; setTimeout(() => { reply({ goal: { status: goal } }); notice('thread/goal/updated', { turnId: null, goal: { status: goal } }); }, Number(process.env.SET_DELAY || 0)); return; }
  if (request.method === 'turn/steer') return reply({ turnId: request.params.expectedTurnId });
  if (request.method === 'turn/interrupt') { reply({}); setTimeout(() => notice('turn/completed', { turn: { id: request.params.turnId, status: 'interrupted', items: [] } }), 10); }
});
`;

async function fixture(t: TestContext, turns: Turn[], overrides: Partial<CodexStdioOptions> & { resumedGoal?: string; startDelay?: number; setDelay?: number; limits?: unknown } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-codex-goal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, 'provider.mjs');
  await writeFile(script, PROVIDER);
  const sent: Array<{ method?: string; params?: Record<string, unknown> }> = [], output: string[] = [], finished: CodexStdioResult[] = [];
  const { resumedGoal, startDelay, setDelay, limits, ...options } = overrides;
  const recorded = recordedCodex({ executable: '/fixture/codex', cwd: directory, threadId: ID, prompt: 'go', continueGoal: () => true, goalFollowMs: 60_000,
    env: { ...process.env, TURNS: JSON.stringify(turns), RESUMED_GOAL: resumedGoal ?? 'none', START_DELAY: String(startDelay ?? 0), SET_DELAY: String(setDelay ?? 0), LIMITS: limits === 'exit' ? 'exit' : JSON.stringify(limits ?? {}) },
    spawnProcess(_executable, args, spawned) {
      const child = spawn(process.execPath, [script, ...args], spawned);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: string, ...rest: never[]) => { sent.push(JSON.parse(String(chunk))); return write(chunk, ...rest); }) as typeof child.stdin.write;
      return child;
    },
    onSession() {}, onOutput(text) { output.push(text); }, onApproval() {}, onFinished(result) { finished.push(result); }, ...options });
  const run = await openCodexStdioRun(recorded.options);
  t.after(async () => { run.close(); await run.done; await recorded.check(t); });
  await run.start();
  return { run, sent, output, finished, text: () => output.join('') };
}
const ended = async (f: Awaited<ReturnType<typeof fixture>>) => { await until(() => f.finished.length === 1); return f.finished[0]; };

test('a run follows every turn Codex starts for an active goal and ends when the goal is complete', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'active', next: true }, { work: true, goal: 'complete' }]);
  assert.equal((await ended(f)).status, 'completed');
  assert.match(f.text(), /reply 0/); assert.match(f.text(), /reply 2/);
});
test('each turn Codex starts for the goal is told of once it runs; the submitted one and the end are not', async t => {
  let turns = 0;
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'active', next: true }, { work: true, goal: 'complete' }], { onContinued: () => { turns++; } });
  await ended(f);
  assert.equal(turns, 2);
});
test('without an active goal the first finished turn ends the run, as it did', async t => {
  for (const goal of [undefined, 'blocked', 'paused', 'usageLimited', 'budgetLimited', 'complete', null]) {
    const f = await fixture(t, [{ work: true, goal, next: true }, { work: true, goal: 'active' }]);
    await ended(f);
    assert.equal(f.text().includes('reply 1'), false, String(goal));
  }
});
test('the goal reported on resume alone is enough, and a goal the agent marks blocked ends the run at that turn', async t => {
  const resumed = await fixture(t, [{ work: true, next: true }, { work: true, goal: 'blocked' }], { resumedGoal: 'active' });
  await ended(resumed); assert.match(resumed.text(), /reply 1/);
  const blocked = await fixture(t, [{ work: true, goal: 'blocked', next: true }, { work: true }], { resumedGoal: 'active' });
  await ended(blocked); assert.equal(blocked.text().includes('reply 1'), false);
});
test('no next turn within the wait ends the run as completed', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active' }], { goalFollowMs: 1 });
  assert.equal((await ended(f)).status, 'completed');
});
test('a failed or interrupted continuation ends the run with that outcome', async t => {
  const failed = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'active', status: 'failed' }]);
  assert.equal((await ended(failed)).status, 'error');
  const interrupted = await fixture(t, [{ work: true, goal: 'active', next: true }, { goal: 'active', status: 'interrupted' }]);
  assert.equal((await ended(interrupted)).status, 'cancelled');
});
test('turns that only talk end the run after three in a row; work in between resets the count', async t => {
  const idle = await fixture(t, [{ goal: 'active', next: true }]);
  await ended(idle);
  assert.match(idle.text(), /reply 2/); assert.equal(idle.text().includes('reply 3'), false); assert.match(idle.text(), /3 turns in a row/);
  const mixed = await fixture(t, [{ goal: 'active', next: true }, { goal: 'active', next: true }, { work: true, goal: 'active', next: true }, { goal: 'active', next: true }, { goal: 'active', next: true }, { goal: 'complete' }]);
  await ended(mixed);
  assert.match(mixed.text(), /reply 5/); assert.equal(mixed.text().includes('in a row'), false);
});
test('a run ends at the turn cap however much work goes on', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }]);
  await ended(f);
  assert.match(f.text(), /reply 99/); assert.equal(f.text().includes('reply 100'), false); assert.match(f.text(), /100 turns/);
});
test('update drain or a stopping worker ends following at the turn end', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'active' }], { continueGoal: () => false });
  await ended(f); assert.equal(f.text().includes('reply 1'), false);
  const absent = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'active' }], { continueGoal: undefined });
  await ended(absent); assert.equal(absent.text().includes('reply 1'), false);
});
test('a drain that starts while waiting for the next turn is honoured when that turn starts', async t => {
  let allowed = true;
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, hold: true }], { continueGoal: () => { const now = allowed; allowed = false; return now; } });
  assert.equal((await ended(f)).status, 'completed');
});
test('steering and cancelling reach the continuation turn; between turns steering waits and cancel ends the run', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, hold: true }]);
  await until(() => f.text().includes('reply 1'));
  await f.run.steer!({ id: 'u', text: 'more' } as never);
  assert.equal(f.sent.find(frame => frame.method === 'turn/steer')?.params?.expectedTurnId, 't1');
  await f.run.cancel();
  assert.equal(f.sent.find(frame => frame.method === 'turn/interrupt')?.params?.turnId, 't1');
  assert.equal((await ended(f)).status, 'cancelled');
  const between = await fixture(t, [{ work: true, goal: 'active' }], { goalFollowMs: 60_000 });
  await until(() => between.text().includes('reply 0'));
  await until(() => !between.run.canSteer!());
  await between.run.cancel();
  assert.equal((await ended(between)).status, 'cancelled');
  assert.equal(between.sent.some(frame => frame.method === 'turn/interrupt'), false);
});
test('/goal resume lifts a blocked or paused goal inside the submitted turn and nothing else', async t => {
  for (const goal of ['blocked', 'paused']) {
    const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'complete' }], { resumedGoal: goal, resumeGoal: true, startDelay: 30 });
    await ended(f);
    const start = f.sent.findIndex(frame => frame.method === 'turn/start'), set = f.sent.findIndex(frame => frame.method === 'thread/goal/set');
    assert.ok(start >= 0 && set > start); assert.equal(f.sent[set].params?.status, 'active');
  }
  // The turn can end before Codex confirms the goal is active: the answer still decides what the run does.
  // Everything Codex sends before it confirms is judged afterwards, and a status from before the change no longer holds.
  for (const first of [undefined, 'blocked']) {
    const fast = await fixture(t, [{ work: true, goal: first, next: true }, { work: true, goal: 'complete' }], { resumedGoal: 'blocked', resumeGoal: true, setDelay: 30 });
    await ended(fast); assert.match(fast.text(), /reply 1/, String(first));
  }
  const already = await fixture(t, [{ work: true, goal: 'complete' }], { resumedGoal: 'active', resumeGoal: true });
  await ended(already); assert.equal(already.sent.some(frame => frame.method === 'turn/start'), true); assert.equal(already.sent.some(frame => frame.method === 'thread/goal/set'), false);
  for (const [goal, seen] of [['complete', /it is complete/], ['none', /No goal to resume/]] as const) {
    const f = await fixture(t, [{ work: true }], { resumedGoal: goal, resumeGoal: true });
    assert.equal((await ended(f)).status, 'completed');
    assert.equal(f.sent.some(frame => frame.method === 'thread/goal/set' || frame.method === 'turn/start'), false); assert.match(f.text(), seen);
  }
  const plain = await fixture(t, [{ work: true }], { resumedGoal: 'blocked' });
  await ended(plain); assert.equal(plain.sent.some(frame => String(frame.method).startsWith('thread/goal')), false);
});
test('a turn the usage limit ended asks once, before the process closes, when the limit resets', async t => {
  const limits = { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1789520000 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1789900000 } } };
  const asked = (f: Awaited<ReturnType<typeof fixture>>) => f.sent.filter(frame => frame.method === 'account/rateLimits/read').length;
  const untouched = await fixture(t, [{ silent: true, status: 'failed', error: 'usageLimitExceeded' }], { limits });
  assert.deepEqual(await ended(untouched), { status: 'error', error: 'fixture failure', finishedAt: '2026-09-16T00:00:01.000Z', limit: { resetsAt: 1789900000_000, progressed: false } });
  assert.equal(asked(untouched), 1);
  const working = await fixture(t, [{ work: true, status: 'failed', error: 'usageLimitExceeded' }], { limits });
  assert.equal((await ended(working)).limit?.progressed, true);
  // Later turns of a goal that did nothing are still the same work under way.
  const goal = await fixture(t, [{ work: true, goal: 'active', next: true }, { silent: true, goal: 'usageLimited', status: 'failed', error: 'usageLimitExceeded' }], { limits });
  assert.equal((await ended(goal)).limit?.progressed, true);
  for (const error of ['organizationSpendLimitExceeded', 'rateLimitExceeded', 'serverOverloaded']) {
    const other = await fixture(t, [{ status: 'failed', error }], { limits });
    assert.equal((await ended(other)).limit, undefined, error); assert.equal(asked(other), 0, error);
  }
  const lost = await fixture(t, [{ status: 'failed', error: 'usageLimitExceeded' }], { limits: 'exit' });
  const result = await ended(lost);
  assert.equal(result.error, 'fixture failure', 'the turn\'s own error, not the lost question'); assert.equal(result.limit?.resetsAt, undefined);
});
test('a goal the usage limit stopped goes on with the turn that continues after it, and with no other', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'complete' }], { resumedGoal: 'usageLimited', afterLimit: true, startDelay: 30 });
  await ended(f); assert.match(f.text(), /reply 1/);
  for (const [goal, options] of [['paused', { afterLimit: true }], ['none', { afterLimit: true }], ['usageLimited', {}]] as const) {
    const plain = await fixture(t, [{ work: true }], { resumedGoal: goal, ...options });
    assert.equal((await ended(plain)).status, 'completed');
    assert.equal(plain.sent.some(frame => frame.method === 'thread/goal/set'), false, goal); assert.equal(plain.sent.some(frame => frame.method === 'turn/start'), true, goal);
  }
});
test('/goal resume that met the limit itself lifts the goal the limit stopped when it is sent again', async t => {
  const f = await fixture(t, [{ work: true, goal: 'active', next: true }, { work: true, goal: 'complete' }], { resumedGoal: 'usageLimited', resumeGoal: true, afterLimit: true, startDelay: 30 });
  await ended(f); assert.match(f.text(), /reply 1/);
});
test('only a first line of exactly /goal resume asks for it', () => {
  assert.equal(goalResumption('/goal resume'), 'Continue the goal.');
  assert.equal(goalResumption('/goal resume  \nFinish it'), 'Finish it');
  for (const text of ['please /goal resume', '/goal resumes', '/goal 게임 완료', ' /goal resume']) assert.equal(goalResumption(text), undefined, text);
});

test('Tower\'s closing note does not hide the line a report keeps its issue open with', () => {
  assert.equal(asksToKeepOpen(`Blocked.\n${KEEP_OPEN}\n\n[Tower] The goal is still active, but Tower ended this run after 100 turns.\n`), true);
  assert.equal(asksToKeepOpen('Done.\n[Tower] note\n'), false);
  assert.equal(asksToKeepOpen(`${KEEP_OPEN} mentioned\nDone.`), false);
});
