import { towerInstructionsBlock } from '../sessions/parser.js';
import { isAbsolute } from 'node:path';
import { validateApprovalResponse } from '../../shared/approval-interactions.js';
import type { CodexApprovalsReviewer, RunApproval, RunApprovalResponse, RunDenial } from '../../shared/types.js';
import { AppServerClient, RequestRefused, type Fault, type RequestId, type ServerFrame, type Waiter } from '../providers/codex-app-server.js';
import { requestedEffort, requestedModel } from '../providers/models.js';
import { codexDenial, guardianDenialEvent, plainText, retryClosed } from './denials.js';
import { JournaledTurn, proceed, type Heard, type OwnNote, type Procedure } from '../turns/journaled.js';
import type { OpenPipe } from '../turns/pipe.js';
import { INTERRUPTED } from './run-history.js';
import { CODEX_LIMITS_TIMEOUT_MS, CODEX_NOT_WORK, codexLimit, codexProgressed, codexUsageLimit, type LimitStop } from './limit-resume.js';
import { SteeringError, type SteeringInput } from './steering.js';
import { APP_NAME, APP_TITLE, APP_VERSION } from '../../shared/app-identity.js';
import type { CodexMcpServers } from './codex-mcp.js';
import { checkCodexAccount, checkCodexProvider, CODEX_SUBSCRIPTION_CONFIG } from './subscription.js';
import type { LiveTurn } from './turn-host.js';
import { TowerError } from '../../shared/errors.js';
import { MAX_RUN_DENIALS } from '../../shared/run-denials.js';

// v2 wire shapes verified with Codex CLI 0.153.4 app-server generate-ts --experimental.
type RecordValue = Record<string, any>;
/** `limit`: the usage limit ended the turn. */
export type CodexStdioResult = { status: 'completed' | 'error' | 'cancelled'; error?: string; finishedAt?: string; limit?: LimitStop };
export interface CodexStdioOptions extends CodexStdioEvents {
  mcpServers?: CodexMcpServers;
  /** Tower's instructions for this turn, sent as a block of their own after the request (see towerInstructionsBlock). */
  instructions?: string;
  executable: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  threadId?: string;
  model?: string;
  effort?: string;
  /** Explicit requirements are confirmed before submitting either a new or resumed turn. */
  approvalsReviewer?: CodexApprovalsReviewer;
  /**
   * The reviewer is what the owner wants rather than a condition of the turn: if Codex does not confirm it, the
   * output says so and the turn goes ahead with the thread's own reviewer.
   */
  approvalsReviewerPreferred?: boolean;
  /** The master: Codex accepts only a ChatGPT sign-in and OpenAI's own service, checked before anything is sent. */
  subscriptionOnly?: boolean;
  prompt: string;
  imagePaths?: readonly string[];
  /** How its process is started and used. */
  openPipe: OpenPipe;
  goalFollowMs?: number;
  /** The owner asked for the thread's blocked or paused goal to go on; together with `afterLimit`, for one the limit stopped too. */
  resumeGoal?: boolean;
  /** The turn goes on after a usage limit, so a goal that limit stopped goes on with it. */
  afterLimit?: boolean;
  /** The conversation is known and has to be saved before the message goes to it. */
  onSession(id: string): void | Promise<void>;
  /** What its maker needs to make `CodexStdioEvents` again when the turn is rebuilt from its journal, which keeps it from the start. */
  turn?(): unknown;
}
/**
 * Who a turn asks and tells. While it is rebuilt from its journal it tells the same again, in the same order; only
 * `continueGoal` and `onFinished` are for a turn that lives. `at` is the time of what it tells.
 */
export interface CodexStdioEvents {
  /** Asked when a turn ends with the thread's goal active: true keeps the run for the turn Codex starts next. */
  continueGoal?(): boolean;
  onStarted?(turnId: string, startedAt: string): void;
  onOutput(text: string): void;
  /** The agent's words by message, as they stream (`done` once the message is complete). */
  onReply?(id: string, text: string, done: boolean, at: number): void;
  /** A completed message asks the owner something while the turn goes on; `questions` is as Codex sent it. */
  onQuestions?(id: string, questions: unknown, at: number): void;
  onApproval(approval: RunApproval): void;
  onApprovalCancelled?(id: string): void;
  /** Codex's own reviewer refused an action; the turn goes on without it. */
  onDenied?(denial: RunDenial): void;
  /** Codex took the retry the owner approved of a refusal. */
  onRetried?(id: string): void;
  /** Codex started another turn for the goal: what was said of the turn before it is over. */
  onContinued?(): void;
  onFinished(result: CodexStdioResult): void;
  /** Instead of its end: there is no process, and nothing reached one. */
  onUnstarted?(): void;
}
export interface CodexStdioRun extends Pick<LiveTurn, 'prompted' | 'outlives' | 'pause' | 'resume'> {
  start(): Promise<void>;
  canSteer?(): boolean;
  steer?(input: SteeringInput): Promise<void>;
  cancel(): Promise<void>;
  close(): void;
  done: Promise<void>;
  respondToApproval(id: string, decision: RunApprovalResponse): Promise<void>;
  /** Whether the owner may still approve one retry of this refusal: the turn it was made in runs on this connection. */
  canApproveDenied?(id: string): boolean;
  approveDenied?(id: string): Promise<void>;
}

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const MAX_FRAME = 2_000_000;
// Completed image items carry the whole base64 image inline, so one protocol line can be tens of megabytes.
export const CODEX_MAX_LINE = 64_000_000;
/** Something Codex started may keep its output open after it ended: its last messages get a moment, not forever. */
const LAST_WORDS_MS = 100;
/** A turn may be over when Codex confirms it: what it said and its own end, which are on their way then, get this long. */
const ENDED_MS = 1000;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const record = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value);
const requestId = (value: unknown): value is RequestId => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
const timestamp = (seconds: unknown): string | undefined => typeof seconds === 'number' && Number.isFinite(seconds) && Math.abs(seconds) < 8_640_000_000_000 ? new Date(seconds * 1000).toISOString() : undefined;
/** How Codex names the setting when it refuses a reviewer it does not know. */
const REVIEWER_REFUSAL = /approvals_?reviewer|auto_review/i;
/** How it refuses a server of Tower's when the user's own configuration has a program under the same name. */
const SERVER_CLASH = /is not supported for stdio\s+in `mcp_servers\.([\w-]+)`/;
/** How long a finished turn waits for Codex to start the next turn of an active goal; it starts at once when it does. */
const GOAL_FOLLOW_MS = 5000;
/** Codex keeps an active goal going even when a turn only talks: this many such turns in a row end the run. */
const GOAL_IDLE_TURNS = 3;
const GOAL_MAX_TURNS = 100;
const RESUMABLE_GOAL = new Set(['blocked', 'paused']);
const LIMITED_GOAL = 'usageLimited';
const THREADS_KEPT = 256;
const approvalError = () => new TowerError('conflict', 'This approval is no longer pending. Refresh the conversation.');

/** A dedicated stdio process owns only this run. Never connect it to the desktop daemon. */
export async function openCodexStdioRun(options: CodexStdioOptions): Promise<CodexStdioRun> {
  requestedModel(options.model);
  requestedEffort(options.effort);
  if (!isAbsolute(options.cwd)) throw new Error('Codex requires an absolute working directory.');
  if (options.threadId !== undefined && !UUID.test(options.threadId)) throw new Error('The native session ID is invalid.');
  return new StdioRun(options, true);
}

/**
 * The turn whose journal begins with `note`; nothing if that is not Codex's. It lives again once it goes on (see
 * JournaledTurn). `events` makes who it tells, of the `turn` its options had.
 */
export function codexStdioRunOf(note: unknown, events: (turn: any) => CodexStdioEvents): StdioRun | undefined {
  const { kind, options } = note as Extract<CodexNote, { kind: 'codex started' }>;
  // The rest of the options made the lines that left, and none of them is made again.
  return kind === 'codex started' ? new StdioRun({ ...options, ...events(options.turn), turn: undefined, onSession: () => {}, executable: '', prompt: '', openPipe: () => { throw new Error('It has its process.'); } }, false) : undefined;
}

/** What of a turn's options decides what comes of its lines. No tool server's address or credential is noted. */
type Deciding = Pick<CodexStdioOptions, 'cwd' | 'threadId' | 'approvalsReviewer' | 'approvalsReviewerPreferred' | 'subscriptionOnly' | 'goalFollowMs' | 'resumeGoal' | 'afterLimit' | 'mcpServers'> & { turn?: unknown };
const deciding = ({ cwd, threadId, approvalsReviewer, approvalsReviewerPreferred, subscriptionOnly, goalFollowMs, resumeGoal, afterLimit, mcpServers, turn }: CodexStdioOptions): Deciding => ({
  cwd, threadId, approvalsReviewer, approvalsReviewerPreferred, subscriptionOnly, goalFollowMs, resumeGoal, afterLimit, turn: turn?.(),
  mcpServers: mcpServers && Object.fromEntries(Object.entries(mcpServers).map(([name, server]) => [name, 'url' in server ? { url: '', http_headers: {} } : { command: '', args: [] }])),
});

/** What happens to a turn that no line of its process says (see JournaledTurn). */
type CodexNote =
  /** By this kind a journal is known as Codex's; a release before it had any refuses to read it. */
  | { kind: 'codex started'; options: Deciding }
  /** What was asked outside is answered: the conversation is saved, or not (`error`); the goal may go on, or not. */
  | { kind: 'heard'; may?: boolean; error?: string }
  /** The owner inserts a message, answers a request, or approves one retry of a refused action. What they said is in the line that leaves, if anywhere. */
  | { kind: 'inserted' | 'answered' | 'retried'; id: string }
  /** Codex was asked this only now, about something it said before: from here it has `ms` for its answer. */
  | { kind: 'asked late'; name: string; ms: number }
  | { kind: 'stopped' | 'closed' };

type PendingApproval = { rpcId: RequestId; threadId: string; turnId: string; request: RunApproval; permissions?: RecordValue; refusal: RecordValue };
type RunningTurn = { id: string; startedAt?: number; observed: boolean };
type IncomingRequest = { rpcId: RequestId; method: string; params: RecordValue; resolved: boolean };
/** How Codex wants to hear a no to a request, if it has a way to say that. */
function refusalOf(method: string, params: RecordValue): RecordValue | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const offered = params.availableDecisions ?? ['decline'], decision = Array.isArray(offered) && ['decline', 'cancel'].find(decision => offered.includes(decision));
      return decision ? { decision } : undefined;
    }
    case 'item/fileChange/requestApproval': return { decision: 'decline' };
    case 'item/permissions/requestApproval': return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput': return { answers: {} };
    case 'mcpServer/elicitation/request': return { action: 'decline', content: null, _meta: null };
    default: return undefined;
  }
}
const scoped = (...parts: (string | number)[]) => JSON.stringify(parts);

/**
 * One Codex app server, started for one run. Without `lives` it only follows its journal: it is being rebuilt. What it
 * asks Codex goes on in the entry that brings the answer (see `proceed`).
 */
export class StdioRun extends JournaledTurn<CodexNote> implements CodexStdioRun {
  private readonly codex: AppServerClient;
  /** Its process was asked for; it has ended, though its output may still be open; and nothing more comes of it. */
  private begun = false;
  private gone = false;
  private over = false;
  private result?: CodexStdioResult;
  /** That Codex ended is why the run did. */
  private quit?: Fault;
  /** The turn was over when Codex confirmed it. That counts once Codex told its end, or had the time to. */
  private ended?: { turn: RecordValue; leave(): void };
  /** How the turn ended while Codex is asked when its usage limit resets; the run ends with it whatever comes. */
  private ending?: CodexStdioResult;
  /** The run said something or did some work, in any of its turns. */
  private progressed = false;
  /** What is asked outside, and who goes on with the answer. */
  private question?: { about: 'session' | 'goal'; waiter: Waiter };
  private cancelRequested = false;
  private steeringPending = false;
  /** The message is on its way to Codex, or there. */
  private submitted = false;
  /** Lines on their way to Codex, by the step that sends each: what follows once one has left, and once it surely did not reach Codex. */
  private readonly leaving = new Map<string, { left?(): void; lost(): void }>();
  /** What is being sent is not for the journal (see `secretly`). */
  private secret = false;
  private threadId?: string;
  private turnId?: string;
  private stderr = '';
  /** With the turn's own name, an ID that no other approval has. */
  private approvalsAsked = 0;
  private name = '';
  private approvals = new Map<string, PendingApproval>();
  /**
   * Refusals of the turns that run, by review ID, with the event Codex wants back for as long as the owner may have one
   * retried. A used one stays without it until its turn ends: Codex may report the same review again.
   */
  private refused = new Map<string, { threadId: string; turnId: string; event?: RecordValue }>();
  private early: ServerFrame[] = [];
  private earlyBytes = 0;
  private items = new Map<string, RecordValue>();
  private streamedText = new Map<string, string>();
  private completedItems = new Set<string>();
  private threads = new Map<string, RecordValue>();
  private liveTurns = new Map<string, RunningTurn>();
  private retiredTurns = new Set<string>();
  private turnVersions = new Map<string, number>();
  private incoming = new Map<string, IncomingRequest>();
  private seenRequests = new Set<string>();
  private rootStartedAt?: number;
  private closedThreads = new Set<string>();
  /** The root thread's goal as Codex last reported it; Codex reports it on resume and before each turn ends. */
  private goalStatus?: string;
  private goalTurns = 1;
  private idleTurns = 0;
  private turnWorked = false;
  private following?: { finishedAt?: string; leave(): void };
  /** What is to happen by itself, and when. */
  private readonly waits = new Map<string, { at: number; act: () => void }>();
  /** What Codex is asked in this entry, and how long it has for each. */
  private readonly asking: [name: string, ms: number][] = [];

  // What only a turn that lives has.
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private asked?: object;
  private reported = false;

  /** `lives`: false while it only follows its journal. */
  constructor(private readonly options: CodexStdioOptions, lives: boolean) {
    super();
    this.lives = lives;
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    this.codex = new AppServerClient(text => this.send(text), { later: (name, ms, act) => { this.asking.push([name, ms]); return this.later(name, ms, act); },
      explain: fault => { if (fault.kind === 'exited') this.quit = fault; return this.explain(fault); } });
    this.codex.onMethod = frame => this.dispatch(frame);
    this.codex.onLost = error => {
      if (!this.ended) { this.finish(this.ending ?? { status: 'error', error: error.message }); return; }
      // No more is said of a turn that is over, and its goal gets no next one here.
      this.goalStatus = this.quit = undefined;
      this.finishTurn(this.ended.turn);
    };
  }

  // The turn as the rest of the runner uses it.
  start(): Promise<void> {
    if (this.result) return Promise.resolve();
    return this.starting ||= this.launch();
  }
  private launch(): Promise<void> {
    const { executable, subscriptionOnly, env = process.env, cwd, openPipe } = this.options;
    void this.begin(openPipe, { command: executable, args: ['app-server', '--stdio', ...(subscriptionOnly ? CODEX_SUBSCRIPTION_CONFIG : [])], env, cwd });
    return this.tell({ kind: 'codex started', options: deciding(this.options) });
  }
  /** From here one that followed its journal lives. */
  goOn(open: OpenPipe): void { this.revive(open); }

  /** Codex still works on the turn, so the owner may have a say in it. */
  private get working(): boolean { return !!this.turnId && !this.result && !this.gone && !this.cancelRequested && !this.ended && !this.ending && !this.following; }
  canSteer(): boolean { return this.working && !this.steeringPending; }
  steer(input: SteeringInput): Promise<void> { return this.tell({ kind: 'inserted', id: input.id }, input); }

  async respondToApproval(id: string, response: RunApprovalResponse): Promise<void> {
    const approval = this.approvals.get(id);
    if (!approval) throw approvalError();
    // Checked before it is noted: the note does not say what the answer was, so a rebuilt turn takes every one for valid.
    await this.tell({ kind: 'answered', id }, validateApprovalResponse(approval.request, response));
  }

  canApproveDenied(id: string): boolean {
    const denial = this.refused.get(id);
    return !!denial?.event && this.working && this.liveTurns.get(denial.threadId)?.id === denial.turnId;
  }
  approveDenied(id: string): Promise<void> { return this.tell({ kind: 'retried', id }); }

  cancel(): Promise<void> { return this.stopping ||= this.stopped(); }
  private async stopped(): Promise<void> {
    if (!this.result) await this.tell({ kind: 'stopped' });
    await this.done;
    if (this.result?.status === 'error') throw new Error(this.result.error);
  }
  close(): void { if (!this.result) void this.tell({ kind: 'closed' }); }

  /** One that ended before its message was sent, as by a stop, is not started again: its end is still to be told. */
  get prompted(): boolean { return this.submitted || this.result !== undefined; }
  unstarted(): void {
    this.replaced();
    // Nothing left, so it starts again, also when it had given up on an answer by then; not one that was to stop.
    if (this.result && this.stopping) this.options.onFinished(this.result); else this.options.onUnstarted?.();
  }
  override replaced(): void { super.replaced(); this.resolveDone(); }

  // What happens to it.
  protected happens(note: CodexNote | OwnNote, given?: unknown): Promise<unknown> | void {
    switch (note.kind) {
      case 'codex started':
        this.begun = true; this.name = this.id;
        return new Promise<void>((resolve, reject) => proceed(this.submit(), resolve, error => { this.finish({ status: 'error', error: message(error) }); reject(error); }));
      case 'heard': {
        const { waiter } = this.question!;
        this.question = undefined;
        try { if (note.error === undefined) waiter.resolve(note.may); else waiter.reject(new Error(note.error)); }
        catch (error) { this.finish({ status: 'error', error: message(error) }); }
        break;
      }
      case 'inserted': return this.delivery(note.id, new Promise<void>((resolve, reject) => this.insert({ prompt: '', ...given as Partial<SteeringInput>, id: note.id }, { resolve, reject })));
      // Taken once its line has left (see `hear`).
      case 'answered': return new Promise<void>((resolve, reject) => {
        this.answer(note.id, given as RunApprovalResponse | undefined);
        this.leaving.set(this.id, { left: resolve, lost: () => reject(new TowerError('conflict', 'Codex ended before it took this answer.')) });
      });
      case 'retried': return new Promise<void>((resolve, reject) => this.retry(note.id, { resolve, reject }));
      case 'asked late': this.waits.get(note.name)!.at = this.at + note.ms; break;
      case 'stopped': this.stop(); break;
      case 'closed': this.finish({ status: 'error', error: 'Agent Session Tower closed the owned Codex process. This request was not restarted automatically.' }); break;
      case 'due': {
        const wait = this.waits.get(note.name);
        this.waits.delete(note.name);
        wait?.act();
        break;
      }
      // What is said of a lost turn host is all there is to say.
      case 'broke': this.codex.fail({ kind: note.text === INTERRUPTED ? 'invalid' : 'lost', message: note.text }); break;
      default: throw new Error(`This build does not know what "${(note as { kind: string }).kind}" does to a turn.`);
    }
  }
  /** A line may be read long after Codex wrote it, as when nobody had the turn: what it is asked then has its time from now, not from that line, and the journal says so. */
  protected override handled(): void {
    const asked = this.asking.splice(0), now = Date.now();
    if (this.lives && now > this.at) for (const [name, ms] of asked) if (this.waits.has(name)) this.note({ kind: 'asked late', name, ms }, now);
  }
  protected dues(): [string, number][] { return [...this.waits].map(([name, { at }]) => [name, at]); }
  /** Does `act` after `ms`, unless what this answers is called first. A new one of the same name takes its place. */
  private later(name: string, ms: number, act: () => void): () => void {
    const wait = { at: this.at + ms, act };
    this.waits.set(name, wait);
    return () => { if (this.waits.get(name) === wait) this.waits.delete(name); };
  }
  protected hear(entry: Heard): void {
    if ('out' in entry) {
      if (entry.cut || entry.out.length > CODEX_MAX_LINE) this.codex.fail({ kind: 'invalid', message: 'Codex emitted an oversized protocol message.' });
      else if (entry.out.trim()) this.codex.receive(entry.out);
    } else if ('failed' in entry) {
      // They leave one after another, so none behind it arrives either.
      this.losing();
      // The end of one that is gone says more.
      if (!this.gone) this.codex.fail({ kind: 'lost', message: 'write EPIPE' });
    } else if ('sent' in entry) {
      this.leaving.get(entry.sent)?.left?.();
      this.leaving.delete(entry.sent);
    } else if ('left' in entry) {
      this.gone = true;
      if (!this.result) this.later('left', LAST_WORDS_MS, () => this.exited(entry.left));
    } else if ('exit' in entry) {
      this.over = true;
      this.stderr = entry.exit.stderr;
      this.exited(entry.exit);
      // Its last words may have come after it was given up.
      if (this.quit && !this.ending) this.result = { status: 'error', error: this.explain(this.quit) };
      // `failed` told of what did not arrive before this. Of the rest, as when its host was lost, only an answer still waits.
      this.losing();
    }
  }
  private losing(): void {
    for (const { lost } of this.leaving.values()) lost();
    this.leaving.clear();
  }
  private exited({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }): void {
    this.codex.fail({ kind: 'exited', message: `Codex exited ${signal ? `with signal ${signal}` : `with code ${code ?? 'unknown'}`}.` });
  }
  protected attend(): void {
    const { question } = this;
    if (question && question !== this.asked) { this.asked = question; this.askOutside(question.about); }
    // Only once the process has closed, if there was one.
    if (!this.result || this.reported || (this.begun && !this.over)) return;
    this.reported = true;
    try { this.options.onFinished(this.result); }
    finally { this.resolveDone(); }
  }
  /** Asked and answered outside of any entry, as a turn that is rebuilt has only the answer. */
  private askOutside(about: 'session' | 'goal'): void {
    if (about === 'goal') { void this.tell({ kind: 'heard', may: this.options.continueGoal!() }); return; }
    void (async () => this.options.onSession(this.threadId!))().then(() => this.tell({ kind: 'heard' }), error => this.tell({ kind: 'heard', error: message(error) }));
  }

  // What goes to Codex.
  private send(text: string): void {
    // One that is gone reads nothing any more, and its end is what whoever waits hears.
    if (this.gone || this.over) return;
    if (!this.secret) { this.put({ in: text }); return; }
    const { id, method } = JSON.parse(text);
    this.put({ in: text, kept: JSON.stringify({ id, method }) });
  }
  /** What `send` sends holds credentials or what the owner may want to keep to themselves: the journal has only that it left. */
  private secretly(send: () => void): void {
    this.secret = true;
    try { send(); } finally { this.secret = false; }
  }
  private *request(method: string, params: object, fatal = true): Procedure<any> {
    return yield waiter => this.codex.ask(method, params, waiter, { fatal });
  }

  private *submit(): Procedure<void> {
    const { options } = this;
    // Omitting permission and model overrides preserves user/project configuration.
    yield waiter => this.codex.greet({ name: APP_NAME, title: APP_TITLE, version: APP_VERSION }, waiter);
    if (options.subscriptionOnly) checkCodexAccount(yield* this.request('account/read', { refreshToken: false }));
    const opened = yield* this.openThread();
    // The thread says which provider it runs on, profiles applied; the master's goes nowhere but OpenAI's own.
    if (options.subscriptionOnly) checkCodexProvider(opened?.modelProvider);
    // For unattended work, auto approval review is an execution requirement, not a preference. Older
    // providers that ignore it must not receive the task under another mode.
    if (options.approvalsReviewer === 'auto_review' && opened?.approvalsReviewer !== 'auto_review') {
      if (!options.approvalsReviewerPreferred) throw new Error('Codex did not confirm Auto approval review. No message was submitted. Update Codex and retry.');
      options.onOutput('[Tower] Codex did not confirm Auto approval review. Approval requests will wait for you in Tower.\n');
    }
    const id = opened?.thread?.id;
    if (typeof id !== 'string' || !UUID.test(id) || (options.threadId && id !== options.threadId)) {
      throw new Error('Codex returned a different or invalid conversation ID. No message was submitted.');
    }
    if (opened.thread.status?.type === 'active') throw new Error('This Codex conversation already has an active turn. No message was submitted.');
    this.threadId = id;
    yield waiter => { this.question = { about: 'session', waiter }; };
    if (this.result) return;
    const resumption = options.resumeGoal ? yield* this.goalToResume(id) : options.afterLimit ? yield* this.limitedGoal(id) : undefined;
    if (this.result) return;
    if (resumption === 'none') { this.finish({ status: 'completed' }); return; }
    if (!this.gone) this.submitted = true;
    this.leaving.set(this.id, { lost: () => { this.submitted = false; } });
    const started = yield* this.request('turn/start', {
      threadId: id,
      input: [{ type: 'text', text: options.prompt, text_elements: [] },
        ...(options.instructions ? [{ type: 'text', text: towerInstructionsBlock(options.instructions), text_elements: [] }] : []),
        ...(options.imagePaths || []).map(path => ({ type: 'localImage', path }))],
      ...(options.effort ? { effort: options.effort } : {}),
    });
    if (typeof started?.turn?.id !== 'string' || !started.turn.id) throw new Error('Codex did not confirm the submitted turn ID. The request was not resent.');
    const turnId: string = started.turn.id;
    // Inside the submitted turn, so an idle thread starts no continuation of its own first. Until `turnId` is set,
    // whatever Codex sends waits in `early`, in order; a status it reported before this took effect no longer holds.
    if (resumption === 'activate' && (yield* this.activateGoal(id))) this.early = this.early.filter(frame => !(frame.method === 'thread/goal/updated' && [...RESUMABLE_GOAL, LIMITED_GOAL].includes(String((frame.params as RecordValue | undefined)?.goal?.status))));
    if (this.result) return;
    this.turnId = turnId;
    this.rootStartedAt = typeof started.turn.startedAt === 'number' ? started.turn.startedAt : undefined;
    this.liveTurns.set(id, { id: turnId, startedAt: this.rootStartedAt, observed: true });
    options.onStarted?.(turnId, timestamp(started.turn.startedAt) ?? this.time());
    if (['completed', 'failed', 'interrupted'].includes(started.turn.status)) this.ended = { turn: started.turn, leave: this.later('ended', ENDED_MS, () => this.finishTurn(started.turn)) };
    this.catchUp();
    if (!this.result && this.cancelRequested) this.interrupt();
  }
  private *openThread(): Procedure<any> {
    const { options } = this;
    let servers: Record<string, object> | undefined = options.mcpServers, approvalsReviewer = options.approvalsReviewer;
    for (;;) {
      try {
        return yield waiter => this.secretly(() => this.codex.ask(options.threadId ? 'thread/resume' : 'thread/start', {
          ...(servers ? { config: { mcp_servers: servers } } : {}),
          ...(options.threadId ? { threadId: options.threadId, excludeTurns: true } : { cwd: options.cwd }),
          ...(approvalsReviewer ? { approvalsReviewer } : {}),
          ...(options.model ? { model: options.model } : {}),
        }, waiter));
      } catch (error) {
        if (!(error instanceof RequestRefused)) throw error;
        // Codex merges the two entries and then refuses the whole thread. The user's program knows nothing of this turn
        // (its caller, its Slack thread), so it is off for this thread, and Tower's own server goes by another name.
        const name = SERVER_CLASH.exec(message(error))?.[1], own = name && servers?.[name];
        if (own && 'url' in own) {
          servers = { ...servers, [name]: { enabled: false }, [`${name}_turn`]: own };
          options.onOutput(`[Tower] Your Codex configuration has its own ${name} server. This turn uses Tower's as ${name}_turn.\n`);
        // A Codex that refuses the reviewer itself opened nothing, so the owner's turn opens the thread again without it.
        } else if (approvalsReviewer && options.approvalsReviewerPreferred && REVIEWER_REFUSAL.test(message(error))) approvalsReviewer = undefined;
        else throw error;
      }
    }
  }
  /** What Codex said before it confirmed the turn, in order. A question to outside holds up the rest until it is answered. */
  private catchUp(): void {
    this.earlyBytes = 0;
    while (this.early.length && !this.result && !this.question) this.dispatch(this.early.shift()!);
  }

  private insert(input: SteeringInput, { resolve, reject }: Waiter<void>): void {
    if (!this.canSteer()) throw new SteeringError('There is no active owned Codex turn available for steering.', 'rejected');
    const turnId = this.turnId!, failed = (why: unknown, disposition: 'rejected' | 'uncertain') => { this.steeringPending = false; reject(new SteeringError(message(why), disposition)); };
    this.steeringPending = true;
    this.leaving.set(this.id, { lost: () => failed('Codex ended before the message reached it.', 'rejected') });
    this.codex.ask('turn/steer', {
      threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: input.id,
      input: [{ type: 'text', text: input.prompt, text_elements: [] }, ...(input.imagePaths || []).map(path => ({ type: 'localImage', path }))],
    }, {
      resolve: result => {
        this.steeringPending = false;
        if (result?.turnId === turnId) resolve(); else reject(new SteeringError('Codex did not confirm the expected turn. The message was not resent.', 'uncertain'));
      },
      reject: error => failed(error, error instanceof RequestRefused ? 'rejected' : 'uncertain'),
    }, { fatal: false });
  }

  private explain({ kind, message }: Fault): string { return kind === 'invalid' ? message : this.connectionError(kind === 'exited' && this.stderr.trim() || message); }
  private connectionError(detail: string): string {
    return `${detail}${this.submitted ? ' Codex may have received the request. It was not resent automatically; check the native conversation before retrying.' : ''}`;
  }

  private dispatch(value: ServerFrame): void {
    if (!record(value.params)) throw new Error('Codex sent a method without parameters.');
    const params = value.params;
    // Codex up to 0.170 asks for it when the user's configuration takes the time from the client.
    if (requestId(value.id) && value.method === 'currentTime/read') {
      this.codex.respond(value.id, { result: { currentTimeAt: Math.floor(this.at / 1000) } }); return;
    }
    // Include child events: their approval or patch may precede the root acknowledgement.
    if (this.submitted && !this.turnId) {
      this.earlyBytes += JSON.stringify(value).length;
      if (this.earlyBytes > MAX_FRAME || this.early.length >= 1000) throw new Error('Codex sent too many events before confirming the turn.');
      this.early.push(value); return;
    }
    if (requestId(value.id)) { this.receiveApproval(value.id, value.method, params); return; }
    if (value.method === 'thread/started' && record(params.thread)) {
      this.rememberThread(params.thread); return;
    }
    if (typeof params.threadId !== 'string') return;
    const threadId = params.threadId;
    if (value.method === 'serverRequest/resolved') {
      const key = scoped(threadId, typeof params.requestId, params.requestId);
      const incoming = this.incoming.get(key);
      // The native notification has no turnId; an optional one must still match.
      if (incoming && (!params.turnId || params.turnId === incoming.params.turnId)) incoming.resolved = true;
      for (const [id, approval] of this.approvals) {
        if (approval.threadId === threadId && approval.rpcId === params.requestId && (!params.turnId || params.turnId === approval.turnId)) this.clearApproval(id);
      }
      return;
    }
    if (value.method === 'thread/closed') {
      if (threadId === this.threadId) this.finish({ status: 'error', error: 'The owned Codex conversation closed before confirming completion. This request was not resent.' });
      else {
        this.closedThreads.add(threadId);
        this.turnVersions.set(threadId, (this.turnVersions.get(threadId) || 0) + 1);
        for (const request of this.incoming.values()) if (request.params.threadId === threadId) {
          request.resolved = true;
          if (typeof request.params.turnId === 'string') this.retireTurn(threadId, request.params.turnId);
        }
        this.retireTurn(threadId, this.liveTurns.get(threadId)?.id);
      }
      return;
    }
    if ((value.method === 'thread/goal/updated' || value.method === 'thread/goal/cleared') && threadId === (this.threadId ?? this.options.threadId)) {
      this.goalStatus = value.method === 'thread/goal/updated' && typeof params.goal?.status === 'string' ? params.goal.status : undefined;
      if (this.following && this.goalStatus !== 'active') this.stopFollowing();
      return;
    }
    const turnId = params.turnId || params.turn?.id;
    if (typeof turnId !== 'string' || !turnId) return;
    if (this.following && threadId === this.threadId && value.method === 'turn/started' && record(params.turn) && params.turn.status === 'inProgress' && turnId !== this.turnId) {
      this.adoptContinuation(turnId, params.turn);
      return;
    }
    if (threadId === this.threadId && turnId !== this.turnId) return;
    if (value.method === 'turn/started' && record(params.turn) && threadId !== this.threadId) {
      if (params.turn.status !== 'inProgress' || this.retiredTurns.has(scoped(threadId, turnId))) return;
      if (typeof params.turn.startedAt === 'number' && this.rootStartedAt !== undefined && params.turn.startedAt < this.rootStartedAt) {
        this.retireTurn(threadId, turnId); return;
      }
      this.closedThreads.delete(threadId);
      this.setLiveTurn(threadId, { id: turnId, startedAt: typeof params.turn.startedAt === 'number' ? params.turn.startedAt : undefined, observed: true });
      return;
    }
    if (value.method === 'turn/completed' && record(params.turn)) {
      if (threadId === this.threadId) this.finishTurn(params.turn);
      else this.retireTurn(threadId, turnId);
      return;
    }
    if (this.retiredTurns.has(scoped(threadId, turnId))) return;
    if (value.method === 'item/autoApprovalReview/completed') { this.reviewed(threadId, turnId, params); return; }
    const itemId = params.item?.id || params.itemId;
    const key = scoped(threadId, turnId, itemId);
    if (value.method === 'item/started' && record(params.item) && typeof params.item.id === 'string') {
      // Cache exact identities even when a descendant's metadata has not arrived yet.
      if (this.items.size >= 256 && !this.items.has(key)) throw new Error('Codex sent too many unfinished items.');
      this.items.set(key, params.item);
      if (threadId === this.threadId && !CODEX_NOT_WORK.has(String(params.item.type))) this.turnWorked = this.progressed = true;
    } else if (threadId === this.threadId && value.method === 'item/agentMessage/delta' && typeof params.itemId === 'string' && typeof params.delta === 'string') {
      const streamed = (this.streamedText.get(key) || '') + params.delta;
      if (streamed.length > MAX_FRAME || this.streamedText.size >= 256 && !this.streamedText.has(key)) throw new Error('Codex sent too much unfinished message output.');
      this.streamedText.set(key, streamed);
      this.progressed ||= Boolean(streamed.trim());
      this.options.onOutput(params.delta);
      this.options.onReply?.(`${params.itemId}:0`, params.delta, false, this.at);
    } else if (value.method === 'item/completed' && record(params.item)) {
      if (threadId === this.threadId) this.completeItem(params.item);
      else this.items.delete(key);
    }
  }

  private rememberThread(thread: RecordValue): void {
    if (typeof thread.id !== 'string' || !UUID.test(thread.id)) return;
    if (this.threads.size >= THREADS_KEPT && !this.threads.has(thread.id)) throw new Error('Codex sent too many thread identities.');
    const prior = this.threads.get(thread.id);
    if (prior && prior.parentThreadId !== thread.parentThreadId) throw new Error('Codex changed a thread parent identity.');
    this.threads.set(thread.id, thread);
  }

  private setLiveTurn(threadId: string, turn: RunningTurn): void {
    if (this.liveTurns.size >= 256 && !this.liveTurns.has(threadId)) throw new Error('Codex sent too many active child turns.');
    const prior = this.liveTurns.get(threadId);
    if (prior && prior.id !== turn.id) this.retireTurn(threadId, prior.id);
    this.liveTurns.set(threadId, turn);
    this.turnVersions.set(threadId, (this.turnVersions.get(threadId) || 0) + 1);
  }

  private retireTurn(threadId: string, turnId?: string): void {
    if (!turnId) return;
    this.retiredTurns.add(scoped(threadId, turnId));
    this.turnVersions.set(threadId, (this.turnVersions.get(threadId) || 0) + 1);
    if (this.liveTurns.get(threadId)?.id === turnId) this.liveTurns.delete(threadId);
    for (const [id, approval] of this.approvals) if (approval.threadId === threadId && approval.turnId === turnId) this.clearApproval(id);
    for (const [id, denial] of this.refused) if (denial.threadId === threadId && denial.turnId === turnId) this.refused.delete(id);
    for (const key of this.items.keys()) {
      const [thread, turn] = JSON.parse(key);
      if (thread === threadId && turn === turnId) this.items.delete(key);
    }
  }

  private *readThread(threadId: string, includeTurns: boolean): Procedure<RecordValue> {
    const version = this.turnVersions.get(threadId) || 0;
    const wasClosed = this.closedThreads.has(threadId);
    const result = yield* this.request('thread/read', { threadId, includeTurns: false }, false);
    if (!record(result?.thread) || result.thread.id !== threadId) throw new Error('Codex returned a different child identity.');
    this.rememberThread(result.thread);
    if (includeTurns && version === (this.turnVersions.get(threadId) || 0)) {
      // Read only the latest summary; reused agents can have very large histories.
      const page = yield* this.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' }, false);
      const turn = Array.isArray(page?.data) && page.data.length === 1 ? page.data[0] : undefined;
      const reopened = !wasClosed || result.thread.status?.type === 'active' && record(turn) && typeof turn.startedAt === 'number' && this.rootStartedAt !== undefined && turn.startedAt >= this.rootStartedAt;
      if (reopened && version === (this.turnVersions.get(threadId) || 0) && record(turn) && turn.status === 'inProgress' && typeof turn.id === 'string' && !this.retiredTurns.has(scoped(threadId, turn.id))) {
        this.closedThreads.delete(threadId);
        this.setLiveTurn(threadId, { id: turn.id, startedAt: typeof turn.startedAt === 'number' ? turn.startedAt : undefined, observed: false });
      }
    }
    return result.thread;
  }

  private *ownedTurn(threadId: string, requestedTurn: unknown): Procedure<string | undefined> {
    if (!this.turnId || this.cancelRequested || !UUID.test(threadId)) return undefined;
    if (threadId === this.threadId) return requestedTurn === null || requestedTurn === this.turnId ? this.turnId : undefined;
    let current = threadId;
    const visited = new Set<string>();
    for (let depth = 0; current !== this.threadId; depth++) {
      if (depth >= 32 || visited.has(current) || !UUID.test(current)) return undefined;
      visited.add(current);
      let thread = this.threads.get(current);
      const needsTurn = current === threadId && (!this.liveTurns.has(threadId) || this.closedThreads.has(threadId));
      if (!thread || needsTurn) thread = yield* this.readThread(current, needsTurn);
      if (typeof thread.parentThreadId !== 'string') return undefined;
      current = thread.parentThreadId;
    }
    const turn = this.liveTurns.get(threadId);
    if (this.closedThreads.has(threadId)) return undefined;
    if (!turn || this.retiredTurns.has(scoped(threadId, turn.id)) || requestedTurn !== null && requestedTurn !== turn.id) return undefined;
    if (turn.startedAt !== undefined && this.rootStartedAt !== undefined) {
      if (turn.startedAt < this.rootStartedAt) return undefined;
    } else if (!turn.observed) return undefined;
    return turn.id;
  }

  private receiveApproval(rpcId: RequestId, method: string, params: RecordValue): void {
    const key = scoped(String(params.threadId), typeof rpcId, rpcId);
    if (this.seenRequests.has(key) || this.incoming.size >= 32 || this.seenRequests.size >= 4096) {
      this.rejectRequest(rpcId, method, 'Duplicate or excessive interaction request.'); return;
    }
    const incoming = { rpcId, method, params, resolved: false };
    this.incoming.set(key, incoming); this.seenRequests.add(key);
    proceed(this.prepareApproval(incoming), () => this.incoming.delete(key), error => {
      if (!this.result && !incoming.resolved) this.rejectRequest(rpcId, method, message(error));
      this.incoming.delete(key);
    });
  }

  private *prepareApproval(incoming: IncomingRequest): Procedure<void> {
    const { rpcId, method, params } = incoming;
    const requestedTurn = method === 'mcpServer/elicitation/request' && params.turnId === null ? null : params.turnId;
    if (requestedTurn !== null ? typeof requestedTurn !== 'string' || !requestedTurn : method !== 'mcpServer/elicitation/request') {
      this.rejectRequest(rpcId, method, 'The request has no valid turn identity.'); return;
    }
    const turnId = typeof params.threadId === 'string' ? yield* this.ownedTurn(params.threadId, requestedTurn) : undefined;
    if (incoming.resolved) return;
    if (!turnId || this.cancelRequested || this.liveTurns.get(params.threadId)?.id !== turnId) {
      this.rejectRequest(rpcId, method, 'The request does not belong to a live turn owned by this run.'); return;
    }
    if (method === 'item/fileChange/requestApproval' && params.threadId !== this.threadId && !this.items.has(scoped(params.threadId, turnId, params.itemId))) {
      // A resumed child may already be waiting on an item whose start was not replayed.
      let cursor: string | undefined;
      for (let page = 0; page < 4; page++) {
        const result: any = yield* this.request('thread/items/list', { threadId: params.threadId, turnId, limit: 32, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }, false);
        if (incoming.resolved || this.cancelRequested || this.liveTurns.get(params.threadId)?.id !== turnId) return;
        const entry = Array.isArray(result?.data) ? result.data.find((entry: RecordValue) => entry.turnId === turnId && entry.item?.id === params.itemId) : undefined;
        if (record(entry?.item)) { this.items.set(scoped(params.threadId, turnId, params.itemId), entry.item); break; }
        if (typeof result?.nextCursor !== 'string' || !result.nextCursor) break;
        cursor = result.nextCursor;
      }
    }
    this.approval(rpcId, method, params, turnId);
  }

  private refuse(incoming: IncomingRequest): void {
    const { rpcId, method, params } = incoming, result = refusalOf(method, params);
    incoming.resolved = true;
    if (result) this.codex.respond(rpcId, { result }); else this.rejectRequest(rpcId, method, 'The turn was stopped.');
  }
  private rejectRequest(id: RequestId, method: string, detail: string): void {
    this.codex.respond(id, { error: { code: -32602, message: `Agent Session Tower cannot handle ${method}. ${detail}` } });
  }

  private completeItem(item: RecordValue): void {
    const key = scoped(this.threadId!, this.turnId!, item.id);
    if (typeof item.id !== 'string' || this.completedItems.has(key)) return;
    this.completedItems.add(key); this.items.delete(key);
    this.progressed ||= codexProgressed(item);
    if (item.type === 'agentMessage' && typeof item.text === 'string') {
      const streamed = this.streamedText.get(key) || '';
      this.options.onOutput((item.text.startsWith(streamed) ? item.text.slice(streamed.length) : `\n${item.text}`) + '\n\n');
      // Words it did not stream are added; a message whose text differs from what streamed keeps what was sent.
      this.options.onReply?.(`${item.id}:0`, item.text.startsWith(streamed) ? item.text.slice(streamed.length) : '', true, this.at);
      this.streamedText.delete(key);
      if (item.questions) this.options.onQuestions?.(item.id, item.questions, this.at);
    } else if (item.type === 'commandExecution') this.options.onOutput(`$ ${String(item.command || '')}\n${String(item.aggregatedOutput || '').slice(-4000)}\n`);
    else if (item.type === 'fileChange') this.options.onOutput(`Updated ${Array.isArray(item.changes) ? item.changes.map((change: RecordValue) => String(change.path || '')).join(', ') : 'workspace files'}\n`);
  }

  private finishTurn(turn: RecordValue): void {
    this.ended?.leave();
    this.ended = undefined;
    if (Array.isArray(turn.items)) for (const item of turn.items) if (record(item)) this.completeItem(item);
    const finishedAt = timestamp(turn.completedAt);
    if (turn.status === 'completed') this.followGoal(finishedAt);
    else if (turn.status === 'interrupted') this.finish({ status: 'cancelled', finishedAt });
    else if (turn.status === 'failed') this.failTurn(turn, { status: 'error', error: String(turn.error?.message || 'The Codex task failed.'), finishedAt });
    else this.finish({ status: 'error', error: 'Codex did not confirm a terminal turn status.' });
  }

  /** A turn the usage limit ended first asks this server, which goes with the run, when the limit resets. */
  private failTurn(turn: RecordValue, result: CodexStdioResult): void {
    if (this.ending) return;
    if (!codexUsageLimit(turn) || this.cancelRequested) { this.finish(result); return; }
    this.ending = result;
    const { progressed } = this, end = (answer?: unknown) => this.finish({ ...result, limit: codexLimit(answer, progressed) });
    this.codex.ask('account/rateLimits/read', {}, { resolve: end, reject: () => end() }, { fatal: false, withinMs: CODEX_LIMITS_TIMEOUT_MS });
  }

  /** With an active goal Codex starts the next turn by itself; the run stays, with its tools, for as long as that goes on. */
  private followGoal(finishedAt?: string): void {
    const end = () => this.finish({ status: 'completed', finishedAt });
    if (this.goalStatus !== 'active' || this.cancelRequested) { end(); return; }
    this.askGoal(may => {
      if (!may) { end(); return; }
      this.idleTurns = this.turnWorked ? 0 : this.idleTurns + 1;
      if (this.idleTurns >= GOAL_IDLE_TURNS || this.goalTurns >= GOAL_MAX_TURNS) {
        this.options.onOutput(`\n[Tower] The goal is still active, but Tower ended this run after ${this.idleTurns >= GOAL_IDLE_TURNS ? `${GOAL_IDLE_TURNS} turns in a row without any work` : `${GOAL_MAX_TURNS} turns`}.\n`);
        end(); return;
      }
      this.following = { finishedAt, leave: this.later('goal', this.options.goalFollowMs ?? GOAL_FOLLOW_MS, () => this.stopFollowing()) };
      this.catchUp();
    });
  }
  /** Whether the run may stay for the goal's next turn, which is not the turn's to say. The answer is the very next entry. */
  private askGoal(then: (may?: boolean) => void): void {
    if (this.options.continueGoal) this.question = { about: 'goal', waiter: { resolve: then, reject: () => then(false) } }; else then(false);
  }

  private stopFollowing(status: 'completed' | 'cancelled' = 'completed'): void {
    if (this.following) this.finish({ status, finishedAt: this.following.finishedAt });
  }

  private adoptContinuation(turnId: string, turn: RecordValue): void {
    this.askGoal(may => {
      if (!may) { this.stopFollowing(); return; }
      this.following!.leave();
      this.following = undefined;
      this.retireTurn(this.threadId!, this.turnId);
      this.turnId = turnId;
      // The identities are a per-turn cache (read again when needed), and a long goal meets many children.
      for (const id of this.threads.keys()) if (!this.liveTurns.has(id)) this.threads.delete(id);
      this.goalTurns++;
      this.turnWorked = false; this.progressed = true;
      this.liveTurns.set(this.threadId!, { id: turnId, startedAt: typeof turn.startedAt === 'number' ? turn.startedAt : undefined, observed: true });
      this.options.onContinued?.();
      this.catchUp();
    });
  }

  /** The owner's explicit `/goal resume`: what stopped the goal is theirs to lift. Nothing to lift means no turn at all. */
  private *goalToResume(threadId: string): Procedure<'activate' | 'keep' | 'none'> {
    let status: unknown;
    try { const found = yield* this.request('thread/goal/get', { threadId }, false); status = record(found?.goal) ? found.goal.status : undefined; }
    catch (error) { this.options.onOutput(`[Tower] The goal could not be read: ${message(error)}\n`); return 'none'; }
    if (status === 'active') return 'keep';
    if (typeof status === 'string' && (RESUMABLE_GOAL.has(status) || (this.options.afterLimit && status === LIMITED_GOAL))) return 'activate';
    this.options.onOutput(`[Tower] No goal to resume${typeof status === 'string' ? ` (it is ${status})` : ''}. Nothing was sent.\n`);
    return 'none';
  }

  private *limitedGoal(threadId: string): Procedure<'activate' | undefined> {
    // Without goals (an older Codex) or a readable one, the turn alone goes on.
    try { const found = yield* this.request('thread/goal/get', { threadId }, false); return record(found?.goal) && found.goal.status === LIMITED_GOAL ? 'activate' : undefined; }
    catch { return undefined; } // best-effort: the turn goes on without its goal
  }

  private *activateGoal(threadId: string): Procedure<boolean> {
    try { yield* this.request('thread/goal/set', { threadId, status: 'active' }, false); this.goalStatus = 'active'; return true; }
    catch (error) { this.options.onOutput(`[Tower] The goal could not be resumed: ${message(error)}\n`); return false; }
  }

  private approval(rpcId: RequestId, method: string, params: RecordValue, turnId: string): void {
    if (this.approvals.size >= 32 || [...this.approvals.values()].some(item => item.threadId === params.threadId && item.rpcId === rpcId)) throw new Error('Codex sent an invalid or duplicate approval request.');
    let toolName: string;
    let input: RecordValue;
    let permissions: RecordValue | undefined;
    let interaction: RunApproval['interaction'];
    const refusal = refusalOf(method, params);
    if (method === 'item/commandExecution/requestApproval') {
      if (!refusal || !(params.availableDecisions ?? ['accept']).includes('accept')) {
        this.unsupported(rpcId, method, 'This request does not offer both a one-time approval and a supported denial. Use the native app to review it.'); return;
      }
      toolName = params.kind === 'writeStdin' ? 'Codex terminal input' : 'Codex command';
      // Subcommand and stdin callbacks may share a parent item. Its command is
      // only an exact fallback for an ordinary command approval.
      const item = (!params.kind || params.kind === 'command') && !params.approvalId ? this.items.get(scoped(params.threadId, turnId, params.itemId)) : undefined;
      const command = params.command ?? (item?.type === 'commandExecution' ? item.command : undefined);
      const network = params.networkApprovalContext;
      const managedNetwork = (!params.kind || params.kind === 'command') && record(network) && typeof network.host === 'string' && !!network.host.trim() && ['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(network.protocol);
      if ((typeof command !== 'string' || !command.trim()) && !managedNetwork) {
        this.unsupported(rpcId, method, 'Codex did not provide the exact command or terminal input for review. Continue in the native app.'); return;
      }
      if (managedNetwork && (typeof command !== 'string' || !command.trim())) toolName = 'Codex network access';
      const details: RecordValue = { ...params, command, cwd: params.cwd ?? item?.cwd };
      input = Object.fromEntries(['command', 'cwd', 'environmentId', 'networkApprovalContext', 'additionalPermissions', 'commandActions', 'kind'].filter(key => details[key] !== undefined && details[key] !== null).map(key => [key, details[key]]));
    } else if (method === 'item/fileChange/requestApproval') {
      toolName = 'Codex file changes';
      const item = this.items.get(scoped(params.threadId, turnId, params.itemId));
      if (!Array.isArray(item?.changes) || !item.changes.length) {
        this.unsupported(rpcId, method, 'Codex did not provide the file changes for review. Continue in the native app.'); return;
      }
      input = { ...(item?.changes ? { changes: item.changes } : {}), ...(params.grantRoot ? { grantRoot: params.grantRoot } : {}) };
    } else if (method === 'item/permissions/requestApproval') {
      if (!record(params.permissions) || Object.keys(params.permissions).some(key => !['network', 'fileSystem'].includes(key))
        || Object.values(params.permissions).some(value => value !== null && !record(value))) {
        this.unsupported(rpcId, method, 'Codex requested an unsupported permission profile.'); return;
      }
      permissions = Object.fromEntries(Object.entries(params.permissions).filter(([, value]) => value !== null));
      toolName = 'Codex permissions';
      input = { cwd: params.cwd, ...(params.environmentId !== undefined && params.environmentId !== null ? { environmentId: params.environmentId } : {}), permissions, scope: 'turn' };
    } else if (method === 'item/tool/requestUserInput') {
      const questions = params.questions;
      if (!Array.isArray(questions) || !questions.length || questions.length > 32 || new Set(questions.map(question => question?.id)).size !== questions.length || questions.some(question => !record(question) || typeof question.id !== 'string' || !question.id || typeof question.header !== 'string' || typeof question.question !== 'string' || typeof question.isOther !== 'boolean' || typeof question.isSecret !== 'boolean' || !(question.options === null || Array.isArray(question.options) && question.options.every((option: unknown) => record(option) && typeof option.label === 'string' && typeof option.description === 'string')))) {
        this.unsupported(rpcId, method, 'Codex sent invalid questions.'); return;
      }
      toolName = 'Codex questions'; input = {};
      interaction = { type: 'questions', questions };
    } else if (method === 'mcpServer/elicitation/request') {
      if (typeof params.serverName !== 'string' || !params.serverName || typeof params.message !== 'string') {
        this.unsupported(rpcId, method, 'Codex sent an invalid MCP interaction.'); return;
      }
      toolName = `MCP: ${params.serverName}`; input = {};
      if (['form', 'openai/form', 'openaiForm'].includes(params.mode) && record(params.requestedSchema)) interaction = { type: 'mcp-form', schema: params.requestedSchema, serverName: params.serverName };
      else if (params.mode === 'url' && typeof params.url === 'string') {
        try { if (!['https:', 'http:'].includes(new URL(params.url).protocol)) throw new Error(); }
        catch { this.unsupported(rpcId, method, 'MCP supplied an unsupported URL.'); return; }
        interaction = { type: 'mcp-url', url: params.url, serverName: params.serverName };
      } else { this.unsupported(rpcId, method, 'Unsupported MCP elicitation mode.'); return; }
    } else { this.unsupported(rpcId, method, 'Continue in the native Codex app for this interaction.'); return; }
    const id = `${this.name}-${++this.approvalsAsked}`;
    const description = method === 'mcpServer/elicitation/request' ? params.message : params.reason;
    const agentName = this.threads.get(params.threadId)?.agentNickname;
    const request: RunApproval = structuredClone({ id, toolName, input, ...(params.threadId !== this.threadId ? { origin: { threadId: params.threadId, turnId, ...(typeof agentName === 'string' && agentName ? { agentName } : {}) } } : {}), ...(interaction ? { interaction } : {}), ...(permissions ? { scope: 'turn' as const } : {}), ...(typeof description === 'string' && description ? { description } : {}) });
    this.approvals.set(id, { rpcId, threadId: params.threadId, turnId, request, permissions, refusal: refusal! });
    this.options.onApproval(structuredClone(request));
  }

  private unsupported(id: RequestId, method: string, detail: string): void {
    this.codex.respond(id, { error: { code: -32601, message: `Agent Session Tower cannot handle ${method}. ${detail}` } });
    // Unsupported child interactions must not tear down a valid parent turn.
    const request = [...this.incoming.values()].find(request => request.rpcId === id);
    if (request?.params.threadId === this.threadId) this.finish({ status: 'error', error: `Codex requested an unsupported interaction (${method}). ${detail}` });
  }

  private answer(id: string, decision: RunApprovalResponse = 'deny'): void {
    const approval = this.approvals.get(id);
    if (!approval || this.gone) throw approvalError();
    const { interaction } = approval.request;
    let result: RecordValue;
    if (decision === 'deny') result = approval.refusal;
    else if (interaction?.type === 'questions') result = decision as RecordValue;
    else if (interaction) result = { ...decision as RecordValue, _meta: null };
    else result = approval.permissions ? { permissions: approval.permissions, scope: 'turn' } : { decision: 'accept' };
    const respond = () => this.codex.respond(approval.rpcId, { result });
    if (interaction) this.secretly(respond); else respond();
    this.clearApproval(id);
  }

  private reviewed(threadId: string, turnId: string, params: RecordValue): void {
    const denial = codexDenial(params, this.time(), this.options.cwd);
    if (!denial) return;
    const event = guardianDenialEvent(params, denial);
    if (event && !this.refused.has(denial.id)) this.refused.set(denial.id, { threadId, turnId, event });
    const offered = [...this.refused.values()].filter(item => item.event);
    if (offered.length > MAX_RUN_DENIALS) delete offered[0]!.event;
    this.options.onDenied?.(denial);
  }

  /** Codex tells the agent that this one action may be tried again; the attempt is reviewed anew. */
  private retry(id: string, { resolve, reject }: Waiter<void>): void {
    if (!this.canApproveDenied(id)) throw retryClosed();
    const denial = this.refused.get(id)!, { threadId, event } = denial;
    // Used up before it is sent, and whatever comes of it: an answer that got lost may have been a yes.
    delete denial.event;
    this.leaving.set(this.id, { lost: () => reject(new TowerError('conflict', 'Codex ended before it took the retry.')) });
    this.codex.ask('thread/approveGuardianDeniedAction', { threadId, event }, {
      resolve: () => { this.options.onRetried?.(id); resolve(); },
      reject: error => reject(new TowerError('conflict', error instanceof RequestRefused ? `Codex did not accept the retry: ${plainText(message(error), 300) ?? 'no reason given'}` : 'Codex did not confirm the retry. It was not sent again.')),
    }, { fatal: false });
  }

  private clearApproval(id: string): void {
    if (this.approvals.delete(id)) this.options.onApprovalCancelled?.(id);
  }

  private stop(): void {
    // Asked again, as after its worker changed, it does no more than it already does.
    if (this.result || this.cancelRequested) return;
    this.cancelRequested = true;
    this.later('cancel', 12_000, () => this.finish({ status: 'error', error: 'Could not confirm Codex cancellation. The owned process was stopped; check the native conversation before retrying.' }));
    if (!this.submitted) this.finish({ status: 'cancelled' });
    else if (this.ending) this.finish(this.ending);
    else if (this.following) this.stopFollowing('cancelled');
    // One that Codex has not confirmed yet is interrupted as soon as it does (see submit).
    else if (this.turnId) this.interrupt();
  }
  private interrupt(): void {
    // Codex refuses to interrupt a turn that is over; its end is on its way.
    if (this.ended) return;
    // Pending approval callbacks must not hold interruption open.
    if (!this.gone) {
      for (const id of [...this.approvals.keys()]) this.answer(id);
      // Nor what is still being looked up for the owner, who is not asked any more.
      for (const incoming of this.incoming.values()) if (!incoming.resolved) this.refuse(incoming);
    }
    this.codex.ask('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, { resolve: () => {}, reject: error => this.finish({ status: 'error', error: message(error) }) });
  }

  private finish(result: CodexStdioResult): void {
    if (this.result) return;
    this.result = result;
    this.following = undefined;
    this.waits.clear();
    for (const id of [...this.approvals.keys()]) this.clearApproval(id);
    this.early = []; this.items.clear(); this.streamedText.clear(); this.liveTurns.clear(); this.incoming.clear();
    // A run that ends only because its process did has nothing left to stop.
    if (this.begun && !this.over) this.put({ end: true }, { stop: true });
    this.codex.close(new Error(result.error || 'The Codex run ended.'));
  }

  private time(): string { return new Date(this.at).toISOString(); }
}
