import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';
import { agent, asks, FINISHED, init, OWNER, result, says, SESSION, taken, taskEnded, World, type Cut, type Worker } from './fixtures/hosted-worker.js';

/**
 * One turn with everything in it, on the real run manager, the real turn host and a real process, while its worker dies:
 * after each entry of the journal in turn, once with all that came of the entry saved and once with nothing of it, and
 * at every entry one after the other. Whatever worker is there then, the owner sees the same and Claude hears the same.
 */
async function play(t: TestContext, cuts: (after: number) => Cut | undefined): Promise<{ outcome: unknown; workers: number; entries: number }> {
  const world = await World.open(t);
  let entries = 0, on = true;
  /** Whoever dies is followed by the next, which may die as well. */
  const follow = async (worker: Worker): Promise<void> => {
    await worker.dead;
    if (on) await next();
  };
  const next = async () => { const worker = await world.worker({ cut: cuts(world.workers.length) }); void follow(worker); };
  /** What the owner does; again if the worker died before it was taken, which `has` tells. */
  const act = async <T>(action: (worker: Worker) => Promise<T>, has: () => unknown): Promise<T> => {
    for (;;) {
      await world.caughtUp();
      const { now: worker } = world, acted = action(worker).then(value => ({ value }), (error: unknown) => ({ error }));
      const how = await Promise.race([acted, worker.dead]);
      if (how && 'error' in how && worker.alive) throw how.error;
      if (how && 'value' in how) return how.value;
      await world.caughtUp();
      const taken = has();
      if (taken) return taken as T;
    }
  };
  const asked = (prompt: string) => world.manager.list().find(run => run.prompt === prompt);
  await next();
  const first = await act(({ manager }) => manager.enqueue(SESSION, 'Do the work', {}, OWNER), () => asked('Do the work'));
  // One whose worker dies before the request left is ended, and the run starts again in another.
  const claude = await until(async () => { const last = world.claudes.at(-1); return last && last.open().then(() => last, () => undefined); });
  claude.say(init, taken('prompt'), says('Looking.'), asks('ask-1'));
  await world.reached(manager => manager.get(first.id)?.approvals?.length === 1);
  await act(({ manager }) => manager.respondToApproval(first.id, 'ask-1', 'allow'), () => !world.manager.get(first.id)!.approvals);
  await claude.got(line => line.type === 'control_response');
  const second = await act(({ manager }) => manager.enqueue(SESSION, 'And this', {}, OWNER), () => asked('And this'));
  await act(({ manager }) => manager.steer(second.id), () => world.manager.get(second.id)!.status !== 'queued');
  await claude.got(line => line.uuid === second.id);
  claude.say(taken(second.id, 'And this'), agent('review'), says('Both begun.'), result());
  await world.reached(manager => manager.get(first.id)?.backgroundWait?.tasks === 1);
  claude.say(...taskEnded('review'), says('Reviewed.'), result());
  await claude.has('ended');
  claude.exit();
  await until(() => claude.gone);
  await world.reached(manager => FINISHED.has(manager.get(first.id)!.status));
  // Once its end is saved the host forgets it, maybe while the worker that saved it is still about to die.
  await until(async () => {
    const { now: worker } = world, held = await worker.client.list().catch(() => undefined), handled = worker.client.handled.get(first.id) ?? 0;
    entries = Math.max(entries, handled);
    return worker.alive && !(worker.cut && worker.cut.after <= handled) && held && !held.length;
  });
  await world.manager.flushState();
  on = false;
  assert.deepEqual([...world.ends], [[first.id, 1], [second.id, 1]], 'each run ends once');
  assert.equal(world.saved(first.id)!.turn?.ended, true);
  // The IDs Tower makes and the times are its own each time; of what it asks Claude by itself only the first request counts.
  const names = new Map([[first.id, 'first'], [second.id, 'second']]);
  const plain = ({ status, error, output, replies, approvals, steering, backgroundWait, scheduled }: Run) => ({ status, error, output, replies: replies?.map(({ text }) => text), approvals, steering: steering?.state, backgroundWait, scheduled });
  const heard = claude.lines.map(line => line.type === 'control_request' ? line.request.subtype : line.type === 'control_response' ? line.response : [line.uuid && (names.get(line.uuid) ?? 'made by Tower'), line.message.content]);
  return { workers: world.workers.length, entries, outcome: { heard, runs: world.storage.rows.filter(row => row.kind === 'run').map(row => { const run = JSON.parse(row.json) as Run; return [names.get(run.id), plain(run)]; }) } };
}

test('a turn is the same whatever moment its worker dies at', { concurrency: 8 }, async t => {
  const { outcome, entries } = await play(t, () => undefined);
  assert.ok(entries > 20, `${entries} entries`);
  const cuts: Promise<void>[] = [];
  for (let after = 1; after <= entries; after++) for (const saved of [true, false]) {
    cuts.push(t.test(`after entry ${after}, ${saved ? 'with all that came of it' : 'before anything of it was saved'}`, async t => {
      const played = await play(t, worker => worker === 0 ? { after, saved } : undefined);
      assert.deepEqual(played.outcome, outcome);
      assert.equal(played.workers, 2);
    }));
  }
  cuts.push(t.test('after every entry', async t => {
    const played = await play(t, worker => worker < entries ? { after: worker + 1, saved: worker % 2 === 0 } : undefined);
    assert.deepEqual(played.outcome, outcome);
    assert.equal(played.workers, entries + 1);
  }));
  await Promise.all(cuts);
});
