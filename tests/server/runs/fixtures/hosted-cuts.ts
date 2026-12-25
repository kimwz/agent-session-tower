import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { until } from '../../../helpers/until.js';
import { FINISHED, type Cut, type Worker, type World } from './hosted-worker.js';

/** Where each worker dies, if it does. */
export type Cuts = (worker: number) => Cut | undefined;

/** A world whose workers die where `cuts` says, each followed by the next, while a turn is played on it. */
export class CutWorld {
  private on = true;
  private constructor(readonly world: World, private readonly cuts: Cuts) {}
  static async open(world: World, cuts: Cuts): Promise<CutWorld> {
    const played = new CutWorld(world, cuts);
    await played.next();
    return played;
  }
  private async next(): Promise<void> {
    const { world } = this, worker = await world.worker({ cut: this.cuts(world.workers.length) });
    void this.follow(worker);
  }
  /** The next one may die as well. */
  private async follow(worker: Worker): Promise<void> {
    await worker.dead;
    if (this.on) await this.next();
  }

  /** What the owner does; again if the worker died before it was taken, which `has` tells. */
  async act<T>(action: (worker: Worker) => Promise<T>, has: () => unknown): Promise<T> {
    const { world } = this;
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
  }

  /** Waits until the run has ended and nothing is left of its process; returns how many entries its journal had. */
  async over(id: string): Promise<number> {
    const { world } = this;
    let entries = 0;
    await world.reached(manager => FINISHED.has(manager.get(id)!.status));
    // Once its end is saved the host forgets it, maybe while the worker that saved it is still about to die.
    await until(async () => {
      const { now: worker } = world, held = await worker.client.list().catch(() => undefined), handled = worker.client.handled.get(id) ?? 0;
      entries = Math.max(entries, handled);
      return worker.alive && !(worker.cut && worker.cut.after <= handled) && held && !held.length;
    });
    await world.manager.flushState();
    this.on = false;
    return entries;
  }
}

export type Play = (t: TestContext, cuts: Cuts) => Promise<{ outcome: unknown; workers: number; entries: number }>;

/**
 * Plays a turn while its worker dies: after each entry of the journal in turn, once with all that came of the entry
 * saved and once with nothing of it, and at every entry one after the other. The outcome is always the same.
 */
export async function atEveryEntry(t: TestContext, play: Play): Promise<void> {
  const { outcome, entries } = await play(t, () => undefined);
  assert.ok(entries > 15, `${entries} entries`);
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
}
