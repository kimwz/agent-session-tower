import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Run, RunApprovalResponse, Session } from '../../shared/types.js';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import { towerInstructionsBlock } from '../sessions/parser.js';
import { attachmentPrompt, claudeImageBlocks, type StoredAttachment } from '../stores/attachments.js';
import type { ProcessSpec } from '../turns/host.js';
import { JournaledTurn, type Heard, type OwnNote } from '../turns/journaled.js';
import { MAX_LINE, type OpenPipe } from '../turns/pipe.js';
import { automaticApprovals, claudeStartMode } from './approval-policy.js';
import { BackgroundTaskTracker, messageText, type FinishedTask } from './background-tasks.js';
import { buildCreateArgs, buildResumeArgs } from './claude-args.js';
import { ClaudeControl } from './claude-control.js';
import { ClaudeOutput } from './claude-output.js';
import { ClaudeTasks, type TaskRequest } from './claude-tasks.js';
import { awaitsAnswer, dueTimes, reduceClaudeTurn, servedRun, startedTurn, takesEarlierNotices, takesNextRun, turnError, turnUnderWay, TURN_TIMERS, withRuns, type Facts, type TurnEffect, type TurnError, type TurnEvent, type TurnState } from './claude-turn-state.js';
import { ClaudeDenials } from './denials.js';
import { ClaudeLimitWatch } from './limit-resume.js';
import { addOutput, assertResumable, asWritten, errorMessage, FINISHED, MAX_PROMPT, startNotSaved } from './run-records.js';
import { UUID } from './saved-state.js';
import { privateMcpConfig, removeMcpConfig } from './claude-mcp.js';
import { awaitToolServers } from './session-mcp.js';
import { checkClaudeSubscription, MASTER_APPROVED_TOOLS } from './subscription.js';
import { turnEnv } from './turn-env.js';
import type { ClaudeExitSummary, Insert, Prepared, RestoredTurn, TurnHost, TurnOptions } from './turn-host.js';
import { WakeupTracker } from './wakeup.js';
import { TODO_TOOLS_SERVER } from '../todo/agent-tools.js';
import { HOST_TODO_SERVER } from '../todo/host-tools.js';

const BACKGROUND_FOLLOW_UP_MS = 60_000;
const BACKGROUND_WAIT_MAX_MS = 2 * 60 * 60 * 1000;
/** Task bookends can follow a result, even in the next stdout chunk: an answered turn closes its input this much later. */
export const CLAUDE_FINISH_RECHECK_MS = 250;
/** What Tower tells Claude when a finished background task did not start a follow-up turn by itself. */
function backgroundNotice(finished: readonly FinishedTask[]): string {
  const lines = finished.map(task => `- ${task.status}${task.summary ? `: ${task.summary}` : ''}${task.outputFile ? ` (output: ${task.outputFile})` : ''}`);
  return `${TOWER_NOTICE} Background work you started in this conversation has finished${lines.length ? `:\n${lines.join('\n')}` : '.'}\n`
    + 'Continue with what you planned to do once it finished, and report the result.';
}

/**
 * Prepares a Claude Code turn: the program, folder, attachments, notes, tools, arguments and environment, the master's
 * sign-in check and the private MCP config. It checks again after each step that is followed by another; the last look
 * is the queue's. `open` makes the turn; `start` asks for its process and sends the request.
 */
export async function prepareClaudeTurn(host: TurnHost, run: Run, session: Session, creating: boolean): Promise<Prepared> {
  const executable = await host.executable(session.provider);
  if (!executable) throw new Error(`${session.provider} CLI is no longer available in PATH.`);
  if (!(await stat(session.cwd)).isDirectory()) throw new Error('The session working directory no longer exists.');
  const place = await host.placeFor(run);
  const attachments = await host.attachments.resolve(run.sessionId, run.attachments);
  await host.notes.add(run, session, creating);
  host.touch(run);
  const args = creating ? buildCreateArgs(session, run.model, run.effort) : buildResumeArgs(session, run.model, run.effort);
  const tools = host.runTools(run, session, place.toolPort);
  await awaitToolServers(tools);
  const mcpServers = tools.servers;
  if (tools.towerTools) run.towerTools = tools.towerTools;
  if (automaticApprovals(run)) args.push('--permission-mode', 'auto');
  // Explicit either way: the owner's "enabled by default" setting must not bring their Chrome to a turn Tower left it out of.
  args.push(tools.claudeChrome ? '--chrome' : '--no-chrome');
  // The owner's allow rules go to every turn Tower starts, as Codex reads them in every run: the owner also set up the
  // triggers, Slack and GitHub watches and public agents that start work here, and chose what that work may do.
  const settings = host.options.claudeSettings?.(session.cwd, session.id);
  if (settings) args.push('--settings', settings);
  // The owner opened the todos to every agent (2026-10-17): their tools are allowed wherever the turn has them. A master's
  // turn hands work out without review too (see MASTER_APPROVED_TOOLS).
  const allowed = [...[TODO_TOOLS_SERVER, HOST_TODO_SERVER].filter(server => mcpServers?.[server]).map(server => `mcp__${server}`),
    ...(host.masterSession(session) ? Object.entries(MASTER_APPROVED_TOOLS).flatMap(([server, names]) => mcpServers?.[server] ? names.map(name => `mcp__${server}__${name}`) : []) : [])];
  if (allowed.length) args.push(`--allowedTools=${allowed.join(',')}`);
  for (const directory of new Set(attachments.map(item => dirname(item.path)))) args.push('--add-dir', directory);
  const input = turnMessage(run, session, attachments);
  // Recheck after asynchronous filesystem discovery, immediately before creating the writer.
  await host.prepareLaunch(run);
  const latest = host.getSession(session.id);
  if (run.status !== 'queued' || host.stopping() || host.writtenElsewhere(latest) || host.refusedAtLaunch(run)) return { kind: 'refused' };
  assertResumable(latest, creating);
  const master = host.masterSession(session);
  const env = turnEnv(host.options.env, master, tools, host.options.launchMarks);
  if (master) {
    // Asked the way the turn will start: same program, folder and environment.
    await (host.options.checkClaudeSubscription ?? checkClaudeSubscription)(executable, session.cwd, env);
    await host.prepareLaunch(run);
    if (run.status !== 'queued' || host.stopping() || host.refusedAtLaunch(run)) return { kind: 'refused' };
  }
  const privateConfig = mcpServers && await privateMcpConfig(mcpServers, master);
  if (privateConfig) args.push('--mcp-config', privateConfig.path);
  // Writing the file yielded; nothing may have stopped the run in the meantime. The queue looks once more after this.
  if (privateConfig || run.permissionRequestIds?.length) {
    try { await host.prepareLaunch(run); } catch (error) { await privateConfig?.remove(); throw error; }
  }
  let turn: ClaudeTurn;
  return { kind: 'ready', dispose: () => privateConfig?.remove(),
    open: () => {
      turn = new ClaudeTurn({ run, session: { id: session.id, nativeId: session.nativeId }, creating, master }, host.options);
      run.status = 'running';
      run.startedAt = new Date().toISOString();
      run.output = '';
      return turn;
    },
    start: () => turn.start(host, place.open, { command: executable, args, env, cwd: session.cwd }, input, privateConfig) };
}

type Message = Record<string, any>;
const userMessage = (session: Pick<Session, 'nativeId'>, content: readonly Record<string, unknown>[], uuid?: string): Message =>
  ({ type: 'user', ...(uuid ? { uuid } : {}), session_id: session.nativeId, parent_tool_use_id: null, message: { role: 'user', content } });

/** A run's request as Claude takes it at the start of a turn: its prompt, Tower's instructions and its images. */
function turnMessage(run: Run, session: Pick<Session, 'nativeId'>, attachments: readonly StoredAttachment[], uuid?: string): Message {
  return userMessage(session, [
    { type: 'text', text: attachmentPrompt(run.prompt, attachments) },
    // A block of its own, not the system prompt: Claude keeps a conversation's first system prompt for every later turn.
    ...(run.instructions?.text ? [{ type: 'text', text: towerInstructionsBlock(run.instructions.text) }] : []),
    ...claudeImageBlocks(attachments),
  ], uuid);
}

/** What the journal has of a line with images: all but the images. */
const withoutImages = (line: string): string => line.replace(/("type":"base64","media_type":"[^"]*","data":")[^"]+/g, '$1');

type PrivateConfig = NonNullable<Awaited<ReturnType<typeof privateMcpConfig>>>;

/** What a turn is made of: its run, the conversation, whether that is new, and whether it is a master's. */
interface Started { run: Run; session: Pick<Session, 'id' | 'nativeId'>; creating: boolean; master: boolean }
/** The start of the run, before which Claude gets no prompt, and a new conversation's identity, before which no run of it succeeds. */
type Save = 'start' | 'identity';
/** What happens to a turn that no line of its process says (see JournaledTurn). */
type TurnNote =
  | { kind: 'started' } & Started
  | { kind: 'saved'; what: Save; error?: string }
  /** The run was stopped, or ended otherwise, by whoever keeps the runs. */
  | { kind: 'status'; status: Run['status'] }
  /** A message goes into the turn, or a run into a kept process as a turn of its own; or Claude never took that run. */
  | { kind: 'inserted'; id: string; notice?: boolean; background?: boolean }
  | { kind: 'adopted'; run: Run } | { kind: 'returned' }
  /** The owner answers a request; the owner stops or reads one background task. */
  | { kind: 'answered'; id: string; response: RunApprovalResponse } | { kind: 'asked'; request: TaskRequest }
  /** An inserted message is settled in the runs, so the turn may be over. */
  | { kind: 'settled' }
  | { kind: 'stopped' };
/** What a note does not carry: the run itself, of which it has a copy, and the message, which its step has as a line. */
interface Given { run?: Run; message?: Message }

/** A run as a note has it: without what was asked, which decides nothing here. */
const noted = ({ prompt: _prompt, instructions: _instructions, attachments: _attachments, ...run }: Run): Run => run as Run;
/** What a turn writes into its runs; the rest of a run is not its own. */
const WRITTEN = ['output', 'replies', 'repliesTrimmed', 'approvals', 'backgroundWait', 'denied', 'contextUsage'] as const;

/**
 * One Claude Code process, started for one run. It does what `reduceClaudeTurn` decides. A run ends at its answer when
 * only services it does not wait for still run (see BackgroundTaskTracker.holding); the process is then kept for them,
 * and the conversation's next run that may go into it becomes its run (see `adopt`). The process's end is reported once,
 * through `host.exited`, after its identity is saved.
 *
 * It is what its journal says (see JournaledTurn). Others set the status of its run too, but only between two entries,
 * and that is noted then (`missed`).
 */
export class ClaudeTurn extends JournaledTurn<TurnNote, Given> implements RestoredTurn {
  readonly provider = 'claude';
  readonly confirms = false;
  readonly tasks: ClaudeTasks;
  private state: TurnState;
  /** The run it served before the last one, which has the process again if Claude never takes that one's message. */
  private previous?: Run;
  /** The runs it has served, the last one last. */
  readonly runIds: string[];
  /** The status of its last run, as the journal has it. */
  private status: Run['status'] = 'running';
  private readonly unsaved = new Set<Save>();
  private identified = false;
  private sawSessionId = false;
  private modeNoted = false;
  /** Claude's input: `lost` once a line did not reach it, `closed` by Tower. */
  private input: 'open' | 'lost' | 'closed' = 'open';
  private stopSent = false;
  /** The process has ended, by itself or by a signal, though its output may still be open. */
  private ended?: { code: number | null; signal: NodeJS.Signals | null };
  /** Its end, once nothing more comes of it. */
  private exit?: Pick<ClaudeExitSummary, 'code' | 'signal' | 'stderr' | 'pendingApproval' | 'pendingSteer'>;
  private readonly claude: ClaudeControl;
  private readonly output: ClaudeOutput;
  private readonly background = new BackgroundTaskTracker({ now: () => this.at });
  private readonly wakeups = new WakeupTracker(MAX_PROMPT, () => this.at);
  private readonly denials: ClaudeDenials;
  private readonly limits = new ClaudeLimitWatch();
  private readonly ms: Facts['ms'];

  /** Who hears that a line did not reach Claude, by its step and its place there; and of those that could not be sent at all. */
  private readonly ifLost = new Map<string, Map<number, () => void>>();
  private readonly unsent: (() => void)[] = [];

  /** What only a turn being rebuilt has: the ends it told the runs. */
  private readonly answers: { id: string; error?: TurnError }[] = [];

  // What only a turn that lives has: who hears of it, and what is under way there.
  private host?: TurnHost;
  private config?: Pick<PrivateConfig, 'remove'>;
  private readonly saving = new Set<Save>();
  private report?: Promise<void>;
  private finish!: () => void;
  private readonly done = new Promise<void>(resolve => { this.finish = resolve; });

  constructor(private started: Started, options: TurnOptions) {
    super();
    const { run, master } = started, now = () => this.at, newId = () => this.id;
    this.state = startedTurn(run);
    this.runIds = [run.id];
    this.ms = { grace: options.claudeFinishRecheckMs ?? CLAUDE_FINISH_RECHECK_MS, followUp: options.backgroundFollowUpMs ?? BACKGROUND_FOLLOW_UP_MS, waitMax: options.backgroundWaitMaxMs ?? BACKGROUND_WAIT_MAX_MS };
    this.output = new ClaudeOutput({ append: (to, text) => this.append(to, text), notifyOutput: to => this.host?.notifyOutput(to), now, newId }, () => servedRun(this.state), master);
    this.output.serve(run);
    this.claude = new ClaudeControl({
      now, newId, open: () => this.writable(), write: (message, lost) => this.write(message, lost),
      onApproval: approval => {
        const served = servedRun(this.state);
        if (served?.status !== 'running') { this.denyUnasked(approval.id); return; }
        served.approvals = [...(served.approvals || []), approval]; this.changed(served);
      },
      onCancelled: id => {
        const served = servedRun(this.state);
        if (!served?.approvals?.some(approval => approval.id === id)) return;
        served.approvals = served.approvals.filter(approval => approval.id !== id);
        if (!served.approvals.length) delete served.approvals;
        this.changed(served);
      },
      // Only once an answer is written: neither closing the input nor letting the process go may overtake it.
      onSettled: () => this.dispatch({ type: 'settled' }),
      onTaken: notice => this.dispatch({ type: notice ? 'turn' : 'message taken' }),
      onError: error => this.broken(error.message),
      // Instructions queued behind this turn can be inserted now; the page is told without waiting for output.
      onReady: () => this.changed(this.state.last),
    });
    this.denials = new ClaudeDenials(id => this.claude.refused(id), () => this.time());
    this.tasks = new ClaudeTasks(this.background, this.claude, () => this.state.ended === true, request => this.tell({ kind: 'asked', request }));
  }

  // The turn as the rest of the runner uses it.
  get sessionId(): string { return this.started.session.id; }
  canSteer(): boolean { return this.claude.canSteer(); }
  steer({ id, prompt, attachments = [], notice, background }: Insert): Promise<void> {
    return this.tell({ kind: 'inserted', id, notice, background }, { message: userMessage(this.started.session, [{ type: 'text', text: prompt }, ...claudeImageBlocks(attachments)], id) });
  }
  answer(id: string, response: RunApprovalResponse): Promise<void> { return this.tell({ kind: 'answered', id, response }); }
  async stop(): Promise<void> { void this.tell({ kind: 'stopped' }); }
  end(): Promise<void> { void this.tell({ kind: 'stopped' }); return this.done; }
  stopping(): boolean { return this.stopSent; }
  finishInput(): void { void this.tell({ kind: 'settled' }); }
  awaitsAnswer(): boolean { return awaitsAnswer(this.state); }
  /**
   * The conversation's next run goes into a kept process as a turn of its own, while no turn is under way here. A run
   * still waiting for its background work keeps it: what arrives meanwhile is inserted into that run.
   */
  canAdopt(): boolean { return takesNextRun(this.state, this.gone) && this.claude.canSteer(); }
  /** Claude acknowledges the run's message by replaying it. */
  adopt(run: Run, attachments: readonly StoredAttachment[]): Promise<void> | undefined {
    return this.canAdopt() ? this.tell({ kind: 'adopted', run: noted(run) }, { run, message: turnMessage(run, this.started.session, attachments, run.id) }) : undefined;
  }
  /** The process is kept for its background work again. */
  disown(run: Run): boolean {
    if (servedRun(this.state) !== run || turnUnderWay(this.state)) return false;
    void this.tell({ kind: 'returned' });
    return true;
  }
  get prompted(): boolean { return this.claude.prompted; }
  override async pause(): Promise<void> {
    await super.pause();
    await this.report;
  }
  unstarted(): void {
    this.replaced();
    void this.config?.remove().catch(error => console.error('A temporary Claude configuration could not be removed:', error));
    this.host!.exited({ kind: 'unstarted', run: this.started.run });
  }
  override replaced(): void { super.replaced(); this.finish(); }

  /** Asks for the process. Claude gets `input` once it has initialized and the start of the run is saved. */
  start(host: TurnHost, open: OpenPipe, spec: ProcessSpec, input: Message, config?: PrivateConfig): void {
    this.host = host; this.config = config;
    this.begin(open, { ...spec, meta: { config: config?.path } }).then(pid => pid === undefined ? undefined : config?.bindConsumer(pid)).catch(error => console.error('Claude temporary consumer registration failed:', error));
    this.changed(this.started.run);
    void this.tell({ kind: 'started', ...this.started, run: noted(this.started.run) }, { message: input });
  }

  goOn(host: TurnHost, open: OpenPipe, runs: (id: string) => Run | undefined, config?: string): void {
    // The runs its copies stand for take their places; one that is gone needs none.
    const real = (copy: Run): Run => asWritten(runs(copy.id), copy, WRITTEN);
    this.state = withRuns(this.state, real);
    this.started = { ...this.started, run: real(this.started.run) };
    this.previous &&= real(this.previous);
    this.output.serve(servedRun(this.state));
    this.host = host;
    if (config) this.config = { remove: () => removeMcpConfig(config) };
    // A step is in the journal before what it did to the runs is saved, so only they can have missed how a run ended.
    for (const { id, error } of this.answers.splice(0)) { const run = runs(id); if (run) host.answered(run, error?.text, error?.limit); }
    const { last } = this.state;
    if (FINISHED.has(this.status) && !FINISHED.has(last.status)) { last.status = this.status; last.finishedAt = this.time(); host.changed(last); }
    // Ended by who did not know that it goes on, as an earlier release does: nobody waits for more of it.
    const ended = FINISHED.has(last.status) && !FINISHED.has(this.status);
    this.revive(open);
    if (ended) void this.tell({ kind: 'stopped' });
  }

  /** Others change the run too, and the turn is judged by that. */
  protected missed(): TurnNote | undefined { const { status } = this.state.last; return status === this.status ? undefined : { kind: 'status', status }; }
  protected dues(): [string, number][] { return [...Object.entries(dueTimes(this.state)).filter(([, at]) => at !== undefined), ...this.claude.dues()]; }
  protected override handled(): void { for (let lost; (lost = this.unsent.shift());) lost(); }
  /** Begins its saves, and reports its end. */
  protected attend(): void {
    for (const what of this.unsaved) if (!this.saving.has(what)) { this.saving.add(what); this.save(what); }
    // A newly bound UUID must be durable before this turn reports success.
    if (this.state.ended && !this.unsaved.has('identity')) this.report ??= this.tellEnd();
  }

  /** Claude initializes while the start is saved, so the prompt rarely waits for it. */
  private save(what: Save): void {
    const host = this.host!, { run, session } = this.started;
    if (what === 'identity') { host.registry.confirm(session.id, session.nativeId); host.changed(run); }
    // A start that is not saved because the run was stopped meanwhile brings no prompt.
    host.runSaved(run).then(saved => { if (saved || what === 'identity') void this.tell({ kind: 'saved', what }); }, error => { void this.tell({ kind: 'saved', what, error: errorMessage(error) }); });
  }

  private async tellEnd(): Promise<void> {
    await this.config?.remove();
    const { phase, last, limitPassed } = this.state, error = turnError(this.state), tasks = this.background;
    this.host!.exited({ kind: 'claude', run: last, summary: { ...this.exit!, streamError: error?.text, sawSessionId: this.sawSessionId, waitTimedOut: limitPassed,
      sawCompletion: phase.at !== 'handed' && !turnUnderWay(this.state), inputClosedByTower: phase.at === 'closed',
      outstanding: tasks.outstanding, noticePending: Boolean('served' in phase && phase.served?.notice), runningTasks: tasks.runningCount, unreadTasks: tasks.unreadCount,
      wakeup: this.wakeups.pending, limit: error?.limit } });
    this.finish();
  }

  protected happens(note: TurnNote | OwnNote, { run, message }: Given = {}): Promise<unknown> | void {
    switch (note.kind) {
      case 'started': this.unsaved.add('start'); this.claude.start(message ?? userMessage(note.session, [])); break;
      case 'saved':
        this.unsaved.delete(note.what);
        if (note.what === 'start') { if (note.error === undefined) this.claude.allowPrompt(); else this.broken(startNotSaved(note.error)); break; }
        if (note.error !== undefined) this.broken(`Cannot save the new conversation identity: ${note.error}`);
        this.dispatch({ type: 'saved' });
        break;
      case 'due': {
        const timer = TURN_TIMERS.find(name => name === note.name);
        if (timer) this.dispatch({ type: 'due', timer }); else this.claude.overdue(note.name);
        break;
      }
      case 'status': this.status = this.state.last.status = note.status; break;
      case 'inserted': return this.delivery(note.id, this.claude.steer(message ?? userMessage(this.started.session, [], note.id), note));
      case 'adopted': {
        const next = run ?? note.run;
        this.previous = this.state.last;
        this.status = next.status;
        this.runIds.push(next.id);
        this.dispatch({ type: 'adopted', run: next });
        this.limits.begin(); this.output.serve(next);
        return this.delivery(next.id, this.claude.steer(message ?? userMessage(this.started.session, [], next.id)));
      }
      case 'returned': this.status = this.previous!.status; this.runIds.pop(); this.dispatch({ type: 'returned', previous: this.previous! }); break;
      case 'answered': return this.claude.respond(note.id, note.response);
      case 'asked': return this.tasks.send(note.request);
      case 'settled': this.dispatch({ type: 'settled' }); break;
      case 'stopped': this.stopProcess(); break;
      case 'broke': this.loseInput(); this.broken(note.text, false); break;
      default: throw new Error(`This build does not know what "${(note as { kind: string }).kind}" does to a turn.`);
    }
  }
  protected hear(entry: Heard): void {
    if ('out' in entry) {
      if (entry.cut || entry.out.length > MAX_LINE) { this.broken('Provider emitted an oversized output event.'); return; }
      try { this.read(entry.out); } catch { this.broken('The provider emitted an invalid output event. The task was stopped.'); }
    } else if ('failed' in entry) {
      this.loseInput();
      this.ifLost.get(entry.failed.key)?.get(entry.failed.line)?.();
    } else if ('sent' in entry) {
      this.ifLost.delete(entry.sent);
      this.claude.written(entry.sent);
    } else if ('left' in entry) {
      this.ended = entry.left;
    } else if ('exit' in entry) {
      this.dispatch({ type: 'ended' });
      this.exit = { ...entry.exit, pendingApproval: Boolean(servedRun(this.state)?.approvals?.length), pendingSteer: this.claude.hasPendingSteers() };
      delete this.state.last.backgroundWait;
      this.claude.ended();
    }
  }

  private get gone(): boolean { return typeof this.ended?.code === 'number'; }
  private time(): string { return new Date(this.at).toISOString(); }
  private changed(run: Run): void { this.host?.changed(run); }
  private append(run: Run, text: string): void { if (this.host) this.host.append(run, text); else addOutput(run, text); }
  private facts(): Facts { return { now: this.at, tasks: this.background, sending: this.claude.sending(), gone: this.gone, signalled: Boolean(this.ended?.signal), newId: () => this.id, ms: this.ms }; }

  /** The state is changed before anything is done: an effect may bring the next event. */
  private dispatch(event: TurnEvent): void {
    const { state, effects } = reduceClaudeTurn(this.state, event, this.facts());
    this.state = state;
    for (const effect of effects) this.perform(effect);
  }
  private broken(text: string, stop = true): void { this.dispatch({ type: 'broken', text, stop }); }
  private perform(effect: TurnEffect): void {
    switch (effect.do) {
      case 'note': this.append(effect.run, effect.text); break;
      case 'wait': {
        const { run: waiting, wait } = effect, before = waiting.backgroundWait;
        if (before?.tasks === wait?.tasks && before?.work === wait?.work) break;
        if (wait) waiting.backgroundWait = { since: before?.since ?? this.time(), ...wait }; else delete waiting.backgroundWait;
        this.changed(waiting);
        break;
      }
      case 'turn':
        if (effect.idle !== undefined) this.claude.setTurnIdle(effect.idle);
        if (effect.fresh) this.output.begin();
        break;
      case 'hand over': this.write(userMessage(this.started.session, [{ type: 'text', text: backgroundNotice(effect.finished) }], effect.id), () => {}); break;
      case 'leave': {
        const unanswered = effect.run.approvals ?? [];
        delete effect.run.approvals;
        for (const approval of unanswered) this.denyUnasked(approval.id);
        this.output.serve(undefined);
        break;
      }
      case 'answered': {
        const { run, error, left } = effect;
        if (left) run.backgroundWait = { since: this.time(), ...left }; else delete run.backgroundWait;
        // A copy only follows what the runner made of it then.
        if (this.host) this.host.answered(run, error?.text, error?.limit);
        else if (!FINISHED.has(run.status)) { run.status = error ? 'error' : 'completed'; this.answers.push({ id: run.id, error }); }
        this.status = run.status;
        break;
      }
      case 'close input':
        this.claude.close();
        if (this.input !== 'closed') { this.input = 'closed'; this.put({ end: true }); }
        break;
      case 'stop': this.stopProcess(); break;
    }
  }
  private stopProcess(): void { this.claude.close(); this.stopSent = true; this.put({ stop: true }); }

  private writable(): boolean { return this.input === 'open' && !this.ended && !this.state.ended; }
  private loseInput(): void { if (this.input === 'open') this.input = 'lost'; }
  private write(message: Message, lost: () => void): void {
    const served = servedRun(this.state);
    // Told once what is being handled is done, as of a line that is lost on its way.
    if (!this.writable() || (served && served.status !== 'running')) { this.unsent.push(lost); return; }
    const lines = this.ifLost.get(this.id) ?? new Map<number, () => void>();
    this.ifLost.set(this.id, lines.set(this.place, lost));
    const line = JSON.stringify(message);
    this.put(line.includes('"type":"base64"') ? { in: line, kept: withoutImages(line) } : { in: line });
  }
  /** A request in a kept process that no run is there to ask the owner about. Nothing can be written to one that broke. */
  private denyUnasked(id: string): void {
    if (this.state.fault !== undefined) return;
    void this.claude.respond(id, 'deny', 'No Tower task is open in this conversation to ask the owner; the owner can ask for this in their next message.')
      .catch(error => { if (this.lives) console.error('Claude permission request in a kept process could not be answered:', error); });
  }

  /** The conversation Claude opened and the mode it runs in; false when the process is stopped because of them. */
  private opened(event: Message): boolean {
    const { run, session, creating } = this.started, actualId = event.session_id;
    if (!actualId) return true;
    if (creating && !this.identified && UUID.test(actualId) && actualId === session.nativeId) {
      this.identified = true;
      this.unsaved.add('identity');
      this.dispatch({ type: 'saving' });
    }
    if (actualId === session.nativeId) this.sawSessionId = true;
    // Claude reports the mode it actually runs in before doing anything, for example the one it falls back to
    // where automatic mode is not available. An unattended run continues only in automatic mode, or in a mode
    // that asks the owner; any other or missing mode is stopped. The owner's own turns go on and say so.
    const mode = claudeStartMode(run, event.permissionMode);
    if (mode && 'stop' in mode) { this.broken(mode.stop); return false; }
    if (mode) {
      const served = servedRun(this.state);
      if (!this.modeNoted && served) this.append(served, mode.note);
      this.modeNoted = true;
    }
    if (actualId === session.nativeId) return true;
    this.broken(creating ? 'The provider did not confirm the new conversation ID. The task was stopped.' : 'The provider opened a different conversation instead of resuming the requested session. The task was stopped.');
    return false;
  }

  private read(line: string): void {
    const { claude, background: tasks, wakeups, denials, limits, output } = this, { nativeId } = this.started.session;
    if (!line.trim()) return;
    let event: Message;
    try { event = JSON.parse(line); } catch { output.show(line + '\n'); return; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Expected a provider event object.');
    if (claude.handle(event)) return;
    if (event.type === 'system' && event.subtype === 'init' && !this.opened(event)) return;
    const own = event.session_id === undefined || event.session_id === nativeId, main = own && event.parent_tool_use_id == null;
    const replayed = main && event.type === 'user' && event.isReplay ? messageText(event) : undefined;
    // A notice Claude replays is not the prompt, should a version replay the notices it takes (Tower's own words are).
    if (replayed !== undefined && !replayed.trimStart().startsWith('<task-notification>')) this.dispatch({ type: 'prompt taken' });
    if (main && event.type === 'system' && event.subtype === 'task_notification') this.dispatch({ type: 'task notice' });
    // Anything the main conversation says after a result is a follow-up turn, typically Claude taking a task's notice.
    if (main && ['assistant', 'user', 'stream_event'].includes(event.type)) this.dispatch({ type: 'turn' });
    if (replayed !== undefined) {
      // Tower's own notice is taken once Claude replays it; the turn it starts must then reach its result.
      this.dispatch({ type: 'notice taken', id: event.uuid });
      tasks.observeReplay(event); wakeups.observeReplay(replayed);
    }
    // The page lists the tasks, which are not among what the turn's own effects report.
    if (own && tasks.observe(event)) { this.dispatch({ type: 'work changed' }); this.changed(this.state.last); }
    if (own && event.type === 'system' && event.subtype === 'task_started' && event.is_backgrounded === false) claude.foregroundStarted();
    if (main) wakeups.observe(event);
    const served = servedRun(this.state);
    if (served && own && denials.observe(served, event)) this.changed(served);
    limits.observe(event);
    if (main && event.type === 'stream_event' && event.event?.type === 'message_start') tasks.observeReply(event.event.message?.id);
    // What the main conversation's model wrote, not what Claude Code wrote in its name.
    if (main && event.type === 'assistant' && !event.isMeta && !event.is_meta && !String(event.message?.model || '').includes('synthetic')) { tasks.observeReply(event.message?.id); output.measure(event.message); }
    output.observe(event, main);
    if (main && event.type === 'result') this.turnOver(event, served);
  }
  private turnOver(event: Message, served: Run | undefined): void {
    const { output } = this;
    // The run's own turn, if this one only took an earlier process's notices, begins now.
    if (takesEarlierNotices(this.state)) { this.limits.begin(); this.dispatch({ type: 'result' }); return; }
    const usage = this.sawSessionId && !turnError(this.state) ? output.usage(event.modelUsage) : undefined;
    if (served && usage) { served.contextUsage = usage; this.changed(served); }
    const error = event.is_error && served ? this.failure(event) : undefined;
    output.finish(event.result);
    this.dispatch({ type: 'result', error });
  }
  private failure(event: Message): TurnError {
    const limit = this.limits.ended(event);
    // A denied tool call (by the user or the auto mode classifier) is part of a turn that
    // still finished; Claude's own reply explains it. Only a failed turn is reported.
    if (!limit && event.permission_denials?.length) {
      const denied = [...new Set(event.permission_denials.map((denial: any) => denial.tool_name ?? 'tool'))].join(', ');
      const text = `Permission was denied for: ${denied}. The instruction could not complete with the current permissions.`;
      this.output.show(`\n${text}\n`);
      return { text };
    }
    // A failure without any description still fails (an empty message would read as success).
    return { text: (event.errors ?? [event.result ?? '']).join('\n').trim() || 'Claude Code could not complete this turn.', limit };
  }
}

/**
 * The turn whose journal begins with `note`, on a copy of its run; nothing if that is not Claude's. Nothing is written,
 * saved or told while it follows its journal: that was done, or is once the turn lives again (`goOn`).
 */
export function claudeTurnOf(note: unknown, options: TurnOptions): ClaudeTurn | undefined {
  const { kind, run, session, creating, master } = note as Extract<TurnNote, { kind: 'started' }>;
  return kind === 'started' ? new ClaudeTurn({ run, session, creating, master }, options) : undefined;
}
