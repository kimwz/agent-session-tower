import type { Run, Session } from '../../shared/types.js';
import { attachmentPrompt, imagePaths } from '../stores/attachments.js';
import { CONNECTION_LOST, NOT_IN_APP, type AppRequest, type CodexBridgeOptions, type CodexBridgeRun } from './codex-bridge.js';
import { codexInput } from './codex-turn.js';
import { recordDenial } from './denials.js';
import { ownerOrigin } from './origin.js';
import { addAsked } from './questions.js';
import { FINISHED, startNotSaved } from './run-records.js';
import { SteeringError } from './steering.js';
import type { Insert, LiveTurn, Prepared, TurnExit, TurnHost } from './turn-host.js';

/**
 * For how long a request is looked for in the app before it is given up, whatever the app does meanwhile: it may be slow,
 * or just starting again. No longer, as the run shows as running and its conversation waits meanwhile, while an app that
 * is gone took its turn along, and one that was opened again without the conversation answers nothing about it.
 */
const ATTACH_MS = 30_000;

/**
 * Prepares a turn for the Codex app that holds the conversation open: Tower hands it the request over the app's own
 * server instead of starting a second writer. The app runs it with its own tools, so only a turn that can do without
 * Tower's tools and instructions goes there (`unsupported` otherwise, or when no app takes it).
 *
 * `start` resolves once the app has taken the request into its queue, or will not get it: the queue waits for that, as
 * one run occupies the loop until then. How the request ends is told through `host.exited`, also when it could not be
 * submitted, and it is never retried by another writer.
 */
export async function prepareBridgeTurn(host: TurnHost, run: Run, session: Session): Promise<Prepared> {
  // The desktop app owns its tools; only turns that can do without Tower's tools are forwarded.
  const tools = host.runTools(run, session);
  if (tools.required || run.instructions?.required) return { kind: 'unsupported' };
  if (!host.options.openCodexBridge) return { kind: 'unsupported' };
  const attachments = await host.attachments.resolve(run.sessionId, run.attachments);
  const turn = new AppTurn(host, run, session.id);
  const bridge = await turn.connect({
    // The desktop app shows every block it is sent: a turn goes there only without instructions it must have, and without
    // its notes.
    threadId: session.nativeId, cwd: session.cwd, prompt: attachmentPrompt(run.prompt, attachments),
    ...(ownerOrigin(run.origin) ? { approvalsReviewer: 'auto_review' as const } : {}),
    ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}),
    ...(attachments.length ? { imagePaths: imagePaths(attachments) } : {}),
  });
  if (!bridge) return { kind: 'unsupported' };
  try { await host.prepareLaunch(run); } catch (error) { turn.disconnect(); throw error; }
  return {
    kind: 'ready', open: () => turn, dispose: () => turn.disconnect(),
    start: async () => {
      // The desktop app runs the turn with its own tools; Tower's cannot be attached there.
      if (tools.towerTools) run.towerTools = tools.servers ? 'desktop-app' : tools.towerTools;
      run.output = '열려 있는 Codex 앱의 기존 세션으로 요청을 전달하고 있습니다.';
      // The run stays queued until the app starts it, so these marks are what keeps a later worker from sending it again,
      // and tells it that nothing went out yet.
      run.handedToApp = true; run.app = {};
      host.changed(run);
      try {
        const saved = await turn.saved();
        // Stopped before it went out.
        if (turn.over) return;
        if (!saved || run.status !== 'queued') { bridge.close(); return; }
        await bridge.start();
      } catch (error) { turn.failed(error); }
    },
  };
}

/**
 * A request the Codex app has, or is about to get, as a live turn. The app goes on with it whatever becomes of Tower: from
 * where the app has it a later worker finds it again (see AppTurns), and so does this one after a pause. All a turn did is
 * in the app's history, so whoever connects tells it anew from its beginning; only a refusal of the app's reviewer is told
 * once, to those connected then. The end is reported once, through `host.exited`.
 */
export class AppTurn implements LiveTurn {
  readonly provider = 'codex-app';
  readonly confirms = true;
  over = false;
  private bridge?: CodexBridgeRun;
  /** How often it was disconnected: what a connection from before still tells is not heard. */
  private disconnected = 0;
  /** The connection to come, while the request is looked for in the app. */
  private attaching?: Promise<CodexBridgeRun>;
  /** Ends that look, and the connection it has. */
  private search?: AbortController;
  /** Stops and inserts the app has not answered. */
  private readonly unanswered = new Set<Promise<void>>();
  /** What an earlier worker sent into the turn and heard no answer to, by its run. */
  private readonly sent = new Map<string, { taken(): void; lost(error: Error): void }>();

  constructor(private readonly host: TurnHost, private readonly run: Run, readonly sessionId: string) {}

  // ---- As a live turn ----

  outlives(): boolean { return Boolean(this.run.app?.queueId ?? this.run.app?.turnId); }
  get prompted(): boolean { return !this.unanswered.size; }
  canSteer(): boolean { return Boolean(this.bridge?.canSteer?.() && this.bridge.steer); }
  steer(insert: Insert): Promise<void> { return this.answered(this.bridge!.steer!(codexInput(insert))); }
  stop(): Promise<void> { return this.answered(this.bridge && !this.attaching ? this.bridge.cancel() : this.stopOnceFound()); }
  private async stopOnceFound(): Promise<void> {
    if (!this.attaching) throw new Error(CONNECTION_LOST);
    await (await this.attaching).cancel();
  }
  async end(): Promise<void> {
    const { bridge } = this;
    if (!bridge || this.attaching) { this.over = true; this.disconnect(); throw new Error(CONNECTION_LOST); }
    try { await bridge.cancel(); } finally { bridge.close(); }
  }
  async pause(): Promise<void> {
    await Promise.allSettled(this.unanswered);
    if (!this.over) this.disconnect();
  }
  resume(): void { if (!this.over && !this.bridge && !this.attaching) this.attach(); }

  private async answered(answer: Promise<void>): Promise<void> {
    this.unanswered.add(answer);
    try { await answer; } finally { this.unanswered.delete(answer); }
  }

  // ---- The request in the app ----

  /** Opens a connection for the request; undefined when no app has the conversation open. */
  async connect(options: Omit<CodexBridgeOptions, 'codexHome' | 'runId' | 'onStarted' | 'onOutput' | 'onFinished'>): Promise<CodexBridgeRun | undefined> {
    const { host, run, disconnected } = this, now = () => this.disconnected === disconnected;
    const heard = () => now() && !FINISHED.has(run.status);
    const know = (app: AppRequest) => { run.app = { ...run.app, ...app }; host.changed(run); };
    const bridge = await host.options.openCodexBridge!({ ...options, runId: run.id,
      onSending: request => { know(request); return this.saved(); },
      onQueued: queueId => { if (heard()) know({ queueId }); },
      onStarted: turnId => {
        if (!heard()) return;
        run.status = 'running'; run.startedAt ??= new Date().toISOString(); run.output = '';
        know({ turnId });
      },
      onOutput: text => { if (heard()) host.append(run, text); },
      onDenied: denial => { if (heard() && recordDenial(run, denial)) host.changed(run); },
      onQuestions: (id, questions) => { if (heard() && addAsked(run, id, questions)) host.changed(run); },
      onTaken: id => { if (now()) this.sent.get(id)?.taken(); },
      // A lost shared connection does not prove the native turn stopped.
      onFinished: result => {
        if (!now()) return;
        const started = Boolean(run.app?.turnId);
        this.ended({ kind: 'codex', run, result, started, settled: started && result.status === 'completed' });
      },
    });
    if (!now()) { bridge?.close(); return undefined; }
    return this.bridge = bridge;
  }
  /** The connection ends, and nothing is told of it; what the app has goes on there. */
  disconnect(): void {
    const { bridge } = this;
    this.disconnected++; this.bridge = undefined; this.attaching = undefined;
    this.search?.abort();
    bridge?.close();
  }
  /** Whether what is known of the request is on disk; false when the run was stopped meanwhile. */
  async saved(): Promise<boolean> {
    try { return await this.host.runSaved(this.run); } catch (error) { throw new Error(startNotSaved(error)); }
  }
  /** That the request may go to the app could not be saved, so it did not. A failure from there on is told by the bridge. */
  failed(error: unknown): void {
    this.disconnect();
    this.ended({ kind: 'not started', run: this.run, error });
  }
  private ended(exit: TurnExit): void {
    if (this.over) return;
    this.over = true;
    for (const { lost } of this.sent.values()) lost(new SteeringError('The turn ended in the Codex app without showing this message.', 'uncertain'));
    this.host.exited(exit);
  }

  // ---- Going on with it ----

  /** Whether the turn took what an earlier worker sent into it: once the app shows it there. */
  took(id: string): Promise<void> { return new Promise((taken, lost) => { this.sent.set(id, { taken, lost }); }); }

  /** Looks for the request in the app, and goes on with it from where it is now. */
  attach(): void {
    const attaching = this.attaching = this.find();
    attaching.then(() => {
      if (this.attaching === attaching) this.attaching = undefined;
      // Said to the worker that is gone, which may not have come to tell the app.
      if (this.run.ownerStopped) return this.stop();
    }).catch(() => {}); // best-effort: a request not found, and a stop not confirmed, are the run's error already
  }
  private async find(): Promise<CodexBridgeRun> {
    const { host, run, disconnected } = this, search = this.search = new AbortController(), { signal } = search;
    const deadline = setTimeout(() => search.abort(), ATTACH_MS).unref(), aborted = new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    let failure: unknown;
    try {
      while (!signal.aborted && !this.over && !host.stopping()) {
        try {
          const session = host.getSession(run.sessionId);
          const bridge = session && await this.connect({ threadId: session.nativeId, cwd: session.cwd, prompt: run.prompt, from: run.app!, signal });
          if (bridge) { await bridge.start(); return bridge; }
          failure = undefined;
        } catch (error) { failure = error; }
        await Promise.race([aborted, new Promise<void>(resolve => { setTimeout(resolve, 1000).unref(); })]);
      }
    } finally { clearTimeout(deadline); }
    const missing = failure instanceof Error && failure.message === NOT_IN_APP, error = missing ? NOT_IN_APP : CONNECTION_LOST;
    if (this.disconnected === disconnected && !this.over && !host.stopping()) {
      if (failure && !missing) console.error('The Codex app could not be asked about a request it was given:', failure);
      this.ended({ kind: 'codex', run, result: { status: 'error', error }, started: Boolean(run.app?.turnId), settled: false });
    }
    throw new Error(error);
  }
}
