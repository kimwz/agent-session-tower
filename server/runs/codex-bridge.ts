import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import WebSocket from 'ws';
import { AppServerClient, RequestRefused, type Fault, type ServerFrame } from '../providers/codex-app-server.js';
import { requestedEffort, requestedModel } from '../providers/models.js';
import { codexDenial } from './denials.js';
import { codexProgressed, codexUsageLimit, readCodexLimit, type LimitStop } from './limit-resume.js';
import { SteeringError, type SteeringInput } from './steering.js';
import { APP_TITLE, APP_VERSION, LEGACY_APP_NAME } from '../../shared/app-identity.js';
import type { Run, RunDenial } from '../../shared/types.js';

/** `limit`: the usage limit ended the turn. */
type Result = { status: 'completed' | 'error' | 'cancelled'; error?: string; limit?: LimitStop };
type Item = { id: string; type: string; status?: string; clientId?: string | null; text?: string; questions?: unknown; command?: string; aggregatedOutput?: string; changes?: { path: string }[] };
type Turn = { id: string; status: 'completed' | 'interrupted' | 'failed' | 'inProgress'; completedAt?: number | null; items?: Item[]; error?: { message?: string } | null };
type Params = { threadId?: string; turnId?: string; itemId?: string; delta?: string; item?: Item; turn?: Turn };
type Page<T> = { data: T[]; nextCursor?: string | null };
/** An item in the history; `startedAtMs` and `completedAtMs` only if whoever wrote it noted them. */
type Entry = { turnId: string; item: Item; startedAtMs?: number | null; completedAtMs?: number | null };
/** What a run keeps of a request the app may have (see Run.app). */
export type AppRequest = NonNullable<Run['app']>;

export interface CodexBridgeOptions {
  codexHome: string;
  threadId: string;
  /** The conversation's folder. */
  cwd: string;
  runId: string;
  prompt: string;
  imagePaths?: readonly string[];
  model?: string;
  effort?: string;
  /** Asked of the desktop app for this thread's turns from now on; if it is refused, the turn goes ahead as the app has it. */
  approvalsReviewer?: 'auto_review';
  /**
   * The app may have the request already, given to it by an earlier worker: it is looked for and followed from where it
   * is now, and nothing is sent again. What goes wrong before it is found is told by `start` alone, not by `onFinished`:
   * whoever looks for it asks again.
   */
  from?: AppRequest;
  /** Aborted, the connection ends, also one still being made. */
  signal?: AbortSignal;
  /** The request goes to the app next, unless this answers false: the run is over. */
  onSending?(request: AppRequest): Promise<boolean>;
  /** The app has it in its queue. */
  onQueued?(queueId: string): void;
  /** What the turn did before this follows at once, also when it began long ago. */
  onStarted(turnId: string): void;
  onOutput(text: string): void;
  /** Codex's own reviewer refused an action. No retry is offered here: the app owns the turn. */
  onDenied?(denial: RunDenial): void;
  /** A completed message asks the owner something while the turn goes on; `questions` is as Codex sent it. */
  onQuestions?(id: string, questions: unknown): void;
  /** The turn has the message sent with this ID. */
  onTaken?(id: string): void;
  onFinished(result: Result): void;
}
export interface CodexBridgeRun {
  /** Resolves once the app surely has the request: it said so, or it was found there. What follows is told by the callbacks. */
  start(): Promise<void>;
  canSteer?(): boolean;
  steer?(input: SteeringInput): Promise<void>;
  cancel(): Promise<void>;
  /** Only this connection ends; the app keeps the request and its turn. */
  close(): void;
  done: Promise<void>;
}

export const CONNECTION_LOST = 'Codex 데스크톱 연결이 끊겼습니다. 요청이 대기 중이거나 실행 중일 수 있어 자동으로 다시 보내지 않았습니다. 원래 앱에서 확인하세요.';
/** The app answered, and had it neither in its queue nor in a turn for as long as it was looked for. */
export const NOT_IN_APP = 'Codex 앱에서 이 요청을 찾지 못했습니다. 대기 중이거나 실행 중일 수 있어 자동으로 다시 보내지 않았습니다. 원래 앱에서 확인하세요.';
/** Shown in the run, whose turn goes ahead as the app has it. */
const NOT_REVIEWED = '[Tower] The Codex app did not accept Auto approval review. Approval requests will wait for you in the Codex app.\n';
/**
 * Whether an item of a turn under way will not change any more. Codex 0.180 lists none before it is complete, with both
 * times; should one be listed while it still changes, it is shown once the turn is over.
 */
const complete = ({ item, startedAtMs, completedAtMs }: Entry) => item.status ? item.status !== 'inProgress' : !(startedAtMs && completedAtMs === null);
/**
 * Whether the history of a conversation that is not open has the end of the turn. Codex calls one that was cut off with its
 * app `interrupted` too, without the time of an end: nobody stopped that.
 */
const ended = ({ status, completedAt }: Turn) => status !== 'inProgress' && completedAt !== null;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const explain = (fault: Fault) => fault.kind === 'timeout' ? `Codex ${fault.method} 응답을 확인하지 못했습니다. 요청을 다시 보내지 않았습니다. 원래 앱에서 확인하세요.`
  : fault.kind === 'invalid' ? 'Codex 데스크톱이 올바르지 않은 응답을 보냈습니다.' : fault.message;

async function loaded(rpc: AppServerClient, threadId: string): Promise<boolean> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await rpc.request<Page<string>>('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error('Codex의 실행 중인 세션 목록을 확인하지 못했습니다.');
    if (page.data.includes(threadId)) return true;
    cursor = page.nextCursor || undefined;
    if (cursor && cursors.has(cursor)) throw new Error('Codex의 세션 목록 페이지가 반복되었습니다.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return false;
}

/**
 * Attach only to a thread already loaded by the existing desktop daemon. Whatever fails here has changed nothing. Of a
 * request looked for (`from`) in a thread that is not loaded, only the history is asked, which loads nothing.
 */
export async function openCodexBridgeRun(options: CodexBridgeOptions): Promise<CodexBridgeRun | undefined> {
  requestedModel(options.model);
  requestedEffort(options.effort);
  const path = join(options.codexHome, 'app-server-control', 'app-server-control.sock');
  try { if (!(await stat(path)).isSocket()) throw new Error('Codex control socket 경로가 소켓이 아닙니다.'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (options.signal?.aborted) return undefined;
  // ws supports WebSocket-over-Unix directly; raw JSONL is not this transport.
  const socket = new WebSocket(`ws+unix://${path}:/`, { perMessageDeflate: false, handshakeTimeout: 3000, maxPayload: 16 * 1024 * 1024 });
  const lost = () => rpc.fail({ kind: 'lost', message: CONNECTION_LOST });
  const rpc = new AppServerClient(frame => socket.send(frame, error => { if (error) lost(); }), { explain });
  const disconnect = () => { rpc.close(new Error(CONNECTION_LOST)); socket.terminate(); };
  let bridge: BridgeRun | undefined;
  options.signal?.addEventListener('abort', () => { if (bridge) bridge.close(); else disconnect(); }, { once: true });
  socket.on('message', data => rpc.receive(data.toString()));
  socket.on('error', lost);
  socket.on('close', lost);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
      socket.once('close', () => reject(new Error(CONNECTION_LOST)));
    });
    await rpc.initialize({ name: LEGACY_APP_NAME, title: APP_TITLE, version: APP_VERSION });
    const open = await loaded(rpc, options.threadId);
    if (!open && !options.from) { disconnect(); return undefined; }
    bridge = new BridgeRun(rpc, disconnect, options, open);
    // From here nothing of the turn is missed, wherever it is.
    if (options.from && open) await bridge.subscribe();
    return bridge;
  } catch (error) {
    disconnect();
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return undefined;
    throw error;
  }
}

class BridgeRun implements CodexBridgeRun {
  readonly done: Promise<void>;
  private resolveDone!: () => void;
  private readonly turnKnown: Promise<void>;
  private resolveTurnKnown!: () => void;
  /** Whether how the request ends is told by this: from the start for one sent here, once it is found for one looked for. */
  private found: boolean;
  private readonly located: Promise<void>;
  private resolveLocated!: () => void;
  private settled = false;
  private result?: Result;
  /** How the turn ended while the app is asked when its usage limit resets; the run ends with it whatever comes. */
  private ending?: Result;
  private progressed = false;
  private startPromise?: Promise<void>;
  /** The app is asked to begin the turn now. */
  private beginning?: Promise<unknown>;
  private cancelPromise?: Promise<void>;
  private cancelRequested = false;
  private steeringPending = false;
  private submitted = false;
  /** Whether all of the turn is seen on this connection: it had not begun when this was subscribed. */
  private whole: boolean;
  private queueId?: string;
  private turnId?: string;
  private reconciling = false;
  private timer?: ReturnType<typeof setTimeout>;
  private missingSince?: number;
  private previousTurnIds = new Set<string>();
  /** Shown once the turn has started, since starting clears the run's output. */
  private reviewerNotice?: string;
  /** What was told of turns before it was known which one is this request's, and of that one while `missed`; `lost`: it became too much, and what came then is not there. */
  private early = new Map<string, { events: ServerFrame[]; size: number; lost: boolean }>();
  /** Some of what the turn did was lost that way, and is still to be read from its history. What it does meanwhile waits, so everything is told in its order. */
  private missed = false;
  private output = new Map<string, string>();
  /** Items told here from their beginning. A message that was not is shown once it is complete, never from the middle. */
  private seen = new Set<string>();
  private completedItems = new Set<string>();

  constructor(private readonly rpc: AppServerClient, private readonly disconnect: () => void, private readonly options: CodexBridgeOptions, private readonly open: boolean) {
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    this.turnKnown = new Promise(resolve => { this.resolveTurnKnown = resolve; });
    this.located = new Promise(resolve => { this.resolveLocated = resolve; });
    const { from } = options;
    this.found = this.whole = !from;
    if (from) {
      this.submitted = true;
      this.queueId = from.queueId;
      if (from.after) this.previousTurnIds.add(from.after);
      if (from.unreviewed) this.reviewerNotice = NOT_REVIEWED;
    }
    // Server requests (including approvals) remain owned by the existing app.
    rpc.onMethod = frame => { if (frame.id === undefined) this.notice(frame); };
  }

  start(): Promise<void> {
    if (this.settled && this.found) return Promise.resolve();
    // One lost before this fails the first request.
    this.rpc.onLost = error => this.finish(this.ending ?? { status: 'error', error: message(error) });
    return this.startPromise ||= this.options.from ? this.find() : this.submit().catch(error => {
      if (this.settled) return;
      this.finish({ status: 'error', error: message(error) });
      throw error;
    });
  }

  private async find(): Promise<void> {
    this.follow();
    await this.located;
    if (!this.found) throw new Error(this.result!.error);
  }

  /** Looks where the request is now, and again from time to time until it is over. */
  private follow(): void {
    void this.reconcile().catch(error => { if (!this.settled) this.finish({ status: 'error', error: message(error) }); });
  }

  canSteer(): boolean {
    return !this.settled && !this.ending && !this.cancelRequested && !this.steeringPending && !!this.turnId;
  }

  async steer(input: SteeringInput): Promise<void> {
    if (!this.canSteer()) throw new SteeringError('There is no active owned Codex turn available for steering.', 'rejected');
    const turnId = this.turnId!;
    this.steeringPending = true;
    try {
      const result = await this.rpc.request('turn/steer', {
        threadId: this.options.threadId, expectedTurnId: turnId, clientUserMessageId: input.id,
        input: [{ type: 'text', text: input.prompt, text_elements: [] }, ...(input.imagePaths || []).map(path => ({ type: 'localImage', path }))],
      }, false);
      if (!result || (result as { turnId?: unknown }).turnId !== turnId) throw new SteeringError('Codex did not confirm the expected turn. The message was not resent.', 'uncertain');
    } catch (error) {
      if (error instanceof SteeringError) throw error;
      throw new SteeringError(message(error), error instanceof RequestRefused ? 'rejected' : 'uncertain');
    } finally { this.steeringPending = false; }
  }

  /** The app tells this connection what happens in the conversation from here. */
  async subscribe(): Promise<void> {
    const resumed = await this.rpc.request<{ thread: { id: string } }>('thread/resume', { threadId: this.options.threadId, excludeTurns: true });
    if (resumed.thread?.id !== this.options.threadId) throw new Error('Codex가 요청한 세션과 다른 세션을 반환했습니다. 요청을 보내지 않았습니다.');
  }

  private async submit(): Promise<void> {
    // Refresh ownership before subscribing. Never create or fork a thread.
    if (!await loaded(this.rpc, this.options.threadId)) throw new Error('이 세션이 Codex 데스크톱에서 닫혔습니다. 새 writer를 만들지 않았습니다.');
    await this.subscribe();
    const previous = await this.rpc.request<Page<Turn>>('thread/turns/list', { threadId: this.options.threadId, sortDirection: 'desc', limit: 100, itemsView: 'notLoaded' });
    if (!Array.isArray(previous.data)) throw new Error('요청 전 Codex 실행 기록을 확인하지 못해 메시지를 보내지 않았습니다.');
    this.previousTurnIds = new Set(previous.data.map(turn => turn.id));
    if (this.cancelRequested || this.settled) { this.finish({ status: 'cancelled' }); return; }
    // An explicit override must be acknowledged before queue admission. Native
    // defaults stay untouched when the request omits a model or effort.
    if (this.options.model || this.options.effort) {
      try {
        await this.rpc.request('thread/settings/update', { threadId: this.options.threadId,
          ...(this.options.model ? { model: this.options.model } : {}), ...(this.options.effort ? { effort: this.options.effort } : {}) });
      } catch { throw new Error('Codex could not apply the selected model or reasoning effort. No message was submitted.'); }
      if (this.cancelRequested || this.settled) { this.finish({ status: 'cancelled' }); return; }
    }
    // The app keeps the reviewer for the thread's later turns too. Its approvals otherwise stay with the app.
    if (this.options.approvalsReviewer) {
      try { await this.rpc.request('thread/settings/update', { threadId: this.options.threadId, approvalsReviewer: this.options.approvalsReviewer }, false); }
      catch { this.reviewerNotice = NOT_REVIEWED; }
      if (this.cancelRequested || this.settled) { this.finish({ status: 'cancelled' }); return; }
    }
    const sending = await this.options.onSending?.({ after: previous.data[0]?.id ?? null, ...(this.reviewerNotice ? { unreviewed: true } : {}) });
    if (sending === false || this.cancelRequested || this.settled) { this.finish({ status: 'cancelled' }); return; }
    this.submitted = true;
    const added = await this.rpc.request<{ queuedSubmission: { id: string; clientUserMessageId: string } }>('thread/queue/add', {
      threadId: this.options.threadId, clientUserMessageId: this.options.runId,
      input: [{ type: 'text', text: this.options.prompt, text_elements: [] },
        ...(this.options.imagePaths || []).map(path => ({ type: 'localImage', path }))],
    });
    if (this.settled) return;
    if (!added.queuedSubmission?.id || added.queuedSubmission.clientUserMessageId !== this.options.runId) throw new Error('Codex 대기열에 접수된 요청을 식별하지 못했습니다. 자동으로 다시 보내지 않았습니다.');
    this.queued(added.queuedSubmission.id);
    // It is submitted with that: what the app takes to begin it, and to say so, holds up nobody.
    this.follow();
  }

  private queued(id: string): void {
    this.locate();
    if (this.queueId === id) return;
    this.queueId = id;
    this.options.onQueued?.(id);
  }
  private locate(): void { this.found = true; this.resolveLocated(); }

  cancel(): Promise<void> {
    if (this.cancelPromise) return this.cancelPromise;
    if (this.settled) return this.result?.status === 'error' ? Promise.reject(new Error(this.result.error)) : Promise.resolve();
    // The turn is over already: only when its limit resets was still asked for.
    if (this.ending) { this.finish(this.ending); return Promise.resolve(); }
    this.cancelRequested = true;
    return this.cancelPromise = this.confirmCancellation();
  }

  private async confirmCancellation(): Promise<void> {
    const timeout = setTimeout(() => this.finish({ status: 'error', error: '12초 안에 Codex 작업 종료를 확인하지 못했습니다. 취소가 완료된 것으로 처리하지 않았습니다. 원래 앱에서 확인하세요.' }), 12_000);
    timeout.unref();
    try {
      await this.cancelOwned();
      if (this.result?.status === 'error') throw new Error(this.result.error);
    } catch (error) {
      if (!this.settled) this.finish({ status: 'error', error: `요청 취소를 확인하지 못했습니다. ${message(error)}` });
      // A lost connection may have settled done while the interrupt RPC was pending.
      // Preserve that error for the caller instead of reporting successful cancellation.
      if (this.result?.status === 'error') throw new Error(this.result.error);
    } finally { clearTimeout(timeout); }
  }

  private async cancelOwned(): Promise<void> {
    if (!this.startPromise) { this.finish({ status: 'cancelled' }); return; }
    await this.startPromise;
    // Asked to begin it, the app may do so whatever it says of its queue meanwhile.
    await this.beginning?.catch(() => {}); // best-effort: its failure is told where it was asked
    if (this.settled) return;
    if (!this.turnId && this.queueId) {
      const result = await this.rpc.request<{ deleted: boolean }>('thread/queue/delete', { threadId: this.options.threadId, queuedSubmissionId: this.queueId });
      if (this.settled) return;
      if (result.deleted) { this.finish({ status: 'cancelled' }); return; }
      await this.recoverTurn();
    }
    if (this.settled) return;
    if (!this.turnId) await this.turnKnown;
    if (this.settled) return;
    if (!this.turnId) throw new Error('이 요청의 실행 ID를 찾지 못해 다른 작업을 중지하지 않았습니다. 원래 앱에서 확인하세요.');
    await this.rpc.request('turn/interrupt', { threadId: this.options.threadId, turnId: this.turnId });
    this.schedule();
    // The interrupt acknowledgement only confirms receipt. Completion comes from
    // this exact turn's terminal notification or its persisted terminal status.
    await this.done;
  }

  close(): void {
    if (!this.settled) this.finish({ status: 'error', error: this.found ? 'Monitor가 Codex 연결을 종료했습니다. 접수된 요청은 원래 앱에서 계속 실행될 수 있습니다.' : this.missingSince ? NOT_IN_APP : CONNECTION_LOST });
  }

  private schedule(delay = 1000): void {
    if (this.settled || this.timer || !this.startPromise) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.follow();
    }, delay);
    this.timer.unref();
  }

  private async reconcile(): Promise<void> {
    const { from } = this.options;
    if (this.settled || this.reconciling || !(this.queueId || from)) return;
    this.reconciling = true;
    try {
      if (this.turnId) { await this.readTurn(); return; }
      if (from?.turnId && await this.catchUp(from.turnId)) return;
      if (!this.open) {
        // The app closes a conversation nobody is subscribed to a minute after its last turn. Whoever looks for one that is
        // not over in its history asks again: the app may open it.
        await this.recoverTurn();
        if (!this.turnId) this.close();
        return;
      }
      let cursor: string | undefined;
      let queued: { id: string } | undefined;
      do {
        const page = await this.rpc.request<Page<{ id: string; clientUserMessageId?: string }>>('thread/queue/list', { threadId: this.options.threadId, limit: 100, ...(cursor ? { cursor } : {}) });
        // Its ID there is not known when the answer to the request was lost with the worker that sent it.
        queued = page.data.find(item => this.queueId ? item.id === this.queueId : item.clientUserMessageId === this.options.runId);
        cursor = page.nextCursor || undefined;
      } while (!queued && cursor && !this.settled);
      if (this.settled || this.turnId) return;
      if (!queued) {
        await this.recoverTurn();
        if (!this.turnId && !this.settled) {
          this.missingSince ??= Date.now();
          // One that was not found here yet is given up by whoever looks for it.
          if (this.found && Date.now() - this.missingSince > 10_000) throw new Error('Codex 대기열에서 요청이 사라졌지만 실행 여부를 확인하지 못했습니다. 자동으로 다시 보내지 않았습니다.');
        }
        return;
      }
      this.missingSince = undefined;
      this.whole = true;
      this.queued(queued.id);
      if (this.cancelRequested) return;
      const state = await this.rpc.request<{ thread: { status: { type: string } } }>('thread/read', { threadId: this.options.threadId, includeTurns: false });
      if (this.settled || this.turnId || this.cancelRequested || state.thread.status.type === 'active') return;
      try {
        const beginning = this.rpc.request<{ turn: Turn }>('thread/queue/start', { threadId: this.options.threadId, queuedSubmissionId: this.queueId });
        this.beginning = beginning;
        const { turn } = await beginning;
        if (!this.settled) this.acceptTurn(turn);
      } catch (error) {
        if (this.settled || this.turnId) return;
        if (/active or pending turn|already.*active|Core declined to start queued/i.test(message(error))) return;
        if (/queued submission not found/i.test(message(error))) { await this.recoverTurn(); return; }
        throw error;
      }
    } finally { this.reconciling = false; this.schedule(); }
  }

  private async recoverTurn(): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await this.rpc.request<Page<Entry>>('thread/items/list', { threadId: this.options.threadId, sortDirection: 'desc', limit: 100, ...(cursor ? { cursor } : {}) });
      const own = page.data.find(entry => !this.previousTurnIds.has(entry.turnId) && entry.item.type === 'userMessage' && entry.item.clientId === this.options.runId);
      if (own) { await this.catchUp(own.turnId); return; }
      // The rest is older than the request.
      if (page.data.some(entry => this.previousTurnIds.has(entry.turnId))) return;
      cursor = page.nextCursor || undefined;
    } while (cursor && !this.turnId && !this.settled);
  }

  /**
   * Goes on with a turn that began unseen: what it did so far, from its history, then what was told since. False when the app
   * does not know it, or not how it ended while its conversation is not open.
   */
  private async catchUp(id: string): Promise<boolean> {
    const turn = await this.findTurn(id);
    if (!turn || !this.open && !ended(turn)) return this.settled;
    const entries = await this.readItems(id);
    if (this.settled) return true;
    const over = turn.status !== 'inProgress', items = entries.filter(entry => over || complete(entry)).map(entry => entry.item);
    this.bindTurn(id, items);
    // Told meanwhile whose turn it is, it is bound already; what it did is told once either way.
    if (this.turnId === id) for (const item of items) this.itemComplete(item);
    // It was over before its history was read: that has everything.
    if (over) this.missed = false;
    this.acceptTurn(turn);
    return true;
  }

  private async readTurn(): Promise<void> {
    const turn = await this.findTurn(this.turnId!), over = turn?.status !== 'inProgress';
    if (!turn || !over && !this.missed) return;
    const entries = await this.readItems(turn.id);
    for (const entry of entries) if (over || complete(entry)) this.itemComplete(entry.item);
    if (this.missed) { this.missed = false; this.goOn(); }
    // It was over before its history was read: that has everything.
    if (over) this.missed = false;
    this.acceptTurn(turn);
  }

  private async findTurn(id: string): Promise<Turn | undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.rpc.request<Page<Turn>>('thread/turns/list', { threadId: this.options.threadId, sortDirection: 'desc', limit: 20, itemsView: 'notLoaded', ...(cursor ? { cursor } : {}) });
      const turn = page.data.find(value => value.id === id);
      if (turn || page.data.some(value => this.previousTurnIds.has(value.id))) return turn;
      cursor = page.nextCursor || undefined;
    } while (cursor && !this.settled);
    return undefined;
  }

  private async readItems(turnId: string): Promise<Entry[]> {
    const entries: Entry[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.rpc.request<Page<Entry>>('thread/items/list', { threadId: this.options.threadId, turnId, sortDirection: 'asc', limit: 100, ...(cursor ? { cursor } : {}) });
      entries.push(...page.data.filter(entry => entry.turnId === turnId));
      cursor = page.nextCursor || undefined;
    } while (cursor && !this.settled);
    return entries;
  }

  private notice(notice: ServerFrame): void {
    if (this.settled || !this.submitted || notice.params?.threadId !== this.options.threadId) return;
    const { method } = notice, params: Params = notice.params;
    if (method === 'thread/queue/changed' || method === 'thread/status/changed') { this.schedule(0); return; }
    const turnId = params.turnId || params.turn?.id;
    if (!turnId || this.previousTurnIds.has(turnId)) return;
    // One that was under way before is bound with what it did until now (see catchUp).
    if (this.whole && (params.item?.type === 'userMessage' && params.item.clientId === this.options.runId
      || params.turn?.items?.some(item => item.type === 'userMessage' && item.clientId === this.options.runId))) this.bindTurn(turnId);
    if (this.settled || this.turnId && turnId !== this.turnId) return;
    if (!this.turnId || this.missed) {
      if (!this.early.has(turnId) && this.early.size >= 8) this.early.delete(this.early.keys().next().value!);
      const early = this.early.get(turnId) || { events: [], size: 0, lost: false };
      const size = (params.delta?.length || 0) + (params.item?.text?.length || 0)
        + (params.item?.aggregatedOutput?.length || 0)
        + (params.turn?.items?.reduce((total, item) => total + (item.text?.length || 0) + (item.aggregatedOutput?.length || 0), 0) || 0) + 256;
      // From the first that is too much on nothing is kept, so what is there has no gaps. Only a refusal is in no history.
      early.lost ||= early.events.length >= 256 || early.size + size >= 512_000;
      if (!early.lost || method === 'item/autoApprovalReview/completed') { early.events.push(notice); early.size += size; }
      this.early.set(turnId, early);
      return;
    }
    if (method === 'item/started' && params.item) {
      const { id, type, text } = params.item;
      this.seen.add(id);
      // To whoever subscribes in the middle of a message Codex tells it as begun, with what there is of it.
      if (type === 'agentMessage' && text && !this.output.has(id)) this.streamed(id, text);
    } else if (method === 'item/agentMessage/delta' && params.itemId && typeof params.delta === 'string') {
      if (this.whole || this.seen.has(params.itemId)) this.streamed(params.itemId, params.delta);
    } else if (method === 'item/completed' && params.item) this.itemComplete(params.item);
    else if (method === 'item/autoApprovalReview/completed') { const denial = codexDenial({ ...params }, new Date().toISOString(), this.options.cwd); if (denial) this.options.onDenied?.(denial); }
    else if (method === 'turn/completed' && params.turn) this.acceptTurn(params.turn);
  }

  private streamed(id: string, text: string): void {
    if (this.completedItems.has(id)) return;
    this.output.set(id, (this.output.get(id) || '') + text);
    this.progressed ||= Boolean(text.trim());
    this.options.onOutput(text);
  }

  private bindTurn(id: string, items: readonly Item[] = []): void {
    // During queue admission the native history can temporarily attach the new
    // client ID to the old tail turn. A queued submission must create a new turn.
    if (this.settled || this.turnId || this.previousTurnIds.has(id)) return;
    this.turnId = id;
    this.locate(); this.resolveTurnKnown();
    this.options.onStarted(id);
    if (this.reviewerNotice) this.options.onOutput(this.reviewerNotice);
    for (const item of items) this.itemComplete(item);
    this.goOn();
  }

  /** Tells what the turn did since its history was read. */
  private goOn(): void {
    const { events, lost } = this.early.get(this.turnId!) ?? { events: [], lost: false };
    this.early.clear();
    for (const event of events) this.notice(event);
    // A message that was under way then goes on where nobody knows how: it is shown once it is complete.
    if (lost) { this.missed = true; this.whole = false; this.seen.clear(); this.schedule(0); }
  }

  private acceptTurn(turn: Turn): void {
    if (!turn?.id) throw new Error('Codex가 실행 ID를 반환하지 않았습니다. 요청을 다시 보내지 않았습니다.');
    // queue/start can return the preceding turn's snapshot before the queued
    // input starts. Only its persisted client ID proves ownership of a new turn.
    if (turn.items?.some(item => item.type === 'userMessage' && item.clientId === this.options.runId)) this.bindTurn(turn.id);
    // Its end is told after what was missed.
    if (this.settled || this.ending || this.turnId !== turn.id || this.missed) return;
    if (turn.status !== 'inProgress') for (const item of turn.items || []) this.itemComplete(item);
    if (turn.status === 'completed') this.finish({ status: 'completed' });
    else if (turn.status === 'interrupted') this.finish({ status: 'cancelled' });
    else if (turn.status === 'failed') {
      const result: Result = { status: 'error', error: turn.error?.message || 'Codex 작업이 실패했습니다.' };
      if (!codexUsageLimit(turn) || this.cancelRequested) { this.finish(result); return; }
      this.ending = result;
      void readCodexLimit(() => this.rpc.request('account/rateLimits/read', {}, false), this.progressed).then(limit => this.finish({ ...result, limit }));
    }
  }

  private itemComplete(item: Item): void {
    if (this.settled || this.completedItems.has(item.id)) return;
    this.completedItems.add(item.id);
    this.progressed ||= codexProgressed(item);
    if (item.type === 'userMessage') { if (item.clientId) this.options.onTaken?.(item.clientId); }
    else if (item.type === 'agentMessage' && typeof item.text === 'string') {
      const streamed = this.output.get(item.id) || '';
      this.options.onOutput((item.text.startsWith(streamed) ? item.text.slice(streamed.length) : `\n${item.text}`) + '\n\n');
      this.output.delete(item.id);
      if (item.questions) this.options.onQuestions?.(item.id, item.questions);
    } else if (item.type === 'commandExecution') this.options.onOutput(`$ ${item.command || ''}\n${(item.aggregatedOutput || '').slice(-4000)}\n`);
    else if (item.type === 'fileChange') this.options.onOutput(`Updated ${(item.changes || []).map(change => change.path).join(', ') || 'workspace files'}\n`);
  }

  private finish(result: Result): void {
    if (this.settled) return;
    this.settled = true;
    this.result = result;
    if (this.timer) clearTimeout(this.timer);
    this.early.clear(); this.output.clear();
    this.disconnect();
    this.resolveTurnKnown(); this.resolveLocated();
    try { if (this.found) this.options.onFinished(result); } finally { this.resolveDone(); }
  }
}
