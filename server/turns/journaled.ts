import { randomUUID } from 'node:crypto';
import type { ProcessSpec, StepRequest } from './host.js';
import type { JournalEntry } from './journal.js';
import type { OpenPipe, PipeReader, TurnPipe } from './pipe.js';

/** What any turn is told, beside what its provider's turns are: that its pipe broke (see PipeReader), and that one of its times has come. */
export type OwnNote = { kind: 'broke'; text: string } | { kind: 'due'; name: string };
/** What the process said, what became of a line sent to it, or its end. */
export type Heard = Exclude<JournalEntry, { step: unknown }>;
type Part = StepRequest['step'][number];

/**
 * A turn that is what its journal says, and nothing else, so that another worker can go on with it. Everything that
 * happens to it is an entry: what its process wrote (`take`), or a note of what no line says (`tell`). An entry is
 * handled as a whole before the next one, and what comes of it goes to the process as one step, with its notes. So the
 * entries alone rebuild it (`foldJournal`): what `hear` and `happens` change may change in no other way, and no time or
 * ID may come from anywhere but `at` and `id`. What others may be asked or told only once belongs in `attend`.
 */
export abstract class JournaledTurn<Note extends { kind: string }, Given = unknown> implements PipeReader {
  /** The entry being handled: its time, and the key of its step. */
  protected at = 0;
  protected id = '';
  private parts?: Part[];
  /** The last entry that was no step, as each step says what it knew (see asHandled). */
  private seen = 0;
  /** While it is rebuilt: whether the provider takes each message that went in, by its run. Whoever waited for that is gone. */
  readonly deliveries = new Map<string, Promise<unknown>>();

  // What only a turn that lives has. While it is only being rebuilt nothing is sent or timed, and `attend` is not called.
  protected lives = false;
  protected pipe?: TurnPipe;
  /** What it was told while it handled an entry, or was paused: the entries after that one. */
  private readonly told: (() => void)[] = [];
  private paused?: 'for now' | 'for good';
  /** What happened while nobody had it is still being read: none of its times is up before that, as what they wait for may be there. */
  private behind = false;
  private readonly timers = new Map<string, { due: number; handle: ReturnType<typeof setTimeout> }>();

  /** Its request is on its way to the provider, or there. Until then nobody goes on with the turn: its run is started again. */
  abstract readonly prompted: boolean;
  protected abstract hear(entry: Heard): void;
  /**
   * What a note says. `given` is what the note leaves out, which only a turn that lives has. The answer is for whoever
   * told it; what this throws makes the journal one that cannot be read.
   */
  protected abstract happens(note: Note | OwnNote, given?: Given): Promise<unknown> | void;
  /** What others changed that the turn is judged by, if that is not noted yet. */
  protected missed(): Note | undefined { return undefined; }
  /** What it waits for, and until when: it is told once that is `due`. */
  protected abstract dues(): Iterable<[name: string, at: number]>;
  /** The last thing done about an entry, whose step can still get notes. */
  protected handled(): void {}
  /** After every entry of a turn that lives: asks and tells others what follows from what the turn is, however it became that. */
  protected abstract attend(): void;

  /** Asks for its process, which steps may follow at once. */
  protected begin(open: OpenPipe, spec: ProcessSpec): Promise<number | undefined> {
    this.lives = true;
    this.pipe = open(this);
    return this.pipe.start(spec);
  }
  /** From here a rebuilt turn lives again, with its process's pipe. */
  protected revive(open: OpenPipe): void {
    if (!this.prompted) throw new Error('This turn never got its request, so nothing goes on.');
    this.lives = true;
    this.pipe = open(this);
    const { caughtUp } = this.pipe;
    this.behind = Boolean(caughtUp);
    void caughtUp?.then(() => { this.behind = false; this.arm(); });
    this.arm();
    this.attend();
  }
  /** Whether its process goes on without this worker, from when it is asked for. */
  outlives(): boolean { return this.pipe?.held === true; }
  async pause(): Promise<void> {
    this.paused ??= 'for now';
    this.quiet();
  }
  resume(): void {
    if (this.paused !== 'for now') return;
    this.paused = undefined;
    // Each goes on with the next one.
    this.told.shift()?.();
    this.arm();
  }
  private quiet(): void {
    for (const { handle } of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
  }

  // The process as its pipe tells of it.
  take(entry: JournalEntry): void {
    // A step is read only to rebuild the turn that took it: what it sent comes again of what is noted in it.
    if ('step' in entry) {
      this.step(entry.key, () => {
        for (const part of entry.step) if ('note' in part) {
          const note = part.note as Note & { at: number };
          // best-effort: whoever told it heard what came of it, or asks again (see `deliveries`).
          this.note(note, note.at)?.catch(() => {});
        }
      });
      return;
    }
    if (this.missed()) this.step(randomUUID(), () => this.look());
    this.step(`line-${entry.n}`, () => { this.seen = entry.n; this.at = entry.at; this.hear(entry); });
  }
  broke(text: string): void { void this.tell({ kind: 'broke', text }); }
  abstract unstarted(): void;
  replaced(): void { this.paused = 'for good'; this.quiet(); }

  /** Something no line says: noted, and handled as every entry is. Settles with what comes of it. */
  protected tell(note: Note | OwnNote, given?: Given): Promise<any> {
    // An effect may bring the next event at once (a page that is told stops the run): an entry of its own, after this one.
    if (this.parts || this.paused) return new Promise(resolve => { this.told.push(() => resolve(this.tell(note, given))); });
    // The answer itself, as one that is wrapped again comes too late: who waits for it hears of it before the turn's end is told.
    return this.step(randomUUID(), () => { this.look(); return this.note(note, Date.now(), given); }) ?? Promise.resolve();
  }
  protected note(note: Note | OwnNote, at: number, given?: Given): Promise<unknown> | void {
    this.at = at;
    this.put({ note: { ...note, at } });
    return this.happens(note, given);
  }
  private look(): void { const missed = this.missed(); if (missed) this.note(missed, Date.now()); }

  /** Adds to the step of the entry being handled. */
  protected put(...parts: Part[]): void { this.parts!.push(...parts); }
  /** The place in its step of the part put next: with `id`, how the journal names it. */
  protected get place(): number { return this.parts!.length; }
  /** A message went in, and `taken` tells whether the provider takes it. */
  protected delivery<T>(runId: string, taken: Promise<T>): Promise<T> {
    if (!this.lives) this.deliveries.set(runId, taken);
    return taken;
  }

  /** Handles one entry, sends what came of it as one step, and sees to what has to happen later. */
  private step<T>(key: string, handle: () => T): T {
    const parts: Part[] = this.parts = [];
    this.id = key;
    try { return handle(); } finally {
      this.handled();
      this.parts = undefined;
      if (this.lives) {
        if (parts.length) this.pipe?.step({ seen: this.seen, key, step: parts });
        this.arm();
        this.attend();
      }
      this.told.shift()?.();
    }
  }

  private arm(): void {
    if (this.behind || this.paused) return;
    const dues = new Map(this.dues());
    for (const [name, timer] of this.timers) if (dues.get(name) !== timer.due) { clearTimeout(timer.handle); this.timers.delete(name); }
    for (const [name, due] of dues) {
      if (this.timers.has(name)) continue;
      const handle = setTimeout(() => { this.timers.delete(name); void this.tell({ kind: 'due', name }); }, Math.max(0, due - Date.now())).unref();
      this.timers.set(name, { due, handle });
    }
  }
}

/** Work of a turn that waits for answers in between: each `yield` hands over who is to be told the answer. */
export type Procedure<T> = Generator<(waiter: { resolve(answer?: any): void; reject(error: Error): void }) => void, T, any>;
/**
 * Runs it as far as it gets. Unlike an async function it goes on in the very entry that brings its answer, not some
 * microtasks later, so that one entry leads to one step.
 */
export function proceed<T>(work: Procedure<T>, done: (result: T) => void, failed: (error: Error) => void): void {
  const go = (next: () => IteratorResult<(waiter: { resolve(answer?: any): void; reject(error: Error): void }) => void, T>): void => {
    let step;
    try { step = next(); } catch (error) { failed(error as Error); return; }
    if (step.done) done(step.value);
    else step.value({ resolve: answer => go(() => work.next(answer)), reject: error => go(() => work.throw(error)) });
  };
  go(() => work.next());
}

/**
 * Rebuilds a running turn from its journal, up to and including the last of its `steps`. `begin` makes it, not living,
 * from the note its journal begins with, if it knows that. `journal` is in the order its worker handled it (see `asHandled`); what is left
 * in it is for the living turn, as nothing that came of it was sent. There is no turn when its worker died before it
 * noted the start: whatever steps there are only let go of the process.
 */
export async function foldJournal<T extends Pick<PipeReader, 'take'>>(journal: AsyncIterator<JournalEntry>, steps: number, begin: (note: unknown) => T | undefined): Promise<T | undefined> {
  let turn: T | undefined;
  while (steps) {
    const { value: entry, done } = await journal.next();
    if (done) throw new Error('A turn journal ends before its last step.');
    if ('step' in entry) { steps--; if (!turn && !entry.step.some(part => 'note' in part)) continue; }
    if (!turn) {
      const first = 'step' in entry ? entry.step[0] : undefined;
      turn = first && 'note' in first ? begin(first.note) : undefined;
      if (!turn) throw new Error('A turn journal does not begin with its start, as this build knows it.');
    }
    turn.take(entry);
  }
  return turn;
}
