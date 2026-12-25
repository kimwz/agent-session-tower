import assert from 'node:assert/strict';
import test from 'node:test';
import type { StepRequest } from '../../../server/turns/host.js';
import { asHandled, type JournalEntry, type JournalItem } from '../../../server/turns/journal.js';
import { foldJournal, JournaledTurn, proceed, type Heard, type OwnNote, type Procedure } from '../../../server/turns/journaled.js';
import type { OpenPipe } from '../../../server/turns/pipe.js';
import { settle } from '../../helpers/until.ts';

const SPEC = { command: '', args: [], env: {}, cwd: '' };

type Note = { kind: 'began'; name: string } | { kind: 'said'; text: string } | { kind: 'missed' };
/** Keeps what it hears; `ask` is answered after a second, `twice` is something it is told while it handles a line. */
class Toy extends JournaledTurn<Note> {
  readonly story: string[] = [];
  /** What someone else changed, and what of it is noted. */
  others = 0;
  private known = 0;
  attended = 0;
  prompted = true;
  private answer?: number;
  constructor(readonly name: string) { super(); }
  say(text: string): Promise<string> { return this.tell({ kind: 'said', text }); }
  start(open: OpenPipe): void { void this.begin(open, SPEC); void this.tell({ kind: 'began', name: this.name }); }
  goOn(open: OpenPipe): void { this.revive(open); }
  unstarted(): void {}
  protected missed(): Note | undefined { return this.known === this.others ? undefined : { kind: 'missed' }; }
  protected attend(): void { this.attended++; }
  protected hear(entry: Heard): void {
    if (!('out' in entry)) return;
    this.story.push(`${entry.out} at ${this.at}`);
    if (entry.out === 'ask') this.answer = this.at + 1000;
    if (entry.out === 'never mind') this.answer = undefined;
    if (entry.out === 'twice') { if (this.lives) void this.say('again'); this.put({ in: 'first' }); }
  }
  protected dues(): [string, number][] { return this.answer === undefined ? [] : [['answer', this.answer]]; }
  protected happens(note: Note | OwnNote): Promise<unknown> | void {
    if (note.kind === 'due') { this.answer = undefined; this.story.push(`time at ${this.at}`); this.put({ in: 'answer' }); }
    if (note.kind === 'missed') { this.known++; this.others = Math.max(this.others, this.known); this.story.push('missed'); }
    if (note.kind !== 'said') return;
    this.story.push(`${note.text} at ${this.at}`);
    this.put({ in: note.text });
    return this.delivery(note.text, Promise.resolve(note.text.toUpperCase()));
  }
}
/** A living one whose process is this test, with its journal. */
function lively(turn = new Toy('toy'), journal: JournalEntry[] = []) {
  const add = (item: JournalItem): JournalEntry => { const entry = { n: journal.length + 1, at: Date.now(), ...item } as JournalEntry; journal.push(entry); return entry; };
  const open = () => ({ start: async () => undefined, step: ({ seen, key, step }: StepRequest) => { add({ seen, key, step }); } });
  return { turn, journal, open, line: (out: string) => turn.take(add({ out })), lines: () => journal.flatMap(entry => 'step' in entry ? [entry.step.flatMap(part => 'in' in part ? [part.in] : [])] : []) };
}
const fold = (journal: JournalEntry[], steps?: number): Promise<Toy | undefined> => {
  const seen = journal.flatMap(entry => 'step' in entry ? [entry.seen] : []);
  return foldJournal(asHandled((async function* () { yield* journal; })(), seen), steps ?? seen.length, note => new Toy((note as { name: string }).name));
};

test('its journal alone makes a turn again, with the times and the names it had, and it asks for nothing meanwhile', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5000 });
  const { turn, journal, open, line } = lively();
  turn.start(open);
  line('hello');
  t.mock.timers.tick(10); turn.others = 1; line('ask');
  assert.equal(await turn.say('wait'), 'WAIT');
  t.mock.timers.tick(1000);
  assert.deepEqual(turn.story, ['hello at 5000', 'missed', 'ask at 5010', 'wait at 5010', 'time at 6010']);
  t.mock.timers.tick(1000);
  const folded = (await fold(journal))!;
  assert.deepEqual([folded.name, folded.story, folded.attended], ['toy', turn.story, 0]);
});

test('what it is told while it handles an entry is the next entry, with a step of its own', () => {
  const { turn, open, line, lines } = lively();
  turn.start(open);
  line('twice');
  assert.deepEqual(lines(), [[], ['first'], ['again']]);
});

test('a rebuilt turn does what was due at the time it was due, and at once if that has passed', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  for (const [passed, more] of [[400, 600], [5000, 0]] as const) {
    const { turn, journal, open, line } = lively();
    turn.start(open); line('ask'); void turn.say('step');
    // Its worker is gone: nothing it does reaches the process any more.
    turn.goOn(() => ({ start: async () => undefined, step: () => {} }));
    const next = lively(await fold(journal), journal);
    t.mock.timers.tick(passed);
    next.turn.goOn(next.open);
    if (more) { t.mock.timers.tick(more - 1); assert.deepEqual(next.lines().at(-1), ['step']); }
    t.mock.timers.tick(1);
    assert.deepEqual(next.lines().at(-1), ['answer']);
  }
});

test('no time of a rebuilt turn is up before it has read what came while nobody had it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  for (const came of [true, false]) {
    const { turn, journal, open, line } = lively();
    turn.start(open); line('ask'); void turn.say('step');
    turn.goOn(() => ({ start: async () => undefined, step: () => {} }));
    const next = lively(await fold(journal), journal);
    let caughtUp!: () => void;
    const behind = new Promise<void>(resolve => { caughtUp = resolve; });
    t.mock.timers.tick(5000);
    next.turn.goOn(() => ({ ...next.open(), caughtUp: behind }));
    t.mock.timers.tick(1);
    if (came) next.line('never mind');
    caughtUp(); await settle();
    t.mock.timers.tick(1);
    assert.deepEqual(next.lines().at(-1), [came ? 'step' : 'answer']);
  }
});

test('what is not to happen any more does not', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const { turn, open, line, lines } = lively();
  turn.start(open); line('ask'); line('never mind');
  t.mock.timers.tick(5000);
  assert.deepEqual(lines(), [[]]);
});

test('a journal without its beginning or its end is refused', async () => {
  const { turn, journal, open, line } = lively();
  turn.start(open); line('hello'); void turn.say('step');
  await assert.rejects(fold(journal.slice(1)), /does not begin with its start/);
  await assert.rejects(fold(journal.slice(0, -1), 2), /ends before its last step/);
});

test('a process whose worker died before it noted the start has no turn, also once a later one let go of it', async () => {
  const said: JournalEntry[] = [{ n: 1, at: 0, out: 'ready' }], letGo: JournalEntry = { n: 2, at: 0, seen: 0, key: 'let-go-stop', step: [{ stop: true }] };
  assert.deepEqual([await fold(said), await fold([...said, letGo, { n: 3, at: 0, exit: { code: null, signal: 'SIGTERM', stderr: '' } }])], [undefined, undefined]);
});

test('work that waits goes on in the very moment its answer comes, and fails as a function does', async () => {
  const waiting: { resolve(answer: unknown): void; reject(error: Error): void }[] = [], said: unknown[] = [];
  const answer = (): Procedure<number> => (function* () { return yield waiter => { waiting.push(waiter); }; })();
  const work = function* (): Procedure<number> {
    const first = yield* answer();
    try { yield* answer(); } catch (error) { said.push((error as Error).message); }
    return first + (yield* answer());
  };
  const run = (): void => proceed(work(), result => said.push(result), error => said.push(`failed: ${error.message}`));
  run();
  waiting.shift()!.resolve(1); waiting.shift()!.reject(new Error('no')); waiting.shift()!.resolve(2);
  assert.deepEqual(said.splice(0), ['no', 3]);
  run();
  waiting.shift()!.reject(new Error('gone'));
  assert.deepEqual(said, ['failed: gone']);
  await settle();
  assert.equal(waiting.length, 0);
});
