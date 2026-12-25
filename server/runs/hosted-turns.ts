import { isKind } from '../../shared/errors.js';
import type { Run } from '../../shared/types.js';
import { processIdentity, stillRuns, type ProcessIdentity } from '../instance/process-start.js';
import { hostAbsent } from '../ipc/client.js';
import type { TurnHostClient } from '../turns/client.js';
import type { HeldProcess, StepRequest } from '../turns/host.js';
import { asHandled, type JournalEntry } from '../turns/journal.js';
import type { OpenPipe, PipeReader } from '../turns/pipe.js';
import { foldClaudeTurn, type ClaudeTurn } from './claude-turn.js';
import type { Inserts } from './inserts.js';
import type { LiveTurns } from './live-turns.js';
import { INTERRUPTED, type RestoredAs } from './run-history.js';
import { errorMessage, FINISHED } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { RunToolResolver } from './session-mcp.js';
import type { ToolNotices } from './tool-notices.js';
import type { TurnHost, TurnOptions, TurnPlace } from './turn-host.js';

/** After the host could not be had, turns run in this worker for this long before it is asked again: asking can take half a minute. */
const WITHOUT_HOST_MS = 60_000;
/** A host that has not taken what a paused turn sent by then keeps the turns with this worker. */
const PAUSE_MS = 10_000;

/** A process an earlier worker left in the host. */
interface Found { held: HeldProcess; identity: ProcessIdentity;
  /** Its turn; none when this build cannot read the journal, or nothing is in it. */
  turn?: ClaudeTurn;
  /** Its run never reached it. */
  unasked: boolean;
  /** What its journal has after the turn's last step, and what is still to come. */
  rest: AsyncGenerator<JournalEntry>;
  /** Settles once all its journal had when this worker came is handled, or nothing more of it will be. */
  caughtUp: Promise<void> }
/** A turn's way to its process; `over`: nothing goes either way any more. */
interface Way { id: string; reader: PipeReader; over: boolean }

interface Parts {
  /** Without one, every turn runs in this worker. */
  client?: TurnHostClient;
  /** Starts a process here, that ends with this worker. */
  direct: OpenPipe;
  table: RunTable; live: LiveTurns; inserts: Inserts; notices: ToolNotices;
  host: TurnHost; options: TurnOptions;
  tools(): RunToolResolver | undefined;
}

const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });
/** The same entries; `then` is called when the first `count` have been handled, or nothing more is read. */
async function* handling<T>(entries: AsyncIterable<T>, count: number, then: () => void): AsyncGenerator<T> {
  try { for await (const entry of entries) { yield entry; if (!--count) then(); } } finally { then(); }
}
/** What the journal has of a line with images: all but the images. */
const withoutImages = (line: string): string => line.replace(/("type":"base64","media_type":"[^"]*","data":")[^"]+/g, '$1');

/**
 * The Claude turns whose processes run in the turn host, which outlive this worker: the only part of the runner that
 * knows of that host. It starts processes there and goes on with the turns an earlier worker left, each rebuilt from its
 * journal. A process is held under the ID of the run it was started for, and the run it serves now names it (`Run.turn`).
 *
 * The journal is always ahead of the saved runs: a save waits until the host has every step taken before it
 * (`recorded`). So what a worker that died had saved of a turn is in the journal too, and the only thing left to repair
 * is a run whose end was not saved any more (see ClaudeTurn.goOn, `Run.turn.ended`).
 */
export class HostedTurns {
  private found: Found[] = [];
  private toolPort?: number;
  /** Starts and steps the host has not answered yet; none of them rejects. */
  private readonly sending = new Set<Promise<unknown>>();
  /** Processes being let go of, and runs whose start the host refused: those start here. */
  private readonly letting = new Set<Promise<void>>();
  private readonly refused = new Set<string>();
  private withoutHostUntil = 0;
  /** While paused nothing is read or changed; what waits goes on with `resume`. */
  private gate?: { open(): void; opened: Promise<void> };
  private closed = false;
  constructor(private readonly parts: Parts) {}

  // ---- Starting a turn ----

  /** Where the run's process is to run: in the host, or here when that cannot be had. */
  async placeFor(run: Run): Promise<TurnPlace> {
    const { client, direct } = this.parts;
    if (!client || Date.now() < this.withoutHostUntil || this.refused.delete(run.id)) return { open: direct };
    try { return { toolPort: (await client.open()).toolPort, open: this.pipe(run.id) }; }
    catch (error) {
      console.error('The turn host cannot be used, so turns end with this worker for now:', error);
      this.withoutHostUntil = Date.now() + WITHOUT_HOST_MS;
      return { open: direct };
    }
  }

  /** The way to process `id`; `found`: one that runs already, with its journal from where its turn goes on. */
  private pipe(id: string, found?: Pick<Found, 'rest' | 'caughtUp'>): OpenPipe {
    const { client, table, tools } = this.parts;
    return reader => {
      const way: Way = { id, reader, over: false };
      if (found) void this.follow(way, found.rest);
      /** Whether the process is there: steps follow its start. */
      let begun = Promise.resolve(true);
      return {
        held: true, caughtUp: found?.caughtUp,
        start: async spec => {
          const started = client!.start(id, { ...spec, meta: { ...spec.meta as Meta, credentials: tools()?.credentials?.ofRun(id) } });
          begun = this.sent(started.then(() => true, () => false)); // best-effort: its failure is handled right below
          let pid: number;
          try { ({ pid } = await started); } catch (error) { await this.unpaused(); this.notStarted(way, error); return undefined; }
          const run = table.runs.get(id);
          if (run) run.turn = { id, pid };
          void this.follow(way, this.journal(id));
          const identity = await processIdentity(pid);
          await this.unpaused();
          const serving = this.serving(id);
          if (serving) { serving.turn = { ...serving.turn!, ...identity }; table.changed(serving); }
          return pid;
        },
        step: ({ seen, key, step }) => {
          if (way.over) return;
          const request: StepRequest = { seen, key, step: step.map(part => 'in' in part && part.in.includes('"type":"base64"') ? { in: part.in, kept: withoutImages(part.in) } : part) };
          void this.sent(begun.then(there => there ? client!.record(id, request) : undefined).catch(error => { void this.lost(way, error); }));
        },
      };
    };
  }

  /** The host has no process for this start, or it cannot be told. Nothing was sent to one, so its run may start again. */
  private notStarted(way: Way, error: unknown): void {
    way.over = true;
    if (isKind(error, 'gone')) { way.reader.replaced(); return; }
    // The program itself cannot be started, here as little as there; and here a line that does not reach it hides why.
    if (isKind(error, 'unprocessable')) { this.ended(way.reader, errorMessage(error)); return; }
    if ((error as { disposition?: string }).disposition === 'uncertain') this.discard(way.id); else this.refused.add(way.id);
    way.reader.unstarted();
  }
  private ended(reader: PipeReader, why: string): void {
    reader.broke(why);
    reader.take({ n: 0, at: Date.now(), exit: { code: null, signal: null, stderr: '' } });
  }

  // ---- What the host tells ----

  /** Tells the turn what comes in its process's journal, but for its own steps, up to the end. */
  private async follow(way: Way, entries: AsyncIterable<JournalEntry>): Promise<void> {
    try {
      for await (const entry of entries) {
        if ('step' in entry) continue;
        await this.unpaused();
        if (way.over) return;
        way.over = 'exit' in entry;
        way.reader.take(entry);
        if (way.over) return;
      }
      throw new Error('The journal of a turn ended before its process.');
    } catch (error) { await this.lost(way, error); }
  }

  /** The turn cannot go on: its host is gone, or did not say whether it took a step. Nothing is sent again. */
  private async lost(way: Way, error: unknown): Promise<void> {
    await this.unpaused();
    if (way.over || this.closed) return;
    way.over = true;
    // Another worker goes on with it, and with its runs.
    if (isKind(error, 'gone')) { way.reader.replaced(); return; }
    console.error('A turn was lost with its host:', error);
    const run = this.serving(way.id);
    if (run) this.linger(run);
    if (!hostAbsent(error)) this.keep(this.letGo(way.id, 'stop'));
    this.ended(way.reader, INTERRUPTED);
  }

  /** A process's journal for as long as its host runs: one that does not answer for a while is asked again. */
  private async *journal(id: string): AsyncGenerator<JournalEntry> {
    for (let last = 0; ;) {
      try { for await (const entry of this.parts.client!.read(id, last)) { last = entry.n; yield entry; } return; }
      catch (error) { await this.askAgain(error); }
    }
  }

  // ---- What an earlier worker left ----

  /**
   * Takes over the processes in the host and rebuilds their turns, before the runs are restored. While a host that runs
   * does not answer, this waits, as `caughtUp` does: what it holds goes on, and must not be taken for ended. `waiting`
   * is called then.
   */
  async attach(waiting?: () => unknown): Promise<void> {
    const { client } = this.parts;
    if (!client) return;
    this.waiting = waiting;
    for (;;) {
      try {
        const attached = await client.attach();
        if (!attached) return;
        this.toolPort = attached.toolPort;
        this.found = [];
        for (const held of await client.list()) this.found.push(await this.rebuilt(held));
        return;
      } catch (error) {
        // It ended meanwhile, and what it held with it.
        if (hostAbsent(error)) { this.found = []; return; }
        await this.askAgain(error);
      }
    }
  }
  /** Told once, when this worker's start first waits for the host. */
  private waiting?: () => unknown;
  private catchingUp: Promise<unknown> = Promise.resolve();
  /** Only from here is what the turns that go on show, and what they ask the owner, how things are. */
  async caughtUp(): Promise<void> { await this.catchingUp; this.waiting = undefined; }
  private async rebuilt(held: HeldProcess): Promise<Found> {
    const { id, pid, seen, entries } = held;
    let then!: () => void;
    const caughtUp = new Promise<void>(resolve => { then = resolve; });
    const rest = handling(asHandled(this.journal(id), seen), entries, then), found = { held, identity: await processIdentity(pid), rest, caughtUp };
    if (!seen.length) return { ...found, unasked: true };
    try {
      const turn = await foldClaudeTurn(rest, seen.length, this.parts.options);
      return { ...found, turn, unasked: !turn.prompted };
    } catch (error) {
      if (hostAbsent(error) || isKind(error, 'gone')) throw error;
      console.error(`The turn in process ${pid} cannot be taken over; its input is closed, so it ends once it has nothing left to do:`, error);
      return { ...found, unasked: false };
    }
  }

  private toldAt = -Infinity;
  /** Waits a moment before a host that is there and does not answer is asked again; any other failure is thrown. */
  private async askAgain(error: unknown): Promise<void> {
    if (this.closed || hostAbsent(error) || !isKind(error, 'unavailable')) throw error;
    if (performance.now() - this.toldAt > 60_000) { this.toldAt = performance.now(); console.error('The turn host does not answer; its turns wait for it:', error); }
    const { waiting } = this;
    this.waiting = undefined;
    // best-effort: pages that cannot be told why the start waits must not end a turn.
    await (async () => waiting?.())().catch(failure => { console.error('Pages cannot be told that this worker waits for the turn host:', failure); });
    await pause(1000);
  }

  /**
   * How saved runs come back that would otherwise end with the worker they were saved by. A conversation whose turn goes
   * on was not interrupted: of its unfinished runs, one the turn's journal does not know was never sent, so it waits (again)
   * for its place there, however long that takes. So do the run of a process that got no request, and those behind it.
   */
  restoredAs(rows: readonly Run[]): ReadonlyMap<string, RestoredAs> {
    const as = new Map<string, RestoredAs>();
    for (const { held, turn, unasked } of this.found) {
      if (!unasked && (!turn || this.settled(turn, rows.find(row => row.id === turn.runIds.at(-1))))) continue;
      const sessionId = turn?.sessionId ?? rows.find(row => row.id === held.id)?.sessionId;
      for (const row of rows) {
        const known = !unasked && (turn!.runIds.includes(row.id) || turn!.deliveries.has(row.id));
        if (known && row.status !== 'queued') as.set(row.id, 'going on');
        else if (row.sessionId === sessionId && !FINISHED.has(row.status)) as.set(row.id, 'unsent');
      }
    }
    return as;
  }
  /** Its end is saved already, or nobody knows its run: there is nothing to go on with. */
  private settled(turn: ClaudeTurn, last: Run | undefined): boolean { return !last || last.turn?.ended === true; }

  /** Goes on with the turns found, on the restored runs. Nothing may save or drop runs before this. */
  takeOver(): void {
    const { table, live, inserts, notices, host } = this.parts, find = (id: string) => table.runs.get(id);
    const goingOn: (Found & { turn: ClaudeTurn })[] = [];
    for (const found of this.found) {
      const { held: { id, meta }, turn, unasked, identity, rest } = found, run = find(turn?.runIds.at(-1) ?? id) ?? this.serving(id);
      if (turn && run && !unasked && !this.settled(turn, run)) {
        run.turn = { ...identity, id };
        live.restore(turn.runIds, turn);
        if (brokered(meta)) notices.restored(id);
        goingOn.push({ ...found, turn });
        continue;
      }
      void rest.return(undefined);
      if (unasked) this.discard(id);
      else if (turn) this.keep(this.letGo(id, run ? undefined : 'stop'));
      // It ends as at any turn's end, once its background work does; nobody would close its input otherwise.
      else { if (run) { run.turn = { ...identity, id }; this.linger(run); } void this.letGo(id, 'end'); }
    }
    // The host ended, and a process may do so a moment later than its pipes. Without its start its PID may be anyone's by now.
    for (const run of table.all()) if (run.turn && !run.turn.ended && !this.found.some(({ held }) => held.id === run.turn!.id)) {
      if (run.turn.started === undefined) run.turn.ended = true; else this.linger(run);
    }
    for (const { held: { id, meta }, turn, ...found } of goingOn) {
      // Before the turn goes on: a message it never took is settled before its end is.
      for (const [runId, delivery] of turn.deliveries) inserts.resume(find(runId), turn, delivery, turn.runIds.at(-2));
      turn.goOn(host, this.pipe(id, found), find, (meta as Meta)?.config);
    }
    this.catchingUp = Promise.all(goingOn.map(({ caughtUp }) => caughtUp));
  }

  /** The tools are there: the turns' own calls, which the host held, may come. */
  openTools(): void {
    const tools = this.parts.tools(), { endpoint, credentials } = tools ?? {};
    if (!this.parts.client || endpoint?.port === undefined) return;
    for (const { held: { meta } } of this.found) credentials?.restore((meta as Meta)?.credentials);
    if (this.toolPort !== undefined) endpoint.through?.(this.toolPort);
    this.found = [];
    void this.serveTools(endpoint.port).catch(error => console.error('The turn host was not told where the tools are:', error));
  }
  /** Where the tool calls of the host's turns go; null holds them for the next worker. */
  async serveTools(port: number | null): Promise<void> { await this.parts.client?.serve(port); }

  // ---- Leaving, and letting go ----

  /** Whether everything sent so far is in the journals; nothing to wait for, or a promise that never rejects. */
  recorded(): Promise<unknown> | undefined { return this.sending.size ? Promise.all(this.sending) : undefined; }
  private sent<T>(answer: Promise<T>): Promise<T> {
    this.sending.add(answer);
    void answer.finally(() => this.sending.delete(answer));
    return answer;
  }

  /**
   * Once this has settled, no turn of the host changes a run any more, and every step is in its journal: the next worker
   * goes on from there. Rejects when the host does not say so in time: then the turns stay with this one, after `resume`.
   */
  async pause(): Promise<void> {
    if (!this.gate) { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); this.gate = { open, opened }; }
    await Promise.all(this.turns().map(turn => turn.pause!()));
    const late = pause(PAUSE_MS).then(() => { throw new Error('The turn host does not answer, so its turns stay with this worker for now.'); });
    await Promise.race([this.recorded(), late]);
  }
  resume(): void {
    const { gate } = this;
    this.gate = undefined;
    for (const turn of this.turns()) turn.resume!();
    gate?.open();
  }
  private turns() { return this.parts.live.entries().flatMap(([, turn]) => turn.outlives?.() ? [turn] : []); }
  private async unpaused(): Promise<void> { while (this.gate) await this.gate.opened; }

  /** The end of the run's process was told: once that is saved, the host may forget it. */
  over(run: Run): void {
    const { turn } = run;
    if (turn?.ended) void this.keep(this.saved().then(() => this.letGo(turn.id)));
  }
  private async saved(): Promise<void> {
    for (; !this.closed; await pause(1000)) try { await this.parts.table.flush(); return; } catch { /* best-effort: tried until it is saved; the next worker finds the process otherwise */ }
  }

  /** The run the process serves now, or served last. */
  private serving(id: string): Run | undefined { return this.parts.table.all().find(run => run.turn?.id === id); }

  /** Without its pipes a process may go on for a while. Nothing else writes in its conversation until it has ended; nobody ends it. */
  private linger(run: Run): void {
    const { live, table } = this.parts, { turn } = run;
    if (!turn || live.lingering.has(run.id)) return;
    live.lingering.set(run.id, run.sessionId);
    void (async () => {
      while (await stillRuns(turn)) { await pause(1000); if (this.closed) return; }
      await this.unpaused();
      live.lingering.delete(run.id);
      run.turn = { ...turn, ended: true };
      table.changed(run); table.wake();
    })();
  }

  /** Ends a process that never got its request. Its run starts again once it is gone, and what waits behind that run stays behind it. */
  private discard(id: string): void {
    const { live, table } = this.parts, run = table.runs.get(id);
    if (run) live.lingering.set(id, run.sessionId);
    void this.keep(this.letGo(id, 'stop')).then(() => { live.lingering.delete(id); table.wake(); });
  }
  /** Has the host forget a process and its journal as soon as it has ended. When nobody goes on with it, it is stopped, or its input ends (`last`). */
  private async letGo(id: string, last?: 'stop' | 'end'): Promise<void> {
    for (const client = this.parts.client!; !this.closed; await pause(last === 'stop' ? 100 : 1000)) {
      try {
        if (last) await client.record(id, { seen: 0, key: `let-go-${last}`, step: [last === 'stop' ? { stop: true } : { end: true }] });
        // A worker that finds a run as it was, and no process of it any more, takes it for interrupted.
        if (last === 'stop') await this.saved();
        await client.forget(id);
        return;
      } catch (error) {
        // It still runs, or the host does not answer; otherwise there is nothing to let go of, or another worker does.
        if (hostAbsent(error) || !(isKind(error, 'conflict') || isKind(error, 'unavailable'))) return;
      }
    }
  }
  private keep(work: Promise<void>): Promise<void> {
    this.letting.add(work);
    void work.finally(() => this.letting.delete(work));
    return work;
  }

  /** Every turn was stopped and saved. What cannot be let go of in time is left to the next worker. */
  async close(): Promise<void> {
    await Promise.race([Promise.all(this.letting), pause(5000)]);
    this.closed = true;
    this.parts.client?.dispose();
  }
}

/** What the host keeps of a process for the next worker, beside its journal; it is saved nowhere. */
type Meta = { credentials?: { capability?: { kind?: string } }[]; config?: string } | undefined;
/** Whether the process was given the secret broker, so that it hears of new secrets (see ToolNotices). */
const brokered = (meta: unknown): boolean => Boolean((meta as Meta)?.credentials?.some(({ capability }) => capability?.kind === 'secret-run'));
