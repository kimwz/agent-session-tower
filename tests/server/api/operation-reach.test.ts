import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../../helpers/skip-fsync.js';
import { CapabilityRegistry, handleMcpRequest } from '../../../server/api/mcp.js';
import { operationReach } from '../../../server/api/tower-api.js';
import type { Backend } from '../../../server/http/server.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { createRemoteRouter } from '../../../server/remote/router.js';
import { OPERATIONS, type OperationName } from '../../../shared/api/operations.js';

const HOST = 'c'.repeat(32), OTHER = 'd'.repeat(32), names = Object.keys(OPERATIONS) as OperationName[];
const TRIGGERS = ['triggers.list', 'triggers.get', 'triggers.events', 'triggers.event', 'triggers.audit', 'triggers.deleted', 'triggers.preview', 'triggers.create', 'triggers.update', 'triggers.setEnabled',
  'triggers.setArchived', 'triggers.delete', 'triggers.restore', 'triggers.revert', 'triggers.run', 'triggers.settings', 'triggers.previewIssues'];
/** Written out, so an operation reaches further only where someone meant it to. */
const PAGE = ['runs.list', ...TRIGGERS, 'secrets.list', 'models.settings', 'models.update'];
const TURN = ['sessions.list', 'sessions.read', 'sessions.search', 'projects.list', 'autoPrompt.submit', 'autoPrompt.get', 'models.get'];
const PERMISSIONS = ['permissions.request', 'permissions.run', 'permissions.runResult', 'permissions.forgetConversation', 'permissions.list', 'permissions.overview', 'permissions.save', 'permissions.delete',
  'permissions.decide', 'permissions.saveAutoReview', 'permissions.acknowledge'];
const HERE_ONLY = ['triggers.updateSettings', 'triggers.testHttp', 'triggers.checkGitHub', 'github.conversation', 'github.approveReply', 'secrets.create', 'secrets.delete'];
const sorted = (list: readonly string[]) => [...list].sort();

test('how far each operation reaches: here, from a controlling computer, and from the one this computer follows', () => {
  assert.deepEqual(sorted(names), sorted([...PAGE, ...TURN, ...PERMISSIONS, ...HERE_ONLY]), 'a new operation says here how far it reaches');
  const reached = (controllerId: string | undefined, followed: string | undefined, reach: string | undefined) => sorted(names.filter(name => operationReach(name, { controllerId }, followed) === reach));
  assert.deepEqual(reached(undefined, HOST, 'local'), sorted(names));
  for (const followed of [undefined, OTHER]) {
    assert.deepEqual(reached(HOST, followed, 'shared'), sorted([...PAGE, ...TURN]));
    assert.deepEqual(reached(HOST, followed, 'local'), []);
  }
  assert.deepEqual(reached(HOST, HOST, 'shared'), sorted([...PAGE, ...TURN]));
  assert.deepEqual(reached(HOST, HOST, 'local'), sorted(PERMISSIONS));
});

test('what a controlling computer’s own pages may ask of this one', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-operation-reach-')), exclusions = new RemoteExclusionStore(stateDir);
  await exclusions.start();
  const asked: string[] = [];
  let followed: string | undefined;
  const backend: Backend = { snapshot: () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'b', version: 'test', updatedAt: '' }), detail: async () => undefined, enqueue: async () => { throw new Error('unused'); },
    subscribe: () => () => {}, api: async operation => { asked.push(operation); return {}; } };
  const router = createRemoteRouter({ backend, exclusions, mutationsPerMinute: 1000, followedHost: async () => followed });
  const server = createServer((req, res) => { void router.handle(req, res, { controllerId: HOST }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { router.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(stateDir, { recursive: true, force: true }); });
  const served = async () => {
    for (const name of [...names, 'nothing.here', 'constructor.name']) await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/${name}`, { method: 'POST', headers: { 'x-tower-request-id': crypto.randomUUID() }, body: '{}' })).text();
    return sorted(asked.splice(0));
  };
  assert.deepEqual(await served(), sorted(PAGE));
  followed = OTHER;
  assert.deepEqual(await served(), sorted(PAGE));
  followed = HOST;
  assert.deepEqual(await served(), sorted([...PAGE, ...PERMISSIONS]));
});

test('what every turn may look up, whatever started it', async () => {
  const capabilities = new CapabilityRegistry(), token = capabilities.issue({ kind: 'session-tools', runId: 'run', sessionId: 'codex:s' }), called: unknown[] = [];
  const context = { capabilities, api: { call: async (name: unknown) => { called.push(name); return {}; } } } as unknown as Parameters<typeof handleMcpRequest>[0];
  const every = ['sessions.list', 'sessions.read', 'sessions.search', 'models.get'];
  const { tools } = await handleMcpRequest(context, token, { method: 'tools/list' }) as { tools: { name: string }[] };
  assert.deepEqual(tools.map(tool => tool.name), every.map(name => name.replace('.', '_')));
  for (const name of names) await handleMcpRequest(context, token, { method: 'tools/call', name: name.replace('.', '_'), arguments: {} }).catch(error => assert.equal(error.kind, 'not-found', name));
  assert.deepEqual(sorted(called as string[]), sorted(every));
});
