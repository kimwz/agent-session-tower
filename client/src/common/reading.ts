export interface ReadState<T> {
  value?: T;
  /** Why the last look failed; the last answer stays beside it. */
  error?: Error;
  /** A look somebody asked for is under way. One the clock starts says nothing. */
  loading: boolean;
}
export interface Reader<T> {
  /** Without it the address the reading is named by is read. */
  read?(signal: AbortSignal): Promise<T>;
  /** Off, what was read stays and nothing more is asked; on again, it is read at once. */
  on?: boolean;
  /** How long after an answer, or that many failures in a row, to read again. Undefined: when asked, or a while after a failure. */
  every?: number | ((value: T | undefined, failures: number) => number | undefined);
  /** How long to wait for an answer. */
  deadline?: number;
}
/** The page a reading is shown on: its clock, whether anybody sees it, and what it says of an answer that never came. */
export interface Page { hidden(): boolean; now(): number; setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void; late(): string }

/** Longer than the 60 s after which the link gives up on a joined computer, so its own answer is the one shown. */
const DEADLINE_MS = 65_000;
/** Tower restarting, a computer away for a moment: what could not be read then is read without the owner asking. */
const RETRY_MS = 15_000;

/**
 * The latest content of one thing on the server, asked for once however many parts of the page show it. One look at a
 * time, and none by the clock while nobody sees the page. What a look given up, or asked for before a change made
 * here, answers never shows.
 */
export class Reading<T> {
  state: ReadState<T> = { loading: false };
  private readonly viewers = new Map<() => void, () => Reader<T>>();
  private active?: { controller: AbortController; done: Promise<void>; deadline?: unknown };
  private timer?: unknown;
  private endedAt?: number;
  private failures = 0;
  /** Changes under way, and whether to read once the last of them ends. */
  private changes = 0;
  private asked = false;
  constructor(private readonly page: Page, private readonly read: (signal: AbortSignal) => Promise<T>) {}

  attach(changed: () => void, reader: () => Reader<T>): () => void {
    this.viewers.set(changed, reader);
    this.look();
    return () => { this.viewers.delete(changed); this.look(); };
  }
  get unseen(): boolean { return !this.viewers.size; }

  /** Reads when it is time, or sets the clock for when it will be. Called whenever anything it depends on changed. */
  look(): void {
    this.page.clearTimeout(this.timer);
    const readers = this.readers();
    if (!readers.length) { this.drop(); this.endedAt = undefined; return; }
    if (this.active || this.changes) return;
    if (this.endedAt === undefined) { void this.start(); return; }
    const waits = readers.map(({ every }) => typeof every === 'function' ? every(this.state.value, this.failures) : every).filter(wait => wait !== undefined);
    if (!waits.length && this.failures) waits.push(RETRY_MS);
    if (!waits.length || this.page.hidden()) return;
    const left = this.endedAt + Math.min(...waits) - this.page.now();
    if (left <= 0) void this.start(true); else this.timer = this.page.setTimeout(() => this.look(), left);
  }
  /** Reads now, or joins the look under way. */
  refresh(): Promise<void> {
    if (this.changes) { this.asked = true; return Promise.resolve(); }
    return this.active?.done ?? this.start();
  }
  /** Reads now, giving up a look under way: it may tell of before what the caller knows. */
  renew(): Promise<void> { this.drop(); return this.refresh(); }
  /**
   * Runs a change. What it answers is shown (`answer`), or else what is read after it, which a change that failed may
   * have changed too. Ends when that is shown, so what the owner sees next already has it; a look asked for meanwhile
   * follows an answer without being waited for.
   */
  async during<R>(change: () => Promise<R>, answer?: (result: R) => T | undefined): Promise<R> {
    // The answer of one change may not have the other: with two at a time it is read again after both.
    if (this.changes++) this.asked = true;
    this.drop();
    let result: R;
    try { result = await change(); } catch (cause) { void this.changed(); throw cause; }
    await this.changed(answer?.(result));
    return result;
  }

  private changed(value?: T): Promise<void> | undefined {
    if (value === undefined) this.asked = true; else this.end({ value });
    if (--this.changes) return;
    if (!this.asked) { this.look(); return; }
    const read = this.start();
    return value === undefined ? read : undefined;
  }
  private readers(): Reader<T>[] { return [...this.viewers.values()].map(reader => reader()).filter(reader => reader.on !== false); }
  private start(quiet = false): Promise<void> {
    this.asked = false;
    this.page.clearTimeout(this.timer);
    const reader = this.readers()[0];
    if (!reader) { this.endedAt = undefined; return Promise.resolve(); }
    const controller = new AbortController();
    const mine: NonNullable<typeof this.active> = { controller, done: Promise.resolve() };
    this.active = mine;
    // Raced even when the transport ignores the abort: a dead request must not hold up the next one.
    const late = new Promise<never>((_, reject) => { mine.deadline = this.page.setTimeout(() => { reject(new Error(this.page.late())); controller.abort(); }, reader.deadline ?? DEADLINE_MS); });
    const finish = (outcome: { value: T } | { error: unknown }) => { if (this.active !== mine) return; this.page.clearTimeout(mine.deadline); this.active = undefined; this.end(outcome); this.look(); };
    mine.done = Promise.race([(reader.read ?? this.read)(controller.signal), late]).then(value => finish({ value }), (error: unknown) => finish({ error }));
    if (!quiet) this.show({ ...this.state, loading: true });
    return mine.done;
  }
  private end(outcome: { value: T } | { error: unknown }): void {
    this.endedAt = this.page.now();
    this.failures = 'error' in outcome ? this.failures + 1 : 0;
    this.show('error' in outcome ? { value: this.state.value, error: outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)), loading: false } : { ...outcome, loading: false });
  }
  /** An unchanged answer draws nothing. */
  private show(next: ReadState<T>): void {
    if (next.value === this.state.value && next.error?.message === this.state.error?.message && next.loading === this.state.loading) return;
    this.state = next;
    for (const changed of [...this.viewers.keys()]) changed();
  }
  private drop(): void {
    if (!this.active) return;
    const { controller, deadline } = this.active;
    this.active = undefined;
    this.page.clearTimeout(deadline);
    controller.abort();
    this.show({ ...this.state, loading: false });
  }
}
