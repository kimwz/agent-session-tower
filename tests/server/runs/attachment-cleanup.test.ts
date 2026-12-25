import { temporaryFixture, removeTemporaryFixture } from '../../helpers/temporary.js';
import { externalStorageFixture, readAutoPromptFixture } from '../remote/external-storage-fixture.js';
import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { request } from 'node:http';
import { startRunnerHost } from '../../../server/runs/worker-host.js';
import { leaving, WorkerServices } from '../../../server/runs/worker-services.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import type { SessionService } from '../../../server/sessions/service.js';
import { until } from '../../helpers/until.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunManager, fixtureDocuments, importFixtureRuns } from './sql-fixture.js';
import { AutoPromptManager } from '../../../server/auto-prompt/manager.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import type { Session, Snapshot } from '../../../shared/types.js';
import { CheckDriver } from './fixtures/worker-checks.ts';

function gate<T = void>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; }
const sweepOf = (manager: RunManager | AutoPromptManager) => manager instanceof RunManager ? manager.attachmentSweep : manager['attachmentSweep'];
const storeOf = (manager: RunManager | AutoPromptManager) => manager instanceof RunManager ? manager.table.attachments : manager['attachments'];
async function expire(store: AttachmentStore, id: string) {
  const path = join(store.directory, id, '.metadata.json'); const manifest = JSON.parse(await readFile(path, 'utf8')); manifest.pendingUntil = 1; await writeFile(path, JSON.stringify(manifest));
}
async function manifest(store: AttachmentStore, id: string) { return JSON.parse(await readFile(join(store.directory, id, '.metadata.json'), 'utf8')); }
async function fixture(t: TestContext, executable?: () => Promise<string>) {
  const directory = await temporaryFixture('tower-cleanup-fixture-');
  const nativeId = randomUUID();
  const session: Session = { id: `codex:${nativeId}`, nativeId, provider: 'codex', cwd: directory, project: 'fixture', title: 'Fixture', status: 'idle', statusReason: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const owners = await externalStorageFixture(t, directory, true, 'normal', false);
  await importFixtureRuns(owners.storage);
  const runs = new RunManager({ storage: owners.storage, stateDir: directory, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, maxConcurrent: 0, findExecutable: executable ?? (async () => '/fixture/codex'), spawnProcess: () => { throw new Error('No native provider allowed'); } });
  await runs.start();
  const snapshot = (): Snapshot => ({ sessions: [session], runs: runs.list(), providers: [{ provider: 'codex', available: true, sessionCount: 1 }], scanning: false, updatedAt: session.updatedAt, hostname: 'fixture', version: 'test' });
  const auto = new AutoPromptManager({ workspace: undefined, repository: owners.autoPrompt, effectGate: owners.effectGate, stateDir: directory, snapshot, detail: async () => undefined, refresh: async () => {}, runs, model: async () => { throw new Error('No native router allowed'); } }); await auto.start(); await auto.startRuntimeEffects();
  const drains: Array<() => void> = [];
  t.after(async () => { for (const drain of drains) drain(); await auto.close(); await runs.close(); await owners.storage.close(); await removeTemporaryFixture(directory); });
  return { directory, session, runs, auto, snapshot, drains, storage: owners.storage, autoRepository: owners.autoPrompt, captured: owners.captured };
}
async function upload(store: AttachmentStore, scope: string) { const item = await store.upload(scope, 'fixture.txt', 'text/plain', (async function* () { yield Buffer.from('original'); })(), { pending: true }); await expire(store, item.id); return item; }

test('incoming references are skipped during executable admission and remain pending after rejection', async t => {
  const executable = gate<string>(); const f = await fixture(t, () => executable.promise); const store = storeOf(f.runs);
  const item = await upload(store, f.session.id);
  const admission = f.runs.enqueue(f.session.id, '', { attachmentIds: [item.id] });
  const rejected = assert.rejects(admission, /executable fixture failed/);
  await sweepOf(f.runs).run();
  assert.equal((await manifest(store, item.id)).pendingUntil, 1, 'skip must not retain');
  executable.reject(new Error('executable fixture failed')); await rejected;
  await sweepOf(f.runs).run();
  await assert.rejects(store.openVerified(item.id), /not found|찾을 수|없습니다/i);
  assert.deepEqual(f.runs.list(), []);
});

test('concurrent admissions of the same reference keep protection until both fail', async t => {
  const executables = [gate<string>(), gate<string>()]; let calls = 0;
  const f = await fixture(t, () => executables[calls++].promise); const store = storeOf(f.runs); const item = await upload(store, f.session.id);
  const first = f.runs.enqueue(f.session.id, '', { attachmentIds: [item.id] }); const second = f.runs.enqueue(f.session.id, '', { attachmentIds: [item.id] });
  const rejectedFirst = assert.rejects(first); const rejectedSecond = assert.rejects(second);
  await sweepOf(f.runs).run(); assert.equal((await manifest(store, item.id)).pendingUntil, 1);
  executables[0].reject(new Error('first refused')); await rejectedFirst;
  await sweepOf(f.runs).run(); assert.equal((await manifest(store, item.id)).pendingUntil, 1, 'the second admission still protects the same ID');
  executables[1].reject(new Error('second refused')); await rejectedSecond; await sweepOf(f.runs).run();
  await assert.rejects(store.openVerified(item.id));
});

test('GC retains durable run references but only skips an admission before its durable flush', async t => {
  const f = await fixture(t); const store = storeOf(f.runs); const item = await upload(store, f.session.id);
  const flushed = gate(); const entered = gate(); const { table } = f.runs, flush = table.flush;
  table.flush = async () => { entered.resolve(); await flushed.promise; };
  const admission = f.runs.enqueue(f.session.id, '', { attachmentIds: [item.id] }); const rejected = assert.rejects(admission, /durable flush failed/); await entered.promise;
  await sweepOf(f.runs).run(); assert.equal((await manifest(store, item.id)).pendingUntil, 1);
  flushed.reject(new Error('durable flush failed')); await rejected; table.flush = flush;
  await sweepOf(f.runs).run(); await assert.rejects(store.openVerified(item.id));
  const durable = await upload(store, f.session.id); await f.runs.enqueue(f.session.id, '', { attachmentIds: [durable.id] }); await expire(store, durable.id);
  await sweepOf(f.runs).run(); assert.equal((await manifest(store, durable.id)).pendingUntil, undefined);
  const saved = JSON.parse(JSON.stringify((await fixtureDocuments(f.runs)).runs)); assert.equal(saved[0].attachments[0].id, durable.id);
});

test('Auto admission protects its scope without retaining unused originals and releases on failure', async t => {
  const f = await fixture(t); const store = storeOf(f.auto); const requestId = randomUUID(); const item = await upload(store, requestId);
  const ready = gate<Snapshot>(); (f.auto as unknown as { snapshotFor(): Promise<Snapshot> }).snapshotFor = () => ready.promise;
  const admission = f.auto.submit({ requestId, provider: 'codex', prompt: '', attachmentIds: [item.id], cwd: f.directory }); const rejected = assert.rejects(admission, /snapshot fixture failed/);
  await sweepOf(f.auto).run(); assert.equal((await manifest(store, item.id)).pendingUntil, 1);
  ready.reject(new Error('snapshot fixture failed')); await rejected;
  await sweepOf(f.auto).run(); await assert.rejects(store.openVerified(item.id));
});

test('Auto durable nonterminal entries skip unused originals in their scope until terminal', async t => {
  const f = await fixture(t); const store = storeOf(f.auto); const requestId = randomUUID();
  const accepted = await upload(store, requestId); const unused = await upload(store, requestId);
  (f.auto as unknown as { pump(): void }).pump = () => {};
  await f.auto.submit({ requestId, provider: 'codex', prompt: '', attachmentIds: [accepted.id], targetSessionId: f.session.id, cwd: f.directory });
  assert.equal(f.auto.get(requestId)?.status, 'queued');
  assert.equal(JSON.parse(await readAutoPromptFixture(f.autoRepository))[0].staged[0].id, accepted.id);
  await sweepOf(f.auto).run(); assert.equal((await manifest(store, unused.id)).pendingUntil, 1);
  await f.auto.cancel(requestId); await sweepOf(f.auto).run(); await assert.rejects(store.openVerified(unused.id));
});

for (const kind of ['runs', 'auto'] as const) test(`${kind} pause and repeated close wait for the same sweep, and resume rearms only once`, async t => {
  const f = await fixture(t); const manager = f[kind]; const state = sweepOf(manager), store = storeOf(manager); const finished = gate(); const entered = gate(); let sweeps = 0;
  store.sweepPending = async () => { sweeps++; entered.resolve(); await finished.promise; };
  const sweep = state.run(); assert.equal(state.run(), sweep); await entered.promise; assert.equal(sweeps, 1);
  let paused = false; const pause = manager.pauseAttachmentCleanup().then(() => { paused = true; });
  assert.equal(state['timer'], undefined); await Promise.resolve(); assert.equal(paused, false);
  finished.resolve(); await pause; await state.run(); assert.equal(sweeps, 1);
  manager.resumeAttachmentCleanup(); const timer = state['timer']; assert.ok(timer); manager.resumeAttachmentCleanup(); assert.equal(state['timer'], timer);
  const next = gate(); store.sweepPending = async () => next.promise; void state.run();
  let closes = 0; const first = manager.close().then(() => { closes++; }); const second = manager.close().then(() => { closes++; });
  await Promise.resolve(); assert.equal(closes, 0); assert.equal(state['timer'], undefined);
  next.resolve(); await Promise.all([first, second]); assert.equal(closes, 2); manager.resumeAttachmentCleanup(); assert.equal(state['timer'], undefined);
});

test('failed sweep is logged and pause still drains without rejection', async t => {
  const f = await fixture(t); const finished = gate(); storeOf(f.runs).sweepPending = () => finished.promise;
  const errors: unknown[][] = []; const log = console.error; console.error = (...args) => { errors.push(args); };
  try { void sweepOf(f.runs).run(); const pause = f.runs.pauseAttachmentCleanup(); finished.reject(new Error('fixture disk error')); await pause; }
  finally { console.error = log; }
  assert.equal(errors.length, 1); assert.match(String(errors[0][0]), /Run attachment cleanup failed/);
});

test('GC registers deletion first: enqueue waits for the actual deletion and refuses the missing original', async t => {
  const f = await fixture(t); const store = storeOf(f.runs); const item = await upload(store, f.session.id);
  const deleting = gate(); const proceed = gate(); const remove = fsPromises.rm;
  fsPromises.rm = (async (path, options) => { if (String(path) === join(store.directory, item.id)) { deleting.resolve(); await proceed.promise; } return remove(path, options); }) as typeof fsPromises.rm;
  syncBuiltinESMExports();
  try {
    const sweep = sweepOf(f.runs).run(); await deleting.promise;
    let completed = false; const admission = f.runs.enqueue(f.session.id, '', { attachmentIds: [item.id] }).finally(() => { completed = true; }); const rejected = assert.rejects(admission);
    await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(completed, false); assert.deepEqual(f.runs.list(), []);
    proceed.resolve(); await sweep; await rejected; assert.deepEqual(f.runs.list(), []);
  } finally { proceed.resolve(); fsPromises.rm = remove; syncBuiltinESMExports(); }
});

// The worker's own services (WorkerServices) with the real managers and stand-ins for the rest, so what a handoff, a
// failed one and an idle close do with them is exercised without the native session scanner, transports or credentials.
function lifecycle(f: Awaited<ReturnType<typeof fixture>>, toolsStop: () => Promise<void> = async () => {}, temporaryStop: () => Promise<void> = async () => {}) {
  const calls = { retentionCalls: [] as string[], temporaryCalls: [] as string[], reviewerCalls: [] as string[], receiptCalls: [] as string[] };
  /** Notes the methods named in `noted` into `calls`; every other one does nothing. */
  const stand = (into: string[], noted: string[], doing: Record<string, () => Promise<void>> = {}) =>
    new Proxy({}, { get: (_, name: string) => async () => { if (noted.includes(name)) into.push(name); await doing[name]?.(); } }) as never;
  const services = new WorkerServices();
  services.add('runs', f.runs); services.add('autoPrompts', f.auto);
  services.add('retention', stand(calls.retentionCalls, ['quiesce', 'resume'])); services.add('temporary', stand(calls.temporaryCalls, ['quiesce', 'resume'], { quiesce: temporaryStop }));
  services.add('reviewer', stand(calls.reviewerCalls, ['release'])); services.add('receipts', stand(calls.receiptCalls, ['hold', 'release', 'stop']));
  services.add('tools', stand([], [], { stop: toolsStop }));
  for (const name of ['secrets', 'triggers', 'github', 'slack', 'publicAgents', 'skills', 'tasks', 'compactions', 'worktrees', 'runner', 'permissions', 'ledger', 'notices'] as const) services.add(name, stand([], []));
  services.release('startup');
  calls.reviewerCalls.length = 0;
  return { ...calls, services, ...leaving({ services, sessions: { quiesce: async () => {}, stop: () => {} }, runs: f.runs, autoPrompts: f.auto, stopTimers: () => {}, show: () => {} }) };
}
async function host(f: Awaited<ReturnType<typeof fixture>>, extra: Partial<Parameters<typeof startRunnerHost>[0]>) {
  const sessions = Object.assign(new EventEmitter(), { list: () => [f.session] }) as unknown as SessionService;
  const paths = await runnerPaths(f.directory);
  // The custom release fixture replaces acquireStateLock, including its runtime-directory setup.
  await mkdir(paths.runtime, { recursive: true, mode: 0o700 });
  // The worker's once-a-second handoff check runs every few milliseconds, so a requested handoff starts at once.
  const result = await startRunnerHost({ stateDir: f.directory, runs: f.runs, sessions, scheduleChecks: new CheckDriver().schedule, ...extra });
  return result;
}
async function requestHandoff(directory: string, method = 'requestHandoff') {
  const paths = await runnerPaths(directory); const token = await readFile(paths.token, 'utf8');
  return new Promise<void>((resolve, reject) => {
    const req = request({ socketPath: paths.socket, path: '/rpc', method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let bytes = ''; res.on('data', data => { bytes += data; }); res.on('end', () => { const reply = JSON.parse(bytes); if (reply.error) reject(new Error(reply.error.message)); else resolve(); });
    });
    req.on('error', reject); req.end(JSON.stringify({ protocol: 1, method, args: [{ execPath: process.execPath, args: ['--runner-worker', paths.stateDir] }] }));
  });
}

test('handoff holds the state lock and successor until both production manager sweeps drain', { timeout: 10_000 }, async t => {
  const f = await fixture(t); const runGC = gate(); const autoGC = gate(); const paused = gate();
  f.drains.push(() => { runGC.resolve(); autoGC.resolve(); });
  storeOf(f.runs).sweepPending = () => runGC.promise; storeOf(f.auto).sweepPending = () => autoGC.promise;
  void sweepOf(f.runs).run(); void sweepOf(f.auto).run();
  const hooks = lifecycle(f); let released = false; let successor = false;
  const worker = await host(f, { settle: async () => { paused.resolve(); await hooks.settle(); }, quiesce: hooks.quiesce, resume: hooks.resume, releaseStateLock: async () => { released = true; }, startSuccessor: () => { assert.equal(released, true); successor = true; } });
  t.after(async () => { for (const drain of f.drains) drain(); await worker.close(); }); await requestHandoff(f.directory); await paused.promise;
  assert.equal(released, false); assert.equal(successor, false); runGC.resolve(); await Promise.resolve(); assert.equal(released, false);
  autoGC.resolve(); await until(() => successor); assert.equal(sweepOf(f.runs)['timer'], undefined); assert.equal(sweepOf(f.auto)['timer'], undefined);
  assert.deepEqual(new Set(hooks.retentionCalls), new Set(['quiesce'])); assert.deepEqual(new Set(hooks.temporaryCalls), new Set(['quiesce']));
  await sweepOf(f.runs).run(); await sweepOf(f.auto).run();
});

test('failed production quiesce resumes both manager cleanup timers without releasing the lock', { timeout: 10_000 }, async t => {
  const f = await fixture(t); const hooks = lifecycle(f); const resumed = gate(); let released = false;
  const worker = await host(f, { quiesce: async () => { await hooks.quiesce(); throw new Error('fixture flush failure'); }, resume: () => { hooks.resume(); resumed.resolve(); }, releaseStateLock: async () => { released = true; } });
  t.after(async () => { for (const drain of f.drains) drain(); await worker.close(); }); const log = console.error; console.error = () => {};
  try { await requestHandoff(f.directory); await resumed.promise; } finally { console.error = log; }
  assert.equal(released, false); assert.ok(sweepOf(f.runs)['timer']); assert.ok(sweepOf(f.auto)['timer']);
  assert.deepEqual(hooks.retentionCalls, ['quiesce', 'resume']); assert.deepEqual(hooks.temporaryCalls, ['quiesce', 'resume']); assert.deepEqual(hooks.receiptCalls, ['hold', 'release']);
  assert.deepEqual(hooks.reviewerCalls, ['release']);
});

test('production onIdle drains both GCs before a later flush failure can release the state lock', { timeout: 10_000 }, async t => {
  const f = await fixture(t); const runGC = gate(); const autoGC = gate(); const downstream = gate();
  f.drains.push(() => { runGC.resolve(); autoGC.resolve(); });
  storeOf(f.runs).sweepPending = () => runGC.promise; storeOf(f.auto).sweepPending = () => autoGC.promise;
  void sweepOf(f.runs).run(); void sweepOf(f.auto).run();
  const hooks = lifecycle(f, async () => { downstream.resolve(); throw new Error('fixture tool flush failure'); }); let released = 0; let diagnosed = 0; let closeAcks = 0;
  const bundle = f.captured.bundle();
  const preflight = await f.captured.storage.preflightStorage({ stateDir: f.directory, bundle });
  assert.equal(preflight.supported, true, 'actual supported runtime required');
  const database = f.storage;
  const worker = await host(f, { onIdle: hooks.onIdle, onCloseFailure: () => { diagnosed++; },
    closeStorage: async () => { await f.auto.close(); await f.runs.close(); const ack = await database.close(); assert.equal(ack.ack, 'closed'); closeAcks++; },
    releaseStateLock: async () => { assert.equal(closeAcks, 1); released++; } });
  const closing = worker.close(true);
  try {
    const failed = assert.rejects(closing, /fixture tool flush failure/);
    await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(released, 0); runGC.resolve(); await Promise.resolve(); assert.equal(released, 0);
    autoGC.resolve(); await downstream.promise; await failed; assert.equal(released, 0); assert.equal(diagnosed, 1); assert.equal(closeAcks, 0);
    assert.equal((await database.gate('core')).open, true);
    await requestHandoff(f.directory, 'snapshot');
    await worker.close(); assert.equal(released, 1); assert.equal(closeAcks, 1);
    assert.equal(sweepOf(f.runs)['timer'], undefined); assert.equal(sweepOf(f.auto)['timer'], undefined);
    assert.deepEqual(hooks.retentionCalls, ['quiesce']); assert.deepEqual(hooks.temporaryCalls, ['quiesce']);
  } finally { runGC.resolve(); autoGC.resolve(); await closing.catch(() => {}); await worker.close(); await database.close(); }
});

for (const autoStarted of [false, true]) test(`production startup failure drains initialized managers before lock release (Auto ${autoStarted})`, async t => {
  const f = await fixture(t); const runGC = gate(); const autoGC = gate(); f.drains.push(() => { runGC.resolve(); autoGC.resolve(); });
  storeOf(f.runs).sweepPending = () => runGC.promise; void sweepOf(f.runs).run();
  if (autoStarted) { storeOf(f.auto).sweepPending = () => autoGC.promise; void sweepOf(f.auto).run(); }
  const source = await readFile(new URL('../../../server/runs/worker.ts', import.meta.url), 'utf8');
  const lines = source.split('\n'); const at = lines.findIndex(line => line.includes('try { await services.pause();')); assert.notEqual(at, -1);
  assert.match(lines[at + 1]!, /finally \{ await storage\.close\(\); await release\(\); \}/);
  const body = `${lines[at]!.trim()} ${lines[at + 1]!.trim()} throw error;`; let released = false; let closeAcks = 0;
  const bundle = f.captured.bundle();
  const preflight = await f.captured.storage.preflightStorage({ stateDir: f.directory, bundle });
  assert.equal(preflight.supported, true, 'actual supported runtime required');
  const database = f.storage;
  let retentionPaused = false, temporaryPaused = false;
  const services = new WorkerServices();
  services.add('runs', f.runs); if (autoStarted) services.add('autoPrompts', f.auto);
  services.add('retention', { quiesce: async () => { retentionPaused = true; } } as never); services.add('temporary', { quiesce: async () => { temporaryPaused = true; } } as never);
  const cleanup = runInNewContext(`(async error => { ${body} })`, { services, runs: f.runs, carry: undefined, tools: undefined, sessions: { stop() {} },
    storage: { close: async () => { await f.auto.close(); await f.runs.close(); assert.equal((await database.close()).ack, 'closed'); closeAcks++; } }, release: async () => { assert.equal(closeAcks, 1); released = true; } }) as (error: Error) => Promise<void>;
  try {
    const failed = assert.rejects(cleanup(new Error('fixture startup failure')), /fixture startup failure/);
    await Promise.resolve(); assert.equal(released, false); runGC.resolve(); await Promise.resolve(); if (autoStarted) assert.equal(released, false);
    autoGC.resolve(); await failed; assert.equal(released, true); assert.equal(sweepOf(f.runs)['timer'], undefined);
    if (autoStarted) assert.equal(sweepOf(f.auto)['timer'], undefined);
    assert.equal(retentionPaused, true); assert.equal(temporaryPaused, true);
  } finally { runGC.resolve(); autoGC.resolve(); await database.close(); }
});

test('a ready replacement host resumes both adopted engines once after host close paused cleanup', { timeout: 10_000 }, async t => {
  const f = await fixture(t); const runState = sweepOf(f.runs); const autoState = sweepOf(f.auto);
  const runTimer = runState['timer']; const autoTimer = autoState['timer'];
  const first = await host(f, { autoPrompts: f.auto });
  assert.equal(runState['timer'], runTimer); assert.equal(autoState['timer'], autoTimer);
  await first.close(); assert.equal(runState['timer'], undefined); assert.equal(autoState['timer'], undefined);
  const runItem = await upload(storeOf(f.runs), f.session.id); const autoItem = await upload(storeOf(f.auto), randomUUID());
  await runState.run(); await autoState.run();
  assert.equal((await manifest(storeOf(f.runs), runItem.id)).pendingUntil, 1); assert.equal((await manifest(storeOf(f.auto), autoItem.id)).pendingUntil, 1);
  const replacement = await host(f, { autoPrompts: f.auto }); t.after(() => replacement.close());
  assert.ok(runState['timer']); assert.ok(autoState['timer']);
  assert.notEqual(runState['timer'], runTimer); assert.notEqual(autoState['timer'], autoTimer);
  const adoptedRunTimer = runState['timer']; const adoptedAutoTimer = autoState['timer'];
  f.runs.resumeAttachmentCleanup(); f.auto.resumeAttachmentCleanup();
  assert.equal(runState['timer'], adoptedRunTimer); assert.equal(autoState['timer'], adoptedAutoTimer);
  await runState.run(); await autoState.run();
  await assert.rejects(storeOf(f.runs).openVerified(runItem.id)); await assert.rejects(storeOf(f.auto).openVerified(autoItem.id));
});


test('production handoff drains owned temporary collection before releasing the worker lock', { timeout: 10_000 }, async t => {
  const f = await fixture(t), temporaryDrain = gate(), began = gate(); f.drains.push(() => temporaryDrain.resolve());
  const hooks = lifecycle(f, async () => {}, async () => { began.resolve(); await temporaryDrain.promise; });
  let released = false, successor = false;
  const worker = await host(f, { quiesce: hooks.quiesce, resume: hooks.resume, releaseStateLock: async () => { released = true; }, startSuccessor: () => { assert.equal(released, true); successor = true; } });
  t.after(async () => { for (const drain of f.drains) drain(); await worker.close(); }); await requestHandoff(f.directory); await began.promise;
  assert.equal(released, false); assert.equal(successor, false); temporaryDrain.resolve(); await until(() => successor);
  assert.deepEqual(hooks.temporaryCalls, ['quiesce']);
});
