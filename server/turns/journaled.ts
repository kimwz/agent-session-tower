import { randomUUID } from 'node:crypto';
import type { StepRequest } from './host.js';
import type { JournalEntry } from './journal.js';
import type { OpenPipe, PipeReader, TurnPipe } from './pipe.js';

/** What its pipe says of the process beside its lines (see PipeReader). */
export type PipeNote = { kind: 'gone'; code: number | null; signal: NodeJS.Signals | null } | { kind: 'broke'; text: string };
/** What any turn is told: that, and that a time it waited for has come. */
type OwnNote = PipeNote | { kind: 'due'; name: string };
/** What the process said, or that a line did not reach it, or its end. */
export type Heard = Exclude<JournalEntry, { step: unknown }>;
type Part = StepRequest['step'][number];

/**
 * A turn that is what its journal says, and nothing else, so that another worker can go on with it. Everything that
 * happens to it is an entry: what its process wrote (`take`), or a note of what no line says (`tell`). An entry is
 * handled as a whole before the next one, and what comes of it goes to the process as one step, with its notes. So the
 * entries alone rebuild it (`foldJournal`): what `hear` and `happens` change may change in no other way, and no time or
 * ID may come from anywhere but `at` and `id`. What others may be asked or told only once belongs in `attend`.
 */
export abstract class JournaledTurn<Note extends { kind: string }> implements PipeReader {
  /** The entry being handled: its time, and the key of its step. */
  protected at = 0;
  protected id = '';
  private parts?: Part[];
  /** The last entry that was no step, as each step says what it knew (see asHandled). */
  private seen = 0;
  /** What is to happen by itself, and when. */
  private readonly dues = new Map<string, { at: number; act: () => void }>();

  // What only a turn that lives has: the way out, and what is under way there.
  protected pipe?: TurnPipe;
  /** What it was told while it handled an entry: the entries after that one. */
  private readonly told: (() => void)[] = [];
  /** When the lines of the last step have left. */
  private sent?: Promise<void>;
  private readonly timers = new Map<string, { at: number; handle: ReturnType<typeof setTimeout> }>();

  /** `lives`: false while it is only being rebuilt. Nothing is sent or timed then, and `attend` is not called. */
  constructor(protected lives: boolean) {}

  protected abstract hear(entry: Heard): void;
  /** What a note says. `given` is what the note leaves out, which only a turn that lives has. The answer is for whoever told it. */
  protected abstract happens(note: Note | PipeNote, given?: unknown): unknown;
  /** What others changed that the turn is judged by, if that is not noted yet. */
  protected abstract missed(): Note | undefined;
  /** After every entry of a turn that lives: asks and tells others what follows from what the turn is, however it became that. */
  protected abstract attend(): void;

  // The process as its pipe tells of it.
  take(entry: JournalEntry): void {
    // A step is read only to rebuild the turn that took it: what it sent comes again of what is noted in it.
    if ('step' in entry) {
      this.step(entry.key, () => {
        for (const part of entry.step) if ('note' in part) {
          const note = part.note as Note & { at: number };
          // best-effort: whoever told it heard what came of it then.
          void (async () => this.note(note, note.at))().catch(() => {});
        }
      });
      return;
    }
    if (this.missed()) this.step(randomUUID(), () => this.look());
    this.step(`line-${entry.n}`, () => { this.seen = entry.n; this.at = entry.at; this.hear(entry); });
  }
  left(code: number | null, signal: NodeJS.Signals | null): void { void this.tell({ kind: 'gone', code, signal }); }
  broke(text: string): void { void this.tell({ kind: 'broke', text }); }

  /** Something no line says: noted, and handled as every entry is. Settles with what came of it, once what it sent has left. */
  protected async tell<T = void>(note: Note | OwnNote, given?: unknown): Promise<T> {
    // What happens while an entry is handled is an entry of its own, after this one.
    if (this.parts) return new Promise<T>(resolve => { this.told.push(() => resolve(this.tell<T>(note, given))); });
    const answer = this.step(randomUUID(), () => { this.look(); return this.note(note, Date.now(), given); });
    const [result] = await Promise.all([answer, this.sent]);
    return result as T;
  }
  private note(note: Note | OwnNote, at: number, given?: unknown): unknown {
    this.at = at;
    this.put({ note: { ...note, at } });
    if (note.kind !== 'due') return this.happens(note as Note | PipeNote, given);
    const { name } = note as Extract<OwnNote, { kind: 'due' }>, due = this.dues.get(name);
    this.dues.delete(name);
    due?.act();
    return undefined;
  }
  private look(): void { const missed = this.missed(); if (missed) this.note(missed, Date.now()); }

  /** Adds to the step of the entry being handled. */
  protected put(...parts: Part[]): void { this.parts!.push(...parts); }
  /** The place in its step of the part put next: with `id`, how the journal names it. */
  protected get place(): number { return this.parts!.length; }

  /** Does `act` after `ms`, unless what this answers is called first. A new one of the same name takes its place. */
  protected later(name: string, ms: number, act: () => void): () => void {
    const due = { at: this.at + ms, act };
    this.dues.set(name, due);
    return () => { if (this.dues.get(name) === due) this.dues.delete(name); };
  }
  /** Nothing is to happen by itself any more. */
  protected nothingLater(): void { this.dues.clear(); }

  /** Handles one entry, sends what came of it as one step, and sees to what has to happen later. */
  private step<T>(key: string, handle: () => T): T {
    const parts: Part[] = this.parts = [];
    this.id = key;
    let sent: Promise<void> | undefined;
    try { return handle(); } finally {
      this.parts = undefined;
      if (this.lives) {
        if (parts.length) sent = this.pipe?.step({ seen: this.seen, key, step: parts });
        this.arm();
        this.attend();
      }
      this.told.shift()?.();
      this.sent = sent;
    }
  }

  private arm(): void {
    for (const [name, timer] of this.timers) if (this.dues.get(name)?.at !== timer.at) { clearTimeout(timer.handle); this.timers.delete(name); }
    for (const [name, { at }] of this.dues) {
      if (this.timers.has(name)) continue;
      const handle = setTimeout(() => { this.timers.delete(name); void this.tell({ kind: 'due', name }); }, Math.max(0, at - Date.now())).unref();
      this.timers.set(name, { at, handle });
    }
  }

  /** From here a rebuilt turn lives again, with its process's pipe. */
  goOn(open: OpenPipe): void {
    this.lives = true;
    this.pipe = open(this);
    this.arm();
    this.attend();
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
 * from the note its journal begins with. `journal` is in the order its worker handled it (see `asHandled`); what is left
 * in it is for the living turn, as nothing that came of it was sent.
 */
export async function foldJournal<T extends PipeReader>(journal: AsyncIterator<JournalEntry>, steps: number, begin: (note: unknown) => T): Promise<T> {
  let turn: T | undefined;
  while (steps) {
    const { value: entry, done } = await journal.next();
    if (done) throw new Error('A turn journal ends before its last step.');
    if ('step' in entry) steps--;
    if (!turn) {
      const first = 'step' in entry ? entry.step[0] : undefined;
      if (!first || !('note' in first)) throw new Error('A turn journal does not begin with its start.');
      turn = begin(first.note);
    }
    turn.take(entry);
  }
  if (!turn) throw new Error('A turn journal has no start.');
  return turn;
}
