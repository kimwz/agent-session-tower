import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { isSavedRun } from '../../../server/runs/saved-state.js';
import { BackgroundTaskTracker, longLivedService } from '../../../server/runs/background-tasks.js';
import { ClaudeControl } from '../../../server/runs/claude-control.js';
import { CLAUDE_FINISH_RECHECK_MS } from '../../../server/runs/claude-turn.js';
import { RunManager } from './sql-fixture.js';
import { projectSessionStates } from '../../../server/sessions/snapshot.js';
import { WakeupTracker } from '../../../server/runs/wakeup.js';
import type { Run, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';
import { callTool, listTools, post } from '../../helpers/tool-endpoint.js';
import { CapabilityRegistry, handleMcpRequest } from '../../../server/api/mcp.js';
import { runToolResolver } from '../../../server/api/run-tools.js';
import type { TowerApi } from '../../../server/api/tower-api.js';
import { heldByTurn, turnTools } from '../../../server/api/turn-tools.js';
import { openToolEndpoint } from '../../../server/mcp/endpoint.js';
import { HOST_TODO_READ, HostTodoRequests, type HostTodoRequest } from '../../../server/todo/host-tools.js';
import type { HttpMcpServer, RunTools } from '../../../server/runs/session-mcp.js';
import { SECRET_CONNECTION_INSTRUCTIONS, SECRET_USE_INSTRUCTIONS } from '../../../server/secrets/notices.js';

const ID = '20000000-0000-4000-8000-000000000011';
const SESSION = `claude:${ID}`;

// A background task outlives the turn that started it. The fixture plays Claude: the first message gets `first`
// and a result, then `later` frames are sent on their own timers (`at`) or once the test releases them (`when`, see
// release()); any further message gets `onMessage` at once, then `reply` and a result. Each group of frames goes out
// in one write, so Tower never waits between frames Claude sends together. Released steps go out in the order they are
// listed, one per check: steps released together keep their order (a notice before the turn that takes it).
const PROVIDER = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
const sendAll = frames => { if (frames.length) process.stdout.write(frames.map(frame => JSON.stringify({ session_id: id, ...frame }) + '\\n').join('')); };
const log = entry => appendFileSync(process.env.LOG, JSON.stringify(entry) + '\\n');
const id = process.argv.slice(2).find(value => /^20000000-/.test(value));
let script = JSON.parse(process.env.SCRIPT);
if (script.recovered && readFileSync(process.env.LOG, 'utf8').includes('user')) script = script.recovered;
let turns = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') { send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } }); return; }
  if (message.type === 'control_response') { log({ answered: message.response.request_id, ...message.response.response }); return; }
  if (message.type !== 'user') return;
  log({ user: message.message.content[0].text });
  if (turns++ === 0) {
    send({ type: 'system', subtype: 'init', session_id: id, permissionMode: 'auto' });
    // A resumed process first takes the notices its predecessor left, in a turn of its own (\`before\`), and takes the
    // launch prompt only after it (once \`promptWhen\` is released, when given).
    sendAll(script.before ?? []);
    const begin = () => {
      // Claude replays the message it takes (--replay-user-messages), the launch prompt included (\`noPromptReplay\`: not).
      sendAll([...(script.noPromptReplay ? [] : [{ type: 'user', isReplay: true, uuid: message.uuid, parent_tool_use_id: null, message: message.message }]), ...script.first, ...(script.noResult ? [] : [{ type: 'result', is_error: false, result: 'first done' }])]);
      const fire = step => { sendAll(step.frames ?? []); if (step.exit) { if (step.stderr) process.stderr.write(step.stderr); process.exit(step.code ?? 0); } };
      const released = [];
      for (const step of script.later ?? []) if (step.when) released.push(step); else setTimeout(() => fire(step), step.at);
      if (released.length) {
        const check = setInterval(() => { if (!existsSync(process.env.LOG + '.' + released[0].when)) return; fire(released.shift()); if (!released.length) clearInterval(check); }, 5);
      }
    };
    if (!script.promptWhen) { begin(); return; }
    const waiting = setInterval(() => { if (!existsSync(process.env.LOG + '.' + script.promptWhen)) return; clearInterval(waiting); begin(); }, 5);
    return;
  }
  if (script.unacknowledgedReply) { sendAll([...(script.onMessage ?? []), { type: 'result', is_error: false, result: 'finished without replay' }]); return; }
  sendAll(script.onMessage ?? []);
  if (script.neverTaken) return;
  setTimeout(() => sendAll([{ type: 'user', isReplay: true, uuid: message.uuid, parent_tool_use_id: null, message: message.message },
    ...(script.reply ?? []), { type: 'result', is_error: false, result: 'reply done' }]), script.replyDelay ?? 0);
// Claude Code does not end while a background command runs, even with its input closed (lingerOnClose).
}).on('close', () => { log({ end: true }); if (!script.lingerOnClose) process.exit(0); });
`;

// Background work a run waits for whoever started it: a background agent, or a command that is not a long-lived
// service. A service (a dev server) never ends; only a run someone other than the owner reads waits for it.
const started = (taskId: string, extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_agent', description: 'Run the reviews', ...extra });
/** A background Bash command as Claude runs it: its tool use names the command, then its task starts. */
const bash = (taskId: string, command: string) => [
  { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: `tool-${taskId}`, name: 'Bash', input: { command, run_in_background: true } }] } },
  started(taskId, { task_type: 'local_bash', tool_use_id: `tool-${taskId}`, description: command })];
/** A long-lived service (a dev server): it never ends by itself. */
const service = (taskId: string) => bash(taskId, 'cd sample && python3 serve.py');
const notified = (taskId: string, status = 'completed') => ({ type: 'system', subtype: 'task_notification', task_id: taskId, status, summary: 'Background command "Run the reviews" completed (exit code 0)', output_file: '/tmp/reviews.out' });
const says = (text: string, id?: string) => ({ type: 'assistant', message: { ...(id ? { id } : {}), content: [{ type: 'text', text }] } });
// Claude replays each notice it takes into the conversation.
const takes = (taskId: string) => ({ type: 'user', isReplay: true, parent_tool_use_id: null, uuid: `replay-${taskId}`,
  message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n</task-notification>` } });
const result = { type: 'result', is_error: false, result: 'follow-up done' };

const fixtureSession: Session = { id: SESSION, nativeId: ID, provider: 'claude', title: 'Background fixture', cwd: '/fixture', project: 'fixture', status: 'completed', statusReason: '',
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };

async function fixture(script: Record<string, unknown>, options: { followUpMs?: number; waitMaxMs?: number; recoveryMs?: number; finishRecheckMs?: number; resolveRunTools?: ConstructorParameters<typeof RunManager>[0]['resolveRunTools'] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-background-'));
  const provider = join(directory, 'provider.mjs');
  const log = join(directory, 'provider.log');
  await writeFile(provider, PROVIDER);
  await writeFile(log, '');
  const session: Session = { ...fixtureSession, cwd: directory, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const manager = new RunManager({ getSession: id => id === SESSION ? session : undefined, refreshSessions: async () => {}, stateDir: join(directory, 'state'), pollMs: 20,
    // The storage thread answers in real time: a test that moves the fake clock by a turn's 15 s must not end its wait.
    fixtureLimits: { commandDeadlineMs: 120_000 },
    findExecutable: async provider => `/fixture/${provider}`, env: { LOG: log, SCRIPT: JSON.stringify(script) }, resolveRunTools: options.resolveRunTools,
    backgroundRecoveryMs: options.recoveryMs ?? 100, ...('finishRecheckMs' in options ? { claudeFinishRecheckMs: options.finishRecheckMs } : {}),
    backgroundFollowUpMs: options.followUpMs ?? 5000, backgroundWaitMaxMs: options.waitMaxMs ?? 30_000,
    spawnProcess: (_file, args, spawnOptions) => { const child = spawn(process.execPath, [provider, ...args], spawnOptions); children.push(child); return child; } });
  await manager.start();
  const entries = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { user?: string; end?: true; answered?: string; behavior?: string });
  /** Lets the provider send the `later` step whose `when` is `name`. */
  const release = (name: string) => writeFile(`${log}.${name}`, '');
  return { manager, entries, release, cleanup: async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); } };
}

const find = (manager: RunManager, id: string) => manager.list().find(run => run.id === id)!;
const settled = (manager: RunManager, id: string) => until(() => { const run = find(manager, id); return run && !['queued', 'running'].includes(run.status) ? run : undefined; }, 10_000);
/** The processes started so far and the Claude controls that drive them: the newest are the turn's under test. */
const children: ReturnType<typeof spawn>[] = [], controls: ClaudeControl[] = [];
const { start: startControl } = ClaudeControl.prototype;
mock.method(ClaudeControl.prototype, 'start', function (this: ClaudeControl, input: Record<string, unknown>) { controls.push(this); startControl.call(this, input); });
/** The turn's process and Claude control while it lives. */
const ownedTurn = (manager: RunManager, id: string) => manager.live.get(id) && { child: { stdin: children.at(-1)!.stdin! }, claude: controls.at(-1)! };
/**
 * Puts the turn's waits (the finish grace, Tower's follow-up notice, the background limit) on a fake clock from before
 * the turn starts: none can pass while the provider's frames are on their way, however slow the machine. The provider
 * process and the test's own waits (until) stay on the real clock.
 */
const fakeClock = (t: TestContext) => { t.mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => t.mock.timers.reset()); };
/**
 * Once the turn has read the result that follows `text` (the reply is shown and the turn is idle again), checks that
 * Tower sent Claude no other message than `prompt`, then moves the fake clock past the finish grace: input closes.
 */
async function endsAtGrace(t: TestContext, manager: RunManager, id: string, text: string, prompt: string, entries: () => Promise<{ user?: string }[]>) {
  const owned = await until(() => ownedTurn(manager, id));
  await until(() => owned.claude['turnIdle'] && find(manager, id).output.includes(text));
  assert.deepEqual((await entries()).flatMap(entry => entry.user ?? []), [prompt], 'Tower sent Claude nothing more');
  assert.equal(owned.child.stdin.writableEnded, false, 'input stays open within the grace');
  t.mock.timers.tick(CLAUDE_FINISH_RECHECK_MS);
  assert.equal(owned.child.stdin.writableEnded, true, 'input closes once the grace has passed');
  t.mock.timers.reset();
}

test('an unacknowledged private notice releases completed input after delivery settles', async t => {
  const f = await fixture({ first: [says('Working.')], noResult: true, unacknowledgedReply: true }, {
    resolveRunTools: () => ({ required: true, towerTools: 'attached', instructions: SECRET_USE_INSTRUCTIONS, servers: { tower_secrets: { command: '/fixture/secret-tool', args: [] } } }),
  });
  t.after(f.cleanup);
  const run = await f.manager.enqueue(SESSION, 'Use a fixture key', {}, { origin: { kind: 'owner' } });
  const { claude } = await until(() => ownedTurn(f.manager, run.id));
  await until(() => claude.canSteer());
  claude['options'].steerTimeoutMs = 30;
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, SESSION);
  const done = await settled(f.manager, run.id);
  assert.equal(done.status, 'completed');
  // Completion is observable before asynchronous notice/pump bookkeeping has fully settled.
  await until(() => !f.manager.busy());
  assert.equal(f.manager.busy(), false);
  assert.equal(f.manager.list().length, 1);
  assert.equal((await f.entries()).filter(entry => entry.user).length, 2);
  assert.equal((await f.entries()).at(-1)?.end, true);
});

test('a failed turn stays failed when all Claude then answers is a private notice of Tower', async t => {
  const f = await fixture({ first: [says('Working.')], noResult: true, onMessage: [{ ...result, is_error: true, errors: ['Model overloaded'] }], reply: [says('Noted.')] }, {
    resolveRunTools: () => ({ required: true, towerTools: 'attached', instructions: SECRET_USE_INSTRUCTIONS, servers: { tower_secrets: { command: '/fixture/secret-tool', args: [] } } }),
  });
  t.after(f.cleanup);
  const run = await f.manager.enqueue(SESSION, 'Use a fixture key', {}, { origin: { kind: 'owner' } });
  await until(() => find(f.manager, run.id).output.includes('Working.'));
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, SESSION);
  const done = await settled(f.manager, run.id);
  assert.match(done.output, /Noted\./);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /Model overloaded/);
});

test('a turn stays open while its background task runs and ends after Claude takes the result', async t => {
  // The notice and Claude's turn for it come as two writes, in that order.
  const { manager, entries, release, cleanup } = await fixture({ first: [started('bash-1'), says('I will report when the reviews finish.')],
    later: [{ when: 'notice', frames: [notified('bash-1')] }, { when: 'notice', frames: [takes('bash-1'), says('All seven reviews passed.'), result] }] },
  { finishRecheckMs: CLAUDE_FINISH_RECHECK_MS });
  t.after(cleanup);
  fakeClock(t);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const waiting = await until(() => find(manager, run.id).backgroundWait);
  assert.equal(waiting.tasks, 1);
  assert.equal(find(manager, run.id).status, 'running');
  assert.equal((await entries()).some(entry => entry.end), false, 'input must stay open while the task runs');
  await release('notice');
  await endsAtGrace(t, manager, run.id, 'All seven reviews passed.', 'Run the reviews', entries);
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.backgroundWait, undefined);
  assert.match(done.output, /I will report when the reviews finish\.[\s\S]*Waiting for 1 background task[\s\S]*All seven reviews passed\./);
  assert.deepEqual((await entries()).map(entry => entry.end ? 'end' : 'user'), ['user', 'end']);
});

test('tasks that finish and are taken inside the turn end it at its result as before', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('agent-1', { task_type: 'local_agent', is_backgrounded: false }), notified('agent-1'),
    started('bash-1'), notified('bash-1'), takes('bash-1'), says('Done.')] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Quick', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.doesNotMatch(done.output, /Waiting for/);
  assert.ok((await entries()).some(entry => entry.end));
});

test('a task that ends in the turn but whose notice comes after the result still keeps the turn open', async t => {
  const { manager, entries, release, cleanup } = await fixture({ first: [started('bash-1'), { type: 'system', subtype: 'task_updated', task_id: 'bash-1', patch: { status: 'completed' } }],
    later: [{ when: 'notice', frames: [notified('bash-1'), takes('bash-1'), says('Read the output.'), result] }] }, { finishRecheckMs: CLAUDE_FINISH_RECHECK_MS });
  t.after(cleanup);
  // Tower's follow-up wait starts at the first result, while the test still has to release the notice.
  fakeClock(t);
  const run = await manager.enqueue(SESSION, 'Run it', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, run.id).backgroundWait);
  await release('notice');
  await endsAtGrace(t, manager, run.id, 'Read the output.', 'Run it', entries);
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /Waiting for Claude to take the finished background work[\s\S]*Read the output\./);
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Run it', 'end']);
});

test('a foreground task moved to the background is followed from then on', async t => {
  const { manager, release, cleanup } = await fixture({ first: [started('bash-1', { is_backgrounded: false }), { type: 'system', subtype: 'task_updated', task_id: 'bash-1', patch: { is_backgrounded: true } }],
    later: [{ when: 'notice', frames: [notified('bash-1'), takes('bash-1'), says('Build finished.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Build', {}, { origin: { kind: 'owner' } });
  assert.equal((await until(() => find(manager, run.id).backgroundWait)).tasks, 1);
  await release('notice');
  assert.match((await settled(manager, run.id)).output, /Build finished\./);
});

test('Claude exiting while its background work runs is not reported as success', async t => {
  const { manager, cleanup } = await fixture({ first: [started('bash-1')], later: [{ at: 150, exit: true }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run it', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /exited before it took the results of background work/);
});

test('ambient, hidden and teammate tasks never hold a turn open', async t => {
  const { manager, cleanup } = await fixture({ first: [started('feed', { ambient: true }), started('mate', { task_type: 'in_process_teammate' }), started('hidden', { skip_transcript: true }),
    started('nested', { owned_by_subagent: true, ambient: true })] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Watch', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, run.id)).status, 'completed');
});

/** A background command a subagent started: Claude hands its notice to that subagent, never the main conversation. */
const childOf = (taskId: string, agent: string, extra: Record<string, unknown> = {}) => started(taskId, { task_type: 'local_bash', owned_by_subagent: true, parent_task_id: agent, ...extra });
const updated = (taskId: string, status: string) => ({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status } });

test("a background agent that stops while its own background work runs keeps the owner's run open until it reports", async t => {
  // Session 8a3303e6 on Claude Code 2.1.323: the agent started four reviews in the background and stopped; Claude
  // reported the agent completed ("waiting on its own background work"). Tower closed input, and Claude exited with the
  // reviews. When the work ends, Claude registers the agent again under the same id in the same write.
  const { manager, entries, release, cleanup } = await fixture({
    first: [started('agent-1'), childOf('review-1', 'agent-1'), childOf('review-2', 'agent-1'), updated('agent-1', 'completed'), notified('agent-1'), takes('agent-1'), says('The worker is waiting for its reviews.')],
    later: [{ when: 'reviews', frames: [updated('review-1', 'completed'), notified('review-1'), updated('review-2', 'completed'), notified('review-2'), started('agent-1')] },
      { when: 'report', frames: [updated('agent-1', 'completed'), notified('agent-1'), takes('agent-1'), says('The reviews passed.'), result] }] },
  { finishRecheckMs: CLAUDE_FINISH_RECHECK_MS });
  t.after(cleanup);
  fakeClock(t);
  const run = await manager.enqueue(SESSION, 'Fix it and review it', {}, { origin: { kind: 'owner' } });
  assert.equal((await until(() => find(manager, run.id).backgroundWait)).tasks, 2, 'the reviews hold the run');
  const owned = await until(() => ownedTurn(manager, run.id));
  await until(() => owned.claude['turnIdle'] && find(manager, run.id).output.includes('waiting for its reviews'));
  t.mock.timers.tick(CLAUDE_FINISH_RECHECK_MS);
  assert.equal(owned.child.stdin.writableEnded, false, 'input stays open while the reviews run');
  assert.equal(find(manager, run.id).status, 'running');
  await release('reviews');
  await until(() => find(manager, run.id).backgroundWait?.tasks === 1);
  t.mock.timers.tick(CLAUDE_FINISH_RECHECK_MS);
  assert.equal(owned.child.stdin.writableEnded, false, 'the resumed agent holds the run');
  assert.equal(find(manager, run.id).status, 'running');
  await release('report');
  await endsAtGrace(t, manager, run.id, 'The reviews passed.', 'Fix it and review it', entries);
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.doesNotMatch(done.output, /asking Claude to continue/, "the reviews' notices were the agent's, never handed to the main conversation");
});

test('when Claude does not pick up a finished task by itself, Tower hands it the notice', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('bash-1')], later: [{ at: 100, frames: [notified('bash-1')] }], reply: [says('Summarised the reviews.')] }, { followUpMs: 150 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /asking Claude to continue[\s\S]*Summarised the reviews\./);
  const log = await entries();
  assert.equal(log.length, 3);
  assert.match(log[1].user!, /Background work you started in this conversation has finished:\n- completed: Background command "Run the reviews" completed \(exit code 0\) \(output: \/tmp\/reviews\.out\)/);
  assert.ok(log[2].end);
});

test('Claude taking a notice by itself in a turn of its own, without replaying it, gets no second notice from Tower', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('bash-1')],
    later: [{ at: 100, frames: [notified('bash-1'), says('The checks passed.'), result] }] }, { followUpMs: 150 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the checks', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.doesNotMatch(done.output, /asking Claude to continue/);
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Run the checks', 'end']);
});

test('a notice the turn under way may have taken ends the turn quietly when Claude starts no turn for it', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('bash-1'), notified('bash-1'), says('Almost done.', 'reply-1')] }, { followUpMs: 150 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the checks', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.doesNotMatch(done.output, /asking Claude to continue/);
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Run the checks', 'end']);
});

test("Tower's notice holds the turn open until Claude takes it, even if another follow-up finishes first", async t => {
  // Another follow-up finishes as soon as Tower's notice arrives; Claude takes the notice only after it.
  const { manager, cleanup } = await fixture({ first: [started('bash-1')], onMessage: [says('Something else.'), result], replyDelay: 100, reply: [says('Summarised the reviews.')],
    later: [{ at: 20, frames: [notified('bash-1')] }] }, { followUpMs: 50 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /Something else\.[\s\S]*Summarised the reviews\./);
});

test("background work still running at the limit ends the owner's answered turn and keeps the work running", async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('review-1')], reply: [says('Still reviewing.')] }, { waitMaxMs: 200 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  // The turn answered; its process is kept, still working, so the session keeps showing as busy (see snapshot).
  assert.equal(done.status, 'completed');
  assert.equal(done.error, undefined);
  assert.match(done.output, /keeps running/);
  assert.equal(done.backgroundWait?.tasks, 1);
  assert.equal(done.backgroundWait?.work, 1);
  const shown = projectSessionStates([{ ...fixtureSession, status: 'idle' }], manager.list())[0];
  assert.equal(shown.status, 'working', 'the canvas keeps showing the conversation as busy');
  assert.equal(shown.statusReason, '백그라운드 작업 실행 중');
  // Closing input no longer ends Claude while its work runs; the process stays and takes the next message.
  assert.equal((await entries()).some(entry => entry.end), false);
  const next = await manager.enqueue(SESSION, 'How is it going?', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, next.id)).status, 'completed');
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Run the reviews', 'How is it going?']);
});

test('a failed turn without any error text still fails at the limit, its work kept', async t => {
  const { manager, cleanup } = await fixture({ first: [started('review-1')], noResult: true, later: [{ at: 10, frames: [{ type: 'result', is_error: true, errors: [] }] }] }, { waitMaxMs: 200 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /could not complete this turn/);
});

test('work others read ends at the limit together with its process', async t => {
  // A trigger's next event is another origin: a process kept for it could take no later run and would hold the
  // conversation, so it stops (closing input alone no longer ends Claude while the work runs).
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1')], lingerOnClose: true }, { waitMaxMs: 200 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the dev server', {}, { origin: { kind: 'trigger', triggerId: 'daily' }, unattended: true });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /background work did not finish/);
  assert.equal(ownedTurn(manager, run.id), undefined, 'the process was stopped');
  assert.deepEqual((await entries()).flatMap(entry => entry.user ?? []), ['Start the dev server']);
});

test("a master's message waits even for a service it started, like other work read by someone else", async t => {
  const { manager, release, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up; I will report when it stops.')],
    later: [{ when: 'done', frames: [notified('server-1'), takes('server-1'), says('All reviews passed.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' }, sender: 'master' });
  await until(() => find(manager, run.id).backgroundWait);
  assert.equal(find(manager, run.id).status, 'running');
  await release('done');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /All reviews passed\./);
});

test('Stop on a run whose process was kept ends that work and keeps the run\'s outcome', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, run.id)).status, 'completed');
  assert.equal(manager.keepsProcess(), true, 'the worker stays for it (idle shutdown)');
  await manager.cancel(run.id);
  await until(() => !ownedTurn(manager, run.id));
  assert.equal(manager.keepsProcess(), false);
  await until(() => !find(manager, run.id).backgroundWait);
  assert.equal(find(manager, run.id).status, 'completed');
  assert.deepEqual((await entries()).flatMap(entry => entry.user ?? []), ['Start the sample server']);
});

test('a forced update stops a kept process at its deadline and keeps the outcome of the run it served', async t => {
  const { manager, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, run.id)).status, 'completed');
  assert.ok(ownedTurn(manager, run.id));
  manager.beginUpdateDrain(Date.now() + 60_000, () => false);
  manager.driveUpdateDrain();
  assert.ok(ownedTurn(manager, run.id), 'kept until the deadline');
  manager.driveUpdateDrain(Date.now() + 61_000);
  await until(() => !ownedTurn(manager, run.id));
  await until(() => !manager.busy());
  assert.equal(find(manager, run.id).status, 'completed');
});

test('a run going into a kept process passes the launch gate first', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the dev server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, run.id)).status, 'completed');
  manager.setLaunchGate(item => item.prompt === 'Nightly check' ? 'The trigger was turned off before this run started, so it did not run.' : undefined);
  const next = await manager.enqueue(SESSION, 'Nightly check', {}, { origin: { kind: 'owner' } });
  const refused = await settled(manager, next.id);
  assert.equal(refused.status, 'cancelled');
  assert.match(refused.error ?? '', /turned off/);
  assert.deepEqual((await entries()).flatMap(entry => entry.user ?? []), ['Start the dev server']);
});

test('a failed turn whose server keeps running ends as an error and keeps the process for the next message', async t => {
  // Closing input would not end Claude while the server runs: the run must not wait for an exit that never comes.
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), { ...result, is_error: true, errors: ['Model overloaded'] }],
    noResult: true, lingerOnClose: true, reply: [says('Here is the answer.')] });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, first.id);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /Model overloaded/);
  const next = await manager.enqueue(SESSION, 'Try again', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, next.id)).status, 'completed');
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the sample server', 'Try again']);
});

/** Nine Bash requests at once: one more than the owner is shown, so the last waits for its turn. */
const asks = Array.from({ length: 9 }, (_, index) => ({ type: 'control_request', request_id: `ask-${index}`, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: `echo ${index}` }, tool_use_id: `use-${index}` } }));
const allRefused = async (entries: () => Promise<{ answered?: string; behavior?: string }[]>) => {
  const answers = await until(async () => { const all = (await entries()).filter(entry => entry.answered); return all.length === asks.length ? all : undefined; });
  assert.deepEqual(answers.map(entry => `${entry.answered} ${entry.behavior}`).sort(), asks.map(ask => `${ask.request_id} deny`));
};

test("a failed turn's open permission requests are refused, also those still waiting to be shown, so none holds back the next turn's", async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), ...asks, { ...result, is_error: true, errors: ['Model overloaded'] }],
    noResult: true, lingerOnClose: true });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, first.id)).status, 'error');
  assert.equal(find(manager, first.id).approvals, undefined, 'nothing is left that nobody can answer');
  await allRefused(entries);
});

test('requests asked for a run whose message Claude never took are refused with it', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up.')], onMessage: asks, neverTaken: true });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  await settled(manager, first.id);
  // A save under way would keep its real timer: the fake clock cannot clear it, and the process lives on for two minutes.
  await manager.table.flush();
  fakeClock(t);
  const next = await manager.enqueue(SESSION, 'Try again', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, next.id).approvals?.length === 8);
  t.mock.timers.tick(15_000);
  assert.match((await settled(manager, next.id)).error ?? '', /Delivery could not be confirmed/);
  assert.equal(find(manager, next.id).approvals, undefined);
  await allRefused(entries);
});

test("an owner's turn ends at its answer while a server it started keeps running, and the next messages are runs of their own", async t => {
  // Issue #234: the server never ends. The answer ends the run; the process stays, so the server is not killed.
  const { manager, entries, release, cleanup } = await fixture({ first: [...service('server-1'), says('The sample server is up on port 8770.')],
    reply: [says('Here is the answer.')], replyDelay: 150,
    later: [{ when: 'stopped', frames: [notified('server-1', 'killed'), takes('server-1'), says('The server stopped.'), result] }] });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, first.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /port 8770[\s\S]*1 background task keeps running/);
  assert.equal(done.output.includes('Waiting for'), false);
  assert.equal(projectSessionStates([{ ...fixtureSession, status: 'idle' }], manager.list())[0].status, 'idle', 'the conversation is not shown as working');
  assert.ok(ownedTurn(manager, first.id), 'the process is kept for the server');
  assert.equal((await entries()).some(entry => entry.end), false, 'input stays open: the server keeps running');

  for (const prompt of ['Is it still running?', 'Write the handover notes.']) {
    const next = await manager.enqueue(SESSION, prompt, {}, { origin: { kind: 'owner' } });
    // The process's tool credentials, issued for the first run, serve the run it serves now, while that run works.
    const serving = await until(() => { const run = manager.servingRun(first.id); return run?.id === next.id && run.status === 'running' ? run : undefined; });
    assert.equal(serving.sessionId, SESSION);
    const answered = await settled(manager, next.id);
    assert.equal(answered.status, 'completed');
    assert.equal(answered.steering, undefined, 'a turn of its own, not an insert');
    assert.match(answered.output, /Here is the answer\./);
    assert.match(answered.output, /keeps running/);
  }
  assert.equal(find(manager, first.id).output.includes('Here is the answer.'), false, "later answers are not the first run's output");
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the sample server', 'Is it still running?', 'Write the handover notes.']);

  // Claude reports the server's end by itself, in a turn no run waits for; then the process ends.
  const before = manager.list().map(run => [run.id, run.status, run.output]);
  await release('stopped');
  await until(async () => (await entries()).some(entry => entry.end));
  assert.deepEqual(manager.list().map(run => [run.id, run.status, run.output]), before);
  await until(() => manager.list().every(run => !run.backgroundWait));
});

test("a kept process's tool credentials serve the run it serves now, and open nothing once the process has ended", async t => {
  // The second answer is never sent: the test looks while that run works, then stops it.
  let manager!: RunManager, tools: RunTools | undefined;
  const actors: unknown[] = [];
  const api = { call: async (...args: unknown[]) => { actors.push(args[2]); return {}; }, toolOperations: async () => undefined } as unknown as TowerApi;
  const runs = { servingRun: (id: string) => manager.servingRun(id), holdsProcess: (id: string) => manager.holdsProcess(id) };
  const capabilities = new CapabilityRegistry(heldByTurn(runs)), context = { api, capabilities, run: runs.servingRun };
  const served = turnTools({ stateDir: '/unused', context, hostTodo: new HostTodoRequests({ run: runs.servingRun, excluded: async () => false }), ask: (credential, body) => handleMcpRequest(context, credential, body) });
  const endpoint = await openToolEndpoint(served.open);
  t.after(async () => { await endpoint.close(); served.close(); });
  const resolver = runToolResolver({ stateDir: '/unused', runs: { sessionOrigin: () => undefined }, endpoint, capabilities, browsers: () => ({ playwright: false, claudeInChrome: false }) });
  const f = await fixture({ first: [...service('server-1'), says('The sample server is up.')], replyDelay: 600_000 }, { resolveRunTools: (run, session) => tools ??= resolver(run, session) });
  t.after(f.cleanup);
  manager = f.manager;
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, first.id)).status, 'completed');
  const server = (name: string) => tools!.servers![name] as HttpMcpServer;
  assert.ok((await listTools(server('tower_todos'))).length, 'the process is kept, so its tools still answer');
  const next = await manager.enqueue(SESSION, 'Is it still running?', {}, { origin: { kind: 'owner' } });
  await until(() => manager.servingRun(first.id)?.id === next.id && find(manager, next.id).status === 'running');
  assert.deepEqual(await callTool(server('tower'), 'sessions_list'), { value: {} });
  assert.deepEqual(actors, [{ kind: 'agent', via: 'mcp', sessionId: SESSION, runId: next.id }], 'as the run the process serves now');
  await manager.cancel(next.id);
  await until(() => !ownedTurn(manager, next.id));
  for (const name of Object.keys(tools!.servers!)) assert.equal((await post(server(name), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 403, name);
});

test("stopping a kept process ends its tool credentials at once, not when the process has gone", async t => {
  const { manager, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up.')] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the server', {}, { origin: { kind: 'owner' } });
  await settled(manager, run.id);
  const held = heldByTurn(manager), capability = { kind: 'owner-run' as const, runId: run.id, sessionId: SESSION };
  assert.equal(held(capability), true);
  const stopping = manager.cancel(run.id);
  assert.ok(ownedTurn(manager, run.id), 'its process is still there');
  assert.equal(held(capability), false);
  await stopping;
});

test('work Claude starts in a turn of its own in a kept process shows its conversation as busy until it ends', async t => {
  const { manager, release, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up.')],
    later: [{ when: 'build', frames: [says('Rebuilding.'), ...bash('build-1', 'npm run build')] },
      { when: 'built', frames: [notified('build-1'), takes('build-1'), says('Built.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the server', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.backgroundWait?.work, 0, 'a server alone is not work');
  const status = () => projectSessionStates([{ ...fixtureSession, status: 'idle' }], manager.list())[0].status;
  assert.equal(status(), 'idle');
  await release('build');
  await until(() => find(manager, run.id).backgroundWait?.work === 1);
  assert.equal(find(manager, run.id).backgroundWait?.tasks, 2, 'the server and the build');
  assert.equal(status(), 'working');
  await release('built');
  await until(() => find(manager, run.id).backgroundWait?.work === 0);
  assert.equal(status(), 'idle');
});

test('work Claude starts after its run ended with nothing left also shows its conversation as busy', async t => {
  // The limit comes while Tower's notice is still unanswered: the run ends with no task left. Claude then takes the
  // notice and starts a build.
  const { manager, release, cleanup } = await fixture({ first: [started('review-1'), notified('review-1')], replyDelay: 60_000, lingerOnClose: true,
    later: [{ when: 'build', frames: [says('One more build.'), ...bash('build-1', 'npm run build')] }] }, { followUpMs: 20, waitMaxMs: 300 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.backgroundWait, undefined);
  await release('build');
  await until(() => find(manager, run.id).backgroundWait?.work === 1);
  assert.equal(projectSessionStates([{ ...fixtureSession, status: 'idle' }], manager.list())[0].status, 'working');
});

test("a master's message in a process kept for the owner's server still fails at the limit", async t => {
  const { manager, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up.')], onMessage: [started('review-1')] }, { waitMaxMs: 200 });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, first.id)).status, 'completed');
  const next = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' }, sender: 'master' });
  const done = await settled(manager, next.id);
  assert.equal(done.status, 'error');
  assert.match(done.error ?? '', /background work did not finish/);
});

test('a run others read waits even for a service it started, as before', async t => {
  const { manager, release, cleanup } = await fixture({ first: [...service('server-1'), says('The server is up; I will report when it stops.')],
    later: [{ when: 'done', frames: [notified('server-1'), takes('server-1'), says('All reviews passed.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'trigger', triggerId: 'daily' }, unattended: true });
  const waiting = await until(() => find(manager, run.id).backgroundWait);
  assert.equal(waiting.tasks, 1);
  assert.equal(find(manager, run.id).status, 'running');
  await release('done');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /All reviews passed\./);
});

test('a run that cannot go into a kept process waits for it instead of starting a second Claude', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')] });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Start the sample server', {}, { origin: { kind: 'owner' } });
  assert.equal((await settled(manager, first.id)).status, 'completed');
  const other = await manager.enqueue(SESSION, 'Nightly check', {}, { origin: { kind: 'trigger', triggerId: 'daily' }, unattended: true });
  await until(() => /still runs background work/.test(find(manager, other.id).output));
  assert.equal(find(manager, other.id).status, 'queued');
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the sample server']);
});

test("a kept process takes a controlling Tower's work for any todo, and its tools ask about the one it works on now", async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')], reply: [says('Here is the answer.')] });
  t.after(cleanup);
  const origin = { kind: 'owner' as const, controllerId: 'c'.repeat(32) };
  const work = async (prompt: string, todo?: string) => {
    const run = await manager.enqueue(SESSION, prompt, {}, { origin, ...(todo ? { hostTodo: { assignment: randomUUID(), todo } } : {}) });
    assert.equal((await settled(manager, run.id)).status, 'completed', prompt);
    return run;
  };
  const first = await work('Start the sample server', 'issue');
  const requests = new HostTodoRequests({ run: id => manager.servingRun(id), excluded: async () => false });
  // The process keeps the tools of the run it was started for.
  const read = () => requests.bridge(first.id, () => true).callTool(HOST_TODO_READ, {}) as Promise<unknown>;
  const asksAs = async (run: Run) => {
    const asked = read();
    const [request] = (await requests.relay('poll', origin.controllerId) as { requests: HostTodoRequest[] }).requests;
    assert.deepEqual([request!.assignment, request!.run], [run.hostTodo!.assignment, run.id]);
    await requests.relay('answer', origin.controllerId, request!.id, { result: {} });
    await asked;
  };
  await asksAs(await work('Go on', 'issue'));
  await work('What is the port?');
  await assert.rejects(read(), /not given to you for a todo/, 'a message for no todo has none, though the process was given one');
  await asksAs(await work('And the rest', 'issue'));
  await asksAs(await work('Fix the other one', 'other'));
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the sample server', 'Go on', 'What is the port?', 'And the rest', 'Fix the other one'], 'all in the one process');
});

test("a process kept after an ordinary message takes a controlling Tower's first work for a todo", async t => {
  const { manager, entries, cleanup } = await fixture({ first: [...service('server-1'), says('Server up.')], reply: [says('Here is the answer.')] });
  t.after(cleanup);
  const origin = { kind: 'owner' as const, controllerId: 'c'.repeat(32) };
  assert.equal((await settled(manager, (await manager.enqueue(SESSION, 'Start the sample server', {}, { origin })).id)).status, 'completed');
  const run = await manager.enqueue(SESSION, 'Fix the issue', {}, { origin, hostTodo: { assignment: randomUUID(), todo: 'issue' } });
  assert.equal((await settled(manager, run.id)).status, 'completed');
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the sample server', 'Fix the issue']);
});

test("the owner's next message goes straight into a turn that only waits for background work", async t => {
  const { manager, entries, release, cleanup } = await fixture({ first: [started('bash-1')], reply: [says('Here is the status so far.')],
    later: [{ when: 'reviews', frames: [notified('bash-1'), takes('bash-1'), says('Reviews finished.'), result] }] });
  t.after(cleanup);
  const first = await manager.enqueue(SESSION, 'Run the reviews', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, first.id).backgroundWait);
  const second = await manager.enqueue(SESSION, 'How is it going?', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, second.id).steering?.state === 'delivered');
  await until(() => find(manager, first.id).output.includes('Here is the status so far.'));
  // Still waiting for the task after answering.
  await until(() => find(manager, first.id).backgroundWait);
  await release('reviews');
  const done = await settled(manager, first.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /Reviews finished\./);
  assert.equal((await settled(manager, second.id)).status, 'completed');
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Run the reviews', 'How is it going?', 'end']);
});

test('the tracker follows each task from start to the notice Claude takes', () => {
  const tracker = new BackgroundTaskTracker();
  assert.equal(tracker.observe(started('a')), 'started');
  assert.equal(tracker.observe(started('a')), undefined);
  assert.equal(tracker.observe(started('b')), 'started');
  assert.equal(tracker.observe(started('f', { is_backgrounded: false })), undefined);
  assert.equal(tracker.runningCount, 2);
  assert.equal(tracker.observe({ type: 'system', subtype: 'task_updated', task_id: 'a', patch: { status: 'running' } }), undefined);
  assert.equal(tracker.observe({ type: 'system', subtype: 'task_updated', task_id: 'a', patch: { status: 'completed' } }), 'ended');
  // The notification after the update adds what the update lacked, without ending the task twice.
  assert.equal(tracker.observe(notified('a')), undefined);
  assert.equal(tracker.observe(notified('unknown')), undefined);
  assert.equal(tracker.observe(notified('f')), undefined);
  assert.deepEqual([tracker.runningCount, tracker.unreadCount, tracker.outstanding], [1, 1, 2]);
  tracker.observeReplay({ message: { content: [{ type: 'text', text: '<task-notification><task-id>ab</task-id></task-notification>' }] } });
  assert.equal(tracker.unreadCount, 1, 'another id does not count');
  assert.equal(tracker.observe(notified('b', 'killed')), 'ended');
  assert.deepEqual(tracker.takeUnread(), [
    { status: 'completed', summary: 'Background command "Run the reviews" completed (exit code 0)', outputFile: '/tmp/reviews.out' },
    { status: 'killed', summary: 'Background command "Run the reviews" completed (exit code 0)', outputFile: '/tmp/reviews.out' }]);
  assert.equal(tracker.outstanding, 0);
  tracker.observe(started('c'));
  tracker.observe(notified('c'));
  tracker.observeReplay(takes('c'));
  assert.equal(tracker.outstanding, 0);
});

test('a model reply that starts after a task ended takes its notice; one starting right after the end settles it only with the next', () => {
  let now = 0;
  const tracker = new BackgroundTaskTracker({ now: () => now });
  tracker.observe(started('a'));
  tracker.observeReply('m1');
  tracker.observe(notified('a'));
  tracker.observeReply('m1');
  assert.equal(tracker.unreadCount, 1, 'the reply under way when it ended did not take it');
  now += 2000;
  tracker.observeReply('m2');
  assert.equal(tracker.unreadCount, 1, 'a reply this close may have been requested before the notice was queued');
  tracker.observeReply('m3');
  assert.equal(tracker.outstanding, 0);
  tracker.observe(started('b'));
  tracker.observe(notified('b'));
  now += 60_000;
  tracker.observeReply('m4');
  assert.equal(tracker.outstanding, 0, 'a reply starting well after the end had it');
  tracker.observe(started('c'));
  tracker.observe(notified('c'));
  now += 1000;
  tracker.observeReply('m5');
  assert.deepEqual(tracker.takeUnread(), [], 'Tower does not hand over a notice a reply may have taken');
  tracker.observe(started('d'));
  tracker.observe(notified('d'));
  tracker.observeTurnStart();
  assert.equal(tracker.outstanding, 0, 'a turn Claude starts by itself takes every queued notice');
});

test("a wakeup is dropped only when Claude's own timer delivered it in the kept-open process", () => {
  let now = 1_000_000;
  const schedule = (prompt: string) => {
    const wakeups = new WakeupTracker(1000, () => now);
    wakeups.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'ScheduleWakeup', input: { delaySeconds: 600, prompt } }] } });
    wakeups.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'Scheduled (in 600s).' }] } });
    return wakeups;
  };
  const plain = schedule('Check again.');
  plain.observeReplay('<task-notification><task-id>a</task-id></task-notification>');
  plain.observeReplay('How is it going?');
  assert.ok(plain.pending, 'other follow-ups keep it');
  plain.observeReplay('Check again.');
  assert.equal(plain.pending, undefined);
  const loop = schedule('<<autonomous-loop-dynamic>>');
  loop.observeReplay('Loop instructions');
  assert.ok(loop.pending, 'before its time nothing is the wakeup');
  now += 600_000;
  loop.observeReplay('[Agent Session Tower] Background work you started has finished.');
  assert.ok(loop.pending);
  loop.observeReplay('Loop instructions');
  assert.equal(loop.pending, undefined);
});


test('without a test grace a turn waits the production 250 ms for bookends in a later chunk before it ends', async t => {
  assert.equal(CLAUDE_FINISH_RECHECK_MS, 250);
  // Named but undefined: the run manager falls back to CLAUDE_FINISH_RECHECK_MS, as in production. The grace runs on a
  // fake clock from before the turn starts, and is counted from the result's own time, so that clock tells the time too;
  // the provider process stays real.
  const { manager, entries, cleanup } = await fixture({ first: [says('Done.')] }, { finishRecheckMs: undefined });
  t.after(cleanup);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const run = await manager.enqueue(SESSION, 'Quick', {}, { origin: { kind: 'owner' } });
  // The result has been read (the grace starts in the same step).
  const owned = await until(() => ownedTurn(manager, run.id)?.claude['turnIdle'] && ownedTurn(manager, run.id));
  t.mock.timers.tick(249);
  assert.equal(owned.child.stdin.writableEnded, false, 'input stays open within the grace');
  t.mock.timers.tick(1);
  assert.equal(owned.child.stdin.writableEnded, true, 'input closes once the grace has passed');
  t.mock.timers.reset();
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.ok((await entries()).some(entry => entry.end));
});

test('a task start arriving after the result keeps input open', async t => {
  // The finish grace runs on a fake clock from before the turn starts, so it cannot pass while the late start is on its
  // way, however slow the machine; the start is sent only once the result has been read.
  const { manager, release, cleanup } = await fixture({ first: [says('Waiting for review.')], later: [
    { when: 'start', frames: [started('late')] },
    { when: 'review', frames: [notified('late'), takes('late'), says('Review complete.'), result] },
  ] }, { finishRecheckMs: CLAUDE_FINISH_RECHECK_MS });
  t.after(cleanup);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const run = await manager.enqueue(SESSION, 'Review');
  const owned = await until(() => ownedTurn(manager, run.id)?.claude['turnIdle'] && ownedTurn(manager, run.id));
  await release('start');
  assert.equal((await until(() => find(manager, run.id).backgroundWait)).tasks, 1);
  // Well past the grace: the started task keeps input open.
  t.mock.timers.tick(CLAUDE_FINISH_RECHECK_MS * 4);
  assert.equal(owned.child.stdin.writableEnded, false, 'the late task keeps input open');
  await release('review');
  // The follow-up's result has been read (its reply is shown and the turn is idle again): only then does the clock move,
  // so no other wait (the follow-up's or the background limit) can pass meanwhile.
  await until(() => owned.claude['turnIdle'] && find(manager, run.id).output.includes('Review complete'));
  t.mock.timers.tick(CLAUDE_FINISH_RECHECK_MS);
  assert.equal(owned.child.stdin.writableEnded, true, 'the turn ends after its grace');
  t.mock.timers.reset();
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /Review complete/);
});

test('a subagent result cannot close the parent input', async t => {
  const { manager, cleanup } = await fixture({ noResult: true,
    first: [{ ...result, parent_tool_use_id: 'agent-tool' }],
    later: [{ at: 400, frames: [says('Parent finished.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Delegate');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /Parent finished/);
});

test('unexpected exit before a result resumes proven unfinished work with the same owner authority', async t => {
  const { manager, entries, cleanup } = await fixture({ noResult: true, first: [started('review'), says('Waiting.')],
    later: [{ at: 50, exit: true, code: 1, stderr: 'fixture unexpected exit' }],
    recovered: { first: [says('Read the existing review. Work completed.')] } });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Review', { model: 'opus', effort: 'high' }, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'error');
  assert.match(done.error!, /fixture unexpected exit/);
  assert.match(done.output, /code=1.*result=false.*inputClosedByTower=false/);
  const recovery = await until(() => manager.list().find(item => item.scheduled?.afterRunId === run.id));
  assert.deepEqual([recovery.origin, recovery.model, recovery.effort, recovery.scheduled?.backgroundRecoveryAttempt], [{ kind: 'owner' }, 'opus', 'high', 1]);
  assert.equal((await settled(manager, recovery.id)).status, 'completed');
  assert.match((await entries())[1].user!, /First inspect existing output files/);
});

test('repeated unexpected exits stop after three persisted recovery attempts', async t => {
  const { manager, cleanup } = await fixture({ noResult: true, first: [started('review')], later: [{ at: 20, exit: true, code: 1 }] }, { recoveryMs: 10 });
  t.after(cleanup);
  await manager.enqueue(SESSION, 'Review', {}, { origin: { kind: 'owner' } });
  const last = await until(() => manager.list().find(run => run.scheduled?.backgroundRecoveryAttempt === 3 && run.status === 'error'), 10_000);
  assert.match(last.output, /stopped after three attempts/);
  assert.equal(manager.list().length, 4);
  assert.equal(manager.list().some(run => run.status === 'queued' || run.status === 'running'), false);
});

test('owner cancellation and a background wait timeout never schedule recovery', async t => {
  for (const stop of [false, true]) {
    const { manager, cleanup } = await fixture({ first: [started('review')] }, { waitMaxMs: stop ? 30_000 : 50 });
    t.after(cleanup);
    const run = await manager.enqueue(SESSION, 'Review', {}, { origin: { kind: 'owner' } });
    await until(() => find(manager, run.id).backgroundWait);
    if (stop) await manager.cancel(run.id);
    await settled(manager, run.id);
    assert.equal(manager.list().length, 1);
  }
});

test('a newer owner instruction supersedes queued recovery', async t => {
  const { manager, cleanup } = await fixture({ first: [started('review')], later: [{ at: 30, exit: true }], recovered: { first: [says('New request handled.')] } }, { recoveryMs: 60_000 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Review', {}, { origin: { kind: 'owner' } });
  await settled(manager, run.id);
  const recovery = manager.list().find(item => item.scheduled)!;
  assert.ok(recovery);
  const newer = await manager.enqueue(SESSION, 'Different instruction', {}, { origin: { kind: 'owner' } });
  assert.equal(find(manager, recovery.id).status, 'cancelled');
  assert.equal((await settled(manager, newer.id)).status, 'completed');
});


test('recovery attempt limits survive saved-state validation', () => {
  const run = { id: '30000000-0000-4000-8000-000000000001', sessionId: SESSION, prompt: 'Resume', status: 'queued',
    createdAt: new Date().toISOString(), output: '', scheduled: { at: new Date().toISOString(),
      afterRunId: '30000000-0000-4000-8000-000000000002', backgroundRecoveryAttempt: 3 } };
  assert.equal(isSavedRun(JSON.parse(JSON.stringify(run))), true);
  for (const attempt of [0, 4, -1, 1.5, '1']) {
    assert.equal(isSavedRun({ ...run, scheduled: { ...run.scheduled, backgroundRecoveryAttempt: attempt } }), false);
  }
});

test('an explicit provider error or a pending approval is never retried', async t => {
  for (const script of [
    { first: [started('review'), { ...result, is_error: true, errors: ['Access refused'] }], noResult: true },
    { first: [started('review'), { type: 'control_request', request_id: 'approve', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'fixture' } } }], noResult: true, later: [{ at: 100, exit: true, code: 1 }] },
  ]) {
    const { manager, cleanup } = await fixture(script);
    t.after(cleanup);
    const run = await manager.enqueue(SESSION, 'Review', {}, { origin: { kind: 'owner' } });
    assert.equal((await settled(manager, run.id)).status, 'error');
    assert.equal(manager.list().length, 1);
  }
});


test('a repeated result is not evidence that Claude consumed a pending task notice', async t => {
  const { manager, entries, cleanup } = await fixture({ first: [started('review')],
    later: [{ at: 50, frames: [notified('review'), result] }], reply: [says('Read the review.')] }, { followUpMs: 100 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Review');
  assert.equal((await settled(manager, run.id)).status, 'completed');
  assert.match((await entries())[1].user!, /Background work you started/);
  assert.match(find(manager, run.id).output, /Read the review/);
});

test('only clearly long-lived services count as services; agent CLIs, builds and anything unsure are work', () => {
  for (const command of ['npm run dev', 'pnpm dev', 'yarn start', 'bun run preview', 'npx vite --port 5173', 'vite', 'next dev -p 3000',
    'python3 -m http.server 8770', 'cd sample && python3 serve.py', 'node ./scripts/dev-server.mjs', 'uvicorn app:app --reload',
    'python manage.py runserver', 'flask run', 'bundle exec rails s', 'php -S 0.0.0.0:8000', 'docker compose up', 'tail -f log.txt',
    'tsc --watch', 'nodemon index.js', 'npx serve dist', 'python3 -m uvicorn app:app', '.venv/bin/python3 -m http.server 8000',
    './node_modules/.bin/vite --port 5173', 'gunicorn app:app', 'PORT=8795 node bin/agent-session-tower.mjs run --port 8795 --state-dir /tmp/s --no-open',
    'cd sample && nohup python3 serve.py > serve.log 2>&1', 'rm -rf /tmp/t; mkdir -p /tmp/t/home; cd x && node bin/agent-session-tower.mjs run --port 8795',
    'pkill -f x; sleep 0.5; cd d && exec python3 -m http.server 8765', 'npm run build 2>&1 | tail -1 && node bin/agent-session-tower.mjs run --port 8796',
    'source .venv/bin/activate && python -m http.server', 'npm run dev 2>&1 | tee dev.log', 'cd app && npm i && npm run dev',
    'kubectl port-forward svc/db 5432:5432', 'ngrok http 3000', 'tsx watch src/index.ts', 'cd "my app" && npm run dev', 'T=/tmp/x; mkdir -p $T && npm run dev', 'npm run dev>dev.log 2>&1', 'npm run dev>>dev.log 2>&1', 'python3 -m http.server 8000</dev/null', 'export NODE_ENV=development && npm run dev']) assert.equal(longLivedService(command), true, command);
  for (const command of ['codex exec --ephemeral -m gpt-6.1-sol "start the server on 8080" < /dev/null', 'claude -p --no-session-persistence < prompt.md',
    'cd game && codex exec "run npm run dev and check"', 'npm test', 'npm run build', 'pytest -x', 'sleep 300', 'docker compose up -d',
    'make reviews', './run-reviews.sh', 'npm run typecheck', 'python3 train.py', "printf 'npm run dev'; npm run build",
    'echo "start with: npm run dev" && npm test', 'jest --watch=false', 'npx vite build', 'vite build --mode production',
    'pip install uvicorn && pytest', 'npm test || npm run dev', 'npm run build || python3 -m http.server 8000', 'npm run dev"-check"',
    'docker compose up "--exit-code-from" tests', 'python3 server.py "migrate"', 'tail -f "--pid=123" run.log', 'tail --pid=1 -f run.log',
    'pip install \\\n  fastapi \\\n  uvicorn', 'npm test # build; npm run dev', 'ssh host mysql -N -e "select 1"', 'npm run dev & RESULT=$(pytest)', 'npm run dev & RESULT="$(pytest)"', 'npm run dev # local only',
    "npm run dev & # it's up\ncurl 'x'", "cd app && npm start &\n# don't race the server\nsleep 10 && npx playwright test --grep 'login'",
    'npm run dev\\\n-check', 'docker compose up --exit-code-\\\nfrom tests', "npm run dev & echo 'unbalanced", "npm run dev & echo it\\'s; pytest; echo that\\'s", 'npm run dev & echo <(pytest)', 'bash build-server.sh', 'node scripts/build-server.mjs', 'python3 setup-server.py', 'sh server.sh stop',
    'python3 server.py migrate', 'npm test --watch', 'argo submit wf.yaml --watch', 'tail -f --pid=123 run.log', 'tail -f run.log --pid 123', 'npm run dev2>dev.log 2>&1', 'npm run dev2>>dev.log 2>&1', 'npm run dev & source ./run-tests.sh', 'npm run dev >dev.log 2>&1 & npm test', 'npm run dev-check', 'npm run start:test',
    'docker compose up --exit-code-from tests', 'docker compose up --wait', 'gh pr checks 236 --watch', 'kubectl rollout status deploy/app --watch',
    'python observe.py', 'python scripts/test_server.py', 'bash scripts/deploy-server.sh', 'node scripts/check-server.mjs', 'npx vite --mode production build', 'rg -- --watch server && npm test', 'pytest tests/test_server.py', 'cat > notes.md <<EOF\nnpm run dev\nEOF',
    `${'x'.repeat(2100)} && npm run dev`, `npm run dev <<'EOF'\n${'prompt '.repeat(700)}\nEOF\ncodex exec -`]) assert.equal(longLivedService(command), false, command);
});

test("an orchestrator's background agent workers hold the owner's run; a server started beside them does not", async t => {
  // Session 9f383bba on 1.182.0: five `codex exec` workers and a sample server; the run must wait for the workers only.
  const { manager, entries, release, cleanup } = await fixture({
    first: [...bash('worker-1', 'codex exec --ephemeral -m gpt-6-astra "Build the props" < /dev/null'), ...service('server-1'), says('The worker is running.')],
    later: [{ when: 'worker', frames: [notified('worker-1'), takes('worker-1'), says('The props are done.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Build the props with a worker', {}, { origin: { kind: 'owner' } });
  const waiting = await until(() => find(manager, run.id).backgroundWait);
  assert.equal(waiting.tasks, 1, 'waits for the worker, not the server');
  assert.equal(find(manager, run.id).status, 'running');
  await release('worker');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /The props are done\.[\s\S]*1 background task keeps running/);
  assert.ok(ownedTurn(manager, run.id), 'the server keeps running in the kept process');
  assert.equal((await entries()).some(entry => entry.end), false);
});

test('a background command Tower did not see is waited for', async t => {
  const { manager, release, cleanup } = await fixture({ first: [started('unknown-1', { task_type: 'local_bash', tool_use_id: 'missing' })],
    later: [{ when: 'done', frames: [notified('unknown-1'), takes('unknown-1'), says('Done.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Run it', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, run.id).backgroundWait);
  assert.equal(find(manager, run.id).status, 'running');
  await release('done');
  assert.equal((await settled(manager, run.id)).status, 'completed');
});

test("a subagent's Bash call does not decide what a main-conversation task is", async t => {
  // The subagent ran a server command with the same tool use id shape; the task the main conversation started is work.
  const { manager, release, cleanup } = await fixture({
    first: [{ type: 'assistant', parent_tool_use_id: 'agent-1', message: { content: [{ type: 'tool_use', id: 'tool-shared', name: 'Bash', input: { command: 'npm run dev' } }] } },
      started('build-1', { task_type: 'local_bash', tool_use_id: 'tool-shared' })],
    later: [{ when: 'done', frames: [notified('build-1'), takes('build-1'), says('Built.'), result] }] });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Build it', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, run.id).backgroundWait);
  assert.equal(find(manager, run.id).status, 'running');
  await release('done');
  assert.equal((await settled(manager, run.id)).status, 'completed');
});

test('the tracker classifies each task by its own Bash call, in any order, and monitors as work', () => {
  const tracker = new BackgroundTaskTracker();
  const call = (id: string, command: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  tracker.observe(call('t-server', 'npm run dev'));
  tracker.observe(call('t-worker', 'codex exec "fix it" < /dev/null'));
  // A Monitor is its own tool, not a Bash call: what it runs is never looked at.
  tracker.observe({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't-feed', name: 'Monitor', input: { command: 'tail -f app.log' } }] } });
  // Started in the other order; the feed is a Monitor's.
  tracker.observe(started('worker', { task_type: 'local_bash', tool_use_id: 't-worker' }));
  tracker.observe(started('server', { task_type: 'local_bash', tool_use_id: 't-server' }));
  tracker.observe(started('feed', { task_type: 'local_bash', tool_use_id: 't-feed' }));
  assert.equal(tracker.holding(false), 2, 'the worker and the monitor');
  assert.equal(tracker.holding(true), 3);
  // A persistent monitor never ends by itself.
  tracker.observe({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't-watch', name: 'Monitor', input: { command: 'tail -f a.log', persistent: true } }] } });
  tracker.observe(started('watch', { task_type: 'local_bash', tool_use_id: 't-watch' }));
  assert.equal(tracker.holding(false), 2);
  // A foreground server moved to the background keeps its kind.
  tracker.observe(call('t-fg', 'python3 -m http.server 8000'));
  tracker.observe(started('fg', { task_type: 'local_bash', tool_use_id: 't-fg', is_backgrounded: false }));
  tracker.observe({ type: 'system', subtype: 'task_updated', task_id: 'fg', patch: { is_backgrounded: true } });
  assert.equal(tracker.holding(false), 2);
  assert.equal(tracker.holding(true), 5);
  // A task whose call comes after it started stays work.
  tracker.observe(started('late', { task_type: 'local_bash', tool_use_id: 't-late' }));
  tracker.observe(call('t-late', 'npm run dev'));
  assert.equal(tracker.holding(false), 3);
});

test("a subagent's background work holds until it ends and leaves no notice for the main conversation", () => {
  const tracker = new BackgroundTaskTracker();
  tracker.observe(started('agent'));
  assert.equal(tracker.observe(childOf('child', 'agent')), 'started');
  assert.equal(tracker.observe(updated('agent', 'completed')), 'ended');
  assert.deepEqual([tracker.runningCount, tracker.holding(false), tracker.unreadCount], [1, 1, 1]);
  tracker.observeReplay(takes('agent'));
  assert.equal(tracker.observe(updated('child', 'completed')), 'ended');
  assert.equal(tracker.observe(notified('child')), undefined, 'its notification after the update changes nothing');
  assert.deepEqual([tracker.outstanding, tracker.detachedCount], [0, 0]);
  assert.deepEqual(tracker.takeUnread(), []);
  // Claude registers the agent again once its work reports.
  assert.equal(tracker.observe(started('agent')), 'started');
  // Kept by a process no run waits for any more, it ends without a notice to drop.
  tracker.observe(childOf('child-2', 'agent'));
  tracker.detach();
  assert.equal(tracker.detachedCount, 2);
  assert.equal(tracker.observe(notified('child-2', 'killed')), 'ended');
  assert.deepEqual([tracker.detachedCount, tracker.detachedUnreadCount], [1, 0]);
});

test("a subagent's own Bash calls decide what its tasks are, and only its", () => {
  const tracker = new BackgroundTaskTracker();
  const call = (id: string, command: string, parent: string | null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  tracker.observe(call('t-dev', 'npm run dev', 'agent-call'));
  tracker.observe(call('t-tests', 'npm test', 'agent-call'));
  tracker.observe(childOf('dev', 'agent', { tool_use_id: 't-dev' }));
  tracker.observe(childOf('tests', 'agent', { tool_use_id: 't-tests' }));
  assert.deepEqual([tracker.holding(false), tracker.holding(true)], [1, 2], "an owner's run does not wait for a subagent's dev server");
  // A main-conversation call never classifies a subagent's task.
  tracker.observe(call('t-main', 'npm run dev', null));
  tracker.observe(childOf('other', 'agent', { tool_use_id: 't-main' }));
  assert.equal(tracker.holding(false), 2);
});

test('a resumed process taking its predecessor\'s notices first does not end the run: input stays open for messages and for the work', async t => {
  // Claude Code 2.1.32x: a process that resumes a conversation answers the notices of background work its predecessor
  // left in a turn of its own, with a result, before it takes the launch prompt (seen live, and on office-tower-1).
  const { manager, entries, release, cleanup } = await fixture({
    before: [notified('earlier-agent', 'stopped'), says('The earlier worker was stopped.'), { type: 'result', is_error: false, result: '' }],
    promptWhen: 'prompt',
    first: [says('Started the worker.'), started('agent-1')],
    later: [{ when: 'agent-done', frames: [notified('agent-1'), takes('agent-1'), says('The worker finished.'), result] }],
  }, { finishRecheckMs: 20 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the worker', {}, { origin: { kind: 'owner' } });
  const owned = await until(() => ownedTurn(manager, run.id));
  await until(() => find(manager, run.id).output.includes('The earlier worker was stopped.'));
  // Past the finish grace: before the fix, input closed here and nothing could be inserted any more.
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(owned.child.stdin.writableEnded, false, 'input stays open for the launch prompt\'s turn');
  assert.match(find(manager, run.id).output, /Claude first took notices its previous process left/);
  const next = await manager.enqueue(SESSION, 'Also check the logs', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, next.id).canSteer === true);
  await manager.cancel(next.id);
  assert.deepEqual((await entries()).map(entry => entry.user ?? 'end'), ['Start the worker'], 'Tower sent Claude nothing during its own turn');
  await release('prompt');
  // The run's own turn answers and waits for its worker, as any turn does.
  await until(() => find(manager, run.id).output.includes('Started the worker.') && find(manager, run.id).backgroundWait);
  assert.equal(owned.child.stdin.writableEnded, false, 'input stays open while the worker runs');
  await release('agent-done');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /The worker finished\./);
});

test('a run whose prompt Claude never replays still ends at its answer and after its work, as before', async t => {
  // Without the prompt's replay the first result is the run's answer; a notice after it belongs to the run.
  const { manager, release, cleanup } = await fixture({ noPromptReplay: true, first: [says('Started the worker.'), started('agent-1')],
    later: [{ when: 'agent-done', frames: [notified('agent-1'), takes('agent-1'), says('The worker finished.'), result] }] }, { finishRecheckMs: 20 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Start the worker', {}, { origin: { kind: 'owner' } });
  await until(() => find(manager, run.id).backgroundWait);
  await release('agent-done');
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /The worker finished\./);
});

test('Tower\'s own continuation after an earlier process\'s notices is the run\'s prompt, and so is a prompt Claude does not replay', async t => {
  for (const noPromptReplay of [false, true]) {
    const { manager, cleanup } = await fixture({ noPromptReplay,
      before: [notified('earlier-agent', 'stopped'), { type: 'result', is_error: false, result: '' }],
      first: [says('Continued the work.')] }, { finishRecheckMs: 20 });
    // A recovery or update continuation starts with Tower's mark, like a notice Tower hands over.
    const run = await manager.enqueue(SESSION, '[Agent Session Tower] The previous Claude process exited; resume the work.', {}, { origin: { kind: 'owner' } });
    const done = await settled(manager, run.id);
    await cleanup();
    assert.equal(done.status, 'completed', noPromptReplay ? 'not replayed' : 'replayed');
    assert.match(done.output, /Continued the work\./);
  }
});

test('after the notices\' own turn, an answer that comes only in the result is still shown', async t => {
  // The own turn showed text; the run's turn answers with its result alone. Each turn's reply is its own.
  const { manager, cleanup } = await fixture({ before: [notified('earlier-agent', 'stopped'), says('The earlier worker was stopped.'), { type: 'result', is_error: false, result: '' }],
    first: [] }, { finishRecheckMs: 20 });
  t.after(cleanup);
  const run = await manager.enqueue(SESSION, 'Report the state', {}, { origin: { kind: 'owner' } });
  const done = await settled(manager, run.id);
  assert.equal(done.status, 'completed');
  assert.match(done.output, /first done/);
});
