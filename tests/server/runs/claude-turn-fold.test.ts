import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ClaudeTurn } from '../../../server/runs/claude-turn.js';
import { foldTurn } from '../../../server/runs/fold-turn.js';
import { addOutput, FINISHED } from '../../../server/runs/run-records.js';
import type { TurnHost } from '../../../server/runs/turn-host.js';
import { asHandled, type JournalEntry, type Step } from '../../../server/turns/journal.js';
import type { Run } from '../../../shared/types.js';
import { Replay } from './fixtures/claude-replay.js';
import { TURNS } from './fixtures/claude-turns.js';
import { passUntil, randomTurn, seeded, settled, type Random } from './fixtures/random-turn.js';
import { assertSamePicture, leaves, picture, recorded, runsOf, watched, type Recording, type Told } from './fixtures/recorded-turn.js';

/**
 * A Claude turn is what its journal says, and nothing else: that lets another worker go on with it. Every case of
 * `claude-turn-replay.test.ts` is played again with its journal kept, and then only the journal is used.
 */
type Entry = JournalEntry;
const SEEDS = 1000;
const copies = (entries: readonly Entry[]): Entry[] => structuredClone(entries as Entry[]);
const steps = (entries: readonly Entry[]) => entries.filter(entry => 'step' in entry) as (Entry & Step)[];
/** What a step began with, unless that was a line. */
const note = (entry: Entry | Step): Record<string, unknown> | undefined => 'step' in entry && 'note' in entry.step[0] ? entry.step[0].note as Record<string, unknown> : undefined;
const where = (entry: Entry): string => `after ${JSON.stringify(entry).slice(0, 300)}`;
async function inOrder(journal: readonly Entry[]): Promise<Entry[]> {
  const order: Entry[] = [];
  for await (const entry of asHandled(journal, steps(journal).map(({ seen }) => seen))) order.push(entry);
  return order;
}

/** At every entry the journal up to there makes the turn that was there then. */
async function sameAtEveryEntry(recording: Recording, order: readonly Entry[]): Promise<void> {
  assert.equal(new Set(steps(order).map(({ key }) => key)).size, steps(order).length, 'one entry leads to one step');
  let compared = 0;
  const same = (turn: ClaudeTurn, entry: Entry): void => {
    const then = recording.pictures.get(entry.n);
    if (then !== undefined) { compared++; assertSamePicture(picture(turn), then, where(entry)); }
  };
  for (let count = 1; count <= steps(order).length; count++) {
    const last = order.indexOf(steps(order)[count - 1]), journal = copies(order).values();
    const turn = await foldTurn((async function* () { yield* journal; })(), count, {}) as ClaudeTurn;
    same(turn, order[last]);
    for (const entry of order.slice(last + 1)) { if ('step' in entry) break; turn.take(structuredClone(entry)); same(turn, entry); }
  }
  assert.ok(compared >= steps(order).length, 'every step was compared');
}

/** The order comes back from a journal as a turn host has it: each step after some more of the lines its worker had yet to handle. */
async function sameFromTheHost(order: readonly Entry[], random: Random): Promise<void> {
  const host: { entry: Entry; was: number }[] = [], late: { entry: Entry; was: number; lines: number }[] = [];
  const arrive = (): void => { while (late.length && late[0].lines <= 0) host.push(late.shift()!); };
  for (const [was, entry] of copies(order).entries()) {
    if ('step' in entry) late.push({ entry, was, lines: random(4) });
    else { host.push({ entry, was }); for (const step of late) step.lines--; }
    // What became of a step's line comes after it.
    const of = 'failed' in entry ? entry.failed.key : 'sent' in entry ? entry.sent : undefined;
    while (of !== undefined && late.some(step => 'key' in step.entry && step.entry.key === of)) host.splice(-1, 0, late.shift()!);
    arrive();
  }
  host.push(...late);
  // Numbered as they came, which is what each step's own numbers mean.
  const numbers = new Map(host.map(({ entry }, index) => [entry.n, index + 1])), key = (old: string): string => old.replace(/^line-(\d+)$/, (_, n) => `line-${numbers.get(Number(n))}`);
  for (const { entry } of host) {
    entry.n = numbers.get(entry.n)!;
    if ('step' in entry) { entry.key = key(entry.key); entry.seen = numbers.get(entry.seen) ?? 0; }
    if ('failed' in entry) entry.failed.key = key(entry.failed.key);
    if ('sent' in entry) entry.sent = key(entry.sent);
  }
  const back = await inOrder(host.map(({ entry }) => entry));
  assert.deepEqual(back.map(entry => host[entry.n - 1].was), order.map((_, index) => index));
}

/**
 * What a worker finds of the runs: each one's row as it was saved some time before; of the earlier ones it may have none.
 * That the last one ended may not have been saved any more (`late`).
 */
function savedRuns(turn: ClaudeTurn, all: boolean, late: boolean): Map<string, Run> {
  const { last } = (turn as unknown as { state: { last: Run } }).state;
  return new Map(runsOf(turn).filter(run => all || run === last).map(run => [run.id, { ...structuredClone(run), ...(late && run === last ? { status: 'running' } : {}), prompt: 'Do the work', output: 'What was saved', approvals: [{ id: 'old', toolName: 'Bash', input: {} }], contextUsage: undefined } as Run]));
}

/** When this step was its worker's last, the turn goes on in another: the rest has the same outcome, and nothing happens twice. */
async function goesOnAfter(t: TestContext, count: number, recording: Recording, order: readonly Entry[], onlySure = false): Promise<void> {
  const all = leaves(steps(order));
  const cut = order.indexOf(steps(order)[count - 1]), done = order.slice(0, cut + 1), journal = copies(order).values();
  const turn = await foldTurn((async function* () { yield* journal; })(), count, {}) as ClaudeTurn;
  const next = order.slice(cut + 1);
  // Its end is told with what came after it was told here; and of two timers of the same time either may be first.
  if (onlySure && order[cut].n > recording.over) return;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: order[cut].at });
  try {
    const sent: Step[] = [], told: Told[] = [];
    const host = watched(turn, { append: addOutput, changed: () => {}, notifyOutput: () => {}, registry: { confirm: () => {} }, runSaved: () => new Promise(() => {}),
      answered: (run: Run, error?: string) => { if (!FINISHED.has(run.status)) run.status = error ? 'error' : 'completed'; }, exited: () => {} } as unknown as TurnHost, told);
    const statuses = new Map(runsOf(turn).map(({ id, status }) => [id, status])), rows = savedRuns(turn, count % 2 === 0, count % 3 === 0);
    const goOn = (): void => turn.goOn(host, () => ({ start: async () => assert.fail('It runs already.'), step: step => { sent.push(step); } }), id => rows.get(id));
    // Its request is the one message without an ID of its own.
    const before = leaves(steps(done)), begun = steps(done).some(({ key, step }) => step.some((part, line) => 'in' in part && part.in.startsWith('{"type":"user","session_id"')
      && !done.some(entry => 'failed' in entry && entry.failed.key === key && entry.failed.line === line)));
    if (!begun) { assert.throws(goOn, /never got its request/, where(order[cut])); return; }
    goOn();
    for (const run of runsOf(turn)) {
      assert.equal(rows.get(run.id) ?? run, run, `what it still does to ${run.id} is done to the saved run`);
      assert.equal(run.status, statuses.get(run.id), 'an end that was not saved any more is made up for');
    }
    // An end the runs were told is told again, in case it was not saved; they know which one was.
    const handled = new Set(done.map(entry => 'step' in entry ? entry.key : `line-${entry.n}`)), end = ({ run, how }: Told): unknown => [(run as Run).id, how];
    assert.deepEqual(told.splice(0).map(end), recording.told.filter(({ by, run }) => by !== undefined && handled.has(by) && rows.has((run as Run).id)).map(end));
    // Its own timers run now. The ID of a step is another one then, and so is that of a message which that step sends.
    const ids = new Map<string, string>(), renamed = (text: string, to: Map<string, string>): string => { for (const [from, id] of to) text = text.replaceAll(from, id); return text; };
    const timed = () => sent.filter(step => note(step)?.kind === 'due');
    let due = 0;
    for (const was of next) {
      const entry = JSON.parse(renamed(JSON.stringify(was), ids)) as Entry;
      // The steps right behind a line came of it too: whoever waited for a message heard that it is lost.
      if (!('step' in entry) || was.n > recording.over) await settled();
      if (entry.at > Date.now() || note(entry)?.kind === 'due') { if (await passUntil(t, turn, entry.at) && onlySure) return; }
      if ('step' in entry && note(entry)?.kind === 'due') {
        const mine = timed()[due++];
        assert.deepEqual(mine && note(mine), note(entry), where(order[cut]));
        if (mine) ids.set(entry.key, mine.key);
      } else turn.take(entry);
    }
    await settled();
    const back = new Map([...ids].map(([from, id]) => [id, from]));
    // The journal has no message anyone sent into the turn but as the line that left.
    const words = (line: string, index: number): string => all[index]?.startsWith('{"type":"user"') && line.includes('"content":[]') ? all[index] : line;
    assert.deepEqual([...before, ...leaves(sent).map(line => renamed(line, back))].map(words), all, where(order[cut]));
    assert.deepEqual(JSON.parse(renamed(JSON.stringify(told), back)), recording.told.filter(({ by }) => by === undefined || !handled.has(by)), where(order[cut]));
  } finally { t.mock.timers.reset(); }
}

for (const { name, from, steps: events } of TURNS) {
  test(from ? `${name} (${from})` : name, async t => {
    const recordings: Recording[] = [], replay = await Replay.open(t, open => recorded(open, recordings));
    for (const { on } of events) await replay.step(on);
    await replay.close();
    assert.ok(recordings.length);
    for (const recording of recordings) {
      const order = await inOrder(recording.entries());
      await sameAtEveryEntry(recording, order);
      await sameFromTheHost(order, seeded(order.length));
      for (let count = 1; count <= steps(order).length; count++) await goesOnAfter(t, count, recording, order);
    }
  });
}

test('the input that one event closes and the stop it brings are one step, so no worker leaves one without the other', async t => {
  const recordings: Recording[] = [], replay = await Replay.open(t, open => recorded(open, recordings));
  for (const { on } of TURNS.find(({ name }) => name === 'the same for a run others read: its agent ends with it')!.steps) await replay.step(on);
  const ends = steps(recordings[0].entries()).filter(({ step }) => step.some(part => 'end' in part || 'stop' in part));
  assert.deepEqual(ends.map(({ step }) => step.map(part => 'note' in part ? (part.note as { name: string }).name : Object.keys(part)[0])), [['grace', 'end', 'stop']]);
});

test('whatever the order of events, the journal is all of the turn', async t => {
  // What a kept process asks when no run is there may fail to be answered, and is only logged.
  t.mock.method(console, 'error', () => {});
  for (let seed = 1; seed <= SEEDS; seed++) {
    const random = seeded(seed);
    try {
      const recording = await randomTurn(t, random), order = await inOrder(recording.entries());
      await sameAtEveryEntry(recording, order);
      await sameFromTheHost(order, random);
      await goesOnAfter(t, 1 + random(steps(order).length), recording, order, true);
    } catch (error) { throw new Error(`Seed ${seed}: ${(error as Error).message}`, { cause: error }); }
  }
});
