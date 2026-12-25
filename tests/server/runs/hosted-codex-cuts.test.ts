import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';
import { asks, asksForm, asksPin, begins, codexWorld, completes, goal, notice, refuses, says, SESSION, TURN, type HostedCodex } from './fixtures/hosted-codex.js';
import { atEveryEntry, CutWorld, type Cuts } from './fixtures/hosted-cuts.js';
import { OWNER, type World } from './fixtures/hosted-worker.js';

/** Codex's turns as Claude's (see hosted-turns-cuts.test.ts): one with everything in it up to the usage limit, and one that is stopped. */
const RESETS = Math.floor(Date.now() / 1000) + 3600;

async function begin(turn: CutWorld): Promise<{ first: Run; codex: HostedCodex; approval(): string | undefined }> {
  const { world } = turn;
  const first = await turn.act(({ manager }) => manager.enqueue(SESSION, 'Do the work', {}, OWNER), () => asked(world, 'Do the work'));
  // One whose worker dies before the request left is ended, and the run starts again in another.
  const codex = await until(async () => { const last = world.claudes.at(-1) as HostedCodex | undefined; return last && last.open().then(() => last, () => undefined); });
  return { first, codex, approval: () => world.manager.get(first.id)!.approvals?.[0]?.id };
}
const asked = (world: World, prompt: string): Run | undefined => world.manager.list().find(run => run.prompt === prompt);

/** What Codex heard, and what is saved of the runs: no ID that Tower makes, nor a time that is not Codex's. */
function outcome(world: World, codex: HostedCodex, names: Map<string, string>): unknown {
  const name = (id: string | undefined) => id && (names.get(id) ?? 'made by Tower');
  const plain = ({ status, error, output, approvals, denied, startedAt, finishedAt, steering, scheduled, turn }: Run) => ({ status, error, output, approvals, denied: denied?.map(({ at: _at, ...denial }) => denial), steering: steering?.state, ended: turn?.ended,
    ...(turn ? { startedAt, finishedAt } : {}), scheduled: scheduled && { ...scheduled, afterRunId: name(scheduled.afterRunId) } });
  const heard = codex.lines.map(({ id: _id, method, params, ...answer }) => method === 'initialize' ? method : method ? [method, { ...params, ...(params?.clientUserMessageId ? { clientUserMessageId: name(params.clientUserMessageId) } : {}) }] : answer);
  return { heard, runs: world.storage.rows.filter(row => row.kind === 'run').map(row => { const run = JSON.parse(row.json) as Run; return [name(run.id), plain(run)]; }) };
}

async function whole(t: TestContext, cuts: Cuts) {
  const world = await codexWorld(t), turn = await CutWorld.open(world, cuts), { first, codex, approval } = await begin(turn);
  const run = () => world.manager.get(first.id)!;
  codex.say(says('m1', 'Looking.'), asks('ask'));
  for (const [answer, next] of [['allow', asksPin('pin')], [{ answers: { pin: { answers: ['4711'] } } }, asksForm('form')], [{ action: 'accept', content: { code: '0815' } }, undefined]] as const) {
    const id = await world.reached(approval);
    await turn.act(({ manager }) => manager.respondToApproval(first.id, id, answer as Parameters<typeof manager.respondToApproval>[2]), () => approval() !== id);
    if (next) codex.say(next);
  }
  const second = await turn.act(({ manager }) => manager.enqueue(SESSION, 'And this', {}, OWNER), () => asked(world, 'And this'));
  const inserted = turn.act(({ manager }) => manager.steer(second.id), () => world.manager.get(second.id)!.status !== 'queued');
  await codex.answer('turn/steer', { turnId: TURN });
  await inserted;
  // The goal's next turn, in which an action is refused and the owner has it tried again.
  codex.say(goal('active'), completes(), begins('turn-2'), says('m2', 'Next.', 'turn-2'), refuses('review', 'turn-2'));
  await world.reached(() => run().denied?.length);
  const retried = turn.act(({ manager }) => manager.approveDenied(first.id, 'review'), () => run().denied![0].retry !== 'open');
  await codex.answer('thread/approveGuardianDeniedAction', {});
  await retried;
  codex.say(completes({ id: 'turn-2', status: 'failed', error: { message: 'Limit reached.', codexErrorInfo: 'usageLimitExceeded' } }));
  await codex.answer('account/rateLimits/read', { rateLimits: { primary: { usedPercent: 100, resetsAt: RESETS } } });
  const entries = await turn.over(first.id);
  assert.ok(codex.gone);
  assert.deepEqual([...world.ends].sort(), [[first.id, 1], [second.id, 1]].sort(), 'each run ends once');
  return { workers: world.workers.length, entries, outcome: outcome(world, codex, new Map([[first.id, 'first'], [second.id, 'second']])) };
}

async function stopped(t: TestContext, cuts: Cuts) {
  const world = await codexWorld(t), turn = await CutWorld.open(world, cuts), { first, codex, approval } = await begin(turn);
  codex.say(says('m1', 'Looking.'), asks('ask'), notice('item/started', { item: { id: 'c1', type: 'commandExecution', command: 'make' } }));
  await world.reached(approval);
  const stopping = turn.act(({ manager }) => manager.cancel(first.id), () => codex.asked('turn/interrupt'));
  await codex.answer('turn/interrupt', {});
  codex.say(completes({ status: 'interrupted' }));
  await stopping;
  const entries = await turn.over(first.id);
  assert.ok(codex.gone);
  assert.deepEqual([...world.ends], [[first.id, 1]], 'it ends once');
  return { workers: world.workers.length, entries, outcome: outcome(world, codex, new Map([[first.id, 'first']])) };
}

test('a turn of Tower\'s own Codex is the same whatever moment its worker dies at', { concurrency: 8 }, t => atEveryEntry(t, whole));
test('a turn that is stopped ends the same whatever moment its worker dies at', { concurrency: 8 }, t => atEveryEntry(t, stopped));
