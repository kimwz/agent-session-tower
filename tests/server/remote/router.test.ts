import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWNER_PAGE_CHECKED } from '../../../shared/link.js';
import type { AutoPromptJob, Run, Session, SessionCompaction, Snapshot } from '../../../shared/types.js';
import type { Backend } from '../../../server/http/server.js';
import type { RequestContext } from '../../../server/http/request-context.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { createRemoteRouter } from '../../../server/remote/router.js';
import { RemoteAudit } from '../../../server/remote/audit.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import { failure as triggerFailure } from '../../../server/triggers/errors.js';
import { workerUpdatePending } from '../../helpers/secrets.js';

const CONTROLLER = 'controllera1b2c3d4e5f6';
const REQUEST_ID = '0199a2b3-c4d5-7123-8abc-0123456789ab';
const now = new Date().toISOString();

async function fixture(t: TestContext, options: { coordinators?: string[] | null; beforeDetail?: () => Promise<void>; job?: (job: AutoPromptJob) => AutoPromptJob; beforeCancel?: () => Promise<void>; repositories?: boolean;
  whileCreating?: () => Promise<void>; pull?: boolean; protection?: unknown; beforeProtection?: () => Promise<void>; historySkipped?: number } = {}) {
  const pages: unknown[][] = [];
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-remote-router-')));
  const open = join(root, 'open'), secret = join(root, 'secret');
  await mkdir(join(secret, 'deep'), { recursive: true });
  await mkdir(open, { recursive: true });
  const exclusions = new RemoteExclusionStore(join(root, 'state'));
  await mkdir(join(root, 'state'));
  await exclusions.start();
  await exclusions.add(secret);
  const session = (id: string, cwd: string, extra: Partial<Session> = {}): Session => ({ id, nativeId: id.split(':')[1], provider: 'codex', title: id, cwd, project: 'p',
    status: 'idle', statusReason: '', createdAt: now, updatedAt: now, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...extra });
  // A conversation Tower created keeps its own ID; its native ID is an alias for it.
  const sessions = [session('codex:open', open), { ...session('codex:monitor-7d1e0c2a-5b8f-4e31-9a6d-2f4c8b1e9a70', secret), nativeId: 'b3f1c9d2-8a47-4e6b-9c15-3d2e7f0a1b64' },
    session('codex:deep', join(secret, 'deep')), session('codex:coordinator', open)];
  let coordinatorIds = options.coordinators;
  const runs: Run[] = [{ id: 'run-open', sessionId: 'codex:open', prompt: 'p', status: 'running', createdAt: now, output: '' },
    { id: 'run-secret', sessionId: sessions[1].id, prompt: 'p', status: 'running', createdAt: now, output: '' }];
  const jobs: AutoPromptJob[] = [{ id: '0199a2b3-c4d5-7123-8abc-000000000001', provider: 'codex', prompt: 'x', routerModel: 'r', status: 'routing', createdAt: now, updatedAt: now,
    origin: { kind: 'owner', controllerId: 'controllerffffffffffff' } },
    { id: '0199a2b3-c4d5-7123-8abc-000000000002', provider: 'codex', prompt: 'routing into the open folder', routerModel: 'r', status: 'routing', createdAt: now, updatedAt: now, cwd: open,
      origin: { kind: 'owner', controllerId: CONTROLLER } }];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const listeners = new Set<() => void>();
  let restoring = false;
  const repository = (cwd: string, root = cwd) => ({ cwd, root, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 1, changes: 0, checkedAt: now, lastAction: { kind: 'pull' as const, ok: false, error: `could not pull ${root}`, at: now } });
  const snapshot = (): Snapshot => ({ sessions, runs: restoring ? [] : runs, providers: [], autoPrompts: jobs, groups: [{ cwd: open, title: 'Open', pinned: true }, { cwd: secret, title: 'Secret', pinned: true }],
    ...(options.repositories ? { repositories: [repository(open), repository(join(open, 'nested'), secret)] } : {}), scanning: restoring, hostname: 'machine-b', version: 'test', updatedAt: now });
  const lookup = (id: string) => sessions.find(item => item.id === id || `${item.provider}:${item.nativeId}` === id);
  const compaction = async (action: 'start' | 'get' | 'cancel', id: string, context?: RequestContext): Promise<SessionCompaction> => {
    calls.push({ method: 'compaction', args: [action, id, ...(context ? [context] : [])] });
    return { id: 'compaction-1', sessionId: id, state: action === 'cancel' ? 'cancelled' : 'reading', createdAt: now, updatedAt: now };
  };
  const backend: Backend = {
    snapshot, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    detail: async (id, ...page) => { pages.push(page); await options.beforeDetail?.(); const found = lookup(id); return found ? { session: found, messages: [{ id: 'm', role: 'user', text: `hello from ${found.cwd}`, timestamp: now }], hasMore: false, ...(page[2] !== undefined ? { nextAfter: page[2] + 1 } : {}), ...(options.historySkipped !== undefined ? { skipped: options.historySkipped } : {}) } : undefined; },
    session: lookup,
    coordinators: () => coordinatorIds === null ? undefined : new Set(coordinatorIds ?? ['codex:coordinator']),
    enqueue: async (id, prompt, attachments, context) => { calls.push({ method: 'enqueue', args: [id, prompt, attachments, context] }); return { ...runs[0], id: 'run-new', sessionId: id, prompt }; },
    createSession: async (input, context) => {
      calls.push({ method: 'createSession', args: [input, context] });
      await options.whileCreating?.();
      // Its title is its first message, as for any conversation not named.
      const created = session('codex:new', input.cwd, { title: input.prompt });
      if (!sessions.some(item => item.id === created.id)) sessions.push(created);
      return { session: created, run: { ...runs[0], id: 'run-created', sessionId: 'codex:new' } };
    },
    startAutoPrompt: async (input, context) => {
      calls.push({ method: 'startAutoPrompt', args: [input, context] });
      const job: AutoPromptJob = { ...jobs[0], id: input.requestId, origin: context?.origin, ...(input.cwd ? { cwd: input.cwd } : {}) };
      return options.job ? options.job(job) : job;
    },
    getAutoPrompt: id => jobs.find(job => job.id === id),
    cancelAutoPrompt: async id => { await options.beforeCancel?.(); return { ...jobs.find(job => job.id === id)!, status: 'cancelled' }; },
    setGroup: async patch => { calls.push({ method: 'setGroup', args: [patch] }); return { cwd: patch.cwd, title: patch.title ?? '', pinned: true, hidden: true }; },
    compaction: id => compaction('get', id),
    actions: {
      'runs.cancel': async ([id]) => { calls.push({ method: 'cancel', args: [id] }); },
      'sessions.compact': ([id], _, context) => compaction('start', id, context),
      'sessions.cancelCompaction': ([id], _, context) => compaction('cancel', id, context),
      'runs.retryDenied': async ([id, denialId]) => { calls.push({ method: 'approveDenied', args: [id, denialId] }); return { ...runs.find(run => run.id === id)!, denied: [{ id: denialId, tool: 'Codex command', at: now, retry: 'approved' }] }; },
      'runs.resume': async ([id]) => { calls.push({ method: 'resumeRun', args: [id] }); return { ...runs.find(run => run.id === id)!, scheduled: { at: now, afterRunId: 'before', resume: 'limit' } }; },
      'runs.steer': async ([id], steerOptions) => { calls.push({ method: 'steerRun', args: [id, steerOptions] }); return { ...runs.find(run => run.id === id)!, steering: { targetRunId: 'turn', state: 'sending', requestedAt: now } }; },
    },
    api: async (operation, input, context) => {
      calls.push({ method: 'api', args: [operation, input, context] });
      if (operation === 'permissions.overview') { await options.beforeProtection?.(); return options.protection ?? { requests: [] }; }
      if (operation === 'triggers.get') throw Object.assign(new Error(`Cannot read properties of undefined (reading '${(input as { id: string }).id}')`), { statusCode: 500 });
      if (operation === 'triggers.run') throw Object.assign(new Error('GitHub coordinator triggers are created, changed and run on that computer itself.'), { statusCode: 403 });
      // Tower's own refusals as the domain makes them.
      if (operation === 'triggers.delete') throw triggerFailure('Only on that computer.', 'forbidden');
      if (operation === 'triggers.revert') throw Object.assign(triggerFailure('Maybe changed.', 'unavailable'), { disposition: 'uncertain' });
      if (operation === 'triggers.restore') throw triggerFailure('Hidden failure.', 'internal');
      if (operation === 'triggers.update') throw workerUpdatePending();
      return { answered: operation };
    },
    ...(options.repositories ? { repositoryAction: async (cwd: string, action: string) => {
      calls.push({ method: 'repositoryAction', args: [cwd, action] });
      const status = repository(cwd);
      return options.pull ? { ...status, lastAction: { kind: 'pull' as const, ok: true, commits: 1, at: now } } : status;
    } } : {}),
  };
  const audit = new RemoteAudit(join(root, 'audit'));
  await audit.start();
  // What is recorded, oldest first, without the time.
  const changes = () => audit.list().reverse().map(({ at: _, ...change }) => change);
  const attachments = new AttachmentStore(join(root, 'state'));
  await attachments.start();
  const attach = async (sessionId: string) => (await attachments.upload(sessionId, 'notes.txt', 'text/plain', (async function* () { yield Buffer.from('notes'); })())).id;
  const router = createRemoteRouter({ backend, exclusions, audit, attachmentStores: { chat: attachments, auto: attachments } });
  const server = createServer((req, res) => { void router.handle(req, res, { controllerId: CONTROLLER }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { router.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await audit.flush(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`${base}${path}`, { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
    const text = await response.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, json, text, headers: response.headers };
  };
  return { root, open, secret, runs, exclusions, attach, calls, pages, changes, listeners, base, call, secretSession: sessions[1], setCoordinators: (value: string[] | null) => { coordinatorIds = value; }, setRestoring: (value: boolean) => { restoring = value; } };
}

test('a remote controller reads sessions, conversations and attachments only outside excluded folders', async t => {
  const f = await fixture(t);
  const view = await f.call('/api/snapshot');
  assert.equal(view.status, 200);
  assert.deepEqual(view.json.sessions.map((item: Session) => item.id), ['codex:open']);
  assert.deepEqual(view.json.runs.map((item: Run) => item.id), ['run-open']);
  assert.equal(view.text.includes(f.secret), false);
  assert.equal((await f.call('/api/sessions/codex:open')).status, 200);
  const hidden = await f.call(`/api/sessions/${f.secretSession.id}`);
  const missing = await f.call('/api/sessions/codex:nothing');
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.json, missing.json, 'an excluded session answers exactly like one that does not exist');
  assert.equal((await f.call(`/api/sessions/codex:${f.secretSession.nativeId}`)).status, 404, 'the native ID alias is judged as the same session');
  assert.equal((await f.call('/api/sessions/codex:deep')).status, 404, 'subfolders are excluded too');
  assert.equal((await f.call('/api/sessions/codex:coordinator')).status, 404, 'coordinator conversations stay on this machine');
  const file = await f.call(`/api/attachments/${await f.attach('codex:open')}`);
  assert.deepEqual([file.status, file.text], [200, 'notes']);
  assert.match(file.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal((await f.call(`/api/attachments/${await f.attach(f.secretSession.id)}`)).status, 404);
});

test('a remote controller cannot start or continue work in an excluded folder', async t => {
  const f = await fixture(t);
  const headers = { 'x-tower-request-id': REQUEST_ID };
  assert.equal((await f.call('/api/sessions', { body: { provider: 'codex', cwd: join(f.secret, 'deep'), prompt: 'go' }, headers })).status, 404);
  assert.equal((await f.call('/api/sessions', { body: { provider: 'codex', cwd: join(f.secret, 'new-folder'), prompt: 'go' }, headers })).status, 404);
  assert.equal((await f.call(`/api/sessions/${f.secretSession.id}/messages`, { body: { prompt: 'go' }, headers })).status, 404);
  assert.equal((await f.call(`/api/sessions/codex:${f.secretSession.nativeId}/messages`, { body: { prompt: 'go' }, headers })).status, 404);
  assert.equal((await f.call('/api/sessions/codex:coordinator/messages', { body: { prompt: 'go' }, headers })).status, 404);
  assert.equal((await f.call('/api/auto-prompts', { body: { requestId: REQUEST_ID, provider: 'codex', cwd: f.secret, prompt: 'go' } })).status, 404);
  assert.equal((await f.call('/api/runs/run-secret/cancel', { body: {} })).status, 404);
  assert.deepEqual(f.calls, [], 'nothing reached the backend');
});

test('remote work carries the controller as its origin and a request ID, and is refused without one', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/sessions', { body: { provider: 'codex', cwd: f.open, prompt: 'go' } })).status, 400);
  const created = await f.call('/api/sessions', { body: { provider: 'codex', cwd: f.open, prompt: 'go' }, headers: { 'x-tower-request-id': REQUEST_ID } });
  assert.equal(created.status, 202);
  assert.deepEqual(f.calls[0].args[1], { origin: { kind: 'owner', controllerId: CONTROLLER }, requestId: REQUEST_ID } satisfies RequestContext);
  const sent = await f.call('/api/sessions/codex:open/messages', { body: { prompt: 'more' }, headers: { 'x-tower-request-id': REQUEST_ID } });
  assert.equal(sent.status, 202);
  assert.deepEqual((f.calls[1].args[3] as RequestContext).origin, { kind: 'owner', controllerId: CONTROLLER });
  const job = await f.call('/api/auto-prompts', { body: { requestId: REQUEST_ID, provider: 'codex', cwd: f.open, prompt: 'go' } });
  assert.equal(job.status, 202);
  assert.deepEqual(f.calls[2].args[1], { origin: { kind: 'owner', controllerId: CONTROLLER }, requestId: REQUEST_ID });
});

test('a controller inserts a message into the one turn it judged it against, and can change nothing else about it', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/runs/run-open/steer', { body: {} })).status, 200);
  assert.equal((await f.call('/api/runs/run-open/steer', { body: { targetRunId: 'turn-1' } })).status, 200);
  assert.deepEqual(f.calls.map(call => call.args), [['run-open', undefined], ['run-open', { targetRunId: 'turn-1' }]]);
  for (const body of [{ prompt: 'changed' }, { targetRunId: '' }, { targetRunId: 7 }, { targetRunId: 'turn-1', prompt: 'changed' }]) {
    assert.equal((await f.call('/api/runs/run-open/steer', { body })).status, 400);
  }
  assert.equal((await f.call('/api/runs/run-secret/steer', { body: { targetRunId: 'turn-1' } })).status, 404);
  assert.equal(f.calls.length, 2);
});

test('a retry of a refused action crosses the link only as a controller’s owner approved it, for a shared run, and is recorded', async t => {
  const f = await fixture(t);
  const approve = (id: string, headers: Record<string, string> = { [OWNER_PAGE_CHECKED]: '1' }, body: unknown = {}) => f.call(`/api/runs/${id}/denials/r1/approve`, { body, headers });
  assert.equal((await approve('run-open', {})).status, 403, 'an agent there, or a Tower without the owner check');
  assert.equal((await approve('run-secret')).status, 404);
  assert.equal((await approve('run-open', undefined, { other: 1 })).status, 400);
  assert.deepEqual(f.calls.filter(call => call.method === 'approveDenied'), []); assert.deepEqual(f.changes(), []);
  const answer = await approve('run-open');
  assert.equal(answer.status, 200); assert.equal(answer.json.run.denied[0].retry, 'approved');
  assert.deepEqual(f.changes(), [{ controllerId: CONTROLLER, action: 'approval', session: 'codex:open', target: f.open, detail: 'retry' }]);
});

test('a controller starts work that waits for a usage limit here now, only in what it may see, and it is recorded', async t => {
  const f = await fixture(t);
  const answer = await f.call('/api/runs/run-open/resume', { body: {} });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.run.scheduled, { at: answer.json.run.scheduled.at, afterRunId: 'before', resume: 'limit' }, 'the other page sees what it waits for');
  assert.equal((await f.call('/api/runs/run-secret/resume', { body: {} })).status, 404);
  assert.deepEqual(f.calls.map(call => [call.method, call.args]), [['resumeRun', ['run-open']]]);
  assert.deepEqual(f.changes().map(change => change.action), ['resume']);
});

test('a controlling computer uses this computer’s trigger operations as itself, and each change once', async t => {
  const f = await fixture(t);
  const read = await f.call('/api/v1/triggers.list', { body: {} });
  assert.equal(read.status, 200);
  assert.deepEqual(read.json, { result: { answered: 'triggers.list' } });
  assert.deepEqual(f.calls.at(-1)!.args, ['triggers.list', {}, { origin: { kind: 'owner', controllerId: CONTROLLER } }], 'the worker is told who asks, and filters for it');
  assert.equal((await f.call('/api/v1/triggers.create', { body: { trigger: {} } })).status, 400, 'a change needs a request ID so it is made once');
  const write = await f.call('/api/v1/triggers.create', { body: { trigger: {} }, headers: { 'x-tower-request-id': REQUEST_ID } });
  assert.equal(write.status, 200);
  assert.deepEqual(f.calls.at(-1)!.args[2], { origin: { kind: 'owner', controllerId: CONTROLLER }, requestId: REQUEST_ID });
  const refused = await f.call('/api/v1/triggers.run', { body: { id: 't' }, headers: { 'x-tower-request-id': REQUEST_ID } });
  assert.deepEqual([refused.status, refused.json], [409, { error: 'GitHub coordinator triggers are created, changed and run on that computer itself.' }], 'its refusal is told as such, not as a refused link');
  const broken = await f.call('/api/v1/triggers.get', { body: { id: '/private/path' } });
  assert.deepEqual([broken.status, broken.json], [500, { error: '요청을 처리하지 못했습니다.' }], 'an unexpected failure is not described');
});

test('each change a controlling computer makes is recorded for this computer’s owner, and nothing refused or read', async t => {
  const f = await fixture(t);
  await f.call('/api/snapshot');
  assert.equal((await f.call('/api/sessions', { body: { provider: 'codex', cwd: f.secret, prompt: 'no' }, headers: { 'x-tower-request-id': REQUEST_ID } })).status, 404);
  assert.deepEqual(f.changes(), [], 'reading and refused changes leave no record');
  const started = () => f.call('/api/sessions', { body: { provider: 'codex', cwd: f.open, prompt: 'Deploy with token sk-live-SECRET123' }, headers: { 'x-tower-request-id': REQUEST_ID } });
  assert.equal((await started()).status, 202);
  assert.equal((await started()).status, 202, 'sent again after a lost answer');
  assert.equal((await f.call('/api/sessions/codex:new/messages', { body: { prompt: 'and then this' }, headers: { 'x-tower-request-id': '0199a2b3-c4d5-7123-8abc-0123456789ac' } })).status, 202);
  assert.equal((await f.call('/api/groups', { body: { cwd: f.open, title: 'Parser' } })).status, 200);
  assert.deepEqual(f.changes(), [{ controllerId: CONTROLLER, action: 'session', session: 'codex:new', target: f.open }, { controllerId: CONTROLLER, action: 'message', session: 'codex:new', target: f.open },
    { controllerId: CONTROLLER, action: 'folder-name', target: f.open }], 'the same request is one change');
  assert.ok(!JSON.stringify(f.changes()).includes('SECRET123'), 'what was asked is not kept, nor a title made from it');
  assert.equal((await f.call('/api/v1/triggers.setEnabled', { body: { id: 't1', enabled: false, expectedRevision: 1 }, headers: { 'x-tower-request-id': '0199a2b3-c4d5-7123-8abc-0123456789ad' } })).status, 200);
  assert.deepEqual(f.changes().at(-1), { controllerId: CONTROLLER, action: 'trigger', target: 't1', detail: 'disable' });
  // Requests that carry their ID in the body, or none: an Auto Prompt, a save that finds its content already there.
  const asked = () => f.call('/api/auto-prompts', { body: { requestId: '0199a2b3-c4d5-7123-8abc-0123456789ae', provider: 'codex', cwd: f.open, prompt: 'go' } });
  assert.equal((await asked()).status, 202);
  assert.equal((await asked()).status, 202);
  const saved = () => f.call('/api/workspace/file', { body: { cwd: f.open, path: 'notes.md', content: 'hello', revision: null } });
  assert.equal((await saved()).status, 200);
  assert.equal((await saved()).status, 200, 'sent again, it finds its own content');
  assert.deepEqual(f.changes().slice(-2).map(change => change.action), ['auto-prompt', 'file']);
});

test('a change made is recorded even when its folder stops being shared before it is answered, and a failed pull is not', async t => {
  let exclude = async () => {};
  const f = await fixture(t, { whileCreating: () => exclude(), repositories: true });
  exclude = async () => { await f.exclusions.add(f.open); };
  assert.equal((await f.call('/api/sessions', { body: { provider: 'codex', cwd: f.open, prompt: 'go' }, headers: { 'x-tower-request-id': REQUEST_ID } })).status, 404);
  assert.deepEqual(f.changes().map(change => change.action), ['session']);
  await f.exclusions.remove(f.open);
  assert.equal((await f.call('/api/repositories', { body: { cwd: f.open, action: 'pull' } })).status, 200);
  assert.deepEqual(f.changes().map(change => change.action), ['session'], 'the pull failed, so nothing changed');
  const pulled = await fixture(t, { repositories: true, pull: true });
  assert.equal((await pulled.call('/api/repositories', { body: { cwd: pulled.open, action: 'pull' } })).status, 200);
  assert.deepEqual(pulled.changes(), [{ controllerId: CONTROLLER, action: 'repository', target: pulled.open, detail: 'pull' }]);
});

test('local management and routes not listed for remote controllers do not exist for them', async t => {
  const f = await fixture(t);
  for (const [path, method] of [['/api/auth/overview', 'GET'], ['/api/auth/credentials', 'POST'], ['/api/remote/exclusions', 'GET'], ['/api/remote/exclusions', 'POST'],
    ['/api/workspace/tree?cwd=/', 'GET'], ['/api/workspace/terminals', 'POST'], ['/api/bootstrap', 'GET'], ['/api/health', 'GET'],
    ['/api/v1/secrets.create', 'POST'], ['/api/v1/triggers.updateSettings', 'POST'], ['/api/v1/sessions.list', 'POST'], ['/api/v1/triggers.list', 'GET'], ['/api/slack', 'GET'], ['/', 'GET'], ['/api/link/controllers', 'GET'], ['/api/link/changes', 'GET']] as const) {
    const response = await f.call(path, { method, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.deepEqual(f.exclusions.list(), [f.secret]);
});

test('a controller can rename a shared folder, but pins and screen hiding stay its own', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/groups', { body: { cwd: f.open, pinned: false } })).status, 400);
  assert.equal((await f.call('/api/groups', { body: { cwd: f.open, hidden: true } })).status, 400);
  assert.equal((await f.call('/api/groups', { body: { cwd: f.secret, title: 'Renamed' } })).status, 404);
  const renamed = await f.call('/api/groups', { body: { cwd: f.open, title: 'Renamed' } });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.json.group, { cwd: f.open, title: 'Renamed', pinned: true });
});

test('an excluded folder and a folder Tower does not list look the same to a remote controller', async t => {
  const f = await fixture(t);
  const excluded = await f.call('/api/auto-prompts', { body: { requestId: REQUEST_ID, provider: 'codex', cwd: join(f.secret, 'deep'), prompt: 'go' } });
  const unlisted = await f.call('/api/auto-prompts', { body: { requestId: REQUEST_ID, provider: 'codex', cwd: join(f.root, 'unlisted'), prompt: 'go' } });
  assert.equal(excluded.status, 404);
  assert.deepEqual(unlisted, { ...unlisted, status: 404, json: excluded.json });
});

test('a view that cannot be built safely ends the stream instead of stopping this Tower', async t => {
  const f = await fixture(t);
  const url = new URL(`${f.base}/api/events`);
  const ended = new Promise<void>((resolve, reject) => {
    const stream = request({ host: url.hostname, port: url.port, path: url.pathname });
    stream.on('response', response => {
      response.resume();
      response.once('data', () => {
        // The worker is being replaced and cannot name its coordinator conversations for a moment.
        f.setCoordinators(null);
        for (const listener of f.listeners) listener();
      });
      response.on('end', () => resolve());
    });
    stream.on('error', reject);
    stream.end();
  });
  await ended;
  f.setCoordinators(['codex:coordinator']);
  assert.equal((await f.call('/api/snapshot')).status, 200, 'this Tower keeps serving');
});

test('a request still choosing its folder is visible only to the controller that asked for it', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/auto-prompts/0199a2b3-c4d5-7123-8abc-000000000001')).status, 404);
});

test('nothing is served while the worker cannot name its coordinator conversations', async t => {
  const f = await fixture(t, { coordinators: null });
  const response = await f.call('/api/snapshot');
  assert.equal(response.status, 503);
  assert.equal(response.json.disposition, 'not-admitted');
});

test('while the worker restores its runs none of them is said to be gone', async t => {
  const f = await fixture(t), ask = async (id: string) => { const { status, json } = await f.call(`/api/runs/${id}/cancel`, { body: {} }); return [status, json.disposition]; };
  f.setRestoring(true);
  assert.deepEqual([await ask('run-open'), await ask('run-secret')], [[503, 'not-admitted'], [503, 'not-admitted']]);
  f.setRestoring(false);
  assert.deepEqual([await ask('run-gone'), await ask('run-secret'), await ask('run-open')], [[404, undefined], [404, undefined], [200, undefined]]);
  assert.equal(f.calls.length, 1);
});

test('a folder excluded while a request waits is not in its answer, and a retry never reveals it', async t => {
  let exclude: (() => Promise<void>) | undefined;
  const f = await fixture(t, { beforeDetail: async () => { await exclude?.(); } });
  exclude = async () => { await f.exclusions.add(f.open); };
  assert.equal((await f.call('/api/sessions/codex:open')).status, 404, 'the conversation is not sent after its folder was excluded mid-request');
});

test('cancelling an Auto Prompt whose folder was excluded meanwhile answers not found', async t => {
  let exclude: (() => Promise<void>) | undefined;
  const f = await fixture(t, { beforeCancel: async () => { await exclude?.(); } });
  exclude = async () => { await f.exclusions.add(f.open); };
  const response = await f.call('/api/auto-prompts/0199a2b3-c4d5-7123-8abc-000000000002/cancel', { body: {} });
  assert.equal(response.status, 404);
  assert.equal(response.text.includes('routing into the open folder'), false);
});

test('a retried Auto Prompt that ended up in a folder excluded since answers not found', async t => {
  let secret = '';
  const f = await fixture(t, { job: job => ({ ...job, status: 'completed', decision: { action: 'create', cwd: secret, reason: 'secret reason' } }) });
  secret = join(f.secret, 'deep');
  const response = await f.call('/api/auto-prompts', { body: { requestId: REQUEST_ID, provider: 'codex', prompt: 'go' } });
  assert.equal(response.status, 404);
  assert.equal(response.text.includes('secret reason'), false);
});

test('changing the exclusion list ends the remote event stream, and the next one starts without the folder', async t => {
  const f = await fixture(t);
  const open = () => new Promise<{ frames: string[]; ended: Promise<void>; destroy: () => void }>((resolve, reject) => {
    const url = new URL(`${f.base}/api/events?patch=1`);
    const frames: string[] = [];
    let resolved = false;
    const stream = request({ host: url.hostname, port: url.port, path: `${url.pathname}${url.search}` });
    stream.on('response', response => {
      response.setEncoding('utf8');
      const ended = new Promise<void>(done => response.on('end', () => done()));
      response.on('data', (chunk: string) => { frames.push(chunk); if (!resolved && frames.join('').includes('event: snapshot')) { resolved = true; resolve({ frames, ended, destroy: () => stream.destroy() }); } });
    });
    stream.on('error', reject);
    stream.end();
  });
  const first = await open();
  t.after(() => first.destroy());
  assert.match(first.frames.join(''), /codex:open/);
  await f.exclusions.add(f.open);
  await first.ended;
  assert.equal(first.frames.join('').includes('event: patch'), false, 'no frame built from the old list went out');
  const second = await open();
  t.after(() => second.destroy());
  assert.equal(second.frames.join('').includes('codex:open'), false);
});

test('an Auto Prompt answer looks at its folder again now, even right after a symlink was pointed at an excluded folder', async t => {
  let link = '';
  const f = await fixture(t, { job: job => ({ ...job, status: 'completed', decision: { action: 'create', cwd: link, reason: 'fits' } }) });
  const { symlink, rm: remove } = await import('node:fs/promises');
  link = join(f.root, 'current');
  await symlink(f.open, link);
  // Looked at once while the link still pointed at a shared folder.
  await f.exclusions.prepare([link]);
  assert.equal(f.exclusions.matcher().excludes(link), false);
  await remove(link);
  await symlink(f.secret, link);
  const response = await f.call('/api/auto-prompts', { body: { requestId: '0199a2b3-c4d5-7123-8abc-000000000003', provider: 'codex', prompt: 'go' } });
  assert.equal(response.status, 404, 'no wait for the regular recheck');
});

test('a controller can sync a shared folder’s branch, never one reaching into an excluded folder', async t => {
  const f = await fixture(t, { repositories: true });
  await mkdir(join(f.open, 'nested'));
  const pulled = await f.call('/api/repositories', { body: { cwd: f.open, action: 'pull' } });
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.json.repository.lastAction, { kind: 'pull', ok: false, at: pulled.json.repository.lastAction.at }, 'git’s own words, which can name other folders, stay here');
  assert.equal((await f.call('/api/repositories', { body: { cwd: f.secret, action: 'refresh' } })).status, 404);
  assert.equal((await f.call('/api/repositories', { body: { cwd: join(f.open, 'nested'), action: 'push' } })).status, 404, 'a repository whose root is excluded is not pushed');
  assert.equal((await f.call('/api/repositories', { body: { cwd: join(f.open, 'unknown'), action: 'pull' } })).status, 404, 'a pull needs a repository Tower already knows');
  assert.equal((await f.call('/api/repositories', { body: { cwd: f.open, action: 'rebase' } })).status, 400);
  assert.deepEqual(f.calls.filter(call => call.method === 'repositoryAction').map(call => call.args), [[f.open, 'pull']]);
});

test('a domain refusal reaches a controlling computer as before: 403 as a conflict, an uncertain 503 with its disposition, 500 undescribed', async t => {
  const f = await fixture(t);
  const call = (operation: string) => f.call(`/api/v1/${operation}`, { body: { id: 't' }, headers: { 'x-tower-request-id': REQUEST_ID } });
  const answer = async (operation: string) => { const response = await call(operation); return [response.status, response.json]; };
  assert.deepEqual(await answer('triggers.delete'), [409, { error: 'Only on that computer.' }]);
  assert.deepEqual(await answer('triggers.revert'), [503, { error: 'Maybe changed.', disposition: 'uncertain' }]);
  assert.deepEqual(await answer('triggers.restore'), [500, { error: '요청을 처리하지 못했습니다.' }], 'a 500 is not described');
  assert.deepEqual(await answer('triggers.update'), [503, { error: workerUpdatePending().message, disposition: 'not-admitted', code: 'worker-update-pending' }]);
});

test('a controller compacts only a shared conversation, with its request ID, and each start or cancel is recorded', async t => {
  const f = await fixture(t);
  const headers = { 'x-tower-request-id': REQUEST_ID };
  assert.equal((await f.call(`/api/sessions/${f.secretSession.id}/compaction`, { body: {}, headers })).status, 404);
  assert.equal((await f.call(`/api/sessions/codex:${f.secretSession.nativeId}/compaction`, { body: {}, headers })).status, 404);
  assert.equal((await f.call('/api/sessions/codex:coordinator/compaction', { body: {}, headers })).status, 404);
  assert.equal((await f.call(`/api/sessions/${f.secretSession.id}/compaction`)).status, 404);
  assert.equal(f.calls.length, 0, 'nothing about an excluded or coordinator conversation reached the backend');
  assert.equal((await f.call('/api/sessions/codex:open/compaction', { body: {} })).status, 400, 'a start needs a request ID');
  assert.equal((await f.call('/api/sessions/codex:open/compaction', { body: { model: 'other' }, headers })).status, 400, 'a controller chooses nothing about it');
  const started = await f.call('/api/sessions/codex:open/compaction', { body: {}, headers });
  assert.equal(started.status, 202);
  assert.equal(started.json.compaction.state, 'reading');
  assert.deepEqual(f.calls.at(-1)!.args, ['start', 'codex:open', { origin: { kind: 'owner', controllerId: CONTROLLER }, requestId: REQUEST_ID }]);
  const read = await f.call('/api/sessions/codex:open/compaction');
  assert.equal(read.status, 200);
  assert.equal(read.json.compaction.sessionId, 'codex:open');
  const cancelled = await f.call('/api/sessions/codex:open/compaction/cancel', { body: {} });
  assert.equal(cancelled.json.compaction.state, 'cancelled');
  assert.deepEqual(f.changes().map(change => change.action), ['compact', 'compact-cancel']);
});

test('remote heartbeat protection exposes only one shared session boolean and keeps permission overview private', async t => {
  const f = await fixture(t, { protection: { rules: [{ value: 'private permission rule' }], requests: [
    { sessionId: 'codex:open', status: 'denied', decidedBy: 'owner', reason: 'private refusal reason' },
    { sessionId: 'codex:private', status: 'pending', reason: 'private request' },
  ] } });
  const response = await f.call('/api/sessions/codex:open/heartbeat-protection');
  assert.equal(response.status, 200); assert.deepEqual(response.json, { protected: true });
  assert.doesNotMatch(response.text, /rule|reason|request|codex/);
  assert.deepEqual(f.calls, [{ method: 'api', args: ['permissions.overview', { cwd: f.open }, undefined] }]);
  for (const id of [f.secretSession.id, `codex:${f.secretSession.nativeId}`, 'codex:coordinator', 'codex:missing']) assert.equal((await f.call(`/api/sessions/${id}/heartbeat-protection`)).status, 404);
  assert.equal(f.calls.length, 1, 'excluded, coordinator and missing sessions never reach permission state');
  assert.equal((await f.call('/api/v1/permissions.overview', { body: {} })).status, 404, 'broad permission overview remains unavailable remotely');
  assert.deepEqual(f.changes(), [], 'read-only checks do not record actions');
});
test('remote heartbeat protection is scoped to its session and fails closed on changed sharing or lost permission state', async t => {
  const other = await fixture(t, { protection: { requests: [{ sessionId: 'codex:private', status: 'pending' }, { sessionId: 'codex:open', status: 'denied', decidedBy: 'auto' }] } });
  assert.deepEqual((await other.call('/api/sessions/codex:open/heartbeat-protection')).json, { protected: false });
  const lost = await fixture(t, { protection: { requests: [], lost: 'private file diagnostic' } });
  const unavailable = await lost.call('/api/sessions/codex:open/heartbeat-protection'); assert.equal(unavailable.status, 503); assert.doesNotMatch(unavailable.text, /private file diagnostic/);
  const changed = await fixture(t, { beforeProtection: async () => { await changed.exclusions.add(changed.open); } });
  assert.equal((await changed.call('/api/sessions/codex:open/heartbeat-protection')).status, 404, 'sharing is rechecked after reading the protection decision');
});
test('remote REST run evidence uses the existing read-only operation with authenticated remote sharing context', async t => {
  const f = await fixture(t);
  const response = await f.call('/api/v1/runs.list', { body: { sessionId: 'codex:open', limit: 6 } });
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls, [{ method: 'api', args: ['runs.list', { sessionId: 'codex:open', limit: 6 }, { origin: { kind: 'owner', controllerId: CONTROLLER } }] }]);
  assert.deepEqual(f.changes(), []);
});

test('the corrective marker only reduces a remote message to agent authority; ordinary controller messages remain owner input', async t => {
  const f = await fixture(t);
  const headers = { 'x-tower-request-id': REQUEST_ID, 'x-tower-heartbeat-corrective': '1' };
  assert.equal((await f.call('/api/sessions/codex:open/messages', { body: { prompt: 'Continue the existing task' }, headers })).status, 202);
  assert.deepEqual((f.calls.find(item => item.method === 'enqueue')!.args[3] as { origin: unknown }).origin, { kind: 'agent', controllerId: CONTROLLER });
  f.calls.length = 0;
  assert.equal((await f.call('/api/sessions/codex:open/messages', { body: { prompt: 'Owner request' }, headers: { 'x-tower-request-id': '0199a2b3-c4d5-7123-8abc-0123456789ff' } })).status, 202);
  assert.deepEqual((f.calls.find(item => item.method === 'enqueue')!.args[3] as { origin: unknown }).origin, { kind: 'owner', controllerId: CONTROLLER });
});

test('remote heartbeat protection includes current native approval and latest owner stop without exposing raw run fields', async t => {
  for (const protection of ['stop', 'approval'] as const) {
    const f = await fixture(t); const run = f.runs[0];
    if (protection === 'stop') { run.status = 'cancelled'; run.ownerStopped = true; } else run.approvals = [{ id: 'private-approval', toolName: 'private-tool', input: { secret: 'private-input' } }];
    const response = await f.call('/api/sessions/codex:open/heartbeat-protection'); assert.deepEqual(response.json, { protected: true });
    assert.doesNotMatch(response.text, /private|ownerStopped|approval|input/);
  }
});
test('a remote conversation is read before or after a place, never both', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('/api/sessions/codex:open?after=42&limit=30')).json.nextAfter, 43);
  assert.equal('nextAfter' in (await f.call('/api/sessions/codex:open?before=42')).json, false);
  assert.deepEqual(f.pages, [[undefined, 30, 42], [42, 100, undefined]]);
  for (const query of ['after=-1', 'after=x', 'before=1&after=2']) assert.equal((await f.call(`/api/sessions/codex:open?${query}`)).status, 400, query);
  assert.equal(f.pages.length, 2);
});
test('remote conversation pages preserve unread skipped count for bounded request matching', async t => {
  const f = await fixture(t, { historySkipped: 4 });
  const response = await f.call('/api/sessions/codex:open?limit=12'); assert.equal(response.status, 200); assert.equal(response.json.skipped, 4);
});

test('remote heartbeat protection follows a stopped managed ancestor but permits a new independent owner task', async t => {
  const f = await fixture(t); const original = f.runs[0]; original.ownerStopped = true; original.status = 'cancelled';
  const continuation: Run = { ...original, id: 'cancelled-permission-resume', ownerStopped: undefined, createdAt: new Date(Date.parse(original.createdAt) + 1000).toISOString(), scheduled: { at: original.createdAt, afterRunId: original.id, resume: 'permission' } };
  f.runs.push(continuation);
  assert.deepEqual((await f.call('/api/sessions/codex:open/heartbeat-protection')).json, { protected: true });
  f.runs.push({ ...original, id: 'new-owner-task', ownerStopped: undefined, status: 'running', createdAt: new Date(Date.parse(original.createdAt) + 2000).toISOString(), prompt: 'A new independent task' });
  assert.deepEqual((await f.call('/api/sessions/codex:open/heartbeat-protection')).json, { protected: false });
});
test('shared run projection preserves minimal trusted notice provenance for request matching', async t => {
  const f = await fixture(t); const original = f.runs[0];
  f.runs.push({ ...original, id: 'permission-notice', permissionNotice: { targetRunId: original.id }, steering: { targetRunId: original.id, state: 'delivered', requestedAt: original.createdAt } });
  f.runs.push({ ...original, id: 'update-notice', updateWrapUp: true, steering: { targetRunId: original.id, state: 'delivered', requestedAt: original.createdAt } });
  const response = await f.call('/api/snapshot'); assert.equal(response.status, 200);
  const runs = (response.json as Snapshot).runs;
  assert.deepEqual(runs.find(run => run.id === 'permission-notice')?.permissionNotice, { targetRunId: original.id });
  assert.equal(runs.find(run => run.id === 'update-notice')?.updateWrapUp, true);
  assert.equal(runs.some(run => run.sessionId === f.secretSession.id), false);
});
