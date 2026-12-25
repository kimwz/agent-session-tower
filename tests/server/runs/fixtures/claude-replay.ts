import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { PassThrough, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { StorageClient } from '../../../../server/storage/client.js';
import { StorageCommandError, type ReceiptLookup } from '../../../../server/storage/contract.js';
import type { Run, Session } from '../../../../shared/types.js';
import { savedRows } from '../../../helpers/row-writes.js';
import { until } from '../../../helpers/until.js';
import { directPipe, type OpenPipe } from '../../../../server/turns/pipe.js';
import { OpenRunManager as RunManager } from '../sql-fixture.js';

// ---- What a case is made of: plain data, so another driver can play the same lists -----------------------------------

/** One line Claude writes. Every frame gets the conversation's `session_id` unless it has one. */
export type Frame = Record<string, unknown>;
/**
 * What happens to the turn, from outside. In a frame `@initialize`, `@conversation`, `@notice` and `@<name>` stand for the
 * ID of Tower's first request, of the conversation, of the last notice Tower sent and of the run called `<name>`, and
 * `@asked` for that of the last thing asked about a background task.
 */
export type On =
  /** The first run, called `first`. `new`: its conversation is a new one. `saves: 'held'`: from its start on, as below. */
  | { start: { by?: 'owner' | 'trigger' | 'master'; new?: true; saves?: 'held' } }
  /** Lines Claude writes at once, exactly these characters, or its error output. */
  | { out: Frame[] } | { raw: string } | { err: string }
  /** The clock moves on by this many milliseconds; every timer due on the way runs out at its own time. */
  | { wait: number }
  /** Claude's process is over: `gone` while something it started still holds its output open, `exit` once that has closed. */
  | { gone: number | NodeJS.Signals } | { exit: number | NodeJS.Signals }
  /** The pipe Tower writes to: Claude `closed` its end, it is `broken` itself, or `full` until it `flows` again. */
  | { pipe: 'closed' | 'broken' | 'full' | 'flows' }
  /** The owner (or the master for them) sends a message, which becomes the run of this name; `insert`: "insert now". */
  | { send: string; insert?: true; by?: 'master' }
  /** Tower judged that this waiting message belongs to the work in progress, and inserts it into the turn that runs. */
  | { judged: string }
  /** Tower's own words into the turn that runs: the owner refused a `rule` its agent asked for, or an `update` asks it to wrap up. */
  | { tells: 'rule refused' | 'update' }
  /** The owner answers a permission request, or stops a run. */
  | { answer: string; with: 'allow' | 'deny' } | { stop: string }
  /** The owner stops one background task of this run, reads the end of its log, or looks at those the page shows. */
  | { stopTask: string; of: string } | { readTask: string; of: string } | { tasksOf: string }
  /** Saves wait for a `save` each, or go through by themselves again, the one that waits included. */
  | { saves: 'held' | 'free' }
  /** How the save that waits ends. `lost`: its answer never came; `settle` then looks its receipt up. */
  | { save: 'ok' | 'refused' | 'lost' | 'lost, but written' } | { settle: 'save' };

/** What changed of a run; null for what it no longer has. */
export interface RunChange {
  status?: Run['status'] | null; error?: string | null; says?: string;
  /** Background tasks it waits for, or its kept process runs (`work`: of these, the ones that are no service). */
  wait?: { tasks: number; work?: number } | null;
  /** Why the page offers no "insert now" for a waiting message. */
  blocked?: Run['steerBlocked'] | null;
  asks?: string[] | null; inserted?: string | null; refused?: string[] | null; context?: number | null;
  /** Tower's own continuation: which run it goes on for, why, in how many ms and with what. */
  after?: string; why?: string; starts?: number; prompt?: string;
}
/** Everything that changed outside after a step; what is not listed did not change. */
export interface Then {
  /** Written to Claude, in order. */
  sent?: string[];
  input?: 'closed' | 'open';
  signals?: string[];
  /** When each timer of the turn runs out now, in ms from here (the manager's own output timers are left out). */
  timers?: number[];
  /** The save that waits: what a later worker would read once it is written. */
  saving?: string[] | null;
  runs?: Record<string, RunChange>;
  /** Runs a later worker would read otherwise than the page shows them, while nothing holds the saves; none, if absent. */
  unsaved?: string[];
  /** What the owner's own action was refused with; what one about a background task brought. */
  refusedAction?: string[];
  told?: string[];
}
export interface Step { on: On; then?: Then }
/** `from`: the pull request or test whose order of events it keeps. `note`: what to know about today's behaviour. */
export interface Case { name: string; from?: string; note?: string; steps: Step[] }

// ---- The player ------------------------------------------------------------------------------------------------------

const NATIVE = '40000000-0000-4000-8000-000000000001', SESSION = `claude:${NATIVE}`;
const NOW = Date.UTC(2026, 11, 1);
/** The manager's own: telling the page about output, saving output, the notes every turn waits for, and a refused rule's receipt. */
const OTHER_TIMERS = new Set([200, 2000, 6000, 30_000]);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

type StoredRow = { kind: string; id: string; ordinal: number; json: string };
/** The runs' rows in memory, behind the commands RunsRepository sends; every write goes through `save` first. */
class MemoryStorage {
  readonly rows: StoredRow[] = [];
  private readonly receipts = new Map<string, ReceiptLookup>();
  private revision = 1;
  save: (rows: ReturnType<typeof savedRows>, write: () => unknown) => Promise<unknown> = async (_rows, write) => write();
  readonly client = {
    gate: async () => ({ open: true, reasons: [] }),
    receipt: async (id: string) => this.receipts.get(id) ?? { found: false },
    read: async (_scope: string, query: string, at: { kind: string; after: number; ordinal: number; field: 'id' | 'json'; offset: number }) => {
      if (query === 'head') return { storageId: 'replay', authority: { authority: 'database', generation: 1 }, revision: this.revision };
      const rows = this.rows.filter(row => row.kind === at.kind);
      if (query === 'keys') return rows.filter(row => row.ordinal >= at.after).map(row => ({ ordinal: row.ordinal, idBytes: Buffer.byteLength(row.id), bytes: Buffer.byteLength(row.json) }));
      return Buffer.from(rows.find(row => row.ordinal === at.ordinal)![at.field]).subarray(at.offset, at.offset + 192 * 1024).toString('base64');
    },
    write: (scope: string, command: string, payload: { sha256: string }, commandId: string) => {
      const rows = savedRows([scope, command, payload]);
      return this.save(rows, () => {
        for (const row of rows) {
          const index = this.rows.findIndex(item => item.kind === row.kind && item.id === row.id);
          if (row.remove) { this.rows.splice(index, 1); continue; }
          const json = JSON.stringify(row.value);
          if (index >= 0) this.rows[index].json = json; else this.rows.push({ kind: row.kind, id: row.id, json, ordinal: this.rows.length ? this.rows.at(-1)!.ordinal + 1 : 1 });
        }
        this.revision++;
        this.receipts.set(commandId, { found: true, receipt: { commandId, scope, command, payloadSha256: sha256(JSON.stringify(payload)), ownerEpoch: 1, committedAt: new Date().toISOString(),
          result: { state: 'included', value: { intentSha256: payload.sha256, requestSha256: '', generation: 1, revision: this.revision } } } });
      });
    },
  } as unknown as StorageClient;
}
const failedSave = (disposition: 'not-committed' | 'unknown') => new StorageCommandError({ phase: 'command', code: disposition === 'unknown' ? 'deadline-exceeded' : 'sqlite-error',
  message: disposition === 'unknown' ? 'answer lost' : 'database or disk is full', disposition, retryable: false });

/** The timers of this process on the test's clock, with when each runs out. */
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  const mocked = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }, open = new Map<unknown, { due: number; ms: number }>();
  globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const handle = mocked.set(() => { open.delete(handle); run(...args); }, ms);
    open.set(handle, { due: Date.now() + ms, ms });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = (handle => { open.delete(handle); mocked.clear(handle as NodeJS.Timeout); }) as typeof clearTimeout;
  return { open, tick: (ms: number) => t.mock.timers.tick(ms),
    restore: () => { globalThis.setTimeout = mocked.set; globalThis.clearTimeout = mocked.clear; t.mock.timers.reset(); } };
}

interface FakeChild { child: ChildProcessWithoutNullStreams; ended: boolean; pipe: 'closed' | 'full' | 'flows'; waiting?: () => void }
type Seen = { input: string; timers: number[]; saving: string[] | null; runs: Record<string, Record<string, unknown>> };

/**
 * Plays steps against the real run manager and the real Claude turn. Made up are Claude's process, the clock and the
 * storage thread (rows in memory), so nothing here waits for real time: after each event everything it set off has
 * happened once the process's own queue is empty.
 */
export class Replay {
  private readonly storage = new MemoryStorage();
  private readonly names = new Map<string, string>();
  private manager!: RunManager;
  private time!: ReturnType<typeof clock>;
  private directory!: string;
  private process?: FakeChild;
  private held = false;
  private waiting?: { rows: string[]; end(how: 'ok' | 'refused' | 'lost' | 'lost, but written'): void };
  private log: { sent: string[]; signals: string[]; refusedAction: string[]; told: string[] } = { sent: [], signals: [], refusedAction: [], told: [] };
  private readonly ids = { initialize: '', notice: '', conversation: NATIVE, asked: '' };
  private before: Seen = { input: 'open', timers: [], saving: null, runs: {} };
  private readonly outputs = new Map<string, string>();
  /** What the page last received: each run as it was when a change was published. */
  private readonly published = new Map<string, Run>();
  private closing = false;

  /** `through`: what every process's pipe goes through. */
  static async open(t: TestContext, through: (open: OpenPipe) => OpenPipe = open => open): Promise<Replay> {
    const replay = new Replay();
    replay.directory = await realpath(await mkdtemp(join(tmpdir(), 'tower-claude-replay-')));
    replay.time = clock(t);
    t.after(() => replay.close());
    const session: Session = { id: SESSION, nativeId: NATIVE, provider: 'claude', title: 'Replay', cwd: replay.directory, project: 'replay', status: 'completed', statusReason: '',
      createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
    replay.storage.save = (rows, write) => replay.saved(rows, write);
    replay.manager = new RunManager({ stateDir: replay.directory, storage: replay.storage.client, getSession: id => id === SESSION ? session : undefined, refreshSessions: async () => {},
      findExecutable: async () => '/fixture/claude', env: {}, openPipe: through(directPipe(() => replay.spawn())) });
    replay.manager.on('change', () => { for (const run of replay.manager.list()) replay.published.set(run.id, run); });
    await replay.manager.start();
    return replay;
  }

  /** What `on` changed outside. */
  async step(on: On): Promise<Then> {
    this.log = { sent: [], signals: [], refusedAction: [], told: [] };
    await this.act(on);
    await this.quiet();
    const now = this.look(), before = this.before;
    this.before = now;
    const then: Then = {};
    if (this.log.sent.length) then.sent = this.log.sent;
    if (now.input !== before.input) then.input = now.input as Then['input'];
    if (this.log.signals.length) then.signals = this.log.signals;
    if (String(now.timers) !== String(before.timers)) then.timers = now.timers.map(due => due - Date.now());
    if (String(now.saving) !== String(before.saving)) then.saving = now.saving;
    const runs = Object.fromEntries(Object.keys(now.runs).flatMap(name => {
      const change = this.change(before.runs[name] ?? {}, now.runs[name], name);
      return Object.keys(change).length ? [[name, change]] : [];
    }));
    if (Object.keys(runs).length) then.runs = runs;
    if (this.log.refusedAction.length) then.refusedAction = this.log.refusedAction;
    if (this.log.told.length) then.told = this.log.told;
    const unsaved = this.held ? [] : this.unsaved();
    if (unsaved.length) then.unsaved = unsaved;
    return then;
  }

  private async act(on: On): Promise<void> {
    if ('start' in on) {
      const { by = 'owner', saves } = on.start;
      const admission = by === 'trigger' ? { origin: { kind: 'trigger' as const, triggerId: 'daily' }, unattended: true } : { origin: { kind: 'owner' as const }, ...(by === 'master' ? { sender: 'master' as const } : {}) };
      // Accepted (saved as queued) as ever: held is what is saved from the start on.
      this.holdFrom = saves === 'held' ? 'running' : undefined;
      if (on.start.new) {
        const { session, run } = await this.manager.create({ provider: 'claude', cwd: this.directory, prompt: 'Do the work' }, { ...admission, trustWorkspace: false });
        this.ids.conversation = session.nativeId; this.names.set(run.id, 'first');
      } else this.names.set((await this.manager.enqueue(SESSION, 'Do the work', {}, admission)).id, 'first');
      await until(() => this.process);
    } else if ('out' in on) this.process!.child.stdout.push(on.out.map(frame => `${JSON.stringify(this.named({ session_id: '@conversation', ...frame }))}\n`).join(''));
    else if ('raw' in on) this.process!.child.stdout.push(on.raw);
    else if ('err' in on) this.process!.child.stderr.push(on.err);
    else if ('wait' in on) await this.wait(on.wait);
    else if ('gone' in on) this.leave(on.gone);
    else if ('exit' in on) this.exit(on.exit);
    else if ('pipe' in on) this.pipe(on.pipe);
    else if ('send' in on) {
      const run = await this.manager.enqueue([...this.manager.list()][0].sessionId, `Message ${on.send}`, {}, { origin: { kind: 'owner' }, ...(on.by ? { sender: on.by } : {}) });
      this.names.set(run.id, on.send);
      if (on.insert) this.refused(this.manager.steer(run.id));
    } else if ('judged' in on) this.refused(this.manager.steer(this.id(on.judged), { targetRunId: this.running().id }));
    else if ('tells' in on) this.tell(on.tells);
    else if ('answer' in on) this.refused(this.manager.respondToApproval(this.manager.list().find(run => run.approvals?.some(item => item.id === on.answer))?.id ?? this.id('first'), on.answer, on.with));
    else if ('stop' in on) this.refused(this.manager.cancel(this.id(on.stop)));
    else if ('stopTask' in on) this.told(this.manager.stopTask(this.id(on.of), on.stopTask).then(() => `${on.stopTask} stopped`));
    else if ('readTask' in on) this.told(this.manager.taskOutput(this.id(on.of), on.readTask).then(({ output }) => `${on.readTask} wrote: ${output}`));
    else if ('tasksOf' in on) this.log.told = this.published.get(this.id(on.tasksOf))!.backgroundTasks?.map(task => `${task.kind} ${task.id}: ${task.label}`) ?? ['none'];
    else if ('saves' in on) { this.held = on.saves === 'held'; if (!this.held && this.waiting) this.endSave('ok'); }
    else if ('save' in on) this.endSave(on.save);
    else this.refused(this.manager.resolveAdmission(this.manager.pendingAdmission()!.commandId));
  }

  /** Whatever the last event set off has happened: nothing here waits for real time, except a launch's look at its folder. */
  private async quiet(): Promise<void> {
    const turns = async () => { for (let turn = 0; turn < 25; turn++) await new Promise(resolve => setImmediate(resolve)); };
    await turns();
    const { queue, inserts } = this.manager;
    if (!this.held && !this.manager.pendingAdmission()) { await until(() => !queue.busy && !inserts['deliveries'].size); await turns(); }
  }

  private async wait(ms: number): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      const next = Math.min(...[...this.time.open.values()].map(timer => timer.due));
      if (next > end) break;
      this.time.tick(Math.max(0, next - Date.now())); await this.quiet();
    }
    this.time.tick(end - Date.now());
  }

  private pipe(how: 'closed' | 'broken' | 'full' | 'flows'): void {
    const made = this.process!;
    if (how === 'broken') { made.child.stdin.destroy(Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' })); return; }
    made.pipe = how;
    if (how === 'flows') { const waiting = made.waiting; made.waiting = undefined; waiting?.(); }
  }

  private spawn(): ChildProcessWithoutNullStreams {
    const made: FakeChild = { ended: false, pipe: 'flows', child: Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
      kill: (signal: string) => { this.log.signals.push(signal); if (this.closing) this.exit(signal as NodeJS.Signals); return true; },
      stdin: new Writable({
        write: (chunk, _encoding, done) => {
          if (made.pipe === 'closed') { done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })); return; }
          const arrives = () => { this.log.sent.push(this.received(JSON.parse(String(chunk)))); done(); };
          if (made.pipe === 'full') made.waiting = arrives; else arrives();
        },
        final: done => { made.ended = true; done(); },
      }) }) as unknown as ChildProcessWithoutNullStreams };
    this.process = made;
    return made.child;
  }

  private leave(how: number | NodeJS.Signals): [code: number | null, signal: NodeJS.Signals | null] {
    const code = typeof how === 'number' ? how : null, signal = typeof how === 'number' ? null : how;
    Object.assign(this.process!.child, { exitCode: code, signalCode: signal });
    // As Node does: nothing can be written to a process that has ended.
    this.process!.child.stdin.destroy();
    this.process!.child.emit('exit', code, signal);
    return [code, signal];
  }
  private exit(how: number | NodeJS.Signals): void {
    const { child } = this.process!, end = this.leave(how);
    child.emit('close', ...end);
  }

  /** What Tower wrote to Claude, in a few words. */
  private received(frame: Record<string, any>): string {
    if (frame.type === 'control_request') { if (frame.request.subtype === 'initialize') this.ids.initialize = frame.request_id; if (!frame.request.task_id) return frame.request.subtype; this.ids.asked = frame.request_id; return `${frame.request.subtype} ${frame.request.task_id}`; }
    if (frame.type === 'control_response') {
      const { request_id: id, response, error } = frame.response;
      return `answer ${id}: ${error ?? response.behavior}${response?.message ? ` (${response.message})` : ''}`;
    }
    const text = frame.message.content.map((block: { text: string }) => block.text).join('\n');
    if (!frame.uuid) return `prompt: ${text}`;
    const name = this.name(this.manager.list().find(run => run.id === frame.uuid));
    if (name) return `${frame.priority ? 'message' : 'unordered message'} ${name}`;
    this.ids.notice = frame.uuid;
    return `notice: ${text.split('\n').filter((line: string) => line.startsWith('- ')).join('; ')}`;
  }

  private saved(rows: ReturnType<typeof savedRows>, write: () => unknown): Promise<unknown> {
    if (this.holdFrom && rows.some(row => row.kind === 'run' && row.value.status === this.holdFrom)) { this.held = true; this.holdFrom = undefined; }
    if (!this.held || this.closing) return Promise.resolve(write());
    return new Promise((resolve, reject) => {
      this.waiting = { rows: rows.map(row => row.kind === 'run' ? `${this.names.get(row.id) ?? row.id} ${row.value.status}` : `conversation ${row.value.confirmed ? 'confirmed' : 'not confirmed'}`), end: how => {
        if (how === 'ok' || how === 'lost, but written') write();
        if (how === 'ok') resolve(undefined); else reject(failedSave(how === 'refused' ? 'not-committed' : 'unknown'));
      } };
    });
  }
  private holdFrom?: Run['status'];
  private endSave(how: Parameters<NonNullable<Replay['waiting']>['end']>[0]): void {
    const waiting = this.waiting!;
    this.waiting = undefined;
    waiting.end(how);
  }

  private look(): Seen {
    const runs: Seen['runs'] = {};
    for (const run of this.manager.list()) {
      const { backgroundWait: wait, scheduled } = run;
      runs[this.name(run)!] = { status: run.status, error: run.error, wait: wait && { tasks: wait.tasks, ...(wait.work === undefined ? {} : { work: wait.work }) },
        blocked: run.steerBlocked, asks: run.approvals?.map(item => item.id), inserted: run.steering?.state, refused: run.denied?.map(item => `${item.tool} ${item.id}`), context: run.contextUsage?.usedTokens,
        ...(scheduled ? { after: this.names.get(scheduled.afterRunId), why: scheduled.resume ?? (scheduled.backgroundRecoveryAttempt ? `recovery ${scheduled.backgroundRecoveryAttempt}` : 'wakeup'),
          starts: Date.parse(scheduled.at) - NOW, prompt: run.prompt.length > 80 ? `${run.prompt.slice(0, 80)}…` : run.prompt } : {}), output: run.status === 'queued' ? '' : run.output };
    }
    return { input: this.process && (this.process.ended || this.process.child.stdin.destroyed) ? 'closed' : 'open', saving: this.waiting?.rows ?? null, runs,
      timers: [...this.time.open.values()].filter(timer => !OTHER_TIMERS.has(timer.ms)).map(timer => timer.due).sort((a, b) => a - b) };
  }

  private change(before: Record<string, unknown>, now: Record<string, unknown>, name: string): RunChange {
    const change: Record<string, unknown> = {};
    for (const key of Object.keys({ ...before, ...now })) if (key !== 'output' && JSON.stringify(before[key]) !== JSON.stringify(now[key])) change[key] = now[key] ?? null;
    if (typeof change.starts === 'number') change.starts -= Date.now() - NOW;
    const said = this.outputs.get(name) ?? '', output = String(now.output);
    this.outputs.set(name, output);
    if (output !== said && output) change.says = output.startsWith(said) ? output.slice(said.length) : `(anew) ${output}`;
    return change as RunChange;
  }

  /** Output is left out: it is saved more slowly. */
  private unsaved(): string[] {
    const kept = (run: Partial<Run>) => ({ status: run.status, error: run.error, wait: run.backgroundWait, steering: run.steering, denied: run.denied, context: run.contextUsage, finished: run.finishedAt });
    const rows = new Map(this.storage.rows.filter(row => row.kind === 'run').map(row => [row.id, JSON.parse(row.json) as Run]));
    const plain = (run: Partial<Run> | undefined) => JSON.parse(JSON.stringify(kept(run ?? {})));
    return this.manager.list().filter(run => !isDeepStrictEqual(plain(rows.get(run.id)), plain(run))).map(run => this.names.get(run.id)!);
  }

  private running(): Run { return this.manager.list().find(run => run.status === 'running' && !run.steering)!; }
  private tell(what: Extract<On, { tells: unknown }>['tells']): void {
    if (what === 'update') { this.manager.beginUpdateDrain(Date.now() + 600_000, () => false); this.manager.driveUpdateDrain(); return; }
    const { id: runId, sessionId } = this.running(), at = new Date().toISOString();
    this.refused(this.manager.permissionDecision({ id: 'rule-1', runId, sessionId, status: 'denied', createdAt: at, decidedAt: at, cwd: this.directory, reason: 'To push.',
      rule: { kind: 'command', value: 'git push', providers: ['claude'], scope: 'project', cwd: this.directory } }, 'The owner refused the rule.'));
  }

  /** The name of a run no case has named: Tower's own words, its record of a decision, or its continuation. */
  private name(run: Run | undefined): string | undefined {
    if (run && !this.names.has(run.id)) this.names.set(run.id, run.permissionNotice ? 'refusal' : run.updateWrapUp ? 'wrap-up' : run.permissionRequestIds ? 'decision'
      : `continuation${[...this.names.values()].filter(name => name.startsWith('continuation')).length || ''}`);
    return run && this.names.get(run.id);
  }
  private id(name: string): string { return [...this.names].find(([, value]) => value === name)![0]; }
  /** Placeholders become the IDs they stand for. */
  private named<T>(value: T): T {
    if (typeof value === 'string' && value.startsWith('@')) return ((this.ids as Record<string, string>)[value.slice(1)] ?? this.id(value.slice(1))) as T;
    if (Array.isArray(value)) return value.map(item => this.named(item)) as T;
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.named(item)])) as T : value;
  }
  /** What it brings may come several steps later, and is told with that step. */
  private told(action: Promise<string>): void { action.then(what => { this.log.told.push(what); }, error => { this.log.refusedAction.push((error as Error).message); }); }
  private refused(action: Promise<unknown>): void { const { log } = this; action.catch(error => { log.refusedAction.push((error as Error).message); }); }

  /** Also at the test's end, if it was not closed before. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true; this.held = false;
    this.waiting?.end('ok');
    // One that left has no signal to end by.
    const child = this.process?.child;
    if (child && (child.exitCode !== null || child.signalCode !== null)) child.emit('close', child.exitCode, child.signalCode);
    try { await this.manager.close(); } finally { this.time.restore(); await rm(this.directory, { recursive: true, force: true }); }
  }
}
