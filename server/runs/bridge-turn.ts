import type { Run, Session } from '../../shared/types.js';
import { attachmentPrompt, imagePaths } from '../stores/attachments.js';
import { CONNECTION_LOST, type AppRequest, type CodexBridgeOptions, type CodexBridgeRun } from './codex-bridge.js';
import { codexInput } from './codex-turn.js';
import { recordDenial } from './denials.js';
import { ownerOrigin } from './origin.js';
import { addAsked } from './questions.js';
import { FINISHED, startNotSaved } from './run-records.js';
import { SteeringError } from './steering.js';
import type { Insert, LiveTurn, Prepared, TurnExit, TurnHost } from './turn-host.js';

/**
 * For how long the app is looked for before a request it has is given up: it may be slow, or just starting again. No
 * longer, as the run shows as running and its conversation waits meanwhile, while an app that is gone took its turn
 * along, and one that was opened again without the conversation answers nothing about it.
 */
const ATTACH_MS = 30_000;

/**
 * Prepares a turn for the Codex app that holds the conversation open: Tower hands it the request over the app's own
 * server instead of starting a second writer. The app runs it with its own tools, so only a turn that can do without
 * Tower's tools and instructions goes there (`unsupported` otherwise, or when no app takes it).
 *
 * `start` resolves once the submission settled: the queue waits for it, as one run occupies the loop until then.
 * A submission that fails before the app reported its end is reported as `not started` and is never retried by another
 * writer; one that fails after only closes the app's handle.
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
 * where the app has it a later worker finds it again (see AppTurns), and so does this one after a pause. Everything there
 * is to know of the turn is in the app's history, so whoever connects tells it anew from its beginning. The end is
 * reported once, through `host.exited`.
 */
export class AppTurn implements LiveTurn {
  readonly provider = 'codex-app';
  readonly confirms = true;
  over = false;
  private bridge?: CodexBridgeRun;
  /** How often it was disconnected: what a connection from before still tells is not heard. */
  private disconnected = 0;
  /** The connection to come, while the app is looked for. */
  private attaching?: Promise<CodexBridgeRun>;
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
  stop(): Promise<void> { return this.answered(this.bridge ? this.bridge.cancel() : this.stopOnceFound()); }
  private async stopOnceFound(): Promise<void> {
    if (!this.attaching) throw new Error(CONNECTION_LOST);
    await (await this.attaching).cancel();
  }
  async end(): Promise<void> {
    const { bridge } = this;
    if (!bridge) { this.over = true; this.disconnect(); throw new Error(CONNECTION_LOST); }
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
    if (bridge && !now()) { bridge.close(); return undefined; }
    return this.bridge = bridge;
  }
  /** The connection ends, and nothing is told of it; what the app has goes on there. */
  disconnect(): void {
    const { bridge } = this;
    this.disconnected++; this.bridge = undefined; this.attaching = undefined;
    bridge?.close();
  }
  /** Whether what is known of the request is on disk; false when the run was stopped meanwhile. */
  async saved(): Promise<boolean> {
    try { return await this.host.runSaved(this.run); } catch (error) { throw new Error(startNotSaved(error)); }
  }
  /** The app was to take the request, and it is not known whether it did. */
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
    const { host, run, disconnected } = this, until = Date.now() + ATTACH_MS;
    for (;;) {
      let failure: unknown;
      try {
        const session = host.getSession(run.sessionId);
        const bridge = session && await this.connect({ threadId: session.nativeId, cwd: session.cwd, prompt: run.prompt, from: run.app! });
        if (bridge) {
          // best-effort: what goes wrong from here ends the run, and is its error
          void bridge.start().catch(() => {});
          return bridge;
        }
      } catch (error) { failure = error; }
      if (Date.now() < until) await new Promise(resolve => { setTimeout(resolve, 1000).unref(); });
      else if (this.disconnected === disconnected) {
        if (failure) console.error('The Codex app could not be asked about a request it was given:', failure);
        this.ended({ kind: 'codex', run, result: { status: 'error', error: CONNECTION_LOST }, started: Boolean(run.app?.turnId), settled: false });
      }
      if (this.disconnected !== disconnected || this.over || host.stopping()) throw new Error(CONNECTION_LOST);
    }
  }
}
