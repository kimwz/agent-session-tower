import { stat } from 'node:fs/promises';
import type { Run, Session } from '../../shared/types.js';
import { attachmentPrompt, imagePaths } from '../stores/attachments.js';
import type { JournalEntry } from '../turns/journal.js';
import type { OpenPipe } from '../turns/pipe.js';
import { codexReviewer } from './approval-policy.js';
import type { CodexBridgeRun } from './codex-bridge.js';
import { codexMcpServers } from './codex-mcp.js';
import { foldCodexStdioRun, openCodexStdioRun, type CodexStdioEvents, type CodexStdioRun } from './codex-stdio.js';
import { recordDenial } from './denials.js';
import { addAsked } from './questions.js';
import { ReplyLog } from './replies.js';
import { addOutput, assertResumable, FINISHED, startNotSaved } from './run-records.js';
import { UUID } from './saved-state.js';
import { awaitToolServers } from './session-mcp.js';
import { turnEnv } from './turn-env.js';
import type { LiveTurn, Prepared, TurnHost } from './turn-host.js';

/** A first line of exactly `/goal resume` asks to lift a blocked or paused goal; the rest is the turn's message. */
export function goalResumption(prompt: string): string | undefined {
  const match = /^\/goal resume[ \t]*(?:\r?\n|$)/.exec(prompt);
  return match ? prompt.slice(match[0].length).trim() || 'Continue the goal.' : undefined;
}

/** The run of a turn, and whether that is a master's. `host` is who hears of it once the turn runs; without one it is rebuilt, on a copy of its run. */
interface Served { run: Run; master: boolean; host?: TurnHost; started?: boolean }
/** What a turn writes on its run; the rest of a run is not its own. */
const WRITTEN = ['output', 'replies', 'repliesTrimmed', 'approvals', 'denied', 'asked', 'startedAt'] as const;

/** What becomes of a turn's run by what its adapter tells: the same again when the turn is rebuilt, so with no time but the one told. */
function runEvents(served: Served): CodexStdioEvents {
  const changed = () => served.host?.changed(served.run), over = () => FINISHED.has(served.run.status);
  return {
    status: () => served.run.status, onStatus: status => { served.run.status = status as Run['status']; },
    ...(!served.master ? { continueGoal: () => served.host!.goalMayContinue(served.run) } : {}),
    onStarted: (_turnId, startedAt) => {
      if (over()) return;
      served.started = true; served.run.startedAt = startedAt; changed();
    },
    onOutput: text => { if (over()) return; if (served.host) served.host.append(served.run, text); else addOutput(served.run, text); },
    ...(served.master ? { onReply: (id: string, text: string, done: boolean, at: number) => { if (!over() && new ReplyLog(served.run, () => at).add(id, text, done)) served.host?.notifyOutput(served.run); } } : {}),
    onQuestions: (id, questions, at) => { if (!over() && addAsked(served.run, id, questions, () => at)) changed(); },
    onApproval: approval => { if (served.run.status === 'running') { served.run.approvals = [...(served.run.approvals || []), approval]; changed(); } },
    onApprovalCancelled: id => {
      const { run } = served;
      if (!run.approvals?.some(approval => approval.id === id)) return;
      run.approvals = run.approvals.filter(approval => approval.id !== id);
      if (!run.approvals.length) delete run.approvals;
      changed();
    },
    onDenied: denial => { if (!over() && recordDenial(served.run, denial)) changed(); },
    // Nothing is left to mark when a goal's next turn began meanwhile.
    onRetried: id => { if (served.run.denied) { served.run.denied = served.run.denied.map(denial => denial.id === id ? { ...denial, retry: 'approved' as const } : denial); changed(); } },
    onContinued: () => { if (!over() && served.run.denied) { delete served.run.denied; changed(); } },
    // The adapter reports completion once, only after its native child has closed.
    // A run that completes without a turn (`/goal resume` with nothing to lift) has settled too.
    onFinished: result => { served.host?.exited({ kind: 'codex', run: served.run, result, started: Boolean(served.started), settled: Boolean(served.started) || result.status === 'completed' }); },
  };
}

/**
 * Prepares a turn of Tower's own Codex (its app server over stdio): the program, folder, attachments, notes, tools and
 * environment, then the adapter, which does not spawn until it starts. It checks again after each step that is
 * followed by another; the last look is the queue's. `start` marks the run running once the queue registered the
 * handle; the adapter's end is reported once, through `host.exited`, and only for a registered turn.
 */
export async function prepareCodexTurn(host: TurnHost, run: Run, session: Session, creating: boolean): Promise<Prepared> {
  const executable = await host.executable('codex');
  if (!executable) throw new Error('Codex CLI is no longer available in PATH.');
  if (!(await stat(session.cwd)).isDirectory()) throw new Error('The session working directory no longer exists.');
  const attachments = await host.attachments.resolve(run.sessionId, run.attachments);
  const latest = host.getSession(session.id);
  if (run.status !== 'queued' || host.stopping() || host.writtenElsewhere(latest)) return { kind: 'refused' };
  assertResumable(latest, creating);
  const master = host.masterSession(session);
  const served: Served = { run, master };
  await host.notes.add(run, session, creating);
  host.touch(run);
  const tools = host.runTools(run, session);
  await awaitToolServers(tools);
  if (run.status !== 'queued' || host.stopping()) return { kind: 'refused' };
  const env = turnEnv(host.options.env, master, tools, host.options.launchMarks);
  const mcpServers = codexMcpServers(tools.servers, Boolean(master));
  if (tools.towerTools) run.towerTools = tools.towerTools;
  const resumption = !master && run.origin?.kind === 'owner' ? goalResumption(run.prompt) : undefined;
  const handle = await (host.options.openCodexStdio ?? openCodexStdioRun)({
    executable, cwd: session.cwd, env, spawnProcess: host.options.spawnProcess,
    mcpServers, ...(master ? { subscriptionOnly: true } : {}),
    ...(!creating ? { threadId: session.nativeId } : {}),
    ...codexReviewer(run, creating, Boolean(mcpServers?.tower_slack)),
    ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}),
    prompt: attachmentPrompt(resumption ?? run.prompt, attachments),
    ...(resumption !== undefined ? { resumeGoal: true } : {}), ...(run.scheduled?.resume === 'limit' && !master ? { afterLimit: true } : {}),
    ...(run.instructions?.text ? { instructions: run.instructions.text } : {}),
    imagePaths: imagePaths(attachments),
    onSession: async id => {
      if (!UUID.test(id) || (!creating && id !== session.nativeId)) throw new Error('Codex returned a different or invalid conversation ID. No message was submitted.');
      if (run.status !== 'running' || host.stopping()) throw new Error('The task stopped before a message was submitted.');
      if (creating) {
        if (!host.registry.confirm(session.id, id)) throw new Error('The new conversation identity changed. No message was submitted.');
        session.nativeId = id;
        host.changed(run);
      }
      // The message follows this. When it is false, the turn was stopped, which the adapter knows.
      try { await host.runSaved(run); }
      catch (error) { throw new Error(startNotSaved(error, creating ? 'new conversation identity' : undefined)); }
    },
    ...runEvents(served), turn: () => { const { prompt: _prompt, instructions: _instructions, attachments: _attachments, ...noted } = run; return { run: noted, master }; },
  });
  // Opening an adapter does not spawn. Admission can be cancelled during discovery.
  try { await host.prepareLaunch(run); } catch (error) { handle.close(); throw error; }
  return { kind: 'ready', open: () => liveCodex(handle, session.id), dispose: () => handle.close(), start: () => {
    served.host = host; run.status = 'running'; run.output = ''; host.changed(run);
    // Initialization is independently cancellable and does not block unrelated sessions.
    void handle.start().catch(() => { handle.close(); });
  } };
}

/** What Tower's own Codex and the app's have in common as a live turn. */
export function codexTurn(adapter: CodexStdioRun | CodexBridgeRun, sessionId: string): Pick<LiveTurn, 'sessionId' | 'confirms' | 'canSteer' | 'steer' | 'stop'> {
  return { sessionId, confirms: true, canSteer: () => Boolean(adapter.canSteer?.() && adapter.steer), stop: () => adapter.cancel(),
    steer: ({ id, prompt, attachments }) => adapter.steer!({ id, prompt, ...(attachments ? { imagePaths: imagePaths(attachments) } : {}) }) };
}

/** A Codex turn that `foldCodexTurn` rebuilt, with the copy of its run it was rebuilt on. */
export interface FoldedCodexTurn extends LiveTurn {
  readonly run: Run;
  /** From here it lives again, with its process's pipe and the run its copy stands for; one that is gone needs none. */
  goOn(host: TurnHost, open: OpenPipe, runs: (id: string) => Run | undefined): void;
}
/** Rebuilds a turn of Tower's own Codex from its journal, up to and including the last of its `steps` (see `foldJournal`). */
export async function foldCodexTurn(journal: AsyncIterator<JournalEntry>, steps: number): Promise<FoldedCodexTurn> {
  let served!: Served;
  const adapter = await foldCodexStdioRun(journal, steps, (turn: Pick<Served, 'run' | 'master'>) => runEvents(served = { ...turn }));
  const copy = served.run;
  return { ...liveCodex(adapter, copy.sessionId), run: copy,
    goOn: (host, open, runs) => {
      if (!adapter.submitted) throw new Error('This turn never got its request, so nothing goes on.');
      const run = runs(copy.id);
      // The journal has the turn from its start: the whole of its text takes the place of what was last saved of it.
      if (run) for (const field of WRITTEN) if (copy[field] === undefined) delete (run as Partial<Run>)[field]; else Object.assign(run, { [field]: copy[field] });
      served.run = run ?? copy;
      served.host = host;
      adapter.goOn(open);
    } };
}

function liveCodex(adapter: CodexStdioRun, sessionId: string): LiveTurn {
  return { ...codexTurn(adapter, sessionId), provider: 'codex', answer: (id, response) => adapter.respondToApproval(id, response),
    canApproveDenied: id => adapter.canApproveDenied?.(id) === true, ...(adapter.approveDenied ? { approveDenied: (id: string) => adapter.approveDenied!(id) } : {}),
    end: async () => {
      // best-effort: the adapter records an unconfirmed cancellation as the run's error.
      try { await adapter.cancel(); } catch { /* closed below whatever it answered */ } finally { adapter.close(); await adapter.done; }
    } };
}
