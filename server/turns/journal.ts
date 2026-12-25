import { closeSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { Readable, type Writable } from 'node:stream';

/** One part of a worker's step: a line for the process, a note only workers understand, the end of its input, or its stop. */
export type StepPart = { in: string } | { note: unknown } | { end: true } | { stop: true };
/**
 * What a worker did about what it had read so far. `seen` is the last entry it had handled that was not a step (a step
 * may be numbered after lines its worker had yet to handle); `key` names the step.
 */
export interface Step { seen: number; key: string; step: StepPart[] }
export interface ProcessExit { code: number | null; signal: NodeJS.Signals | null; stderr: string }
/**
 * What went through one process, numbered from 1 (`n`), as a line of JSON each: a line it wrote (`cut`: too long, only
 * its start is kept), a step, a line of a step (by its place there) that did not reach it, and that a step's lines are
 * no longer on their way (`sent`, by its key: each has left, or is told as `failed`). `left` says that the process has
 * ended, while something it started may still hold its output open; `exit`, once, that nothing more comes of it. A step
 * may still follow the end. A reader meets kinds a newer build added; it keeps them and goes on.
 */
export type JournalEntry = { n: number; at: number } & JournalItem;
export type JournalItem = { out: string; cut?: true } | Step | { failed: { key: string; line: number } } | { sent: string }
  | { left: Omit<ProcessExit, 'stderr'> } | { exit: ProcessExit };

/** A line on its way, by its place in its step; without a `text`, the end of the input. */
interface Outgoing { key: string; line: number; text?: string; last?: boolean }
/**
 * Writes the lines of a process's steps to it, and tells its journal what became of them. A pipe says of several lines
 * given to it at once only that not all arrived, though the process may have read the first; so each waits for the one
 * before, and a `failed` line surely did not arrive whole.
 */
export class LinesOut {
  private readonly waiting: Outgoing[] = [];
  private leaving?: Outgoing;
  constructor(private readonly input: Writable, private readonly tell: (item: JournalItem) => void) {}

  /** Behind those of the steps before. */
  step(key: string, step: readonly StepPart[]): void {
    let last: Outgoing | undefined;
    for (const [line, part] of step.entries()) {
      if ('in' in part) this.waiting.push(last = { key, line, text: part.in });
      else if ('end' in part) this.waiting.push({ key, line });
    }
    if (last) last.last = true;
    this.next();
  }
  /** The process has ended: what had not left did not reach it. */
  over(): void {
    const lost = [...this.leaving ? [this.leaving] : [], ...this.waiting.splice(0)];
    this.leaving = undefined;
    for (const line of lost) this.left(line, true);
  }

  private next(): void {
    while (!this.leaving && this.waiting.length) {
      const line = this.waiting.shift()!;
      if (line.text === undefined) { if (!this.input.writableEnded) this.input.end(); continue; }
      this.leaving = line;
      this.input.write(`${line.text}\n`, error => {
        // The process may have ended before this was told.
        if (this.leaving !== line) return;
        this.leaving = undefined;
        this.left(line, Boolean(error));
        this.next();
      });
    }
  }
  private left({ key, line, text, last }: Outgoing, lost: boolean): void {
    if (text === undefined) return;
    if (lost) this.tell({ failed: { key, line } });
    if (last) this.tell({ sent: key });
  }
}

const CHUNK = 256 * 1024;

/**
 * The journal of one process, in a file of this user alone. The file only saves memory: the pipes end with the process
 * that writes this, so nothing is synced, and what the disk refuses waits in memory until it takes it.
 */
export class Journal {
  entries = 0;
  bytes = 0;
  private file?: number;
  private filed = 0;
  /** What follows the `filed` bytes. */
  private rest: Buffer[] = [];
  private refused = false;
  private closed = false;
  /** The readers that have everything, and how each goes on. */
  private readonly waiting = new Map<Readable, () => void>();
  constructor(private readonly path: string) {}

  add(item: JournalItem): void {
    const entry = Buffer.from(`${JSON.stringify({ n: ++this.entries, at: Date.now(), ...item })}\n`);
    this.rest.push(entry);
    this.bytes += entry.length;
    this.write();
    for (const goOn of [...this.waiting.values()]) goOn();
  }

  private write(): void {
    try {
      this.file ??= openSync(this.path, 'wx+', 0o600);
      while (this.rest.length) {
        const next = this.rest[0]!, took = writeSync(this.file, next, 0, next.length, this.filed);
        this.filed += took;
        if (took < next.length) this.rest[0] = next.subarray(took); else this.rest.shift();
      }
      this.refused = false;
    } catch (error) {
      if (!this.refused) console.error('A turn journal cannot be written; it stays in memory and is tried again with every entry:', error);
      this.refused = true;
    }
  }

  /** Some of what follows `position`; undefined at the end. */
  private part(position: number): Buffer | undefined {
    if (position < this.filed) {
      if (this.file === undefined) throw new Error('This journal was removed.');
      const part = Buffer.allocUnsafe(Math.min(CHUNK, this.filed - position));
      const length = readSync(this.file, part, 0, part.length, position);
      if (!length) throw new Error('This journal is shorter than it was.');
      return part.subarray(0, length);
    }
    let start = this.filed;
    for (const part of this.rest) { if (position < start + part.length) return part.subarray(position - start); start += part.length; }
    return undefined;
  }

  /**
   * The lines after entry `from`, and those to come until the journal is removed. It is read only as fast as they are
   * taken, so a reader that falls behind costs nothing here.
   */
  read(from: number): Readable {
    let position = 0, skip = from;
    const goOn = () => {
      this.waiting.delete(stream);
      try {
        for (let part; (part = this.part(position));) {
          position += part.length;
          // Every entry is one line, so its number says which.
          while (skip && part.length) { const end = part.indexOf(10) + 1; part = part.subarray(end || part.length); if (end) skip--; }
          if (part.length) { stream.push(part); return; }
        }
      } catch (error) { stream.destroy(error as Error); return; }
      if (this.closed) stream.push(null); else this.waiting.set(stream, goOn);
    };
    const stream: Readable = new Readable({ highWaterMark: CHUNK, read: goOn, destroy: (error, done) => { this.waiting.delete(stream); done(error); } });
    return stream;
  }

  /** Deletes it. Readers that have all of it end; the others are cut off. */
  remove(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.file !== undefined) {
      closeSync(this.file);
      this.file = undefined;
      try { unlinkSync(this.path); } catch { /* best-effort: the next host removes what is left */ }
    }
    for (const goOn of [...this.waiting.values()]) goOn();
  }
}

/** Cuts bytes into the lines they hold. A line that passes `most` without an end is given once, by its start, as `cut`. */
export function lineSplitter(onLine: (line: string, cut?: true) => void, most = Infinity) {
  let parts: Buffer[] = [], size = 0;
  return {
    push(chunk: Buffer): void {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline;
        const cut = size > most;
        if (!cut) parts.push(chunk.subarray(start, end));
        size += end - start;
        if (newline >= 0) { if (!cut) onLine(Buffer.concat(parts).toString()); parts = []; size = 0; }
        else if (!cut && size > most) { onLine(Buffer.concat(parts).toString('utf8', 0, 1000), true); parts = []; }
        start = end + 1;
      }
    },
    /** What came after the last line. */
    end(): void { if (size && size <= most) onLine(Buffer.concat(parts).toString()); parts = []; size = 0; },
  };
}

/** The entries in a journal's bytes. */
export async function* journalEntries(bytes: AsyncIterable<Buffer>): AsyncGenerator<JournalEntry> {
  const lines: string[] = [], split = lineSplitter(line => { lines.push(line); });
  for await (const chunk of bytes) {
    split.push(chunk);
    for (const line of lines.splice(0)) yield JSON.parse(line) as JournalEntry;
  }
}

/**
 * A journal in the order its worker handled it. The host notes everything as it comes, but a worker may have been
 * behind when it took a step: that step goes right after the last entry it had seen. `entries` begin with the first,
 * and `seen` lists that of every step the journal has when reading begins (`HeldProcess.seen`): so only lines that
 * overtook a step wait here for it, and whatever comes later goes on at once.
 */
export async function* asHandled(entries: Iterable<JournalEntry> | AsyncIterable<JournalEntry>, seen: readonly number[]): AsyncGenerator<JournalEntry> {
  let ahead: JournalEntry[] = [], steps = 0;
  for await (const entry of entries) {
    if ('seen' in entry) { steps++; yield entry; } else ahead.push(entry);
    const next = seen[steps] ?? Infinity;
    const ready = ahead.findIndex(item => item.n > next);
    yield* ahead.splice(0, ready < 0 ? ahead.length : ready);
  }
}
