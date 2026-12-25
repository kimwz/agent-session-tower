import { temporaryFixture, removeTemporaryFixture } from '../../helpers/temporary.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { RunManager, importFixtureRuns } from '../runs/sql-fixture.js';
import { externalStorageFixture } from './external-storage-fixture.js';
import { parseRunOrigin, sameOrigin } from '../../../server/runs/origin.js';
import { SessionService } from '../../../server/sessions/service.js';
import { startRunnerHost } from '../../../server/runs/worker-host.js';
import { SessionCompactions } from '../../../server/sessions/compaction/service.js';
import { until } from '../../helpers/until.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { RemoteRequestLedger } from '../../../server/remote/request-ledger.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { AutoPromptManager } from '../../../server/auto-prompt/manager.js';
import { runToolResolver } from '../../../server/api/run-tools.js';
import { NO_ENDPOINT } from '../../helpers/tool-endpoint.js';
import { CapabilityRegistry } from '../../../server/api/mcp.js';
import type { SlackService } from '../../../server/slack/service.js';
import type { Session } from '../../../shared/types.js';
import { statusOf } from '../../../shared/errors.js';

const CONTROLLER = 'controllera1b2c3d4e5f6';
const remote = { kind: 'owner' as const, controllerId: CONTROLLER };
const v7 = (tail: string) => `${Date.now().toString(16).padStart(12, '0').replace(/^(.{8})(.{4})$/, '$1-$2')}-7123-8abc-${tail}`;

test('only the owner’s own work, the agents it starts and the triggers it sets up can come from a controller', () => {
  assert.deepEqual(parseRunOrigin(remote), remote);
  assert.deepEqual(parseRunOrigin({ kind: 'agent', controllerId: CONTROLLER }), { kind: 'agent', controllerId: CONTROLLER });
  assert.deepEqual(parseRunOrigin({ kind: 'trigger', triggerId: 't', controllerId: CONTROLLER }), { kind: 'trigger', triggerId: 't', controllerId: CONTROLLER });
  for (const value of [{ kind: 'slack', workflowId: '10000000-0000-4000-8000-000000000001', controllerId: CONTROLLER },
    { kind: 'owner', controllerId: 'Not-Valid!' }, { kind: 'owner', controllerId: 42 }]) assert.equal(parseRunOrigin(value), undefined, JSON.stringify(value));
});

test('remote work is inserted only into remote work from the same controller', () => {
  assert.equal(sameOrigin(remote, remote), true);
  assert.equal(sameOrigin(remote, { kind: 'owner' }), false, 'never into a local turn with wider tools');
  assert.equal(sameOrigin({ kind: 'owner' }, remote), false);
  assert.equal(sameOrigin(remote, { kind: 'owner', controllerId: 'controllerffffffffffff' }), false);
});

test('remote turns get Tower’s tools like the owner’s own, but never a coordinator’s, whatever conversation they reach', () => {
  const session = { id: 'codex:coordinator' } as Session;
  const slack = { on: () => undefined, off: () => undefined, sessionWorkflow: () => '10000000-0000-4000-8000-000000000001', sessionThread: () => undefined };
  const resolve = runToolResolver({ stateDir: '/state', runs: { sessionOrigin: () => ({ kind: 'owner', untrustedInput: false }) }, slack, endpoint: NO_ENDPOINT, capabilities: new CapabilityRegistry(() => true), browsers: () => ({ playwright: true, claudeInChrome: false }) });
  const tools = resolve({ id: 'run', sessionId: session.id, origin: remote, prompt: 'x', status: 'queued', createdAt: '', output: '' }, session);
  assert.deepEqual([tools.required, tools.towerTools, Object.keys(tools.servers ?? {}).sort()], [false, 'remote', ['browser', 'browser_light', 'tower_todos']], 'browsers and this computer\'s todo tools, never the coordinator\'s tools');
  const plain = runToolResolver({ stateDir: '/state', runs: { sessionOrigin: () => ({ kind: 'owner', untrustedInput: false, controllerId: CONTROLLER }) }, endpoint: NO_ENDPOINT, capabilities: new CapabilityRegistry(() => true) });
  const owned = plain({ id: 'run', sessionId: 'codex:plain', origin: remote, prompt: 'x', status: 'queued', createdAt: '', output: '' }, { id: 'codex:plain' } as Session);
  assert.equal(owned.towerTools, 'attached', 'the owner at a controlling computer is the owner; what the tools show is filtered');
  assert.ok(owned.servers?.tower);
  assert.deepEqual([owned.required, 'tower_host_todo' in owned.servers!], [false, false]);
  const handed = plain({ id: 'run', sessionId: 'codex:plain', origin: remote, hostTodo: { assignment: v7('000000000001'), todo: 'issue' }, prompt: 'x', status: 'queued', createdAt: '', output: '' }, { id: 'codex:plain' } as Session);
  assert.deepEqual([handed.required, 'tower_host_todo' in handed.servers!, handed.towerTools], [false, true, 'attached'], 'work for a todo there gets its tools, and goes on without them where they cannot be had');
});

test('a remote origin is kept with the run and the conversation across a restart', async t => {
  const stateDir = await temporaryFixture('tower-remote-origin-');
  t.after(() => removeTemporaryFixture(stateDir));
  const open = async () => {
    const manager = new RunManager({ stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => '/fixture/codex',
      spawnProcess: () => { throw new Error('No provider starts in this fixture.'); }, openCodexStdio: async () => { throw new Error('No provider starts in this fixture.'); } });
    await manager.start();
    return manager;
  };
  const first = await open();
  const created = await first.create({ provider: 'codex', cwd: stateDir, prompt: 'remote task' }, { origin: remote, trustWorkspace: false });
  await first.close();
  const second = await open();
  t.after(() => second.close());
  assert.deepEqual(second.list().find(run => run.id === created.run.id)?.origin, remote);
  assert.equal(second.sessionOrigin(created.session.id)?.controllerId, CONTROLLER);
});

async function worker(t: TestContext, coordinators: string[] = []) {
  const directory = await temporaryFixture('tower-remote-worker-');
  const stateDir = join(directory, 'state');
  const id = '10000000-0000-4000-8000-000000000001';
  const session: Session = { id: `codex:${id}`, nativeId: id, provider: 'codex', title: 'fixture', cwd: directory, project: 'fixture', status: 'idle', statusReason: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const sessions = new SessionService({ codexHome: join(directory, 'codex'), claudeHome: join(directory, 'claude'),
    inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  sessions.list = () => [{ ...session }];
  sessions.get = value => value === session.id ? { ...session } : undefined;
  t.after(async () => { await autoPromptsForClose?.close(); await ledgerForClose?.flush(); await runs.close(); });
  let autoPromptsForClose: AutoPromptManager | undefined;
  let ledgerForClose: RemoteRequestLedger | undefined;
  const sql = await externalStorageFixture(t, stateDir);
  await importFixtureRuns(sql.storage);
  const runs = new RunManager({ stateDir, storage: sql.storage, getSession: value => sessions.get(value), refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => '/fixture/codex',
    spawnProcess: () => { throw new Error('No provider starts in this fixture.'); }, openCodexStdio: async () => { throw new Error('No provider starts in this fixture.'); } });
  await runs.start();
  const ledger = new RemoteRequestLedger(stateDir, Date.now, undefined, sql.remote, sql.effectGate);
  ledgerForClose = ledger;
  await ledger.start();
  const slack = { on: () => undefined, off: () => undefined, sessionWorkflow: () => undefined, coordinatorSessionIds: () => coordinators, ownerChat: async (_id: string, message: string) => message } as unknown as SlackService;
  const compactions = new SessionCompactions({ stateDir, session: value => runs.getSession(value), runs: () => runs.list(), history: async () => undefined,
    model: async () => { throw new Error('No model runs in this fixture.'); }, create: async () => { throw new Error('Nothing is created in this fixture.'); },
    refuse: value => coordinators.includes(value.id) ? 'coordinator' : undefined });
  const host = await startRunnerHost({ stateDir, sessions, runs, ledger, slack, compactions });
  const client = new DurableRunManager({ stateDir, pollMs: 10 });
  await client.start();
  const paths = await runnerPaths(stateDir);
  t.after(async () => { await client.close(); await host.close(); sessions.stop(); await runs.close(); await removeTemporaryFixture(directory); await rm(paths.directory, { recursive: true, force: true }); });
  return { session, runs, client };
}

test('the worker runs a retried remote message once and answers the retry with the same run', async t => {
  const f = await worker(t);
  const requestId = v7('000000000001');
  const first = await f.client.enqueue(f.session.id, 'hello', {}, { origin: remote, requestId });
  const again = await f.client.enqueue(f.session.id, 'hello', {}, { origin: remote, requestId });
  assert.equal(again.id, first.id);
  assert.equal(f.runs.list().filter(run => run.prompt === 'hello').length, 1);
  await assert.rejects(f.client.enqueue(f.session.id, 'hello', {}, { origin: remote }), /요청 ID/);
  assert.deepEqual(f.client.coordinators(), new Set());
});

test('the worker keeps the todo a controller names for its work, and takes one from nobody else', async t => {
  const f = await worker(t);
  const hostTodo = { assignment: v7('000000000021'), todo: 'issue' };
  const run = await f.client.enqueue(f.session.id, 'Fix it', {}, { origin: remote, requestId: v7('000000000021'), hostTodo: { ...hostTodo, runId: v7('000000000022') } });
  assert.deepEqual(f.runs.list().find(item => item.id === run.id)?.hostTodo, hostTodo, 'which run it was given to is this computer\'s to say');
  assert.equal(f.client.supports('hostTodo'), true);
  await assert.rejects(f.client.enqueue(f.session.id, 'Mine', {}, { origin: { kind: 'owner' }, hostTodo }), /Only a controlling computer/);
  await assert.rejects(f.client.enqueue(f.session.id, 'Bad', {}, { origin: remote, requestId: v7('000000000023'), hostTodo: { ...hostTodo, todo: '../issue' } }), /Only a controlling computer/);
  assert.equal(f.runs.list().length, 1);
});

test("the worker runs a controller's compaction once per request ID, and never one of a coordinator conversation", async t => {
  const f = await worker(t);
  const requestId = v7('000000000003');
  await until(() => f.client.supports('compaction'));
  const first = await f.client.compaction('start', f.session.id, {}, { origin: remote, requestId });
  const again = await f.client.compaction('start', f.session.id, {}, { origin: remote, requestId });
  assert.equal(again?.id, first?.id);
  await assert.rejects(f.client.compaction('start', f.session.id, {}, { origin: remote }), /요청 ID/);
  // The conversation went on and another request compacted it since: a late copy of the first request is not run again.
  await until(async () => (await f.client.compaction('get', f.session.id))?.state === 'failed');
  f.session.messageCount = 3; f.session.lastMessage = 'more';
  const second = await f.client.compaction('start', f.session.id, {}, { origin: remote, requestId: v7('000000000005') });
  assert.notEqual(second?.id, first?.id);
  await assert.rejects(f.client.compaction('start', f.session.id, {}, { origin: remote, requestId }), (error: { disposition?: string }) => error.disposition === 'uncertain');
  const coordinator = await worker(t, ['codex:10000000-0000-4000-8000-000000000001']);
  await until(() => coordinator.client.supports('compaction'));
  await assert.rejects(coordinator.client.compaction('start', coordinator.session.id, {}, { origin: remote, requestId: v7('000000000004') }), (error: unknown) => statusOf(error) === 404);
});

test('the worker refuses remote work in a coordinator conversation', async t => {
  const f = await worker(t, ['codex:10000000-0000-4000-8000-000000000001']);
  await assert.rejects(f.client.enqueue(f.session.id, 'hello', {}, { origin: remote, requestId: v7('000000000002') }), (error: { disposition?: string }) => statusOf(error) === 404);
  assert.deepEqual([...f.client.coordinators() ?? []], [f.session.id]);
  assert.equal(f.runs.list().length, 0);
});

test('remote work is not sent to a worker that cannot tell it apart from local work', async () => {
  const client = new DurableRunManager({ stateDir: '/nonexistent-tower-state' });
  await assert.rejects(client.enqueue('codex:x', 'hello', {}, { origin: remote, requestId: v7('000000000003') }),
    (error: { disposition?: string }) => statusOf(error) === 503 && error.disposition === 'not-admitted');
  assert.equal(client.coordinators(), undefined, 'an unknown worker cannot keep coordinator conversations private');
});



test('a worker keeps following the exclusion list the web process saves after it started', async t => {
  const directory = await temporaryFixture('tower-remote-worker-exclusions-');
  const stateDir = join(directory, 'state');
  const folder = join(directory, 'project'), other = join(directory, 'other');
  await mkdir(folder, { recursive: true });
  await mkdir(other, { recursive: true });
  const sessions = new SessionService({ codexHome: join(directory, 'codex'), claudeHome: join(directory, 'claude'),
    inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  const now = new Date().toISOString();
  const native = (id: string, cwd: string) => ({ id: `codex:${id}`, nativeId: id, provider: 'codex' as const, title: 't', cwd, project: 'project',
    status: 'idle' as const, statusReason: '', createdAt: now, updatedAt: now, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true });
  sessions.list = () => [native('10000000-0000-4000-8000-000000000009', folder), native('10000000-0000-4000-8000-000000000010', other)];
  sessions.refresh = async () => {};
  t.after(async () => { await autoPromptsForClose?.close(); await ledgerForClose?.flush(); await runs.close(); });
  let autoPromptsForClose: AutoPromptManager | undefined;
  let ledgerForClose: RemoteRequestLedger | undefined;
  const sql = await externalStorageFixture(t, stateDir);
  await importFixtureRuns(sql.storage);
  const runs = new RunManager({ stateDir, storage: sql.storage, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => '/fixture/codex',
    spawnProcess: () => { throw new Error('No provider starts in this fixture.'); }, openCodexStdio: async () => { throw new Error('No provider starts in this fixture.'); } });
  await runs.start();
  const exclusions = new RemoteExclusionStore(stateDir);
  await exclusions.start();
  const autoPrompts = new AutoPromptManager({ workspace: undefined, repository: sql.autoPrompt, effectGate: sql.effectGate, stateDir, runs, snapshot: () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'x', version: 'x', updatedAt: now }),
    detail: async () => undefined, refresh: async () => {}, model: async () => ({ directoryId: 'd1', reason: 'fits' }),
    remote: { prepare: (paths, options) => exclusions.prepare(paths, options), matcher: () => exclusions.matcher(), coordinators: () => new Set() } });
  autoPromptsForClose = autoPrompts;
  await autoPrompts.start();
  const ledger = new RemoteRequestLedger(stateDir, Date.now, undefined, sql.remote, sql.effectGate);
  ledgerForClose = ledger;
  await ledger.start();
  const host = await startRunnerHost({ stateDir, sessions, runs, autoPrompts, ledger, exclusions });
  const client = new DurableRunManager({ stateDir, pollMs: 10 });
  await client.start();
  const paths = await runnerPaths(stateDir);
  t.after(async () => { await client.close(); await host.close(); sessions.stop(); await autoPrompts.close(); await runs.close(); await removeTemporaryFixture(directory); await rm(paths.directory, { recursive: true, force: true }); });
  // The web process owns the list; the worker has its own copy.
  const web = new RemoteExclusionStore(stateDir);
  await web.start();
  await web.add(folder);
  await assert.rejects(client.submitAutoPrompt({ requestId: v7('000000000009'), provider: 'codex', prompt: 'go', cwd: folder }, { origin: remote, requestId: v7('000000000009') }),
    /목록에 있는 작업 폴더/);
});
