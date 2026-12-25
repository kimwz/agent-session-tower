import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import type { Writable } from 'node:stream';
import type { TestContext } from 'node:test';
import { openCodexStdioRun } from '../../../../server/runs/codex-stdio.js';
import { prepareCodexTurn } from '../../../../server/runs/codex-turn.js';
import { foldTurn } from '../../../../server/runs/fold-turn.js';
import { addOutput } from '../../../../server/runs/run-records.js';
import type { SessionMcpServers } from '../../../../server/runs/session-mcp.js';
import type { LiveTurn, TurnExit, TurnHost } from '../../../../server/runs/turn-host.js';
import { LinesOut, type JournalItem } from '../../../../server/turns/journal.js';
import type { OpenPipe, PipeReader } from '../../../../server/turns/pipe.js';
import type { Run, Session } from '../../../../shared/types.js';
import { again, answering, goesOnWith, recordedCodex, steps, type CodexJournal } from './recorded-codex.js';

export const ROOT = '10000000-0000-4000-8000-000000000001', CHILD = '10000000-0000-4000-8000-000000000002', TURN = 'turn-0', START = 1_789_516_800;
export type Frame = { id?: string | number; method?: string; params?: any; result?: any; error?: any };
/** Lets everything that waits for no timer happen. */
export const settled = async (): Promise<void> => { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve)); };

/** A Codex app server that says only what a test makes it say. */
export class FakeCodex {
  /** What it was sent, and where the journal has that; `answered` once it said something to it. */
  readonly sent: { frame: Frame; key: string; line: number; answered?: boolean }[] = [];
  stopped = false;
  over = false;
  /** What becomes of the next steps' lines: they do not arrive. */
  broken = false;
  /** How long ago it wrote what is read of it now. */
  late = 0;
  private reader!: PipeReader;
  /** Of each line on its way to it: whether it is lost. */
  private readonly coming: boolean[] = [];
  private readonly lines = new LinesOut({ end() {}, write: (_text: string, left: (error?: Error) => void) => {
    const error = this.coming.shift() ? new Error('Its input is closed.') : undefined;
    queueMicrotask(() => left(error));
  } } as unknown as Writable, item => this.entry(item));
  readonly open: OpenPipe = reader => {
    this.reader = reader;
    return { start: async () => 1, step: ({ key, step }) => {
      if (this.over) return;
      for (const [line, part] of step.entries()) {
        if ('stop' in part) this.stopped = true;
        if (!('in' in part)) continue;
        this.coming.push(this.broken);
        if (!this.broken) this.sent.push({ frame: JSON.parse(part.in), key, line });
      }
      this.lines.step(key, step);
    } };
  };
  private entry(item: JournalItem): void { if (!this.over) this.reader.take({ n: 0, at: Date.now() - this.late, ...item }); }

  say(frame: Frame): void { this.entry({ out: JSON.stringify(frame) }); }
  notice(method: string, params: object): void { this.say({ method, params: { threadId: ROOT, turnId: TURN, ...params } }); }
  /** What it was asked and has not answered yet. */
  waiting(method: string) { return this.sent.find(item => item.frame.method === method && !item.answered); }
  answer(method: string, answer: { result?: unknown; error?: unknown }): void {
    const asked = this.waiting(method) ?? assert.fail(`Codex was not asked ${method}.`);
    asked.answered = true;
    this.say({ id: asked.frame.id, ...answer });
  }
  has(method: string): boolean { return this.sent.some(item => item.frame.method === method); }
  leaves(code: number | null, signal: NodeJS.Signals | null = null): void { this.entry({ left: { code, signal } }); }
  breaks(text: string): void { this.reader.broke(text); }
  /** It turns out that no process was ever started. */
  neverWas(): void { this.over = true; this.reader.unstarted(); }
  exits(code: number | null, signal: NodeJS.Signals | null = null, stderr = ''): void { this.lines.over(); this.entry({ exit: { code, signal, stderr } }); this.over = true; }

  /** Up to its confirmation of the turn. */
  async begins(thread: object = {}): Promise<void> {
    this.answer('initialize', { result: {} });
    if (this.waiting('account/read')) this.answer('account/read', { result: { account: { type: 'chatgpt' } } });
    this.opens(thread);
    await settled();
    this.answer('turn/start', { result: { turn: { id: TURN, status: 'inProgress', startedAt: START, items: [] } } });
  }
  opens(thread: object = {}): void {
    this.answer(this.has('thread/start') ? 'thread/start' : 'thread/resume', { result: { thread: { id: ROOT, status: { type: 'idle' } }, modelProvider: 'openai', approvalsReviewer: 'auto_review', ...thread } });
  }
  completes(turn: object = {}): void { this.notice('turn/completed', { turn: { id: TURN, status: 'completed', completedAt: START + 9, items: [], ...turn } }); }
  asks(id: string | number, method = 'item/commandExecution/requestApproval', params: object = { command: 'make deploy', itemId: id }): void { this.say({ id, method, params: { threadId: ROOT, turnId: TURN, ...params } }); }
}

export interface Setup { run?: Partial<Run>; master?: boolean; creating?: boolean; servers?: SessionMcpServers; mayContinue?: () => boolean; saved?: () => Promise<boolean> }
export interface Played { codex: FakeCodex; run: Run; session: Session; turn: LiveTurn; exits: TurnExit[]; journal: CodexJournal; check(): Promise<void> }

const FIELDS = ['status', 'output', 'replies', 'repliesTrimmed', 'approvals', 'denied', 'asked', 'startedAt'] as const;
const written = (run: Run): string => JSON.stringify(FIELDS.map(field => [field, run[field]]));
/** What the page and the store last heard of a run, but for its status, which is not the turn's to tell. */
const heard = new WeakMap<Run, string>();
const hearable = (run: Run): string => written({ ...run, status: 'running' });
const hear = (run: Run): void => { heard.set(run, hearable(run)); };
const outcome = ({ run: _run, ...exit }: TurnExit) => exit;
const hostOf = (setup: Setup, session: Session, exits: TurnExit[], more: object = {}): TurnHost => ({
  options: {}, registry: { confirm: () => true }, attachments: { resolve: async () => [] }, notes: { add: async () => {} },
  changed: hear, touch() {}, append: (run: Run, text: string) => { addOutput(run, text); hear(run); }, notifyOutput: hear, runSaved: setup.saved ?? (async () => true), stopping: () => false, updating: () => false,
  goalMayContinue: setup.mayContinue ?? (() => true), prepareLaunch: async () => {}, refusedAtLaunch: () => false,
  // As the outcomes do; the turn has nothing more to say then.
  exited: (exit: TurnExit) => { exits.push(structuredClone(exit)); exit.run.status = exit.kind === 'codex' ? exit.result.status : 'queued'; },
  runTools: () => ({ required: false, servers: setup.servers }), executable: async () => '/fixture/codex', getSession: () => session, writtenElsewhere: () => false, masterSession: () => Boolean(setup.master), ...more,
}) as unknown as TurnHost;

/** Starts a run's turn on a `FakeCodex`. Once it is over, `check` uses only its journal: the turn, its run, and what it goes on to be. */
export async function playCodex(t: TestContext, setup: Setup = {}): Promise<Played> {
  const session = { id: `codex:${ROOT}`, nativeId: setup.creating ? '99999999-0000-4000-8000-000000000001' : ROOT, provider: 'codex', cwd: tmpdir(), resumable: true } as Session;
  const run: Run = { id: 'run', sessionId: session.id, prompt: 'Do the work', status: 'queued', origin: { kind: 'owner' }, createdAt: '', output: '', ...setup.run };
  const codex = new FakeCodex(), exits: TurnExit[] = [], untold: string[] = [];
  let recorded!: ReturnType<typeof recordedCodex>;
  const host = hostOf(setup, session, exits, { placeFor: async () => ({ open: codex.open }), options: { openCodexStdio: (options: Parameters<typeof openCodexStdioRun>[0]) => {
    recorded = recordedCodex(options, () => { if (heard.has(run) && heard.get(run) !== hearable(run)) untold.push(hearable(run)); return written(run); });
    return openCodexStdioRun(recorded.options);
  } } });
  const prepared = await prepareCodexTurn(host, run, session, Boolean(setup.creating));
  if (prepared.kind !== 'ready') assert.fail(`The turn is ${prepared.kind}.`);
  const turn = prepared.open();
  void prepared.start();
  return { codex, run, session, turn, exits, journal: recorded.journal, check: async () => {
    if (!codex.over) codex.exits(null, 'SIGTERM');
    await settled();
    assert.equal(exits.length, 1, 'its end is told once');
    assert.deepEqual(untold, [], 'whatever it writes on its run is told at once');
    await recorded.check(t);
    await sameRun(t, { setup, session, run, exits, journal: recorded.journal });
  } };
}

/** After every step the journal makes the run what it was then; and a turn that goes on from there makes of the saved run what it became. */
async function sameRun(t: TestContext, { setup, session, run, exits, journal }: { setup: Setup; session: Session; run: Run; exits: TurnExit[]; journal: CodexJournal }): Promise<void> {
  const order = await journal.entries();
  for (let count = 1; count <= steps(order).length; count++) {
    const step = steps(order)[count - 1], next = order.slice(order.indexOf(step) + 1), where = `after ${JSON.stringify(step).slice(0, 300)}`;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: step.at });
    try {
      const turn = (await foldTurn(again(order), count, {}))!, then = JSON.parse(journal.pictures.get(step.n)!.split('\n')[2]) as [string, unknown][];
      if (!turn.prompted) continue;
      const row = { id: run.id, sessionId: run.sessionId, prompt: 'Do the work', createdAt: '', status: then[0][1], output: 'What was saved', asked: [{ id: 'old', askedAt: '', questions: [] }], repliesTrimmed: true } as Run;
      const answers = answering(t, next), told: TurnExit[] = [];
      let reader!: PipeReader;
      turn.goOn(hostOf(setup, session, told, { goalMayContinue: answers.ask }),
        to => { reader = to; assert.deepEqual(JSON.parse(written(row)), then, where); return { start: async () => assert.fail('It runs already.'), step: () => {} }; }, id => id === row.id ? row : undefined);
      goesOnWith(t, reader, next);
      assert.equal(written(row), written(run), where);
      assert.deepEqual(told.map(outcome), exits.map(outcome), where);
    } finally { t.mock.timers.reset(); }
  }
}
