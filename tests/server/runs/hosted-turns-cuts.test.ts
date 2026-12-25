import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';
import { atEveryEntry, CutWorld, type Cuts } from './fixtures/hosted-cuts.js';
import { agent, asks, init, OWNER, result, says, SESSION, taken, taskEnded, World } from './fixtures/hosted-worker.js';

/**
 * One turn with everything in it, on the real run manager, the real turn host and a real process, while its worker dies
 * (see atEveryEntry). Whatever worker is there then, the owner sees the same and Claude hears the same.
 */
async function play(t: TestContext, cuts: Cuts): Promise<{ outcome: unknown; workers: number; entries: number }> {
  const world = await World.open(t), turn = await CutWorld.open(world, cuts);
  const asked = (prompt: string) => world.manager.list().find(run => run.prompt === prompt);
  const first = await turn.act(({ manager }) => manager.enqueue(SESSION, 'Do the work', {}, OWNER), () => asked('Do the work'));
  // One whose worker dies before the request left is ended, and the run starts again in another.
  const claude = await until(async () => { const last = world.claudes.at(-1); return last && last.open().then(() => last, () => undefined); });
  claude.say(init, taken('prompt'), says('Looking.'), asks('ask-1'));
  await world.reached(manager => manager.get(first.id)?.approvals?.length === 1);
  await turn.act(({ manager }) => manager.respondToApproval(first.id, 'ask-1', 'allow'), () => !world.manager.get(first.id)!.approvals);
  await claude.got(line => line.type === 'control_response');
  const second = await turn.act(({ manager }) => manager.enqueue(SESSION, 'And this', {}, OWNER), () => asked('And this'));
  await turn.act(({ manager }) => manager.steer(second.id), () => world.manager.get(second.id)!.status !== 'queued');
  await claude.got(line => line.uuid === second.id);
  claude.say(taken(second.id, 'And this'), agent('review'), says('Both begun.'), result());
  await world.reached(manager => manager.get(first.id)?.backgroundWait?.tasks === 1);
  claude.say(...taskEnded('review'), says('Reviewed.'), result());
  await claude.has('ended');
  claude.exit();
  await until(() => claude.gone);
  const entries = await turn.over(first.id);
  assert.deepEqual([...world.ends], [[first.id, 1], [second.id, 1]], 'each run ends once');
  assert.equal(world.saved(first.id)!.turn?.ended, true);
  // The IDs Tower makes and the times are its own each time; of what it asks Claude by itself only the first request counts.
  const names = new Map([[first.id, 'first'], [second.id, 'second']]);
  const plain = ({ status, error, output, replies, approvals, steering, backgroundWait, scheduled }: Run) => ({ status, error, output, replies: replies?.map(({ text }) => text), approvals, steering: steering?.state, backgroundWait, scheduled });
  const heard = claude.lines.map(line => line.type === 'control_request' ? line.request.subtype : line.type === 'control_response' ? line.response : [line.uuid && (names.get(line.uuid) ?? 'made by Tower'), line.message.content]);
  return { workers: world.workers.length, entries, outcome: { heard, runs: world.storage.rows.filter(row => row.kind === 'run').map(row => { const run = JSON.parse(row.json) as Run; return [names.get(run.id), plain(run)]; }) } };
}

test('a turn is the same whatever moment its worker dies at', { concurrency: 8 }, t => atEveryEntry(t, play));
