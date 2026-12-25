import { stat } from 'node:fs/promises';
import type { Run, Session } from '../../shared/types.js';
import { attachmentPrompt, imagePaths } from '../stores/attachments.js';
import { codexReviewer } from './approval-policy.js';
import type { CodexBridgeRun } from './codex-bridge.js';
import { codexMcpServers } from './codex-mcp.js';
import { openCodexStdioRun, type CodexStdioRun } from './codex-stdio.js';
import { recordDenial } from './denials.js';
import { addAsked } from './questions.js';
import { ReplyLog } from './replies.js';
import { assertResumable, FINISHED, startNotSaved } from './run-records.js';
import { UUID } from './saved-state.js';
import { awaitToolServers } from './session-mcp.js';
import { turnEnv } from './turn-env.js';
import type { LiveTurn, Prepared, TurnHost, TurnExit } from './turn-host.js';

/** A first line of exactly `/goal resume` asks to lift a blocked or paused goal; the rest is the turn's message. */
export function goalResumption(prompt: string): string | undefined {
  const match = /^\/goal resume[ \t]*(?:\r?\n|$)/.exec(prompt);
  return match ? prompt.slice(match[0].length).trim() || 'Continue the goal.' : undefined;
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
  let started = false;
  let registered = false;
  let reported = false;
  const end = (exit: TurnExit) => { if (reported) return; reported = true; host.exited(exit); };
  await host.notes.add(run, session, creating);
  host.touch(run);
  const tools = host.runTools(run, session);
  await awaitToolServers(tools);
  if (run.status !== 'queued' || host.stopping()) return { kind: 'refused' };
  const env = turnEnv(host.options.env, master, tools, host.options.launchMarks);
  const mcpServers = codexMcpServers(tools.servers, Boolean(master));
  if (tools.towerTools) run.towerTools = tools.towerTools;
  const resumption = !master && run.origin?.kind === 'owner' ? goalResumption(run.prompt) : undefined;
  const codexReplies = master ? new ReplyLog(run, Date.now) : undefined;
  const handle = await (host.options.openCodexStdio ?? openCodexStdioRun)({
    executable, cwd: session.cwd, env, spawnProcess: host.options.spawnProcess,
    mcpServers, ...(master ? { subscriptionOnly: true } : {}),
    ...(!creating ? { threadId: session.nativeId } : {}),
    ...codexReviewer(run, creating, Boolean(mcpServers?.tower_slack)),
    ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}),
    prompt: attachmentPrompt(resumption ?? run.prompt, attachments),
    ...(!master ? { continueGoal: () => host.goalMayContinue(run) } : {}),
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
    onStarted: (_turnId, startedAt) => {
      if (FINISHED.has(run.status)) return;
      started = true; run.startedAt = startedAt ?? new Date().toISOString(); host.changed(run);
    },
    onOutput: text => { if (!FINISHED.has(run.status)) host.append(run, text); },
    ...(codexReplies ? { onReply: (id: string, text: string, done: boolean) => { if (!FINISHED.has(run.status) && codexReplies.add(id, text, done)) host.notifyOutput(run); } } : {}),
    onQuestions: (id, questions) => { if (!FINISHED.has(run.status) && addAsked(run, id, questions)) host.changed(run); },
    onApproval: approval => { if (run.status === 'running') { run.approvals = [...(run.approvals || []), approval]; host.changed(run); } },
    onApprovalCancelled: id => {
      if (!run.approvals?.some(approval => approval.id === id)) return;
      run.approvals = run.approvals.filter(approval => approval.id !== id);
      if (!run.approvals.length) delete run.approvals;
      host.changed(run);
    },
    onDenied: denial => { if (!FINISHED.has(run.status) && recordDenial(run, denial)) host.changed(run); },
    onContinued: () => { if (!FINISHED.has(run.status) && run.denied) { delete run.denied; host.changed(run); } },
    // The adapter reports completion only after its native child has closed.
    // A run that completes without a turn (`/goal resume` with nothing to lift) has settled too.
    onFinished: result => { if (registered) end({ kind: 'codex', run, result, started, settled: started || result.status === 'completed' }); },
  });
  // Opening an adapter does not spawn. Admission can be cancelled during discovery.
  try { await host.prepareLaunch(run); } catch (error) { handle.close(); throw error; }
  return { kind: 'ready', open: () => liveCodex(handle, session.id), dispose: () => handle.close(), start: () => {
    registered = true; run.status = 'running'; run.output = ''; host.changed(run);
    // Initialization is independently cancellable and does not block unrelated sessions.
    void handle.start().catch(() => { handle.close(); });
  } };
}

/** What Tower's own Codex and the app's have in common as a live turn. */
export function codexTurn(adapter: CodexStdioRun | CodexBridgeRun, sessionId: string): Pick<LiveTurn, 'sessionId' | 'confirms' | 'canSteer' | 'steer' | 'stop'> {
  return { sessionId, confirms: true, canSteer: () => Boolean(adapter.canSteer?.() && adapter.steer), stop: () => adapter.cancel(),
    steer: ({ id, prompt, attachments }) => adapter.steer!({ id, prompt, ...(attachments ? { imagePaths: imagePaths(attachments) } : {}) }) };
}

function liveCodex(adapter: CodexStdioRun, sessionId: string): LiveTurn {
  return { ...codexTurn(adapter, sessionId), provider: 'codex', answer: (id, response) => adapter.respondToApproval(id, response),
    canApproveDenied: id => adapter.canApproveDenied?.(id) === true, ...(adapter.approveDenied ? { approveDenied: (id: string) => adapter.approveDenied!(id) } : {}),
    end: async () => {
      // best-effort: the adapter records an unconfirmed cancellation as the run's error.
      try { await adapter.cancel(); } catch { /* closed below whatever it answered */ } finally { adapter.close(); await adapter.done; }
    } };
}
