import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { CODEX_MAX_LINE, codexStdioRunOf, type CodexStdioEvents, type CodexStdioOptions } from '../../../../server/runs/codex-stdio.js';
import { asHandled, type JournalEntry, type JournalItem, type Step } from '../../../../server/turns/journal.js';
import { foldJournal } from '../../../../server/turns/journaled.js';
import { directPipe, type OpenPipe, type PipeReader, type SpawnProcess } from '../../../../server/turns/pipe.js';
import { asJournaled, assertSamePicture, leaves } from './recorded-turn.js';

/**
 * A Codex turn is what its journal says, and nothing else: that lets another worker go on with it. Every scenario of the
 * Codex tests runs with its journal kept, and once it is over only the journal is used (`check`).
 */
type Entry = JournalEntry;
type NoteOf = { kind: string; at: number; may?: boolean; name?: string } | undefined;
/** What only a turn that lives, or one being rebuilt, has. Everything else must come out of its journal, a field somebody adds later as well. */
const LIVING = new Set(['lives', 'pipe', 'told', 'paused', 'timers', 'deliveries', 'options', 'done', 'resolveDone', 'starting', 'stopping', 'asked', 'reported']);
function plain(value: unknown): unknown {
  if (typeof value === 'function') return 'function';
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) return [...value].map(([key, item]) => [key, plain(item)]);
  if (value instanceof Set) return [...value];
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, plain(item)]));
}
export const pictureOf = (turn: object): string => JSON.stringify(plain(Object.fromEntries(Object.entries(turn).filter(([name]) => !LIVING.has(name)))));

export const noteOf = (entry: Entry): NoteOf => 'step' in entry ? (entry.step.find(part => 'note' in part) as { note: NoteOf } | undefined)?.note : undefined;
export const steps = (entries: readonly Entry[]) => entries.filter(entry => 'step' in entry) as (Entry & Step)[];
const where = (entry: Entry): string => `after ${JSON.stringify(entry).slice(0, 300)}`;

/** Everything that goes through the pipes `open` gives, as a turn host would note it, and what `look` sees at each entry. */
export class CodexJournal {
  /** As text, as each reader takes entries of its own from it. */
  readonly lines: string[] = [];
  /** By the number of the entry. */
  readonly pictures = new Map<number, string>();
  constructor(private readonly look: (turn: PipeReader) => string) {}
  private add(item: JournalItem, at = Date.now()): Entry {
    this.lines.push(JSON.stringify({ n: this.lines.length + 1, at, ...item }));
    return JSON.parse(this.lines.at(-1)!);
  }
  /** In the order the turn handled them. */
  async entries(): Promise<Entry[]> {
    const noted = this.lines.map(line => JSON.parse(line) as Entry), order: Entry[] = [];
    for await (const entry of asHandled(noted, steps(noted).map(({ seen }) => seen))) order.push(entry);
    return order;
  }
  pipe(open: OpenPipe): OpenPipe {
    return reader => {
      const pipe = open({
        broke: message => reader.broke(message), unstarted: () => reader.unstarted(), replaced: () => reader.replaced(),
        take: ({ n: _n, at, ...item }) => {
          const entry = this.add(item, at);
          reader.take(entry);
          // What followed from it at once is no part of it.
          if (this.lines.length === entry.n) this.pictures.set(entry.n, this.look(reader));
        },
      });
      return { start: spec => pipe.start(spec), step: step => {
        const now = this.look(reader);
        // A note in its step says more than the line does.
        if (step.key === `line-${step.seen}` && !step.step.some(part => 'note' in part)) this.pictures.set(step.seen, now);
        this.pictures.set(this.add(asJournaled(step)).n, now);
        return pipe.step(step);
      } };
    };
  }
}

const TOLD = ['onStarted', 'onOutput', 'onReply', 'onQuestions', 'onApproval', 'onApprovalCancelled', 'onDenied', 'onRetried', 'onContinued', 'onFinished'] as const;
/** `events`, with everything they are told noted first: that the turn is over apart, as only a turn that lives tells it. */
function noting(events: Partial<CodexStdioEvents>, told: string[], over: string[] = told): CodexStdioEvents {
  return { ...events, ...Object.fromEntries(TOLD.map(name => [name, (...args: unknown[]) => { (name === 'onFinished' ? over : told).push(JSON.stringify([name, ...args])); (events[name] as ((...args: unknown[]) => void) | undefined)?.(...args); }])) } as CodexStdioEvents;
}

/** `options` for a turn whose journal is kept; its process is started by `spawnProcess` where they have no pipe. Once it is over, `check` uses that journal; `also` is looked at too, at each step. */
export function recordedCodex({ spawnProcess, ...options }: Omit<CodexStdioOptions, 'openPipe'> & { openPipe?: OpenPipe; spawnProcess?: SpawnProcess }, also: () => string = () => ''): { options: CodexStdioOptions; journal: CodexJournal; check(t: TestContext): Promise<void> } {
  const told: string[] = [], over: string[] = [];
  const journal = new CodexJournal(turn => `${pictureOf(turn)}\n${told.length}\n${also()}`);
  const open = options.openPipe ?? directPipe(spawnProcess, CODEX_MAX_LINE);
  return { journal, options: { ...options, ...noting(options, told, over), openPipe: journal.pipe(open) }, check: async t => {
    // What the test did to the clock is over.
    t.mock.timers.reset();
    const order = await journal.entries();
    if (!order.length) return;
    for (const { http_headers: headers } of Object.values(options.mcpServers ?? {}) as { http_headers?: Record<string, string> }[]) {
      for (const secret of Object.values(headers ?? {})) assert.ok(!journal.lines.some(line => line.includes(secret)), 'no credential of a tool server is in the journal');
    }
    await sameAtEveryEntry(journal, order, told, options);
    const all = steps(order).length, every = Math.max(1, Math.floor(all / 40));
    for (let count = 1; count <= all; count += every) await goesOnAfter(t, order, count, [...told, ...over], options);
  } };
}

const rebuilt = async (order: readonly Entry[], count: number, events: CodexStdioEvents) => (await foldJournal(again(order), count, note => codexStdioRunOf(note, () => events)))!;
/** A journal as a reader gets it. */
export const again = (order: readonly Entry[]): AsyncIterator<Entry> => structuredClone(order as Entry[]).values() as unknown as AsyncIterator<Entry>;

/** At every entry the journal up to there makes the turn that was there then, and tells what it told then. */
async function sameAtEveryEntry(journal: CodexJournal, order: readonly Entry[], told: readonly string[], options: Pick<CodexStdioOptions, 'continueGoal'>): Promise<void> {
  assert.equal(new Set(steps(order).map(({ key }) => key)).size, steps(order).length, 'one entry leads to one step');
  let seen = 0, compared = 0;
  for (const entry of order) if ('step' in entry) assert.equal(entry.seen, seen, 'a step says what its turn knew'); else seen = entry.n;
  const retold: string[] = [], turn = await rebuilt(order, 1, noting({ continueGoal: options.continueGoal && (() => assert.fail('It is not asked again.')) }, retold));
  for (const [index, entry] of order.entries()) {
    if (index) turn.take(structuredClone(entry));
    const then = journal.pictures.get(entry.n);
    if (then === undefined) continue;
    compared++;
    const [picture, tellings] = then.split('\n');
    assertSamePicture(pictureOf(turn), picture, where(entry));
    assert.equal(String(retold.length), tellings, `what it told ${where(entry)}`);
  }
  assert.ok(compared >= steps(order).length, 'every step was compared');
  assert.deepEqual(retold, told, 'it told the same');
}

/** What a line says, but for what the owner said in it, which only the turn that was told it knows. */
function said(line: string): string {
  if (!line.startsWith('{')) return line;
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === 'turn/steer') return JSON.stringify({ id, method, turn: params.expectedTurnId });
  return method === undefined && result?.currentTimeAt === undefined && !error ? JSON.stringify({ id }) : line;
}

/** Answers whether the goal may go on, as the rest of its journal has it and at that time; `left`: the answers it did not ask for. */
export function answering(t: TestContext, next: readonly Entry[]): { ask(): boolean; left(): number } {
  const answers = next.map(noteOf).filter(note => note?.may !== undefined);
  return { left: () => answers.length, ask: () => {
    const answer = answers.shift() ?? assert.fail('It asks once.');
    t.mock.timers.setTime(Math.max(Date.now(), answer!.at));
    return Boolean(answer!.may);
  } };
}
/**
 * The rest of the journal happens to a turn that lives again: but for its own steps, which must come of it. Its clock
 * stands: a time comes when the journal says it did, and only if the turn waits for it.
 */
export function goesOnWith(t: TestContext, turn: PipeReader, next: readonly Entry[]): void {
  const { timers } = turn as unknown as { timers: Map<string, unknown> };
  for (const entry of structuredClone(next as Entry[])) {
    const note = noteOf(entry);
    if ('step' in entry && (!note || note.kind === 'heard' || note.kind === 'asked late')) continue;
    if (note?.kind === 'due') assert.ok(timers.has(note.name!), `it waits for ${JSON.stringify(note)}`);
    t.mock.timers.setTime(Math.max(Date.now(), entry.at));
    turn.take(entry);
  }
  if (next.some(entry => 'exit' in entry)) assert.deepEqual([...timers], [], 'nothing is waited for after the end');
}

/** When this step was its worker's last, the turn goes on in another: the rest has the same outcome, and nothing happens twice. */
async function goesOnAfter(t: TestContext, order: readonly Entry[], count: number, told: readonly string[], options: Pick<CodexStdioOptions, 'continueGoal'>): Promise<void> {
  const cut = order.indexOf(steps(order)[count - 1]), done = order.slice(0, cut + 1), next = order.slice(cut + 1);
  const before: string[] = [], after: string[] = [], sent: Step[] = [];
  let log = before;
  const answers = answering(t, next);
  const events = noting({ continueGoal: options.continueGoal && answers.ask }, []);
  for (const name of TOLD) events[name] = ((...args: unknown[]) => { log.push(JSON.stringify([name, ...args])); }) as never;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: order[cut].at });
  try {
    const turn = await rebuilt(order, count, events);
    // One that ended before its request was sent has its end to tell; it is not started again.
    const goesOn = done.some(entry => 'exit' in entry) || steps(done).some(({ step }) => step.some(part => 'stop' in part || 'in' in part && part.in.includes('"method":"turn/start"')));
    assert.equal(turn.prompted, goesOn, where(order[cut]));
    if (!goesOn) return;
    log = after;
    turn.goOn(() => ({ start: async () => assert.fail('It runs already.'), step: step => { sent.push(step as Step); } }));
    goesOnWith(t, turn, next);
    assert.equal(answers.left(), 0, 'it asked as often');
    assert.deepEqual(leaves(sent).map(said), leaves(steps(next)).map(said), where(order[cut]));
    assert.deepEqual([...before, ...after], told, where(order[cut]));
  } finally { t.mock.timers.reset(); }
}
