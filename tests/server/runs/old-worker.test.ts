import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { writeHandoff } from '../../../server/runs/handoff.js';
import { MIN_WORKER_VERSION, OLD_WORKER_OPERATIONS, runnerPaths } from '../../../server/runs/runner-protocol.js';
import type { Run, Session } from '../../../shared/types.js';
import { APP_VERSION } from '../../../shared/app-identity.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { startLegacyRunner } from './fixtures/legacy-runner.ts';

const session: Session = { id: 'codex:old', nativeId: 'old', provider: 'codex', title: 'Old', cwd: '/fixture', project: 'fixture', status: 'working', statusReason: '',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
const run: Run = { id: 'running', sessionId: session.id, prompt: 'Long work', status: 'running', output: '', createdAt: '2026-12-01T00:00:00.000Z' };
const REQUEST = '12345678-1234-4234-8234-123456789abc';

/** A web attached to a worker of `version` that runs a turn; `asked` are the operations it was sent, polls aside. */
async function attached(t: TestContext, version: string | null, results: Record<string, unknown> = {}, web: { version?: string } = {}) {
  const directory = await temporaryFixture('tower-old-worker-');
  const stateDir = join(directory, 'state');
  const worker = await startLegacyRunner(stateDir, { runs: [run], sessions: [session], nativeIds: { [session.id]: session.nativeId }, settled: [], autoPrompts: [], coordinators: [] }, results, version);
  const client = new DurableRunManager({ stateDir, pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000, ...web });
  t.after(async () => { await client.close(); await worker.close(); await removeTemporaryFixture(directory); await rm(worker.directory, { recursive: true, force: true }); });
  await client.start();
  return { client, worker, stateDir, asked: () => worker.methods.filter(method => method !== 'snapshot') };
}

/** Everything the web asks of a worker beyond what an old one is still asked, one call for each operation. */
const requests: Record<string, (client: DurableRunManager) => Promise<unknown>> = {
  create: client => client.create({ provider: 'codex', cwd: '/fixture', prompt: 'New work' }, { origin: { kind: 'owner' } }),
  enqueue: client => client.enqueue(session.id, 'More work', {}, { origin: { kind: 'owner' } }),
  steer: client => client.steer('queued'),
  submitAutoPrompt: client => client.submitAutoPrompt({ requestId: REQUEST, provider: 'codex', prompt: 'Route this' }, { origin: { kind: 'owner' } }),
  compactionStart: client => client.compaction('start', session.id),
  setClosed: client => client.setClosed(session.id, true),
  retention: client => client.retention('overview'),
  api: client => client.api('triggers.list', {}),
  secretCall: client => client.secretCall('control', ['unlock', { password: 'fixture' }]),
  slackOverview: client => client.slackSummary(),
  slackMutate: client => client.slackChange('settings', { enabled: true }),
  publicAgentsOverview: client => client.publicAgentsOverview(),
  publicAgentsConversation: client => client.publicAgentsConversation('agent', 'conversation'),
  publicAgentsMutate: client => client.publicAgentsMutate('save', {}),
  publicVisit: client => client.publicVisit('state', 'slug', { ip: '127.0.0.1' }),
  skillsMutate: client => client.skills('skillsMutate', ['save', {}]),
  skillsBackup: client => client.skillsBackup(),
  triggersBackup: client => client.triggersBackup(),
  settingsBackup: client => client.settingsBackup(),
  managed: client => client.managedCall('permissions', 'export'),
};

test('a worker older than the web works with is only read, stopped, answered, repaired and asked to hand over', async t => {
  const status = { state: 'ready' };
  const f = await attached(t, '1.180.9', { storageRetry: status, storageRecovery: { done: true }, sessionHistory: { messages: [], hasMore: false }, compactionGet: null, forceHandoff: { deadline: 'soon' } });
  assert.equal(f.client.fullService(), false);
  assert.deepEqual(f.client.list().map(item => item.id), ['running'], 'what it runs is still shown');
  for (const [operation, ask] of Object.entries(requests)) {
    await assert.rejects(ask(f.client), { kind: 'unavailable', disposition: 'not-admitted', code: 'worker-update-pending', message: /^실행 워커를 새 버전으로 바꾸는 중입니다\./ }, operation);
  }
  // The web asked it to hand over as it started, and sent it nothing it refused above.
  assert.deepEqual(f.asked(), ['requestHandoff']);
  assert.deepEqual(await f.client.sessionHistory(session.nativeId), { messages: [], hasMore: false });
  assert.equal(await f.client.compaction('get', session.id), null);
  await f.client.compaction('cancel', session.id);
  await f.client.cancel('running');
  await f.client.cancelAutoPrompt(REQUEST);
  await f.client.respondToApproval('running', 'approval', { decision: 'approve' } as never);
  assert.deepEqual(await f.client.storageRetry(), status);
  assert.deepEqual(await f.client.storageRecovery('check', {}), { done: true });
  assert.deepEqual(await f.client.forceUpdate(), { deadline: 'soon' });
  const served = f.asked();
  assert.deepEqual(served, ['requestHandoff', 'sessionHistory', 'compactionGet', 'compactionCancel', 'cancel', 'cancelAutoPrompt', 'respondToApproval', 'storageRetry', 'storageRecovery', 'forceHandoff']);
  assert.deepEqual([...OLD_WORKER_OPERATIONS].filter(operation => !served.includes(operation)), ['snapshot'], 'polled all along');
});

test('the oldest worker the web works with, and one newer than the web, are asked everything', async t => {
  for (const [version, web] of [[MIN_WORKER_VERSION, {}], [APP_VERSION, {}], ['1.190.0', { version: '1.189.0' }]] as const) {
    const f = await attached(t, version, { slackOverview: { connected: false, enabled: false, status: 'disconnected', rules: [], events: [] } }, web);
    assert.equal(f.client.fullService(), true, version);
    for (const ask of Object.values(requests)) await ask(f.client);
    const handover = version === MIN_WORKER_VERSION ? ['requestHandoff'] : [];
    assert.deepEqual(f.asked(), [...handover, ...Object.keys(requests)], version);
  }
});

test('a worker that says no version is served like an old one, and is neither handed over nor updated on request', async t => {
  const f = await attached(t, null);
  assert.equal(f.client.runnerVersion(), 'legacy');
  assert.equal(f.client.fullService(), false);
  assert.equal(await f.client.requestHandoff(true), false);
  assert.equal(await f.client.restartWorker(), false);
  await assert.rejects(f.client.forceUpdate(), { kind: 'conflict' });
  await assert.rejects(f.client.enqueue(session.id, 'Work for someone else', {}, { origin: { kind: 'agent', runId: REQUEST } }), { code: 'worker-update-pending' });
  await f.client.cancel('running');
  assert.deepEqual(f.asked(), ['cancel']);
});

test('a worker that waits to be updated is told of a restore all the same, so that it waits for everything', async t => {
  const f = await attached(t, MIN_WORKER_VERSION);
  assert.equal(f.worker.taken.requestHandoff?.length, 1, 'asked for the update as the web started');
  assert.equal(await f.client.restartWorker(), true);
  assert.deepEqual(f.worker.taken.requestHandoff?.[1], { patient: true });
});

test('a handover asked for while another one happens is not sent on to a worker that needs none, but is to one still behind', async t => {
  for (const [version, wanted] of [[APP_VERSION, false], ['99.0.0', false], [MIN_WORKER_VERSION, true]] as const) for (const ask of ['requestHandoff', 'restartWorker'] as const) {
    if (ask === 'restartWorker' && version === APP_VERSION) continue; // A restore needs a new worker of this version too.
    const f = await attached(t, MIN_WORKER_VERSION);
    await f.worker.close();
    const { runtime } = await runnerPaths(f.stateDir);
    await mkdir(runtime);
    await writeHandoff(runtime, { previous: f.worker.instance, successor: 'next', version, clean: true, at: new Date().toISOString() });
    const asked = f.client[ask]();
    const next = await startLegacyRunner(f.stateDir, { runs: [run], sessions: [session], nativeIds: {}, settled: [], autoPrompts: [], handoff: 'next' }, {}, version);
    t.after(() => next.close());
    assert.equal(await asked, wanted, `${ask}, ${version}`);
    assert.equal('requestHandoff' in next.taken, wanted, `${ask}, ${version}`);
  }
});

test('a worker from before refusals were listed is not asked to have one retried', async t => {
  const f = await attached(t, '1.190.0', {}, { version: '1.190.0' });
  assert.equal(f.client.fullService(), true);
  assert.equal(f.client.list()[0]!.denied, undefined);
  await assert.rejects(f.client.approveDenied('running', 'review'), { kind: 'conflict' });
  assert.deepEqual(f.asked(), []);
});
