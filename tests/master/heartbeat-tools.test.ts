import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HeartbeatTools, HEARTBEAT_TOOLS, type HeartbeatToolContext } from '../../server/master/heartbeat-tools.js';
import { MasterSettingsStore } from '../../server/master/settings.js';
import { MASTER_FOLDER, type HeartbeatAdmission } from '../../shared/master.js';
import type { Run, Session } from '../../shared/types.js';
import type { MasterSession } from '../../server/master/session.js';
import type { TowerClient } from '../../server/tower-tools/tower-client.js';
import { CapabilityRegistry, handleMcpRequest } from '../../server/api/mcp.js';
import { runToolResolver } from '../../server/api/run-tools.js';
import { inheritedRunFields } from '../../server/runs/continuations.js';
import { CALLER_CAPABILITY_HEADER } from '../../server/runs/session-mcp.js';
import { credentialOf, NO_ENDPOINT } from '../helpers/tool-endpoint.js';
import { remoteRequestTime } from '../../server/remote/request-id.js';
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tower-heartbeat-tools-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = new MasterSettingsStore(dir); await settings.start(); await settings.bind({ sessionId: 'codex:master', provider: 'codex', startedAt: new Date().toISOString() });
  const at = new Date().toISOString();
  const heartbeat: HeartbeatAdmission = { checkId: randomUUID(), updatedAt: at, sessionIds: ['codex:master', 'codex:worker'], targets: [{ taskId: 'task', sessionId: 'codex:worker', nativeRequestId: 'u', latestRunId: 'worker-run' }] };
  const run: Run = { id: 'master-run', sessionId: 'codex:master', origin: { kind: 'agent' }, heartbeat, status: 'running', prompt: 'recommendation', createdAt: at, output: '' };
  const target: Session = { id: 'codex:worker', nativeId: 'worker', provider: 'codex', cwd: dir, project: 'fixture', title: 'worker', status: 'working', statusReason: '', createdAt: at, updatedAt: at, messageCount: 2, lastMessage: 'progress', isSubagent: false, resumable: true };
  const targetRun: Run = { id: 'worker-run', sessionId: target.id, createdAt: at, status: 'running', prompt: 'old work', output: '' };
  let denied = false, stopped = false, untrusted = false;
  let newer = false, nativeRequest: string | undefined, uncertain = false, nativeId = 'u', refusals = 0;
  const undelivered: string[] = [];
  const extraRuns: Run[] = [];
  let remote: string | undefined;
  let readHook: ((path: string) => Promise<void>) | undefined;
  const posts: Array<Record<string, unknown>> = [], followed: unknown[] = [];
  const registry = new CapabilityRegistry(); const capability = registry.issue({ kind: 'caller-run', runId: run.id, sessionId: run.sessionId });
  const context = async (token: string) => await handleMcpRequest({ capabilities: registry, run: id => id === run.id ? run : undefined, heartbeatAllowed: () => !untrusted }, token, { method: 'heartbeat/context' }) as HeartbeatToolContext;
  const tower = { call: async (method: string, path: string, body: unknown, options: { gate?: () => Promise<boolean>; headers?: Record<string, string> }) => {
    if (method === 'GET' || path.endsWith('/permissions.overview')) await readHook?.(path);
    if (path.endsWith('/snapshot')) return { state: 'succeeded', body: { sessions: [target], runs: [targetRun, ...extraRuns, ...(newer ? [{ ...targetRun, id: 'unrelated-new-run', createdAt: new Date(Date.parse(at) + 5000).toISOString() }] : [])] } };
    if (path.includes('?limit=')) return { state: 'succeeded', body: { session: target, messages: [{ id: nativeId, role: 'user', timestamp: at, text: nativeRequest ?? targetRun.prompt }, { id: 'a', role: 'assistant', timestamp: at, text: 'x'.repeat(2000) }] } };
    if (path.endsWith('/heartbeat-protection')) return { state: 'succeeded', body: { protected: denied } };
    if (path.endsWith('/permissions.overview')) return { state: 'succeeded', body: { result: { requests: denied ? [{ sessionId: target.id, status: 'denied', decidedBy: 'owner' }] : [] } } };
    // As TowerClient does: a gate that does not pass keeps the change unsent.
    if (options.gate && !await options.gate()) return { state: 'not-admitted', status: 503, body: { error: 'gate' } };
    if (refusals > 0) { refusals--; return { state: 'not-admitted', status: 503, body: { error: 'node offline', disposition: 'not-admitted' } }; }
    posts.push({ method, path, body, headers: options.headers });
    return uncertain ? { state: 'uncertain', body: {} } : { state: 'succeeded', body: { run: { ...targetRun, id: 'correction-run' } } };
  } } as unknown as TowerClient;
  const master = { heartbeatTasks: () => [{ id: 'task', runId: targetRun.id, sessionId: target.id, node: remote }], heartbeatStopped: () => stopped, started: async (...args: unknown[]) => { followed.push(args); } } as unknown as MasterSession;
  const options = { stateDir: dir, dataDir: dir, tower, settings, master, context, onUndelivered: (checkId: string, taskId: string) => { undelivered.push(`${checkId}/${taskId}`); }, status: () => ({ actions: [{ checkId: heartbeat.checkId, runId: 'master-run', taskIds: ['task'], delivery: 'sent' as const, at, cause: '', evidence: '', recommendation: '' }] }) };
  const tools = new HeartbeatTools(options); await tools.start(); t.after(() => tools.close());
  return { dir, run, extraRuns, refuse: (count: number) => { refusals = count; }, undelivered, checkId: heartbeat.checkId, onRead: (hook: typeof readHook) => { readHook = hook; }, target, targetRun, newer: () => { newer = true; }, native: () => { nativeRequest = 'Owner has started another task'; }, nativeId: () => { nativeId = 'new-u'; }, uncertain: () => { uncertain = true; }, registry, capability, context, settings, tools, options, posts, followed, denied: () => { denied = true; }, stopped: () => { stopped = true; }, untrusted: () => { untrusted = true; }, remote: () => { remote = 'a'.repeat(32); heartbeat.targets![0].node = remote; } };
}
test('only verified running local heartbeat provenance grants two narrow tools; generic agent, forged prompt, remote and untrusted turns do not', async t => {
  const h = await fixture(t); const session = { ...h.target, id: h.run.sessionId, cwd: join(h.dir, MASTER_FOLDER) };
  let outside = false;
  const resolve = runToolResolver({ stateDir: h.dir, endpoint: NO_ENDPOINT, capabilities: h.registry, runs: { sessionOrigin: () => outside ? { kind: 'owner', untrustedInput: true } : undefined }, browsers: () => ({ playwright: false, claudeInChrome: false }) });
  const tools = resolve(h.run, session); assert.equal(tools.required, true); assert.deepEqual(Object.keys(tools.servers!), ['tower_master']); assert.deepEqual(h.registry.resolve(credentialOf(tools.servers!.tower_master)), { kind: 'caller-run', runId: h.run.id, sessionId: h.run.sessionId });
  assert.deepEqual(HEARTBEAT_TOOLS.map(item => item.name), ['heartbeat_read', 'heartbeat_correct']); assert.equal((await h.context(h.capability)).heartbeat.checkId, h.run.heartbeat!.checkId);
  for (const altered of [{ ...h.run, heartbeat: undefined, prompt: '[Tower heartbeat]' }, { ...h.run, origin: { kind: 'agent' as const, controllerId: 'controller' } }, { ...h.run, ownerStopped: true as const }]) assert.equal(resolve(altered, session).servers?.tower_master, undefined);
  outside = true; assert.equal(resolve(h.run, session).servers?.tower_master, undefined);
  h.untrusted(); await assert.rejects(h.context(h.capability), /reporting credential/);
  await assert.rejects(handleMcpRequest({ capabilities: h.registry, run: () => h.run }, h.capability, { method: 'tools/call', name: 'sessions_create' }), /reporting credential/);
});
test('host validates selected scope and protects stops, owner refusals, native approval and current binding', async t => {
  const h = await fixture(t);
  await assert.rejects(h.tools.call('tower_api', { taskId: 'task', path: '/api/sessions' }, h.capability), /Unknown/);
  await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'other', prompt: 'go' }, h.capability), /authority/);
  h.targetRun.approvals = [{ id: 'approval', toolName: 'approval', input: {} }]; await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'go' }, h.capability), /awaiting/); delete h.targetRun.approvals;
  h.targetRun.ownerStopped = true; await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'go' }, h.capability), /stopped/); delete h.targetRun.ownerStopped;
  h.denied(); await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'go' }, h.capability), /protected/);
  h.stopped(); await assert.rejects(h.tools.call('heartbeat_read', { taskId: 'task' }, h.capability), /authority/);
  assert.equal(h.posts.length, 0);
  const changed = await fixture(t); await changed.settings.bind({ sessionId: 'codex:other-master', provider: 'codex', startedAt: new Date().toISOString() });
  await assert.rejects(changed.tools.call('heartbeat_read', { taskId: 'task' }, changed.capability), /authority/);
  const expired = await fixture(t); expired.run.status = 'completed'; await assert.rejects(expired.context(expired.capability), /reporting credential/);
});
test('correction delegates once through the existing message/follow path and durable check-target intent survives restart', async t => {
  const h = await fixture(t); const value = await h.tools.call('heartbeat_read', { taskId: 'task' }, h.capability) as { messages: Array<{text:string}> };
  assert.equal(value.messages[1].text.length, 700);
  await Promise.all([h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Use hosted CI for the existing work' }, h.capability), h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Different wording must not duplicate' }, h.capability)]);
  assert.equal(h.posts.length, 1); assert.equal(h.followed.length, 1); assert.equal((h.posts[0].headers as Record<string,string>)[CALLER_CAPABILITY_HEADER], h.capability);
  const ledger = JSON.parse(await readFile(join(h.dir, 'heartbeat-corrections.json'), 'utf8')); assert.equal(ledger.intents[0].delivery, 'sent');
  const restarted = new HeartbeatTools(h.options); await restarted.start(); await restarted.call('heartbeat_correct', { taskId: 'task', prompt: 'repeat' }, h.capability); assert.equal(h.posts.length, 1);
});
test('remote correction carries only an authority-reducing marker and its own durable request ID', async t => {
  const h = await fixture(t); h.remote(); await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue existing work' }, h.capability);
  const headers = h.posts[0].headers as Record<string,string>; assert.equal(headers['X-Tower-Heartbeat-Corrective'], '1'); assert.equal(headers[CALLER_CAPABILITY_HEADER], undefined); assert.notEqual(headers['X-Tower-Request-Id'], h.run.heartbeat!.checkId);
  // A joined computer runs a request only under a time-ordered ID; a random UUID is refused there as not admitted.
  assert.ok(remoteRequestTime(headers['X-Tower-Request-Id']));
});

test('new unrelated Tower or native owner instructions prevent a correction to the reused assignee session', async t => {
  for (const newer of ['tower', 'native', 'identical-native'] as const) {
    const h = await fixture(t); if (newer === 'tower') h.newer(); else if (newer === 'native') h.native(); else h.nativeId();
    await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Go back to the old task' }, h.capability), /unrelated|native request/);
    assert.equal(h.posts.length, 0);
  }
});
test('uncertain corrective delivery remains claimed and is never repeated, including restart', async t => {
  const h = await fixture(t); h.uncertain();
  await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability);
  const restarted = new HeartbeatTools(h.options); await restarted.start(); await restarted.call('heartbeat_correct', { taskId: 'task', prompt: 'Try another wording' }, h.capability);
  assert.equal(h.posts.length, 1); assert.equal(h.followed.length, 0);
  assert.equal(JSON.parse(await readFile(join(h.dir, 'heartbeat-corrections.json'), 'utf8')).intents[0].delivery, 'uncertain');
});

test('disable, release, close and owner stop during the final evidence read invalidate an unsent correction', async t => {
  for (const change of ['disable', 'release', 'close', 'stop'] as const) {
    const h = await fixture(t); let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    h.onRead(async path => { if (path.endsWith('/permissions.overview') && ++reads === 2) { enter(); await held; } });
    const correcting = h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability) as Promise<{ attempt: { delivery: string } }>;
    await entered;
    let closing: Promise<void> | undefined;
    if (change === 'disable') await h.settings.update({ heartbeat: { enabled: false } });
    if (change === 'release') await h.settings.bind(undefined);
    if (change === 'close') closing = h.tools.close();
    if (change === 'stop') h.run.ownerStopped = true;
    // Invalidated before anything was sent: proven not delivered, never claimed as possibly delivered.
    release(); assert.equal((await correcting).attempt.delivery, 'not-sent', change); await closing;
    assert.equal(h.posts.length, 0, change);
  }
});
test('managed update and permission continuations retain narrow heartbeat authority, root lineage and the same target intent', async t => {
  const h = await fixture(t);
  await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability);
  for (const resume of ['update', 'permission'] as const) {
    const previous = { ...h.run };
    Object.assign(h.run, inheritedRunFields(previous), { id: `continuation-${resume}`, scheduled: { at: new Date().toISOString(), afterRunId: previous.id, resume } });
    assert.equal(h.run.heartbeatRootRunId, 'master-run'); assert.notEqual(h.run.heartbeat, previous.heartbeat);
    const capability = h.registry.issue({ kind: 'caller-run', runId: h.run.id, sessionId: h.run.sessionId });
    await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Repeated recommendation' }, capability);
    assert.equal(h.posts.length, 1);
    const session = { ...h.target, id: h.run.sessionId, cwd: join(h.dir, MASTER_FOLDER) };
    const tools = runToolResolver({ stateDir: h.dir, endpoint: NO_ENDPOINT, capabilities: h.registry, runs: { sessionOrigin: () => undefined } })(h.run, session);
    assert.deepEqual(Object.keys(tools.servers!), ['tower_master']);
  }
  h.run.heartbeatRootRunId = 'forged-root';
  const capability = h.registry.issue({ kind: 'caller-run', runId: h.run.id, sessionId: h.run.sessionId });
  await assert.rejects(h.tools.call('heartbeat_read', { taskId: 'task' }, capability), /authority/);
});

test('a cancelled continuation cannot hide its stopped assignee ancestor from narrow corrective tools', async t => {
  const h = await fixture(t); h.targetRun.ownerStopped = true; h.targetRun.status = 'cancelled';
  const resumed: Run = { ...h.targetRun, id: 'cancelled-resume', ownerStopped: undefined, createdAt: new Date(Date.parse(h.targetRun.createdAt) + 1000).toISOString(), scheduled: { at: h.targetRun.createdAt, afterRunId: h.targetRun.id, resume: 'permission' } };
  h.extraRuns.push(resumed);
  await assert.rejects(h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Resume despite the stop' }, h.capability), /stopped/);
  assert.equal(h.posts.length, 0);
});

test('a continuation taken back before it started is still the tracked work, not a newer task', async t => {
  const h = await fixture(t);
  h.extraRuns.push({ ...h.targetRun, id: 'taken-back', status: 'cancelled', startedAt: undefined, createdAt: new Date(Date.parse(h.targetRun.createdAt) + 1000).toISOString(), scheduled: { at: h.targetRun.createdAt, afterRunId: h.targetRun.id, resume: 'limit' } });
  await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability);
  assert.equal(h.posts.length, 1);
});

test('corrupt corrective audit exposes a diagnostic and blocks an otherwise authorized correction without resetting records', async t => {
  const h = await fixture(t); await h.tools.close();
  const path = join(h.dir, 'heartbeat-corrections.json'); await writeFile(path, '{ corrupt');
  const restarted = new HeartbeatTools(h.options); await restarted.start(); t.after(() => restarted.close());
  assert.match(restarted.diagnostic() ?? '', /교정 기록을 읽지 못해/);
  await assert.rejects(restarted.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue existing work' }, h.capability), /authority/);
  assert.equal(h.posts.length, 0); assert.equal(await readFile(path, 'utf8'), '{ corrupt');
});

test('a correction proven not delivered may be tried again in the same check, at most three times, and records why', async t => {
  const h = await fixture(t); h.refuse(1);
  const first = await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability) as { attempt: { delivery: string; failure?: string }; note: string };
  assert.equal(first.attempt.delivery, 'not-sent'); assert.match(first.attempt.failure ?? '', /^503 node offline/); assert.match(first.note, /2 attempt\(s\) left/);
  assert.deepEqual(h.undelivered, [`${h.checkId}/task`]); assert.equal(h.tools.outcome(h.checkId, 'task'), 'not-sent'); assert.equal(h.posts.length, 0);
  const second = await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability) as { attempt: { delivery: string } };
  assert.equal(second.attempt.delivery, 'sent'); assert.equal(h.posts.length, 1); assert.equal(h.followed.length, 1); assert.equal(h.tools.outcome(h.checkId, 'task'), 'sent');
  await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Once more' }, h.capability); assert.equal(h.posts.length, 1);
  const capped = await fixture(t); capped.refuse(5);
  for (let i = 0; i < 4; i++) await capped.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, capped.capability);
  const ledger = JSON.parse(await readFile(join(capped.dir, 'heartbeat-corrections.json'), 'utf8'));
  assert.equal(ledger.intents.length, 3); assert.equal(capped.posts.length, 0); assert.equal(capped.undelivered.length, 3);
  const restarted = new HeartbeatTools(capped.options); await restarted.start(); t.after(() => restarted.close()); assert.equal(restarted.outcome(capped.checkId, 'task'), 'not-sent'); assert.equal(restarted.outcome('other', 'task'), 'none');
});
test('an uncertain correction is reported as uncertain and blocks later attempts in the check', async t => {
  const h = await fixture(t); h.uncertain();
  await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability);
  assert.equal(h.tools.outcome(h.checkId, 'task'), 'uncertain'); assert.deepEqual(h.undelivered, []);
});

test('a gate failure before a resend is recorded as not delivered with its reason, so a later attempt stays possible', async t => {
  const h = await fixture(t);
  let reads = 0;
  h.onRead(async path => { if (path.endsWith('/snapshot') && ++reads === 3) throw new Error('evidence read failed'); });
  const call = h.options.tower.call.bind(h.options.tower);
  // As TowerClient does after a `not-admitted` answer: ask the gate again before the one resend.
  (h.options.tower as unknown as { call: typeof call }).call = async (method, path, body, options) => {
    if (method !== 'POST' || !options?.gate) return call(method, path, body, options);
    if (!await options.gate()) return { status: 503, body: { error: 'gate' }, state: 'not-admitted' };
    if (!await options.gate()) return { status: 503, body: { error: 'gate' }, state: 'not-admitted' };
    return { status: 202, body: { run: { ...h.targetRun, id: 'correction-run' } }, state: 'succeeded' };
  };
  const first = await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability) as { attempt: { delivery: string; failure?: string } };
  assert.equal(first.attempt.delivery, 'not-sent'); assert.match(first.attempt.failure ?? '', /evidence read failed/);
  assert.equal(h.tools.outcome(h.checkId, 'task'), 'not-sent'); assert.equal(reads, 3);
  const second = await h.tools.call('heartbeat_correct', { taskId: 'task', prompt: 'Continue' }, h.capability) as { attempt: { delivery: string } };
  assert.equal(second.attempt.delivery, 'sent');
});

test('the outcome of a check whose attempts the bounded audit may have dropped is unknown, never none', async t => {
  const h = await fixture(t); await h.tools.close();
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 6, 5, minutes)).toISOString();
  const intents = Array.from({ length: 120 }, (_, i) => ({ checkId: `check-${i}`, taskId: 'other', sessionId: 'codex:worker', at: at(10 + (i % 40)), delivery: 'sent' }));
  await writeFile(join(h.dir, 'heartbeat-corrections.json'), JSON.stringify({ version: 1, intents }));
  const full = new HeartbeatTools(h.options); await full.start(); t.after(() => full.close());
  assert.equal(full.outcome('evicted', 'task', at(0)), 'unknown');
  assert.equal(full.outcome('evicted', 'task'), 'unknown');
  assert.equal(full.outcome('recent', 'task', at(30)), 'none');
  assert.equal(full.outcome('check-5', 'other', at(0)), 'sent');
  await writeFile(join(h.dir, 'heartbeat-corrections.json'), JSON.stringify({ version: 1, intents: intents.slice(0, 10) }));
  const partial = new HeartbeatTools(h.options); await partial.start(); t.after(() => partial.close());
  assert.equal(partial.outcome('evicted', 'task', at(0)), 'none');
});
