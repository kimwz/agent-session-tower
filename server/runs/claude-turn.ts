import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Run, Session } from '../../shared/types.js';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import { towerInstructionsBlock } from '../sessions/parser.js';
import { attachmentPrompt, claudeImageBlocks, type StoredAttachment } from '../stores/attachments.js';
import { automaticApprovals, claudeStartMode } from './approval-policy.js';
import { BackgroundTaskTracker, messageText, type FinishedTask } from './background-tasks.js';
import { buildCreateArgs, buildResumeArgs } from './claude-args.js';
import { ClaudeControl } from './claude-control.js';
import { ClaudeOutput } from './claude-output.js';
import { ClaudeTasks } from './claude-tasks.js';
import { awaitsAnswer, dueTimes, reduceClaudeTurn, servedRun, startedTurn, takesEarlierNotices, takesNextRun, turnError, turnUnderWay, TURN_TIMERS, type Facts, type TurnEffect, type TurnError, type TurnEvent, type TurnTimer } from './claude-turn-state.js';
import { ClaudeDenials } from './denials.js';
import { ClaudeLimitWatch } from './limit-resume.js';
import { assertResumable, errorMessage, MAX_PROMPT, startNotSaved } from './run-records.js';
import { UUID } from './saved-state.js';
import { privateMcpConfig } from './claude-mcp.js';
import { awaitToolServers } from './session-mcp.js';
import { checkClaudeSubscription, MASTER_APPROVED_TOOLS } from './subscription.js';
import { turnEnv } from './turn-env.js';
import type { LiveTurn, Prepared, TurnHost } from './turn-host.js';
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
 * is the queue's. `open` spawns the process; `start` wires its output and sends the request. The process's end is
 * reported once, through `host.exited`, after its identity is saved.
 */
export async function prepareClaudeTurn(host: TurnHost, run: Run, session: Session, creating: boolean): Promise<Prepared> {
  const executable = await host.executable(session.provider);
  if (!executable) throw new Error(`${session.provider} CLI is no longer available in PATH.`);
  if (!(await stat(session.cwd)).isDirectory()) throw new Error('The session working directory no longer exists.');
  const attachments = await host.attachments.resolve(run.sessionId, run.attachments);
  await host.notes.add(run, session, creating);
  host.touch(run);
  const args = creating ? buildCreateArgs(session, run.model, run.effort) : buildResumeArgs(session, run.model, run.effort);
  const tools = host.runTools(run, session);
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
  // Writing the file yielded; nothing may have stopped the run in the meantime. The manager looks once more after this.
  if (privateConfig || run.permissionRequestIds?.length) {
    try { await host.prepareLaunch(run); } catch (error) { await privateConfig?.remove(); throw error; }
  }
  return { kind: 'ready', ...claudeProcess(host, run, session, creating, { executable, args, env, input, privateConfig }), dispose: () => privateConfig?.remove().catch(error => console.error('Claude launch cleanup failed:', error)) };
}

const userMessage = (session: Session, content: readonly Record<string, unknown>[], uuid?: string) =>
  ({ type: 'user', ...(uuid ? { uuid } : {}), session_id: session.nativeId, parent_tool_use_id: null, message: { role: 'user', content } });

/** A run's request as Claude takes it at the start of a turn: its prompt, Tower's instructions and its images. */
function turnMessage(run: Run, session: Session, attachments: readonly StoredAttachment[], uuid?: string): Record<string, unknown> {
  return userMessage(session, [
    { type: 'text', text: attachmentPrompt(run.prompt, attachments) },
    // A block of its own, not the system prompt: Claude keeps a conversation's first system prompt for every later turn.
    ...(run.instructions?.text ? [{ type: 'text', text: towerInstructionsBlock(run.instructions.text) }] : []),
    ...claudeImageBlocks(attachments),
  ], uuid);
}

interface ClaudeLaunch {
  executable: string; args: string[]; env: NodeJS.ProcessEnv;
  input: Record<string, unknown>;
  privateConfig?: { path: string; bindConsumer(pid: number): Promise<void>; remove: () => Promise<void> };
}

/**
 * One Claude Code process, started for one run. This owns the process, its input and output, the timers and the saves,
 * and does what `reduceClaudeTurn` decides. A run ends at its answer when only services it does not wait for still run
 * (see BackgroundTaskTracker.holding); the process is then kept for them, and the conversation's next run that may go
 * into it becomes its run (see `adopt`).
 */
function claudeProcess(host: TurnHost, run: Run, session: Session, creating: boolean, { executable, args, env, input, privateConfig }: ClaudeLaunch) {
  let child!: ChildProcessWithoutNullStreams;
  /** The process is gone and its end was reported. */
  let over = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let configBound: Promise<void> = Promise.resolve();
  let identitySaved: Promise<void> = Promise.resolve();
  let state = startedTurn(run);
  let buffer = '';
  let stderr = '';
  let sawSessionId = false;
  let modeNoted = false;
  const wakeups = new WakeupTracker(MAX_PROMPT);
  const denials = new ClaudeDenials(id => claude.refused(id));
  const tasks = new BackgroundTaskTracker();
  const limits = new ClaudeLimitWatch();
  const output = new ClaudeOutput(host, () => servedRun(state), host.masterSession(session));
  output.serve(run);
  const timers = new Map<TurnTimer, { due: number; handle: ReturnType<typeof setTimeout> }>();
  const ms = { grace: host.options.claudeFinishRecheckMs ?? CLAUDE_FINISH_RECHECK_MS, followUp: host.options.backgroundFollowUpMs ?? BACKGROUND_FOLLOW_UP_MS,
    waitMax: host.options.backgroundWaitMaxMs ?? BACKGROUND_WAIT_MAX_MS };
  const facts = (): Facts => ({ now: Date.now(), tasks, sending: claude.sending(), gone: child.exitCode !== null, signalled: Boolean(child.signalCode), newId: randomUUID, ms });

  /** The state is changed before anything is done: an effect may bring the next event. */
  const dispatch = (event: TurnEvent): void => {
    const next = reduceClaudeTurn(state, event, facts());
    state = next.state;
    setTimers();
    for (const effect of next.effects) perform(effect);
  };
  const broken = (text: string, stop = true): void => dispatch({ type: 'broken', text, stop });
  const setTimers = (): void => {
    const due = dueTimes(state);
    for (const timer of TURN_TIMERS) {
      const set = timers.get(timer), at = due[timer];
      if (set?.due === at) continue;
      if (set) { clearTimeout(set.handle); timers.delete(timer); }
      if (at === undefined) continue;
      const handle = setTimeout(() => { timers.delete(timer); dispatch({ type: 'due', timer }); }, Math.max(0, at - Date.now()));
      if (timer === 'notice' || timer === 'limit') handle.unref();
      timers.set(timer, { due: at, handle });
    }
  };
  const perform = (effect: TurnEffect): void => {
    switch (effect.do) {
      case 'note': host.append(effect.run, effect.text); break;
      case 'wait': {
        const { run: waiting, wait } = effect, before = waiting.backgroundWait;
        if (before?.tasks === wait?.tasks && before?.work === wait?.work) break;
        if (wait) waiting.backgroundWait = { since: before?.since ?? new Date().toISOString(), ...wait }; else delete waiting.backgroundWait;
        host.changed(waiting);
        break;
      }
      case 'turn':
        if (effect.idle !== undefined) claude.setTurnIdle(effect.idle);
        if (effect.fresh) output.begin();
        break;
      case 'hand over':
        child.stdin.write(JSON.stringify(userMessage(session, [{ type: 'text', text: backgroundNotice(effect.finished) }], effect.id)) + '\n');
        break;
      case 'leave': {
        const unanswered = effect.run.approvals ?? [];
        delete effect.run.approvals;
        for (const approval of unanswered) denyUnasked(approval.id);
        output.serve(undefined);
        break;
      }
      case 'answered':
        if (effect.left) effect.run.backgroundWait = { since: new Date().toISOString(), ...effect.left }; else delete effect.run.backgroundWait;
        host.answered(effect.run, effect.error?.text, effect.error?.limit);
        break;
      case 'close input': claude.close(); if (!child.stdin.writableEnded) child.stdin.end(); break;
      case 'stop': stop(); break;
    }
  };
  /** A request in a kept process that no run is there to ask the owner about. Nothing can be written to one that broke. */
  const denyUnasked = (id: string): void => {
    if (state.fault !== undefined) return;
    void claude.respond(id, 'deny', 'No Tower task is open in this conversation to ask the owner; the owner can ask for this in their next message.')
      .catch(error => console.error('Claude permission request in a kept process could not be answered:', error));
  };

  const writable = (): boolean => child.exitCode === null && !child.stdin.destroyed && !child.stdin.writableEnded;
  const claude = new ClaudeControl({
    open: writable,
    write: message => new Promise<void>((resolve, reject) => {
      const served = servedRun(state);
      if ((served && served.status !== 'running') || !writable()) { reject(new Error('Provider input is closed.')); return; }
      child.stdin.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve());
    }),
    onApproval: approval => {
      const served = servedRun(state);
      if (served?.status !== 'running') { denyUnasked(approval.id); return; }
      served.approvals = [...(served.approvals || []), approval]; host.changed(served);
    },
    onCancelled: id => {
      const served = servedRun(state);
      if (!served?.approvals?.some(approval => approval.id === id)) return;
      served.approvals = served.approvals.filter(approval => approval.id !== id);
      if (!served.approvals.length) delete served.approvals;
      host.changed(served);
    },
    // Only once an answer is written: neither closing the input nor letting the process go may overtake it.
    onSettled: () => dispatch({ type: 'settled' }),
    onTaken: notice => dispatch({ type: notice ? 'turn' : 'message taken' }),
    onError: error => broken(error.message),
    // Instructions queued behind this turn can be inserted now; the page is told without waiting for output.
    onReady: () => host.changed(state.last),
  });

  const signal = (name: NodeJS.Signals): void => {
    if (over) return;
    // To its group, so that what it started goes with it.
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, name);
      else if (child.exitCode === null) child.kill(name);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH' && child.exitCode === null) child.kill(name); }
  };
  /** Asks the process to end, and kills it if it has not within three seconds. */
  const stop = (): void => {
    claude.close();
    signal('SIGTERM');
    killTimer ??= setTimeout(() => signal('SIGKILL'), 3000).unref();
  };
  /**
   * The conversation's next run goes into a kept process as a turn of its own, while no turn is under way here. A run
   * still waiting for its background work keeps it: what arrives meanwhile is inserted into that run.
   */
  const canAdopt = (): boolean => takesNextRun(state, child.exitCode !== null) && claude.canSteer();
  const turn: LiveTurn = {
    provider: 'claude', sessionId: session.id, confirms: false,
    canSteer: () => claude.canSteer(),
    steer: ({ id, prompt, attachments = [], notice, background }) => claude.steer(userMessage(session, [{ type: 'text', text: prompt }, ...claudeImageBlocks(attachments)], id), { notice, background }),
    answer: (id, response) => claude.respond(id, response),
    stop: async () => stop(),
    end: () => { stop(); return done; },
    stopping: () => killTimer !== undefined,
    tasks: new ClaudeTasks(tasks, claude, () => state.ended === true),
    finishInput: () => dispatch({ type: 'settled' }),
    awaitsAnswer: () => awaitsAnswer(state),
    canAdopt,
    // Claude acknowledges the run's message by replaying it.
    adopt: (next, attachments) => {
      if (!canAdopt()) return undefined;
      dispatch({ type: 'adopted', run: next });
      limits.begin(); output.serve(next);
      return claude.steer(turnMessage(next, session, attachments, next.id));
    },
    // The process is kept for its background work again.
    disown: (next, previous) => {
      if (servedRun(state) !== next || turnUnderWay(state)) return false;
      dispatch({ type: 'returned', previous });
      return true;
    },
  };

  /** The conversation Claude opened and the mode it runs in; false when the process is stopped because of them. */
  const opened = (event: Record<string, any>): boolean => {
    const actualId = event.session_id;
    if (!actualId) return true;
    if (creating && host.registry.unconfirmed(session.id) && typeof actualId === 'string' && UUID.test(actualId) && actualId === session.nativeId) {
      host.registry.confirm(session.id, actualId);
      host.changed(run);
      dispatch({ type: 'saving' });
      identitySaved = host.runSaved(run).then(() => {}, error => broken(`Cannot save the new conversation identity: ${errorMessage(error)}`)).finally(() => dispatch({ type: 'saved' }));
    }
    if (actualId === session.nativeId) sawSessionId = true;
    // Claude reports the mode it actually runs in before doing anything, for example the one it falls back to
    // where automatic mode is not available. An unattended run continues only in automatic mode, or in a mode
    // that asks the owner; any other or missing mode is stopped. The owner's own turns go on and say so.
    const mode = claudeStartMode(run, event.permissionMode);
    if (mode && 'stop' in mode) { broken(mode.stop); return false; }
    if (mode) {
      const served = servedRun(state);
      if (!modeNoted && served) host.append(served, mode.note);
      modeNoted = true;
    }
    if (actualId === session.nativeId) return true;
    broken(creating ? 'The provider did not confirm the new conversation ID. The task was stopped.' : 'The provider opened a different conversation instead of resuming the requested session. The task was stopped.');
    return false;
  };

  const parseEventLine = (line: string): void => {
    if (!line.trim()) return;
    let event: Record<string, any>;
    try { event = JSON.parse(line); } catch { output.show(line + '\n'); return; }
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Expected a provider event object.');
    if (claude.handle(event)) return;
    if (event.type === 'system' && event.subtype === 'init' && !opened(event)) return;
    const own = event.session_id === undefined || event.session_id === session.nativeId, main = own && event.parent_tool_use_id == null;
    const replayed = main && event.type === 'user' && event.isReplay ? messageText(event) : undefined;
    // A notice Claude replays is not the prompt, should a version replay the notices it takes (Tower's own words are).
    if (replayed !== undefined && !replayed.trimStart().startsWith('<task-notification>')) dispatch({ type: 'prompt taken' });
    if (main && event.type === 'system' && event.subtype === 'task_notification') dispatch({ type: 'task notice' });
    // Anything the main conversation says after a result is a follow-up turn, typically Claude taking a task's notice.
    if (main && ['assistant', 'user', 'stream_event'].includes(event.type)) dispatch({ type: 'turn' });
    if (replayed !== undefined) {
      // Tower's own notice is taken once Claude replays it; the turn it starts must then reach its result.
      dispatch({ type: 'notice taken', id: event.uuid });
      tasks.observeReplay(event); wakeups.observeReplay(replayed);
    }
    // The page lists the tasks, which are not among what the turn's own effects report.
    if (own && tasks.observe(event)) { dispatch({ type: 'work changed' }); host.changed(state.last); }
    if (own && event.type === 'system' && event.subtype === 'task_started' && event.is_backgrounded === false) claude.foregroundStarted();
    if (main) wakeups.observe(event);
    const served = servedRun(state);
    if (served && own && denials.observe(served, event)) host.changed(served);
    limits.observe(event);
    if (main && event.type === 'stream_event' && event.event?.type === 'message_start') tasks.observeReply(event.event.message?.id);
    // What the main conversation's model wrote, not what Claude Code wrote in its name.
    if (main && event.type === 'assistant' && !event.isMeta && !event.is_meta && !String(event.message?.model || '').includes('synthetic')) { tasks.observeReply(event.message?.id); output.measure(event.message); }
    output.observe(event, main);
    if (main && event.type === 'result') turnOver(event, served);
  };
  const turnOver = (event: Record<string, any>, served: Run | undefined): void => {
    // The run's own turn, if this one only took an earlier process's notices, begins now.
    if (takesEarlierNotices(state)) { limits.begin(); dispatch({ type: 'result' }); return; }
    const usage = sawSessionId && !turnError(state) ? output.usage(event.modelUsage) : undefined;
    if (served && usage) { served.contextUsage = usage; host.changed(served); }
    const error = event.is_error && served ? failure(event) : undefined;
    output.finish(event.result);
    dispatch({ type: 'result', error });
  };
  const failure = (event: Record<string, any>): TurnError => {
    const limit = limits.ended(event);
    // A denied tool call (by the user or the auto mode classifier) is part of a turn that
    // still finished; Claude's own reply explains it. Only a failed turn is reported.
    if (!limit && event.permission_denials?.length) {
      const denied = [...new Set(event.permission_denials.map((denial: any) => denial.tool_name ?? 'tool'))].join(', ');
      const text = `Permission was denied for: ${denied}. The instruction could not complete with the current permissions.`;
      output.show(`\n${text}\n`);
      return { text };
    }
    // A failure without any description still fails (an empty message would read as success).
    return { text: (event.errors ?? [event.result ?? '']).join('\n').trim() || 'Claude Code could not complete this turn.', limit };
  };
  const parseLine = (line: string): void => {
    try { parseEventLine(line); } catch { broken('The provider emitted an invalid output event. The task was stopped.'); }
  };

  const open = (): LiveTurn => {
    child = (host.options.spawnProcess ?? spawn)(executable, args, { cwd: session.cwd, env, detached: true, stdio: 'pipe', shell: false });
    configBound = privateConfig && child.pid ? privateConfig.bindConsumer(child.pid) : Promise.resolve();
    configBound.catch(error => console.error('Claude temporary consumer registration failed:', error));
    run.status = 'running';
    run.startedAt = new Date().toISOString();
    run.output = '';
    return turn;
  };
  const start = (): void => {
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); parseLine(line); }
      if (buffer.length > 2_000_000) { buffer = ''; broken('Provider emitted an oversized output event.'); }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') broken(errorMessage(error), false); });
    child.on('error', (error: Error) => broken(errorMessage(error), false));
    child.on('close', async (code: number | null, signal: NodeJS.Signals | null) => {
      // The process's end is reported once.
      if (state.ended) return;
      if (buffer) parseLine(buffer);
      dispatch({ type: 'ended' });
      const pendingApproval = Boolean(servedRun(state)?.approvals?.length), pendingSteer = Boolean(claude.hasPendingSteers());
      delete state.last.backgroundWait;
      claude.close();
      // A newly bound UUID must be durable before this turn reports success.
      await identitySaved;
      try { await configBound; await privateConfig?.remove(); } catch (error) { console.error('Claude temporary config cleanup failed:', error); }
      const { phase, last, limitPassed } = state, error = turnError(state);
      over = true;
      clearTimeout(killTimer);
      host.exited({ kind: 'claude', run: last, summary: { code, signal, streamError: error?.text, stderr, sawSessionId, waitTimedOut: limitPassed,
        sawCompletion: phase.at !== 'handed' && !turnUnderWay(state), inputClosedByTower: phase.at === 'closed',
        outstanding: tasks.outstanding, noticePending: Boolean('served' in phase && phase.served?.notice), runningTasks: tasks.runningCount, unreadTasks: tasks.unreadCount,
        pendingApproval, pendingSteer, wakeup: wakeups.pending, limit: error?.limit } });
      finish();
    });
    host.changed(run);
    claude.start(input);
    // Saved while Claude Code initializes, so the prompt rarely waits for it.
    void host.runSaved(run).then(saved => { if (saved) claude.allowPrompt(); }, error => broken(startNotSaved(error)));
  };
  return { open, start };
}
