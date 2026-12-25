import type { TowerApi } from '../../../server/api/tower-api.js';
import { storage, databasePath } from '../storage/helpers.js';
import type { WorkerStorageStatus } from '../../../shared/storage.js';
import { temporaryFixture, removeTemporaryFixture } from '../../helpers/temporary.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeSlackStatus, type SlackPublicStatus } from '../../../shared/slack.js';
import { tagged } from '../../../server/slack/reads.js';
import { test, type TestContext } from 'node:test';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { TowerError } from '../../../shared/errors.js';
import { RunManager, fixtureDocuments, importFixtureRetention, importFixtureTriggers, stopFixtureWriter, fixtureCommandError } from './sql-fixture.js';
import { SessionService, type SessionSearch } from '../../../server/sessions/service.js';
import { PAGE_SEARCH_BUDGET, PageSearch } from '../../../server/sessions/page-search.js';
import { startRunnerHost as startWorker, type RunnerHostOptions } from '../../../server/runs/worker-host.js';
import type { SlackService } from '../../../server/slack/service.js';
import { MIN_WORKER_VERSION, RUNNER_PROTOCOL, runnerPaths } from '../../../server/runs/runner-protocol.js';
import type { CodexStdioOptions } from '../../../server/runs/codex-stdio.js';
import type { Session } from '../../../shared/types.js';
import { realDelay, until } from '../../helpers/until.ts';
import { callWorkerTools } from '../../../server/mcp/stdio.js';
import { startLegacyRunner } from './fixtures/legacy-runner.ts';
import { CapabilityRegistry } from '../../../server/api/mcp.js';
import type { HttpMcpServer } from '../../../server/runs/session-mcp.js';
import { callTool, listTools, post } from '../../helpers/tool-endpoint.js';
import { handoffHeld, updatePaths } from '../../../server/link/update.js';
import { runtimePaths } from '../../../server/link/service.js';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { acquireStateLock, MonitorAlreadyRunning } from '../../../server/instance/state-lock.js';
import { TriggerService, type TriggerExecutor } from '../../../server/triggers/service.js';
import { ClosedSessionStore } from '../../../server/stores/closed-sessions.js';
import { RetentionService } from '../../../server/sessions/retention/service.js';
import { RetentionStore } from '../../../server/sessions/retention/store.js';
import { RetentionArchive } from '../../../server/sessions/retention/archive.js';
import { createNativeRetentionAdapter } from '../../../server/sessions/retention/provider.js';
import { worktreeCleanupVisible } from '../../../server/worktrees/janitor.js';
import { CheckDriver, checks } from './fixtures/worker-checks.ts';

/**
 * Workers started here, by state folder, each with what proves it fully gone: a fixture ends them all before its folders
 * go, whatever order a test's own cleanups run in.
 */
const startedHosts = new Map<string, Set<() => Promise<void>>>();
/**
 * Every worker here runs its once-a-second handoff and idle checks every few milliseconds through `driver`, each round
 * counted. Its state lock is taken here and handed to the worker as production startup does (`releaseStateLock`), so the
 * fixture sees when the worker has let it go: the last step of a close, after its endpoint is removed.
 */
const startRunnerHost = (options: RunnerHostOptions, driver = new CheckDriver()) => {
  let released = false;
  const starting = (async () => {
    const release = options.releaseStateLock ?? await acquireStateLock((await runnerPaths(options.stateDir)).runtime, 0);
    try {
      return await startWorker({ scheduleChecks: driver.schedule, ...options, releaseStateLock: async () => { await release(); released = true; } });
    } catch (error) { if (!options.releaseStateLock && !released) await release(); throw error; }
  })();
  const hosts = startedHosts.get(options.stateDir) ?? new Set();
  startedHosts.set(options.stateDir, hosts);
  hosts.add(async () => {
    const host = await starting.catch(() => undefined);
    if (!host) return;
    // A close already under way (a handoff) is not awaited by host.close(): its lock release is, and the handoff attempt
    // itself (which starts the successor after the close) settles before this worker counts as gone.
    await host.close();
    await until(() => released, 30_000);
    await driver.settled();
  });
  return starting;
};
/** Ends every worker started for `stateDir`, including successors a handoff starts meanwhile. */
const closeStarted = async (stateDir: string) => {
  const done = new Set<() => Promise<void>>();
  for (let next; (next = [...startedHosts.get(stateDir) ?? []].find(close => !done.has(close)));) { done.add(next); await next(); }
  startedHosts.delete(stateDir);
};

async function fixture(workerClosed = false, withRetention = false, retentionUnavailable?: string, temporary?: import('../../../server/temporary/directories.js').TemporaryCollector, hostOptions?: (parts: { stateDir: string; sessions: SessionService; runs: RunManager }) => Promise<Partial<RunnerHostOptions>>, fault?: { onUnavailable: (status: ReturnType<import('../../../server/storage/client.js').StorageClient['status']>, runs: RunManager) => void }, beforeExecutable?: () => Promise<void>, holdUntilReady = false) {
  const directory = await realpath(await temporaryFixture('tower-durable-fixture-'));
  const stateDir = join(directory, 'state');
  const id = '10000000-0000-4000-8000-000000000001';
  const session: Session = {
    id: `codex:${id}`, nativeId: id, provider: 'codex', title: 'Durable fixture', cwd: directory,
    project: 'fixture', status: 'idle', statusReason: 'Ready', createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false,
    resumable: true,
  };
  const sessions = new SessionService({ codexHome: join(directory, 'codex'), claudeHome: join(directory, 'claude'),
    inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }),
  });
  sessions.list = () => [{ ...session }];
  sessions.get = value => value === session.id ? { ...session } : undefined;
  /** The turn of the run, by Tower's own Codex: one that ends with its worker, so that a worker waits for it. */
  let codex: CodexStdioOptions | undefined;
  let cancels = 0;
  let starts = 0;
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const runs: RunManager = new RunManager({ ...(fault ? { fixtureThreadFault: true, fixtureOnUnavailable: status => fault.onUnavailable(status, runs) } : {}), stateDir, holdUntilReady, getSession: value => sessions.get(value), refreshSessions: async () => {}, pollMs: 10,
    findExecutable: async () => { await beforeExecutable?.(); return '/fixture/codex'; },
    spawnProcess: () => { throw new Error('Native provider launch is forbidden in this fixture.'); },
    openCodexStdio: async options => {
      codex = options;
      return { done, start: async () => { await options.onSession(id); starts++; options.onStarted?.('fixture-turn', new Date().toISOString()); }, respondToApproval: async () => {},
        cancel: async () => { cancels++; options.onFinished({ status: 'cancelled' }); resolveDone(); },
        close: () => resolveDone(),
      };
    },
  });
  await runs.start();
  const closedSessions = workerClosed ? new ClosedSessionStore(stateDir) : undefined;
  await closedSessions?.start();
  const archive = new RetentionArchive(join(stateDir, 'cold'), []);
  if (withRetention) await importFixtureRetention(runs.sqlFixture());
  const retentionStore = new RetentionStore(join(stateDir, 'retention'), { storage: runs.sqlFixture() });
  const retention = withRetention ? { archive, temporary, service: new RetentionService({ archive, store: retentionStore,
    adapter: createNativeRetentionAdapter({ claude: [], codex: [] }), observe: async () => ({ now: Date.now(), migratedAt: Date.now(), complete: true, records: [], protectedIds: new Set() }) }) } : undefined;
  await retention?.service.start();
  const host = await startRunnerHost({ stateDir, sessions, runs, closedSessions, retention, retentionUnavailable, ...await hostOptions?.({ stateDir, sessions, runs }) });
  const paths = await runnerPaths(stateDir);
  const clients: DurableRunManager[] = [];
  const connect = async (pollMs = 10) => {
    const client = new DurableRunManager({ stateDir, pollMs });
    clients.push(client);
    await client.start();
    return client;
  };
  /** Closes the clients, the fixture's own host, sessions and runs; `remove` then deletes its folders. */
  const close = async () => {
    await retention?.service.quiesce();
    await Promise.all(clients.map(client => client.close()));
    await host.close(); await closeStarted(stateDir); sessions.stop(); await runs.close();
  };
  const remove = async () => {
    await removeTemporaryFixture(directory);
    await rm(paths.directory, { recursive: true, force: true });
  };
  return { directory, stateDir, session, sessions, runs, host, paths, connect, closedSessions, retention, retentionStore, starts: () => starts, cancels: () => cancels,
    output: (text: string) => { assert.ok(codex); codex.onOutput(text); },
    finish: () => { assert.ok(codex); codex.onFinished({ status: 'completed' }); resolveDone(); },
    cleanup: async () => { await close(); await remove(); },
    close, remove,
  };
}

test('closure writes stay in the capable worker and a second UI sees its projection', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  const first = await f.connect();
  assert.equal(first.supports('workerClosed'), true);
  assert.equal((await first.setClosed(f.session.id, true))?.closed, true);
  const second = await f.connect();
  assert.equal(second.applyClosed(f.session).closed, true);
  const child = { ...f.session, id: 'codex:fixture-child', isSubagent: true, parentId: f.session.id };
  assert.equal(worktreeCleanupVisible(child, id => second.getSession(id), root => Boolean(second.applyClosed(root).closed)), true,
    'detail visibility follows worker closure even though the native parent itself has no closed flag');
  assert.deepEqual(JSON.parse(await readFile(join(f.stateDir, 'closed-sessions.json'), 'utf8')), [f.session.id]);
  await first.setClosed(f.session.id, false);
  await until(() => !second.applyClosed(f.session).closed);
  assert.equal(worktreeCleanupVisible(child, id => second.getSession(id), root => Boolean(second.applyClosed(root).closed)), false);
  assert.equal(f.starts(), 0, 'closing only changes visibility, without launching or cancelling native work');
});

test('worker closure adopts a legacy write during startup and preserves later legacy changes on its next write', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  const legacy = new ClosedSessionStore(f.stateDir);
  await legacy.start();
  await legacy.set(f.session, true);
  const client = await f.connect();
  assert.equal(client.applyClosed(f.session).closed, true, 'first RPC reloads the web write made after worker startup');
  const other = { ...f.session, id: 'codex:legacy-other' };
  await legacy.set(other, true);
  await client.setClosed(f.session.id, false);
  assert.deepEqual(JSON.parse(await readFile(join(f.stateDir, 'closed-sessions.json'), 'utf8')), [other.id],
    'new writer must preserve the predecessor web projection before saving');
});

test('closure projection uses constant-time lookups after snapshot adoption', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  const client = await f.connect();
  await client.setClosed(f.session.id, true);
  const includes = Array.prototype.includes;
  let linearLookups = 0;
  Array.prototype.includes = function(value: unknown, ...rest: [number?]) {
    if (value === f.session.id) linearLookups++;
    return includes.call(this, value, ...rest);
  };
  try {
    for (let index = 0; index < 3200; index++) assert.equal(client.applyClosed(f.session).closed, true);
  } finally { Array.prototype.includes = includes; }
  assert.equal(linearLookups, 0, 'session views must not scan the closed ID array once per session');
});

test('a failed initial closure reload does not block snapshot or cancel and the next RPC retries', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  const logs: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args));
  const original = f.closedSessions!.start.bind(f.closedSessions);
  let attempts = 0;
  t.mock.method(f.closedSessions!, 'start', async () => {
    if (++attempts === 1) throw new Error('Fixture temporary closure read failure');
    return original();
  });
  const run = await f.runs.enqueue(f.session.id, 'Fixture running turn');
  await until(() => f.runs.list().some(item => item.id === run.id && item.status === 'running'));
  const client = await f.connect(60_000);
  assert.equal(client.list()[0].id, run.id, 'snapshot remains available after the failed first reload');
  assert.equal(attempts, 1);
  assert.match(String(logs[0]?.[0]), /closure reload failed; execution controls remain available/);

  const legacy = new ClosedSessionStore(f.stateDir); await legacy.start(); await legacy.set(f.session, true);
  await client.cancel(run.id);
  assert.equal(f.cancels(), 1, 'the owner retains cancellation control');
  assert.equal(attempts, 2, 'the rejected promise is not fixed as the readiness state');
  assert.equal(client.applyClosed(f.session).closed, true, 'retry adopts the latest disk projection');

  const path = join(f.stateDir, 'closed-sessions.json');
  const saved = await readFile(path, 'utf8');
  await writeFile(path, '{');
  await assert.rejects(client.setClosed(f.session.id, false), { kind: 'unavailable' }, 'closure writes still surface a real storage failure');
  await writeFile(path, saved);
});

test('snapshot polling alone publishes closure recovery after its initial reload failed', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  t.mock.method(console, 'error', () => {});
  const original = f.closedSessions!.start.bind(f.closedSessions);
  let attempts = 0;
  let allowRecovery!: () => void;
  const recovery = new Promise<void>(resolve => { allowRecovery = resolve; });
  t.mock.method(f.closedSessions!, 'start', async () => {
    if (++attempts === 1) throw new Error('Fixture first reload failed');
    await recovery;
    return original();
  });
  const client = await f.connect(10);
  assert.equal(client.applyClosed(f.session).closed, undefined);
  const legacy = new ClosedSessionStore(f.stateDir); await legacy.start(); await legacy.set(f.session, true);
  allowRecovery();
  await until(() => client.applyClosed(f.session).closed === true);
  assert.equal(attempts, 2, 'a recovered readiness check is retained after its revision is published');
  assert.equal(f.starts(), 0, 'no run, cancellation or other mutation is needed to invalidate the snapshot');
});

test('a worker without closure and retention owners says so and refuses their operations before writing', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.supports('workerClosed'), false);
  assert.equal(client.supports('retention'), false);
  await assert.rejects(client.setClosed(f.session.id, true), { kind: 'unavailable' });
  await assert.rejects(client.retention('check'), { kind: 'unavailable' });
  assert.equal(existsSync(join(f.stateDir, 'closed-sessions.json')), false);
});

test('a worker whose storage is held still says which conversations the owner closed, and changes none', async t => {
  const f = await fixture(true); t.after(f.cleanup);
  await f.closedSessions!.set(f.session, true);
  const saved = await readFile(join(f.stateDir, 'closed-sessions.json'), 'utf8');
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, closedSessions: new ClosedSessionStore(f.stateDir),
    storage: () => ({ state: 'unavailable', code: 'held', reason: 'fixture', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 }) });
  const client = await f.connect();
  assert.equal(client.applyClosed(f.session).closed, true);
  await assert.rejects(client.setClosed(f.session.id, false), { kind: 'unavailable', disposition: 'not-admitted' });
  assert.equal(await readFile(join(f.stateDir, 'closed-sessions.json'), 'utf8'), saved);
});

test('retention RPC is advertised only with its worker-owned service and reports native blocking', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.supports('retention'), true);
  const result = await client.retention('overview') as { providers: { codex: { status: string } }; archived: number };
  assert.equal(result.providers.codex.status, 'blocked');
  assert.equal(result.archived, 0);
  await client.retention('check');
  await assert.rejects(client.retention('unsupported'), /Invalid retention target/);
  assert.equal(f.starts(), 0);
});

test('reopening cancels the canonical archive request before visibility changes and preserves backup history', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect();
  const alias = 'codex:reopen-alias';
  f.sessions.get = id => id === alias || id === f.session.id ? { ...f.session } : undefined;
  const restoredAt = '2026-10-01T00:00:00.000Z';
  await f.retentionStore.setPolicy({ id: f.session.id, archivedAt: '2026-10-02T00:00:00.000Z', archiveRevision: 4, restoredAt });
  const entry = { id: 'retained-backup', candidate: { rootId: f.session.id, ids: [f.session.id], reason: 'explicit-archive' as const, revisions: { [f.session.id]: 4 } }, phase: 'backup-verified' as const, updatedAt: restoredAt };
  await f.retentionStore.put(entry);
  await client.setClosed(f.session.id, true);
  await client.setClosed(alias, false);
  assert.deepEqual(f.retentionStore.policy(f.session.id), { id: f.session.id, archivedAt: undefined, archiveRevision: 5, restoredAt });
  assert.equal(f.retentionStore.policy(alias), undefined);
  assert.deepEqual(f.retentionStore.get(entry.id), entry);
  assert.equal(Boolean(client.applyClosed(f.session).closed), false);
  assert.equal(f.starts(), 0);
});

test('an archive request names 1 to 500 sessions, records each under its canonical ID, and reopening cancels it', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect();
  const alias = 'codex:request-alias';
  f.sessions.get = id => id === alias || id === f.session.id ? { ...f.session } : undefined;
  for (const invalid of [undefined, 'one', [], [''], [7], ['x'.repeat(4097)], Array.from({ length: 501 }, (_, i) => `s${i}`)]) {
    await assert.rejects(client.retention('requestArchive', invalid as string[]), /Invalid retention archive request/);
  }
  assert.deepEqual(await client.retention('requestArchive', [alias, 'cold-session']), { requested: 2 });
  assert.equal(f.retentionStore.policy(f.session.id)?.archiveWhenIdle, true);
  assert.equal(f.retentionStore.policy(alias), undefined);
  assert.equal(f.retentionStore.policy('cold-session')?.archiveWhenIdle, true);
  await client.setClosed(f.session.id, true);
  await client.setClosed(alias, false);
  const { reopenedAt, ...policy } = f.retentionStore.policy(f.session.id)!;
  assert.ok(reopenedAt); assert.deepEqual(policy, { id: f.session.id, archivedAt: undefined, archiveRevision: 2 });
  assert.equal(f.starts(), 0);
});

test('a session with an archive request is listed as leaving (not closed) at once; withdrawing or reopening shows it again', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.applyClosed(f.session).archiveRequested, undefined);
  await client.retention('requestArchive', [f.session.id]);
  // The answer carries the next snapshot: no poll needed.
  assert.deepEqual(client.applyClosed(f.session), { ...f.session, archiveRequested: true });
  assert.deepEqual(await client.retention('withdrawRequest', [f.session.id]), { withdrawn: 1 });
  assert.equal(client.applyClosed(f.session).archiveRequested, undefined);
  assert.equal(f.retentionStore.policy(f.session.id)?.archiveWhenIdle, undefined);
  await assert.rejects(client.retention('withdrawRequest', []), /Invalid retention archive request/);
  // A cycle holding retention's queue does not hold pages back: the polled snapshot shows the request before it is written.
  let release!: () => void;
  (f.retention!.service as unknown as { operations: Promise<unknown> }).operations = new Promise<void>(resolve => { release = resolve; });
  const pending = client.retention('requestArchive', [f.session.id]);
  try {
    await until(() => client.applyClosed(f.session).archiveRequested === true);
    assert.equal(f.retentionStore.policy(f.session.id)?.archiveWhenIdle, undefined, 'not written yet');
  } finally { release(); }
  await pending;
  assert.equal(f.retentionStore.policy(f.session.id)?.archiveWhenIdle, true);
  await client.setClosed(f.session.id, false);
  await until(() => client.applyClosed(f.session).archiveRequested === undefined);
  assert.equal(client.applyClosed(f.session).closed, undefined);
  assert.equal(f.starts(), 0);
});

test('reopening does not claim success or change visibility when archive cancellation fails or retention initialization is unavailable', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect(); await client.setClosed(f.session.id, true);
  t.mock.method(f.retention!.service, 'cancelArchiveRequest', async () => { throw new Error('fixture archive cancellation failed'); });
  await assert.rejects(client.setClosed(f.session.id, false), /archive cancellation failed/);
  assert.equal(client.applyClosed(f.session).closed, true);
  const unavailable = await fixture(true, false, 'fixture retention initialization unavailable'); t.after(unavailable.cleanup);
  const unavailableClient = await unavailable.connect(); await unavailableClient.setClosed(unavailable.session.id, true);
  assert.equal(unavailableClient.supports('retention'), false);
  await assert.rejects(unavailableClient.setClosed(unavailable.session.id, false), /retention initialization unavailable/);
  assert.equal(unavailableClient.applyClosed(unavailable.session).closed, true);
});

test('reopening brings back a conversation retention holds only when it is not read here, and says why one stays away', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  const client = await f.connect(), asked: string[] = [];
  const problems: Record<string, string> = {};
  t.mock.method(f.retention!.service, 'restoreProblems', () => problems);
  t.mock.method(f.retention!.service, 'restoreSession', async (id: string) => { asked.push(id); problems[id] = 'Its place is taken.'; throw new TowerError('conflict', problems[id]!); });
  assert.equal((await client.setClosed(f.session.id, false))?.id, f.session.id);
  assert.deepEqual(asked, [], 'one still listed is opened as it is, whatever retention holds of it');
  t.mock.method(f.sessions, 'get', () => undefined); t.mock.method(f.sessions, 'list', () => []);
  assert.equal(client.restoreProblem(f.session.id), undefined);
  await assert.rejects(client.setClosed(f.session.id, false), { kind: 'conflict', message: 'Its place is taken.' });
  assert.deepEqual(asked, [f.session.id]);
  await until(() => client.restoreProblem(f.session.id) === 'Its place is taken.');
});

test('reopening retries a real archive cancellation write failure and remains cancelled after state reload', async t => {
  const f = await fixture(true, true); t.after(f.cleanup);
  t.mock.method(console, 'error', () => {});
  const client = await f.connect();
  const restoredAt = '2026-10-01T00:00:00.000Z';
  const archivedAt = '2026-10-02T00:00:00.000Z';
  await f.retentionStore.setPolicy({ id: f.session.id, archivedAt, archiveRevision: 4, restoredAt });
  const entry = { id: 'retained-backup', candidate: { rootId: f.session.id, ids: [f.session.id], reason: 'explicit-archive' as const, revisions: { [f.session.id]: 4 } }, phase: 'backup-verified' as const, updatedAt: restoredAt };
  await f.retentionStore.put(entry);
  await client.setClosed(f.session.id, true);
  const root = f.retentionStore.root;
  const database = f.runs.sqlFixture();
  const gate = database.gate.bind(database);
  database.gate = async scope => scope === 'retention' ? { open: false, reasons: ['fixture SQL write held'] } : gate(scope);
  try {
    await assert.rejects(client.setClosed(f.session.id, false), /Retention storage held/);
    assert.equal(client.applyClosed(f.session).closed, true);
  } finally { database.gate = gate; }
  await client.setClosed(f.session.id, false);
  assert.equal(Boolean(client.applyClosed(f.session).closed), false);
  const reloaded = new RetentionStore(root, { storage: database }); await reloaded.start();
  assert.equal(reloaded.policy(f.session.id)?.archivedAt, undefined, 'successful retry must persist cancellation rather than leave the archive request to revive after restart');
  assert.equal(reloaded.policy(f.session.id)?.archiveRevision, 5);
  assert.equal(reloaded.policy(f.session.id)?.restoredAt, restoredAt);
  assert.deepEqual(reloaded.get(entry.id), entry);
  assert.equal(f.starts(), 0);
});

test('UI disconnect and reconnect preserve a running provider turn and its output', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const first = await f.connect();
  const run = await first.enqueue(f.session.id, 'Continue through the Tower restart');
  await until(() => first.list().some(item => item.id === run.id && item.status === 'running'));
  assert.equal(f.starts(), 1);
  await first.close();
  f.output('Produced while the UI was disconnected.');
  assert.equal(f.cancels(), 0);
  assert.equal(f.runs.list()[0].status, 'running');

  const second = await f.connect();
  assert.equal(second.list()[0].id, run.id);
  assert.equal(second.list()[0].status, 'running');
  assert.equal(second.list()[0].output, 'Produced while the UI was disconnected.');
  assert.equal(f.starts(), 1, 'reconnecting must not submit the prompt again');
  f.finish();
  await until(() => second.list()[0]?.status === 'completed');
  assert.equal(f.cancels(), 0);
  assert.equal(second.getSession(f.session.id)?.nativeId, f.session.nativeId);
});

test('explicit cancellation after reconnect interrupts exactly the requested provider turn', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const first = await f.connect();
  const run = await first.enqueue(f.session.id, 'Wait for explicit cancellation');
  await until(() => f.starts() === 1);
  await first.close();
  assert.equal(f.cancels(), 0);
  const second = await f.connect();
  await second.cancel(run.id);
  await until(() => second.list()[0]?.status === 'cancelled');
  assert.equal(f.cancels(), 1);
  await second.close();
  assert.equal(f.cancels(), 1);
});

async function rpc(socketPath: string, token: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/rpc', headers: { authorization: `Bearer ${token}` } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('a message sent to a worker that is closing was not taken, so it may be sent again', async t => {
  let ended!: () => void;
  const storageClosed = new Promise<void>(resolve => { ended = resolve; });
  const f = await fixture(false, false, undefined, undefined, async () => ({ closeStorage: () => storageClosed }));
  t.after(async () => { ended(); await f.cleanup(); });
  const client = await f.connect();
  const closing = f.host.close();
  await assert.rejects(client.enqueue(f.session.id, 'Sent while it closes'), { statusCode: 503, disposition: 'not-admitted' });
  assert.equal(f.starts(), 0);
  assert.deepEqual(f.runs.list(), []);
  ended(); await closing;
});

test('runner rejects unauthenticated cancellation and lifecycle method dispatch', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  const run = await client.enqueue(f.session.id, 'Remain running');
  await until(() => f.starts() === 1);
  const rejected = await rpc(f.host.socketPath, 'invalid', { protocol: RUNNER_PROTOCOL, method: 'cancel', args: [run.id] });
  assert.equal(rejected.status, 403);
  const token = await readFile(f.paths.token, 'utf8');
  for (const method of ['close', 'constructor', '__proto__']) {
    const response = await rpc(f.host.socketPath, token, { protocol: RUNNER_PROTOCOL, method, args: [] });
    assert.equal(JSON.parse(response.body).error.statusCode, 400);
  }
  assert.equal(f.cancels(), 0);
  assert.equal(f.runs.list()[0].status, 'running');
  f.finish();
});

test('closing the RPC host leaves the injected execution engine alive for adoption', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  const run = await client.enqueue(f.session.id, 'Survive connection host replacement');
  await until(() => f.starts() === 1);
  await client.close();
  await f.host.close();
  assert.equal(f.cancels(), 0);
  f.output('Still active');
  const replacement = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  t.after(() => replacement.close());
  const reconnected = await f.connect();
  assert.equal(reconnected.list()[0].id, run.id);
  assert.equal(reconnected.list()[0].output, 'Still active');
  f.finish();
  await until(() => reconnected.list()[0]?.status === 'completed');
  assert.equal(f.starts(), 1);
  await reconnected.close();
  await replacement.close();
});

test('a stale client cannot send cancellation to a replacement runner instance', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const stale = await f.connect();
  const run = await stale.enqueue(f.session.id, 'Keep running across host adoption');
  await until(() => f.starts() === 1);
  await f.host.close();
  const replacement = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  t.after(() => replacement.close());
  await assert.rejects(stale.cancel(run.id), /identity changed|incompatible/i);
  assert.equal(f.cancels(), 0);
  assert.equal(f.runs.list()[0].status, 'running');
  await stale.close();
  f.finish();
  await replacement.close();
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A detached worker with the fake provider beside it; `startUi` starts a Tower UI process of its own and waits until it shows the turn. */
async function detachedFixture(t: TestContext, provider: 'claude' | 'codex') {
  const directory = await temporaryFixture(`tower-process-${provider}-`);
  const stateDir = join(directory, 'state');
  for (const name of ['home', 'codex', 'claude']) await mkdir(join(directory, name));
  const paths = await runnerPaths(stateDir);
  const entry = fileURLToPath(new URL('./fixtures/durable-process.ts', import.meta.url));
  const uis: ReturnType<typeof spawn>[] = [], clients: DurableRunManager[] = [];
  const ended = (child: ReturnType<typeof spawn>) => child.exitCode !== null || child.signalCode !== null;
  const read = (name: string) => readFile(join(directory, name), 'utf8');
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const ui of uis) if (!ended(ui)) ui.kill('SIGTERM');
    const workerPid = existsSync(join(directory, 'worker-pid')) ? Number(readFileSync(join(directory, 'worker-pid'), 'utf8')) : undefined;
    if (workerPid && alive(workerPid)) {
      process.kill(workerPid, 'SIGTERM');
      await until(() => !alive(workerPid), 5000).catch(() => { if (alive(workerPid)) process.kill(workerPid, 'SIGKILL'); });
    }
    await removeTemporaryFixture(directory);
    await rm(paths.directory, { recursive: true, force: true });
  });
  return {
    read,
    startUi: async () => {
      const ui = spawn(process.execPath, ['--import', 'tsx', entry, '--fixture-ui', stateDir], {
        env: { ...process.env, HOME: join(directory, 'home'), CODEX_HOME: join(directory, 'codex'), CLAUDE_CONFIG_DIR: join(directory, 'claude'),
          FIXTURE_PROVIDER: provider, FIXTURE_ROOT: directory },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      uis.push(ui);
      let stderr = '';
      ui.stderr.on('data', data => { stderr += data; });
      const ready = await until(async () => {
        if (ended(ui)) throw new Error(`Fixture UI exited before ready: ${stderr}`);
        const shown = existsSync(join(directory, 'ui-ready.json')) && JSON.parse(await read('ui-ready.json')) as { pid: number; runId: string; sessionId: string };
        return shown && shown.pid === ui.pid && shown;
      }, 15_000);
      /** Ends this UI process as a restart does. */
      const stop = async () => { ui.kill('SIGTERM'); await until(() => ended(ui)); assert.equal(ui.exitCode, 0, stderr); };
      return { ...ready, stop };
    },
    connect: async () => { const client = new DurableRunManager({ stateDir, pollMs: 10 }); clients.push(client); await client.start(); return client; },
  };
}

for (const provider of ['claude', 'codex'] as const) {
  test(`detached ${provider} stdio task survives actual UI SIGTERM, retains approval, and supports explicit cancel`, { timeout: 30_000 }, async t => {
    const f = await detachedFixture(t, provider);
    const ui = await f.startUi();
    const workerPid = Number(await f.read('worker-pid'));
    const providerPid = JSON.parse((await f.read('provider-pids.jsonl')).trim().split('\n')[0]).pid as number;
    assert.notEqual(workerPid, ui.pid);
    assert.equal(alive(providerPid), true);
    await ui.stop();
    assert.equal(alive(workerPid), true, 'detached worker must outlive the UI process');
    assert.equal(alive(providerPid), true, 'the same native stdio process must remain alive');

    const client = await f.connect();
    const resumed = client.list().find(run => run.id === ui.runId)!;
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.approvals?.length, 1);
    assert.equal((await f.read('provider-pids.jsonl')).trim().split('\n').length, 1, 'UI reconnect must not spawn another provider');
    await client.respondToApproval(resumed.id, resumed.approvals![0].id, 'allow');
    await until(() => client.list().find(run => run.id === resumed.id)?.status === 'completed');

    const waiting = await client.enqueue(ui.sessionId, 'hold-for-cancel');
    await until(() => {
      const active = client.list().find(run => run.id === waiting.id);
      return active?.status === 'running' && (provider !== 'codex' || active.output.includes('fixture-holding'));
    });
    await client.cancel(waiting.id);
    await until(() => client.list().find(run => run.id === waiting.id)?.status === 'cancelled');
    const transcript = await f.read('transcript.jsonl');
    if (provider === 'codex') assert.equal(transcript.split('\n').filter(line => line.includes('"method":"turn/interrupt"')).length, 1);
    assert.equal(alive(workerPid), true);
  });
}

test('a turn’s tools keep answering its credential while the web process ends and another one attaches, until the turn ends', { timeout: 60_000 }, async t => {
  const f = await detachedFixture(t, 'codex');
  const first = await f.startUi();
  // As the provider was given them, for the whole of its turn.
  const opened = (await f.read('transcript.jsonl')).trim().split('\n').map(line => JSON.parse(line)).find(frame => frame.method === 'thread/resume');
  const server = (name: string): HttpMcpServer => { const { url, http_headers } = opened.params.config.mcp_servers[name]; return { url, headers: http_headers }; };
  const todos = () => callTool(server('tower_todos'), 'todos_overview');
  assert.deepEqual(await todos(), { value: { web: first.pid } });

  await first.stop();
  assert.ok((await listTools(server('tower'))).length, 'the worker answers by itself');
  assert.match((await todos()).error!, /not running/, 'the todos are the web’s');

  const second = await f.startUi();
  assert.deepEqual([second.runId, second.pid === first.pid], [first.runId, false]);
  assert.ok((await listTools(server('tower'))).length);
  assert.deepEqual(await todos(), { value: { web: second.pid } });
  assert.equal((await f.read('provider-pids.jsonl')).trim().split('\n').length, 1, 'by the same provider process');

  const client = await f.connect();
  await client.cancel(first.runId);
  await until(async () => (await post(server('tower_todos'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status === 403);
});

test('Slack monitoring keeps execution worker alive without web clients until explicitly paused', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let active = true;
  let idle = false;
  let checks = 0;
  const slack = { on: () => undefined, off: () => undefined, hasActive: () => { checks++; return active; } } as unknown as SlackService;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, slack, idleMs: 0, onIdle: () => { idle = true; } });
  t.after(() => host.close());
  await until(() => checks >= 1);
  assert.equal(idle, false, 'Slack owns its lifetime independently of any connected web client');
  active = false;
  await until(() => idle);
});

test('a Claude Code or Codex update in flight keeps the execution worker alive without web clients', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let updating = true;
  let idle = false;
  let checks = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, idleMs: 0, busy: () => { checks++; return updating; }, onIdle: () => { idle = true; } });
  t.after(() => host.close());
  await until(() => checks >= 2);
  assert.equal(idle, false, 'the worker keeps its lock, and a new web its way back in, until the update ends');
  updating = false;
  await until(() => idle);
});

const slackStatus: SlackPublicStatus = { connected: true, enabled: true, status: 'connected', rules: [], events: [{ id: 'mention', mode: 'conversation', status: 'completed', runId: 'r', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', rules: [], prompt: 'BODY',
  mention: { id: 'Ev1', teamId: 'T', channel: 'C', user: 'U', ts: '1', threadTs: '1', text: 'review please' } }] };

test('a page follows Slack through summaries and single conversations, during a worker handoff too', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const asked: unknown[][] = [];
  const events = new EventEmitter();
  const slack = {
    overview: () => { asked.push(['overview']); return slackStatus; },
    summary: (held?: string) => { asked.push(['summary', held]); return tagged(summarizeSlackStatus(slackStatus), held); },
    workflow: (id: string, held?: string) => { asked.push(['workflow', id, held]); return tagged(slackStatus.events[0], held); },
    projection: () => undefined,
    mutate: async (action: string) => { asked.push(['mutate', action]); return slackStatus; },
    change: async (action: string) => { asked.push(['change', action]); },
    on: events.on.bind(events), off: events.off.bind(events),
    coordinatorSessionIds: () => [], sessionMcp: () => undefined, sessionThread: () => undefined, hasActive: () => true,
  } as unknown as SlackService;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false, handedOff = false;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, slack,
    quiesce: async () => { entered = true; await gate; }, startSuccessor: () => { handedOff = true; } });
  t.after(() => host.close());
  const client = await f.connect();
  assert.equal(client.supports('slackSummary'), true);
  const followed = async () => {
    const list = await client.slackSummary(), open = await client.slackWorkflow('mention');
    assert.deepEqual(list, JSON.parse(JSON.stringify(tagged(summarizeSlackStatus(slackStatus)))));
    assert.deepEqual(open.value, slackStatus.events[0]);
    assert.deepEqual(await client.slackSummary(list.etag), { etag: list.etag });
    assert.deepEqual(await client.slackWorkflow('mention', open.etag), { etag: open.etag });
  };
  await followed();
  assert.ok(!asked.some(([method]) => method === 'overview'), 'no whole conversation is copied to make a list');
  const token = await readFile(f.paths.token, 'utf8');
  const { instance } = JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [] })).body) as { instance: string };
  for (const [method, args] of [['slackOverview', [{ summary: true }]], ['slackWorkflow', ['mention']]] as const) {
    const reply = JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method, args, instance })).body);
    assert.ok(reply.result.value); assert.equal(reply.snapshot, undefined, `${method} does not resend engine state`);
  }
  // The regular poll brings engine state when Slack changed, now that following Slack no longer does.
  const poll = async (revision?: number) => (JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [], instance, revision })).body) as { snapshot?: { revision: number } }).snapshot;
  // What this worker's own start still changes comes first.
  const revision = await until(async () => { const { revision } = (await poll())!; return await poll(revision) === undefined && revision; });
  events.emit('change');
  assert.ok((await poll(revision))!.revision > revision);
  assert.deepEqual(await client.slackOverview(), slackStatus, 'a page from before the update still gets everything');
  assert.deepEqual(await client.slackMutate('settings', { enabled: true }), slackStatus);
  assert.equal(await client.slackChange('settings', { enabled: true }), undefined);
  assert.deepEqual(asked.slice(-2), [['mutate', 'settings'], ['change', 'settings']]);
  await client.requestHandoff(true);
  await until(() => entered);
  await followed();
  const refused = JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'slackMutate', args: ['settings', { enabled: true }], instance })).body);
  assert.equal(refused.error.disposition, 'handoff');
  release();
  await until(() => handedOff);
});

test('behind a worker from before Slack summaries the web process makes the summary and finds the single conversation itself', async t => {
  const directory = await temporaryFixture('tower-legacy-slack-');
  const stateDir = join(directory, 'state');
  const legacy = await startLegacyRunner(stateDir, { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] }, { slackOverview: slackStatus, slackMutate: slackStatus }, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir, pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await legacy.close(); await removeTemporaryFixture(directory); await rm(legacy.directory, { recursive: true, force: true }); });
  await client.start();
  assert.equal(client.supports('slackSummary'), false);
  const list = await client.slackSummary();
  assert.deepEqual(list.value, summarizeSlackStatus(slackStatus));
  assert.deepEqual(await client.slackSummary(list.etag), { etag: list.etag });
  const open = await client.slackWorkflow('mention');
  assert.deepEqual(open.value, slackStatus.events[0]);
  assert.deepEqual(await client.slackWorkflow('mention', open.etag), { etag: open.etag });
  await assert.rejects(client.slackWorkflow('missing'), { kind: 'not-found' });
  assert.equal(await client.slackChange('settings', { language: 'ko' }), undefined, 'its whole answer goes no further');
  assert.deepEqual([...new Set(legacy.methods.filter(method => method !== 'snapshot'))], ['requestHandoff', 'slackOverview', 'slackMutate']);
});

test('of the sessions a worker reports, those that wait in a terminal can be asked for alone; an older worker reports none', async t => {
  const directory = await temporaryFixture('tower-terminal-waits-');
  const stateDir = join(directory, 'state');
  const session = (id: string, more: Partial<Session> = {}): Session => ({ id: `claude:${id}`, nativeId: id, provider: 'claude', title: id, cwd: '/work', project: 'work', status: 'working', statusReason: '',
    createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...more });
  const wait = { for: 'approval', since: '2026-12-25T00:00:00.000Z' } as const;
  const runner = await startLegacyRunner(stateDir, { runs: [], sessions: [session('older'), session('waits', { waiting: wait })], nativeIds: {}, settled: [], autoPrompts: [] }, {}, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir, pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await runner.close(); await removeTemporaryFixture(directory); await rm(runner.directory, { recursive: true, force: true }); });
  assert.deepEqual(client.waitingSessions(), [], 'before the first answer');
  await client.start();
  assert.equal(client.sessionList().length, 2);
  assert.deepEqual(client.waitingSessions().map(item => [item.id, item.waiting]), [['claude:waits', wait]]);
});

test('only the owner’s own message can approve a Slack send; agent work and correlation IDs never can', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const ownerMessages: string[] = [];
  const slack = {
    on: () => undefined, off: () => undefined,
    withOwnerTurnAdmission: <T>(admit: () => Promise<T>) => admit(),
    sessionWorkflow: () => undefined, sessionThread: () => undefined,
    ownerChat: async (_id: string, message: string) => { ownerMessages.push(message); return { prompt: message, instructions: '[owner receipt]' }; },
    coordinatorSessionIds: () => [],
  } as unknown as SlackService;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, slack });
  t.after(() => host.close());
  const client = await f.connect();
  const owner = await client.enqueue(f.session.id, '1번 보내주세요');
  // The conversation shows the owner's words; the receipt reaches the agent as instructions it cannot go without.
  assert.equal(owner.prompt, '1번 보내주세요');
  assert.equal(owner.instructions, undefined, 'the page never sees the receipt');
  assert.deepEqual(f.runs.list().find(run => run.id === owner.id) && f.runs.table.runs.get(owner.id)?.instructions, { text: '[owner receipt]', required: true });
  assert.deepEqual(owner.origin, { kind: 'owner' });
  const agent = await client.enqueue(f.session.id, '승인합니다', {}, { origin: { kind: 'agent', runId: owner.id } });
  assert.equal(agent.prompt, '승인합니다');
  assert.deepEqual(agent.origin, { kind: 'agent', runId: owner.id });
  assert.deepEqual(ownerMessages, ['1번 보내주세요']);
});

test('the web connection cannot claim Slack or trigger origins for its requests', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  const workflowId = '12345678-1234-4234-8234-123456789abc';
  for (const origin of [{ kind: 'slack' as const, workflowId }, { kind: 'trigger' as const, triggerId: 'daily' }]) {
    await assert.rejects(client.enqueue(f.session.id, 'Pretend to be automation', {}, { origin }), /only admit owner or agent work/);
    await assert.rejects(client.create({ provider: 'codex', cwd: f.session.cwd, prompt: 'Pretend' }, { origin }), /only admit owner or agent work/);
  }
  assert.equal(client.list().length, 0);
  assert.equal(client.supports('origins'), true);
});

test('web reports the attached worker version and keeps requested effort on the durable run', async t => {
  const { APP_VERSION } = await import('../../../shared/app-identity.js');
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.runnerVersion(), APP_VERSION);
  const run = await client.enqueue(f.session.id, 'Think harder', { effort: 'high' });
  await until(() => client.list().some(item => item.id === run.id));
  assert.equal(client.list().find(item => item.id === run.id)?.effort, 'high');
});

test('the worker serves native conversation pages without the native file path or an attached snapshot', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const calls: unknown[][] = [];
  const messages = [{ id: 'm1', role: 'assistant' as const, text: 'From the native file', timestamp: new Date().toISOString() }];
  f.sessions.detail = async (id, before, limit) => {
    calls.push([id, before, limit]);
    return { session: { ...f.session, filePath: '/private/native.jsonl' }, messages, hasMore: true, nextBefore: 42, skipped: 2 };
  };
  const client = await f.connect();
  assert.deepEqual(await client.sessionHistory(f.session.nativeId, 100, 50), { messages, hasMore: true, nextBefore: 42, skipped: 2 });
  assert.deepEqual(calls, [[f.session.nativeId, 100, 50]]);
  await assert.rejects(client.sessionHistory(''), { kind: 'invalid' });
  const token = await readFile(f.paths.token, 'utf8');
  const { instance } = JSON.parse((await rpc(f.host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [] })).body) as { instance: string };
  const reply = JSON.parse((await rpc(f.host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'sessionHistory', args: [f.session.nativeId, -1, 1.5], instance })).body);
  assert.equal(reply.snapshot, undefined, 'reading history does not resend engine state');
  assert.doesNotMatch(JSON.stringify(reply), /private\/native/);
  assert.deepEqual(calls.at(-1), [f.session.nativeId, undefined, undefined], 'invalid page values fall back to defaults');
});

test('the worker searches what conversations say and reads on from a place in one, without resending engine state', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const messages = [{ id: 'm2', role: 'user' as const, text: 'Later', timestamp: new Date().toISOString() }];
  const calls: unknown[][] = [];
  f.sessions.following = async (id, from, limit) => { calls.push([id, from, limit]); return { session: { ...f.session, filePath: '/private/native.jsonl' }, messages, hasMore: true, nextBefore: from, nextAfter: 90 }; };
  const queries: SessionSearch[] = [];
  const pageSearch = new PageSearch({ sessions: () => [f.session], search: async (_id, query) => { queries.push(query); return { count: 1, matches: [{ message: messages[0]!, cursor: 42 }], bytes: 1 }; } });
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, pageSearch });
  t.after(() => host.close());
  const client = await f.connect();
  assert.equal(client.supports('sessionSearch'), true);
  const page = await client.sessionSearch({ query: 'later' });
  assert.deepEqual(page.sessions.map(item => [item.id, item.matches[0]!.messageId, item.matches[0]!.cursor]), [[f.session.id, 'm2', 42]]);
  assert.equal(queries[0]!.maxBytes, PAGE_SEARCH_BUDGET.bytes);
  assert.ok(queries[0]!.deadline! <= Date.now() + PAGE_SEARCH_BUDGET.ms);
  await assert.rejects(client.sessionSearch({ query: '' }), { kind: 'invalid' });
  assert.deepEqual(await client.sessionHistory(f.session.nativeId, undefined, 50, 42), { messages, hasMore: true, nextBefore: 42, nextAfter: 90 });
  assert.deepEqual(calls, [[f.session.nativeId, 42, 50]]);
  const token = await readFile(f.paths.token, 'utf8');
  const { instance } = JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [] })).body) as { instance: string };
  assert.equal(JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'sessionSearch', args: [{ query: 'later' }], instance })).body).snapshot, undefined);
});

test('behind an older worker a search says it arrives with the worker’s update, and nothing is sent', async t => {
  const directory = await temporaryFixture('tower-legacy-search-');
  const stateDir = join(directory, 'state');
  const legacy = await startLegacyRunner(stateDir, { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] }, {}, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir, pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await legacy.close(); await removeTemporaryFixture(directory); await rm(legacy.directory, { recursive: true, force: true }); });
  await client.start();
  assert.equal(client.supports('sessionSearch'), false);
  await assert.rejects(client.sessionSearch({ query: 'webhook' }), { kind: 'unavailable', disposition: 'not-admitted', message: /실행 워커가 아직 새 버전으로 바뀌지 않아/ });
  // It would answer with its newest page instead of the one after that place.
  await assert.rejects(client.sessionHistory('native', undefined, 50, 42), { kind: 'unavailable', disposition: 'not-admitted' });
  assert.deepEqual([...new Set(legacy.methods.filter(method => method !== 'snapshot'))], ['requestHandoff']);
});

test('a web Auto Prompt is admitted as the owner’s request but never read as Slack send approval', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const ownerMessages: string[] = [];
  const submitted: unknown[] = [];
  const slack = { on: () => undefined, off: () => undefined, withOwnerTurnAdmission: <T>(admit: () => Promise<T>) => admit(), sessionWorkflow: () => undefined, sessionThread: () => undefined, coordinatorSessionIds: () => [], ownerChat: async (_id: string, message: string) => { ownerMessages.push(message); return message; } } as unknown as SlackService;
  const { EventEmitter } = await import('node:events');
  const autoPrompts = Object.assign(new EventEmitter(), {
    list: () => [], updateContext: () => {}, pauseAttachmentCleanup: async () => {}, resumeAttachmentCleanup: () => {}, cancel: async () => { throw new Error('unused'); },
    submit: async (input: { requestId: string; provider: 'codex'; prompt: string }, internal: unknown) => {
      submitted.push(internal);
      return { id: input.requestId, provider: input.provider, prompt: input.prompt, routerModel: 'gpt', status: 'queued' as const, createdAt: '', updatedAt: '' };
    },
  }) as unknown as import('../../../server/auto-prompt/manager.js').AutoPromptManager;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, slack, autoPrompts });
  t.after(() => host.close());
  const client = await f.connect();
  await client.submitAutoPrompt({ requestId: '12345678-1234-4234-8234-123456789abc', provider: 'codex', prompt: '1번 보내주세요' });
  assert.deepEqual(submitted, [{ origin: { kind: 'owner' } }]);
  assert.deepEqual(ownerMessages, []);
});

test('Auto Prompt snapshots read coordinator IDs once and use a fresh set on each read', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const listed = Array.from({ length: 200 }, (_, index) => ({ ...f.session, id: `codex:fixture-${index}`, nativeId: `fixture-${index}` }));
  listed[198] = { ...listed[198]!, status: 'completed', activeProcess: false, launchedBy: { kind: 'trigger', triggerId: 'finished' } };
  listed[199] = { ...listed[199]!, status: 'working', launchedBy: { kind: 'trigger', triggerId: 'active' } };
  f.sessions.list = () => listed;
  let calls = 0;
  let coordinator = listed[0]!.id;
  const slack = {
    automation: { workflows: () => [] }, sessionWorkflow: () => undefined, sessionThread: () => undefined,
    on: () => undefined, off: () => undefined,
    coordinatorSessionIds: () => { calls++; return [coordinator]; },
  } as unknown as SlackService;
  let context!: Parameters<import('../../../server/auto-prompt/manager.js').AutoPromptManager['updateContext']>[0];
  const { EventEmitter } = await import('node:events');
  const autoPrompts = Object.assign(new EventEmitter(), {
    list: () => [], updateContext: (value: typeof context) => { context = value; },
    pauseAttachmentCleanup: async () => {}, resumeAttachmentCleanup: () => {},
  }) as unknown as import('../../../server/auto-prompt/manager.js').AutoPromptManager;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, slack, autoPrompts });
  t.after(() => host.close());
  const first = context.snapshot();
  assert.equal(calls, 1);
  assert.deepEqual(first.sessions.map(session => session.id), listed.filter(session => session.id !== coordinator && session.id !== listed[198]!.id).map(session => session.id));
  coordinator = listed[1]!.id;
  const second = context.snapshot();
  assert.equal(calls, 2);
  assert.deepEqual(second.sessions.map(session => session.id), listed.filter(session => session.id !== coordinator && session.id !== listed[198]!.id).map(session => session.id));
  assert.equal(f.starts(), 0);
});

test('an outdated worker hands off only when nothing is running, and the web follows its successor', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const successors: Array<{ execPath: string; args: string[] }> = [];
  let successor: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  let handoffs = 0;
  let credentialAtSpawn: boolean | undefined;
  let carried: string | undefined;
  const first = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    quiesce: async () => { handoffs++; },
    handoffCarry: () => Buffer.from('open vault'),
    startSuccessor: (command, nonce, carry) => {
      successors.push(command); carried = carry?.toString();
      credentialAtSpawn = existsSync(f.paths.token);
      void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: nonce }).then(host => { successor = host; });
    } });
  t.after(async () => { await first.close(); await successor?.close(); });
  const client = await f.connect();
  const run = await client.enqueue(f.session.id, 'Keep working through the deploy');
  await until(() => f.starts() === 1);
  assert.equal(await client.requestHandoff(true), true);
  await checks();
  assert.equal(handoffs, 0, 'a running turn keeps the old worker in service');
  assert.equal(existsSync(join(f.stateDir, 'runner-runtime', 'handoff.json')), false);
  f.finish();
  await until(() => successors.length === 1 && successor);
  assert.equal(handoffs, 1);
  assert.equal(credentialAtSpawn, false, 'the old worker removed its own credential before the successor could write one');
  assert.deepEqual(successors[0].args.slice(-2), ['--runner-worker', f.paths.stateDir]);
  assert.equal(carried, 'open vault', 'the successor is started with the state only it may receive');
  await until(() => client.list().some(item => item.id === run.id) && client.supports('handoff') && (client as unknown as { snapshot: { instance: string } }).snapshot.instance === successor!.instance);
  const after = await client.enqueue(f.session.id, 'Sent after the handoff');
  assert.equal(after.origin?.kind, 'owner');
});

test('a worker started without a test schedule hands off once, on its own once-a-second check', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  // Only intervals created from here on are fake: the worker's two check timers among them, the fixture's own stay real.
  t.mock.timers.enable({ apis: ['setInterval'] });
  let looks = 0, handoffs = 0, successors = 0;
  let successor: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  // No `scheduleChecks`: the worker falls back to production's `everySecond`, as every real worker does.
  const first = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, scheduleChecks: undefined,
    busy: () => { looks++; return false; }, quiesce: async () => { handoffs++; },
    startSuccessor: (_command, nonce) => {
      successors++;
      void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: nonce }).then(host => { successor = host; });
    } });
  // A long poll: the client's own fake interval never fires within the ticks below.
  const client = await f.connect(60_000);
  assert.equal(await client.requestHandoff(true), true);
  t.mock.timers.tick(999);
  // A check that ran would have asked the services synchronously, before its first await.
  assert.deepEqual([looks, handoffs, successors], [0, 0, 0], 'no check before the first second');
  t.mock.timers.tick(1);
  await until(() => successor);
  assert.deepEqual([handoffs, successors], [1, 1], 'the first check hands off');
  assert.notEqual(successor!.instance, first.instance);
  t.mock.timers.tick(3000);
  assert.deepEqual([handoffs, successors], [1, 1], 'the closed worker stopped its checks');
});

test('updating on request stops the running turn at the deadline, hands off, and leaves its continuation queued', async t => {
  // The wrap-up deadline is read from a clock that moves only when the test moves it.
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let handoffs = 0;
  let successorStarted = 0;
  // This newer web asks for a handoff as it starts; the worker's checks wait until the turn runs, or the idle worker
  // would hand off (and refuse the turn) before it is sent.
  const driver = new CheckDriver();
  driver.held = true;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { await stopFixtureWriter(f.runs); handoffs++; }, startSuccessor: () => { successorStarted++; } }, driver);
  t.after(() => host.close());
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0' });
  t.after(() => client.close());
  await client.start();
  const run = await client.enqueue(f.session.id, 'Long work');
  await until(() => f.starts() === 1 && client.list().some(item => item.id === run.id && item.status === 'running'));
  driver.held = false;
  await driver.checks();
  assert.equal(handoffs, 0, 'a running turn keeps the worker');
  const answer = await client.forceUpdate(300);
  assert.equal(Date.parse(answer.deadline), clock + 300);
  await until(() => client.updateDrain() !== undefined);
  const queued = await client.enqueue(f.session.id, 'Sent while updating');
  assert.equal(queued.status, 'queued');
  await checks();
  assert.deepEqual([f.cancels(), successorStarted], [0, 0], 'the running turn wraps up until the deadline');
  clock += 300;
  await until(() => f.cancels() === 1 && successorStarted === 1, 20_000);
  assert.equal(handoffs, 1);
  // Flush the actual SQL owner before inspecting its committed projection.
  await until(() => f.runs.list().find(item => item.id === run.id)?.error !== undefined);
  await f.runs.flushState();
  const saved = (await fixtureDocuments(f.runs)).runs;
  const stopped = saved.find(item => item.id === run.id);
  assert.ok(stopped);
  assert.equal(stopped.status, 'cancelled');
  assert.ok(typeof stopped.error === 'string');
  assert.match(stopped.error, /Tower update/);
  const resume = saved.find(item => item.scheduled?.resume === 'update');
  assert.ok(resume);
  assert.equal(resume.status, 'queued');
  assert.ok(resume.scheduled);
  assert.equal(resume.scheduled.resume, 'update');
  assert.equal(resume.scheduled.afterRunId, run.id);
  const carried = saved.find(item => item.id === queued.id);
  assert.ok(carried);
  assert.equal(carried.status, 'queued');
  // SQL documents retain this private field beyond the public Run projection.
  assert.ok('keepQueued' in carried);
  assert.equal(carried.keepQueued, true, 'the next worker keeps it queued');
});

test('updating on request is refused while the worker already runs this version', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  await assert.rejects(client.forceUpdate(), { kind: 'conflict' });
});

test('while an update of this computer is being tried, the new web does not take the worker over', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let handoffs = 0;
  let handedOff = false;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { handoffs++; }, startSuccessor: () => {}, onHandedOff: () => { handedOff = true; } });
  let held = true;
  let holdChecks = 0;
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0', handoffHeld: async () => { holdChecks++; return held; } });
  // Closed here, before the fixture's own cleanup removes the folder they write to.
  try {
    await client.start();
    // The web looked at the hold several times, and the worker at its requests, without a handoff.
    await until(() => holdChecks >= 3);
    await checks();
    assert.equal(handoffs, 0, 'going back to the previous version must still find the previous worker');
    held = false;
    await until(() => handedOff);
    assert.equal(handoffs, 1);
  } finally { await client.close(); await host.close(); }
});

test('while an update is verified, a restore or an update on request is refused with the verification message', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0', handoffHeld: async () => true });
  try {
    await client.start();
    await assert.rejects(client.restartWorker(), { kind: 'conflict', message: /still verifying/ });
    await assert.rejects(client.forceUpdate(), { kind: 'conflict', message: /still verifying/ });
  } finally { await client.close(); }
});

test('a hold that cannot be checked keeps the worker until the check works again', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let handoffs = 0;
  let handedOff = false;
  // Quiesce runs before the handoff record is written; only onHandedOff says the worker has stopped writing here.
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { handoffs++; }, startSuccessor: () => {}, onHandedOff: () => { handedOff = true; } });
  let unreadable = true;
  let holdChecks = 0;
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0', handoffHeld: async () => { holdChecks++; if (unreadable) throw new Error('ELOOP: too many symbolic links'); return false; } });
  try {
    await client.start();
    await until(() => holdChecks >= 3);
    await checks();
    assert.equal(handoffs, 0, 'whether an update is still tried cannot be told, so the previous worker stays');
    unreadable = false;
    await until(() => handedOff);
    assert.equal(handoffs, 1);
  } finally { await client.close(); await host.close(); }
});

test('with a live helper and a hold unreadable past 15 minutes, automatic handoff, restore and update on request are all refused, across a web restart', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let handoffs = 0;
  let successors = 0;
  const run = await f.runs.enqueue(f.session.id, 'Keeps running while the hold cannot be read');
  await until(() => f.starts() === 1);
  let handedOff = false;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { handoffs++; }, startSuccessor: () => { successors++; }, onHandedOff: () => { handedOff = true; } });
  const { hold, lock } = updatePaths(f.stateDir);
  await mkdir(runtimePaths(f.stateDir).root, { recursive: true });
  await symlink(hold, hold);
  await writeFile(lock, String(process.pid));
  let holdChecks = 0;
  const web = () => new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0', handoffHeld: () => { holdChecks++; return handoffHeld(f.stateDir, Date.now() + 16 * 60_000); } });
  /** The web looked at the hold several more times, and the worker at its requests, without a handoff. */
  const looked = async () => { const target = holdChecks + 3; await until(() => holdChecks >= target); await checks(); };
  let client = web();
  try {
    await client.start();
    await looked();
    assert.equal(handoffs, 0);
    await assert.rejects(client.restartWorker(), { kind: 'conflict', message: /could not check/ });
    await assert.rejects(client.forceUpdate(), { kind: 'conflict', message: /could not check/ });
    await client.close();
    client = web();
    await client.start();
    await looked();
    assert.equal(handoffs, 0, 'a new web attached meanwhile does not take the worker either');
    assert.equal(successors, 0);
    assert.equal(f.cancels(), 0, 'the running turn is untouched');
    assert.equal(f.runs.list().find(item => item.id === run.id)?.status, 'running');
    await rm(hold);
    await rm(lock);
    f.finish();
    await until(() => handedOff);
    assert.equal(handoffs, 1);
  } finally { await client.close(); await host.close(); }
});

test('a worker newer than this web, left by an update that was undone, is not handed back to it', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let handoffs = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { handoffs++; }, startSuccessor: () => {} });
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '0.0.1' });
  try {
    await client.start();
    assert.equal(await client.requestHandoff(), false);
    await checks();
    assert.equal(handoffs, 0);
  } finally { await client.close(); await host.close(); }
});

test('a worker that has to start while an update is tried is the previous version’s', async t => {
  const directory = await temporaryFixture('tower-held-worker-');
  const stateDir = join(directory, 'state');
  const spawned: Array<{ execPath: string; args: string[] }> = [];
  const client = new DurableRunManager({ stateDir, startupTimeoutMs: 200, heldWorkerEntry: async () => '/versions/1.0.0/bin/tower.mjs', spawn: command => spawned.push(command) });
  t.after(async () => { await client.close(); await removeTemporaryFixture(directory); });
  await assert.rejects(client.start());
  assert.deepEqual(spawned.map(command => command.args), [['/versions/1.0.0/bin/tower.mjs', '--runner-worker', await realpath(stateDir)]]);
});

test('requests that arrive while the worker hands off are refused, never half-accepted', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  let handedOff = false;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    quiesce: async () => { entered = true; await gate; }, startSuccessor: () => { handedOff = true; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.requestHandoff(true);
  await until(() => entered);
  // As it leaves the worker: the web process sends it again (below).
  const token = await readFile(f.paths.token, 'utf8');
  for (const [method, args] of [['enqueue', [f.session.id, 'Arrives mid-handoff']], ['slackMutate', ['settings', {}]]] as const) {
    const change = JSON.parse((await rpc(f.paths.socket, token, { protocol: RUNNER_PROTOCOL, method, args })).body);
    assert.equal(change.error.disposition, 'handoff', `${method}: one that names no worker is refused too`);
  }
  assert.equal(f.runs.list().length, 0);
  release();
  await until(() => handedOff);
});

/** A worker that stops in the middle of its handover until `release`, and then has `next` started in its place. */
async function changeover(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, next: (nonce: string) => void) {
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await f.host.close();
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { entered = true; await gate; }, startSuccessor: (_command, nonce) => next(nonce) });
  t.after(() => { release(); return host.close(); });
  return { release, entered: () => entered };
}

test('what the owner does while the worker is replaced reaches the next one, once: the answer to an approval, and a message', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const answered: unknown[][] = [];
  t.mock.method(f.runs, 'respondToApproval', async (...args: unknown[]) => { answered.push(args); return { id: args[0] }; });
  let start!: () => void;
  const worker = await changeover(t, f, nonce => { start = () => { void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: nonce }); }; });
  const client = await f.connect();
  const before = (client as unknown as { snapshot: { instance: string } }).snapshot.instance;
  await client.requestHandoff(true);
  await until(worker.entered);
  const answer = client.respondToApproval('run', 'approval', 'allow');
  await checks();
  assert.deepEqual(answered, [], 'the worker that leaves takes none');
  worker.release();
  await until(() => start);
  // Nobody listens now: one said in this moment waits for the next worker as well.
  const message = client.enqueue(f.session.id, 'Sent between two workers');
  start();
  assert.deepEqual(await answer, { id: 'run' });
  assert.equal((await message).status, 'queued');
  assert.deepEqual(answered, [['run', 'approval', 'allow']]);
  assert.equal(f.runs.list().length, 1);
  assert.notEqual((client as unknown as { snapshot: { instance: string } }).snapshot.instance, before);
});

/** The turn of this fixture as a turn host would hold it: it goes on without the worker, and the host is told where its tools are. */
function hosted(f: Awaited<ReturnType<typeof fixture>>) {
  const calls: string[] = [];
  Object.assign(f.runs, { ownsWork: () => false, outlives: () => true, pauseTurns: async () => { calls.push('paused'); }, resumeTurns: () => { calls.push('resumed'); },
    serveTools: async (port: number | null) => { calls.push(port === null ? 'tools held' : 'tools served'); } } satisfies Pick<RunManager, 'ownsWork' | 'outlives' | 'pauseTurns' | 'resumeTurns' | 'serveTools'>);
  return calls;
}

test('a turn’s tool call that waits for another Tower is answered before the worker leaves, though that answer comes as a request of its own', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const calls = hosted(f);
  let resolver!: Parameters<RunManager['setRunToolResolver']>[0];
  const set = f.runs.setRunToolResolver.bind(f.runs);
  t.mock.method(f.runs, 'setRunToolResolver', (next: typeof resolver) => { resolver = next; set(next); });
  const driver = new CheckDriver();
  driver.held = true;
  let successors = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => { calls.push('saved'); }, startSuccessor: () => { successors++; } }, driver);
  t.after(() => host.close());
  const client = await f.connect();
  const run = await f.runs.enqueue(f.session.id, 'Work for a todo of another Tower', {}, { origin: { kind: 'owner', controllerId: 'other-tower' }, hostTodo: { assignment: '20000000-0000-4000-8000-000000000001', todo: 'todo' } });
  await until(() => f.starts() === 1);
  const server = resolver(f.runs.get(run.id)!, f.session).servers!.tower_host_todo as HttpMcpServer;
  const read = callTool(server, 'host_todo_read');
  const [request] = await until(async () => { const { requests } = await client.hostTodoCall('poll', ['other-tower']) as { requests: { id: string }[] }; return requests.length ? requests : undefined; });
  await client.requestHandoff(true);
  driver.held = false;
  await until(() => calls.includes('tools held'));
  assert.deepEqual(calls, ['tools held'], 'the turn goes on until its call is over');
  await client.hostTodoCall('answer', ['other-tower', request!.id, { result: { title: 'The todo' } }]);
  assert.deepEqual(await read, { value: { title: 'The todo' } });
  await until(() => successors === 1);
  assert.deepEqual(calls, ['tools held', 'paused', 'saved']);
  assert.equal(f.runs.get(run.id)?.status, 'running', 'nothing stopped the turn');
  assert.equal(f.cancels(), 0);
});

test('a change of workers is told once, with how long nobody answered and how the running turns fared', async t => {
  const f = await fixture(); t.after(f.cleanup);
  hosted(f);
  await f.host.close();
  const said = t.mock.method(console, 'log', () => {});
  const start = (options: Partial<RunnerHostOptions>) => startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, ...options });
  let next: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  const host = await start({ startSuccessor: (_command, handoffNonce) => { void start({ handoffNonce, restoring: true }).then(value => { next = value; }); } });
  t.after(() => host.close());
  const client = await f.connect();
  const { id } = await client.enqueue(f.session.id, 'Goes on without the worker');
  await until(() => client.list().find(run => run.id === id)?.status === 'running');
  assert.equal(client.endingTurns(), 0, 'the update waits for no turn');
  await client.requestHandoff(true);
  await until(() => next && !client.sessionsKnown());
  await checks();
  assert.equal(said.mock.callCount(), 0, 'not before the next worker knows its runs');
  next!.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  await until(() => said.mock.callCount());
  await checks();
  assert.equal(said.mock.callCount(), 1);
  assert.match(String(said.mock.calls[0]!.arguments[0]), /answered \d+ ms after the last one recorded that it leaves\. Running turns left to it: 1, of which it could not go on with 0\./);
});

test('the turns told of a change of workers are those the last one left running, not those the web saw last', async t => {
  const f = await fixture(); t.after(f.cleanup);
  hosted(f);
  await f.host.close();
  const said = t.mock.method(console, 'log', () => {});
  let next: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, startSuccessor: (_command, handoffNonce) => {
    void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce }).then(value => { next = value; });
  } });
  t.after(() => host.close());
  const client = await f.connect(60_000);
  const look = () => (client as unknown as { call(method: string): Promise<unknown> }).call('snapshot');
  const { id } = await client.enqueue(f.session.id, 'Over before the worker leaves');
  await until(() => f.starts() === 1);
  await look();
  assert.equal(client.list()[0]?.status, 'running');
  f.finish();
  await until(() => f.runs.get(id)?.status === 'completed');
  await rpc(f.paths.socket, await readFile(f.paths.token, 'utf8'), { protocol: RUNNER_PROTOCOL, method: 'requestHandoff', args: [{ execPath: process.execPath, args: ['/fixture/tower.mjs', '--runner-worker', f.paths.stateDir] }] });
  await until(() => next);
  await assert.rejects(look(), { disposition: 'not-admitted' });
  assert.match(String(said.mock.calls[0]?.arguments[0]), /Running turns left to it: 0,/);
});

test('answers of the next worker that come together tell of the change once', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const said = t.mock.method(console, 'log', () => {});
  let next: unknown;
  const worker = await changeover(t, f, nonce => { void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: nonce }).then(value => { next = value; }); });
  const client = await f.connect(60_000);
  const internals = client as unknown as { call(method: string): Promise<unknown>; handoffFrom(instance: string): Promise<unknown> };
  await client.requestHandoff(true);
  worker.release();
  await until(() => next);
  // Both read what the last worker recorded before either takes the next one for it.
  const read = internals.handoffFrom.bind(internals);
  let reads = 0, open!: () => void;
  const both = new Promise<void>(resolve => { open = resolve; });
  t.mock.method(internals, 'handoffFrom', async (instance: string) => { const record = await read(instance); if (++reads === 2) open(); await both; return record; });
  await Promise.allSettled([internals.call('snapshot'), internals.call('snapshot')]);
  assert.deepEqual([reads, said.mock.callCount()], [2, 1]);
  await internals.call('snapshot');
});

test('a request meant for the last worker is sent to the next one also when the web met that one before the refusal came', async t => {
  const f = await fixture(); t.after(f.cleanup);
  let next: unknown;
  const worker = await changeover(t, f, nonce => { void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: nonce }).then(value => { next = value; }); });
  const client = await f.connect(60_000);
  const internals = client as unknown as { call(method: string): Promise<unknown>; host: { post(token: string, body: { method: string }): Promise<{ instance: string; error?: unknown }> } };
  await client.requestHandoff(true);
  worker.release();
  await until(() => next);
  let refused = 0;
  const post = internals.host.post.bind(internals.host);
  t.mock.method(internals.host, 'post', async (token: string, body: { method: string }) => {
    const reply = await post(token, body);
    // The look of the web that finds the next worker is answered first.
    if (body.method === 'enqueue' && reply.error && !refused++) await assert.rejects(internals.call('snapshot'), { disposition: 'not-admitted' });
    return reply;
  });
  assert.equal((await client.enqueue(f.session.id, 'Sent to the worker that left')).status, 'queued');
  assert.equal(refused, 1);
  assert.equal(f.runs.list().length, 1);
});

test('a tool server’s call that meets a worker leaving is answered by the next one', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const capabilities = new CapabilityRegistry();
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await f.host.close();
  const start = (options: Partial<RunnerHostOptions>) => startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, capabilities, ...options });
  const host = await start({ quiesce: async () => { entered = true; await gate; }, startSuccessor: (_command, nonce) => { void start({ handoffNonce: nonce }); } });
  t.after(() => { release(); return host.close(); });
  await (await f.connect()).requestHandoff(true);
  await until(() => entered);
  const refused = await new Promise<number>((resolve, reject) => {
    request({ socketPath: f.paths.socket, method: 'POST', path: '/mcp', headers: { authorization: `Capability ${'a'.repeat(64)}` } }, res => { res.resume(); resolve(res.statusCode!); }).once('error', reject).end('{}');
  });
  assert.equal(refused, 503);
  let waits = 0;
  const token = capabilities.issue({ kind: 'session-tools', runId: 'run', sessionId: 'session' });
  const listed = await callWorkerTools(f.stateDir, token, { method: 'tools/list' }, { now: () => 0, wait: async () => { waits++; release(); await realDelay(20); } });
  assert.ok((listed as { tools: unknown[] }).tools.length);
  assert.ok(waits > 0, 'the leaving worker did not take it');
});

test('a request that finds no next worker in time says that it was not submitted', async t => {
  const f = await fixture(); t.after(f.cleanup);
  let left = false;
  const worker = await changeover(t, f, () => { left = true; });
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, resendMs: 300 });
  t.after(() => client.close());
  await client.start();
  await client.requestHandoff(true);
  await until(worker.entered);
  await assert.rejects(client.enqueue(f.session.id, 'Refused'), { kind: 'unavailable', disposition: 'handoff' });
  worker.release();
  await until(() => left);
  await assert.rejects(client.enqueue(f.session.id, 'Nobody there'), { kind: 'unavailable', disposition: 'not-admitted' });
  assert.equal(f.runs.list().length, 0);
});

test('a request waits for a worker that has answered and is about to take requests', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const status: WorkerStorageStatus = { state: 'ready', code: 'ready', reason: 'Storage is ready.', admissionOpen: false, sessionsAvailable: true, healthStatus: 200 };
  let asked = 0;
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, storage: () => { asked++; return status; } });
  const client = await f.connect(60_000);
  const before = asked;
  const run = client.enqueue(f.session.id, 'Sent as the worker finishes its start');
  await until(() => asked >= before + 3);
  assert.equal(f.runs.list().length, 0);
  status.admissionOpen = true;
  assert.equal((await run).status, 'queued');
});

test('what the owner says to a turn waits for a worker that does not know its runs yet; one it knows is reached at once', async t => {
  const f = await fixture(false, false, undefined, undefined, async () => ({ restoring: true })); t.after(f.cleanup);
  const runs = new Map([['known', { id: 'known' }]]);
  let looks = 0;
  t.mock.method(f.runs, 'get', (id: string) => { if (id === 'waits') looks++; return runs.get(id); });
  const reached: unknown[][] = [];
  for (const method of ['respondToApproval', 'cancel', 'stopTask', 'taskOutput'] as const) t.mock.method(f.runs, method, async (...args: unknown[]) => { reached.push([method, ...args]); return { id: args[0] }; });
  const token = await readFile(f.paths.token, 'utf8');
  for (const method of ['respondToApproval', 'cancel', 'stopTask', 'taskOutput']) {
    const { error } = JSON.parse((await rpc(f.paths.socket, token, { protocol: RUNNER_PROTOCOL, method, args: ['unknown', 'x', 'allow'] })).body);
    assert.deepEqual([error.statusCode, error.disposition], [503, 'handoff'], `${method}: not that there is no such task`);
    assert.equal(JSON.parse((await rpc(f.paths.socket, token, { protocol: RUNNER_PROTOCOL, method, args: ['known', 'x'] })).body).error, undefined, method);
  }
  assert.equal(reached.splice(0).length, 4);
  const client = await f.connect();
  const answer = client.respondToApproval('waits', 'approval', 'allow');
  await until(() => looks >= 2);
  runs.set('waits', { id: 'waits' });
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  assert.deepEqual(await answer, { id: 'waits' });
  assert.deepEqual(reached, [['respondToApproval', 'waits', 'approval', 'allow']], 'once');
});

test('a tool server started by an earlier worker waits while the next one restores its runs', async t => {
  const f = await fixture(false, false, undefined, undefined, async () => ({ restoring: true })); t.after(f.cleanup);
  const ask = () => new Promise<number>((resolve, reject) => {
    request({ socketPath: f.paths.socket, method: 'POST', path: '/mcp', headers: { authorization: `Capability ${'a'.repeat(64)}`, 'content-type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode!); }).once('error', reject).end('{}');
  });
  assert.equal(await ask(), 503, 'a credential not known yet is not refused');
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  assert.equal(await ask(), 200);
});

test('a stale handoff record never lets some other worker take over', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let other: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  const first = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => {},
    // A different worker starts instead of the one this worker recorded.
    startSuccessor: () => { void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffNonce: 'f'.repeat(32) }).then(host => { other = host; }); } });
  t.after(async () => { await first.close(); await other?.close(); });
  const client = await f.connect();
  await client.requestHandoff(true);
  await until(() => other);
  await assert.rejects(client.enqueue(f.session.id, 'To an unproven worker'), { incompatible: true });
  assert.equal(f.runs.list().length, 0);
});

test('a handoff that cannot be recorded leaves the worker fully in service', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  await mkdir(join(f.paths.runtime, 'handoff.json'), { recursive: true });
  let quiesced = 0, resumed = 0, started = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    quiesce: async () => { quiesced++; }, resume: () => { resumed++; }, startSuccessor: () => { started++; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.requestHandoff(true);
  await until(() => resumed >= 1);
  assert.equal(started, 0);
  assert.ok(quiesced >= 1);
  const run = await client.enqueue(f.session.id, 'Still accepted');
  assert.equal(run.status, 'queued');
});

test('a handoff record that cannot be flushed to disk leaves the worker fully in service', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  // Test-only: syncing the handoff record's temporary file fails, as on a disk error.
  const original = fsPromises.open;
  const record = join(f.paths.runtime, 'handoff.json');
  let failedSyncs = 0;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    if (String(args[0]).startsWith(`${record}.`) && String(args[0]).endsWith('.tmp')) handle.sync = async () => { failedSyncs++; throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' }); };
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(console, 'error', () => {});
  let quiesced = 0, resumed = 0, started = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    quiesce: async () => { quiesced++; }, resume: () => { resumed++; }, startSuccessor: () => { started++; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.requestHandoff(true);
  await until(() => resumed >= 1);
  assert.equal(failedSyncs, 1);
  assert.equal(started, 0, 'no successor is started without a durable record');
  assert.ok(quiesced >= 1);
  assert.equal(existsSync(record), false);
  const run = await client.enqueue(f.session.id, 'Still accepted');
  assert.equal(run.status, 'queued');
  await until(() => f.starts() === 1);
  assert.equal(f.cancels(), 0);
});

test('the web starts a worker itself when a handed-off successor never answers', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let replacement: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  const first = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => {}, startSuccessor: () => {} });
  t.after(async () => { await first.close(); await replacement?.close(); });
  const spawned: string[][] = [];
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 20, successorTimeoutMs: 200,
    spawn: command => { spawned.push(command.args); void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs }).then(host => { replacement = host; }); } });
  t.after(() => client.close());
  await client.start();
  await client.requestHandoff(true);
  await until(() => replacement && (client as unknown as { snapshot?: { instance: string } }).snapshot?.instance === replacement.instance, 10_000);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].slice(-2), ['--runner-worker', f.paths.stateDir]);
});

test('a worker change without a recorded handoff still requires a restart while the old worker’s process lives', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  await f.host.close();
  const replacement = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs });
  t.after(() => replacement.close());
  await assert.rejects(client.enqueue(f.session.id, 'Unexplained worker'), { incompatible: true });
  assert.equal(f.runs.list().length, 0);
});

test('a handoff that waits too long only holds new automatic work; running turns continue', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let holds = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffHoldMs: 0,
    hold: reason => { if (reason === 'intake') holds++; }, quiesce: async () => {}, startSuccessor: () => { handedOff = true; } });
  let handedOff = false;
  t.after(() => host.close());
  const client = await f.connect();
  await client.enqueue(f.session.id, 'Long turn');
  await until(() => f.starts() === 1);
  await client.requestHandoff(true);
  await until(() => holds === 1);
  assert.equal(f.runs.list()[0].status, 'running');
  assert.equal(f.cancels(), 0);
  f.finish();
  await until(() => handedOff);
});

test('a handoff asked only so a new worker reads settings again (a restore) never holds new work, however long it waits', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let holds = 0;
  let handedOff = false;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffHoldMs: 0,
    hold: reason => { if (reason === 'intake') holds++; }, quiesce: async () => {}, startSuccessor: () => { handedOff = true; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.enqueue(f.session.id, 'Long turn');
  await until(() => f.starts() === 1);
  assert.equal(await client.restartWorker(), true);
  await checks();
  assert.equal(holds, 0);
  assert.equal(f.runs.list()[0].status, 'running');
  f.finish();
  await until(() => handedOff);
  assert.equal(f.cancels(), 0);
});

test('an ordinary handoff asked after a patient one waits its own long hold from when it is asked', async t => {
  // The hold is read from the clock, which moves only when the test moves it.
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let holds = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, handoffHoldMs: 1500,
    hold: reason => { if (reason === 'intake') holds++; }, quiesce: async () => {}, startSuccessor: () => {} });
  t.after(() => host.close());
  const client = await f.connect();
  await client.enqueue(f.session.id, 'Long turn');
  await until(() => f.starts() === 1);
  await client.restartWorker();
  clock += 2000;
  await checks();
  assert.equal(holds, 0, 'a patient request never holds');
  await client.requestHandoff(true);
  await checks();
  assert.equal(holds, 0, 'not held at once for the time the patient request waited');
  clock += 1499;
  await checks();
  assert.equal(holds, 0, 'not held before its own hold has passed');
  clock += 1;
  await until(() => holds === 1);
  f.finish();
});

test('a turn that is still closing its provider keeps the old worker, whatever its status says', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let closing = true;
  const ownsWork = f.runs.ownsWork.bind(f.runs);
  f.runs.ownsWork = () => closing || ownsWork();
  let started = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => {}, startSuccessor: () => { started++; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.requestHandoff(true);
  await checks();
  assert.equal(started, 0);
  closing = false;
  await until(() => started === 1);
});

/**
 * A worker with the production idle shutdown (onIdle, idleMs 0) and a real state lock, released through
 * releaseStateLock as the production worker does. `events` records each lifecycle step in order.
 */
async function idleWorker(f: Awaited<ReturnType<typeof fixture>>, options: Partial<Parameters<typeof startRunnerHost>[0]> = {}) {
  await f.host.close();
  const events: string[] = [];
  /** Per release, whether the handoff record was already on disk. */
  const recordAtRelease: boolean[] = [];
  const lock = await acquireStateLock(f.paths.runtime, 0);
  // With idleMs 0 the first idle check would end the worker before the test's request reaches it.
  const driver = new CheckDriver();
  driver.idleHeld = true;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, idleMs: 0,
    releaseStateLock: async () => { recordAtRelease.push(existsSync(join(f.paths.runtime, 'handoff.json'))); await lock(); events.push('release'); },
    onIdle: async () => { events.push('onIdle'); }, ...options }, driver);
  // A newer web asks for the handoff and goes away (a web replaced during an update), so nothing keeps the worker busy.
  const ask = async () => { const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 10, version: '99.0.0' }); await client.start(); await client.close(); driver.idleHeld = false; };
  /**
   * Ends this worker before the fixture folder goes, whatever point a test stopped at: test gates opened, every handoff
   * attempt that paused finished or resumed (an earlier attempt's resume does not end a later one), then the worker
   * closed (a no-op when a handoff or idle shutdown already closes it) and its lock released. host.close() alone does
   * not wait for a close already under way, so the release is awaited.
   */
  const settle = async (...gates: Array<() => void>) => {
    driver.idleHeld = false;
    for (const open of gates) open();
    // Each handoff attempt that paused ends with either a handoff or a resume; wait until every one has ended.
    const count = (name: string) => events.filter(event => event === name).length;
    await until(() => count('quiesce') === count('onHandedOff') + count('resume'));
    // Synchronous with the check above: a handoff not yet started finds the worker closing and never starts.
    await host.close();
    await until(() => events.includes('release'));
  };
  return { events, recordAtRelease, host, ask, settle };
}

test('an idle tick never closes a worker whose handoff is pausing: the state stays locked until the record is durable', { timeout: 20_000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  let atSuccessor: { record: boolean; socket: boolean; token: boolean; released: boolean } | undefined;
  let other: (() => Promise<void>) | undefined;
  const w = await idleWorker(f, {
    quiesce: async () => { w.events.push('quiesce'); await gate; w.events.push('quiesced'); },
    startSuccessor: () => {
      atSuccessor = { record: existsSync(join(f.paths.runtime, 'handoff.json')), socket: existsSync(f.paths.socket), token: existsSync(f.paths.token), released: w.events.includes('release') };
      w.events.push('startSuccessor');
    },
    onHandedOff: () => { w.events.push('onHandedOff'); } });
  try {
    await w.ask();
    await until(() => w.events.includes('quiesce'));
    // Idle ticks pass while the handoff is pausing.
    await checks();
    assert.deepEqual(w.events, ['quiesce'], 'no idle shutdown and no lock release while the handoff owns shutdown');
    await assert.rejects(acquireStateLock(f.paths.runtime, 0).then(release => { other = release; }), MonitorAlreadyRunning);
    open();
    await until(() => w.events.includes('onHandedOff'));
    assert.deepEqual(w.events, ['quiesce', 'quiesced', 'release', 'startSuccessor', 'onHandedOff']);
    assert.deepEqual(atSuccessor, { record: true, socket: false, token: false, released: true }, 'the record is durable and the endpoint closed before the successor starts');
    // From here the successor may take the state.
    other = await acquireStateLock(f.paths.runtime, 0);
  } finally {
    await w.settle(open);
    await other?.();
  }
});

test('a handoff whose pause fails resumes the worker, which can then shut down when idle', { timeout: 20_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  const f = await fixture(); t.after(f.cleanup);
  const w = await idleWorker(f, {
    quiesce: async () => { w.events.push('quiesce'); throw new Error('flush failed after intake paused'); },
    resume: () => { w.events.push('resume'); },
    startSuccessor: () => { w.events.push('startSuccessor'); },
    onHandedOff: () => { w.events.push('onHandedOff'); } });
  try {
    await w.ask();
    await until(() => w.events.includes('release'));
    assert.deepEqual(w.events, ['quiesce', 'resume', 'onIdle', 'release']);
    assert.equal(existsSync(join(f.paths.runtime, 'handoff.json')), false);
  } finally { await w.settle(); }
});

test('an idle shutdown that started first is never joined by a handoff', { timeout: 20_000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  // Quiet is false (a provider is still closing) while the idle conditions hold, so the idle tick comes first.
  let closingProvider = true;
  const ownsWork = f.runs.ownsWork.bind(f.runs);
  f.runs.ownsWork = () => closingProvider || ownsWork();
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const w = await idleWorker(f, {
    onIdle: async () => { w.events.push('onIdle'); await gate; w.events.push('idle done'); },
    quiesce: async () => { w.events.push('quiesce'); },
    startSuccessor: () => { w.events.push('startSuccessor'); },
    onHandedOff: () => { w.events.push('onHandedOff'); } });
  try {
    await w.ask();
    await until(() => w.events.includes('onIdle'));
    closingProvider = false;
    // Handoff ticks come while the idle shutdown is still under way.
    await checks();
    open();
    await until(() => w.events.includes('release'));
    assert.deepEqual(w.events, ['onIdle', 'idle done', 'release']);
    assert.equal(existsSync(join(f.paths.runtime, 'handoff.json')), false);
  } finally { await w.settle(open); }
});

test('after a pause fails and the worker resumes, the same worker hands off on its next try', { timeout: 20_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  // The worker waits a minute before trying a handoff it could not record again; the clock is moved past that.
  let skew = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => now() + skew);
  const f = await fixture(); t.after(f.cleanup);
  let failures = 1;
  let atSuccessor: { record: boolean; socket: boolean; token: boolean; released: boolean } | undefined;
  const w = await idleWorker(f, {
    // Idle shutdown stays possible but not yet due, so only the handoff can end this worker.
    idleMs: 10 * 60_000,
    quiesce: async () => { w.events.push('quiesce'); if (failures-- > 0) throw new Error('flush failed after intake paused'); },
    resume: () => { w.events.push('resume'); },
    startSuccessor: () => {
      atSuccessor = { record: existsSync(join(f.paths.runtime, 'handoff.json')), socket: existsSync(f.paths.socket), token: existsSync(f.paths.token), released: w.events.includes('release') };
      w.events.push('startSuccessor');
    },
    onHandedOff: () => { w.events.push('onHandedOff'); } });
  try {
    await w.ask();
    await until(() => w.events.includes('resume'));
    assert.deepEqual(w.events, ['quiesce', 'resume']);
    skew = 61_000;
    await until(() => w.events.includes('onHandedOff'));
    assert.deepEqual(w.events, ['quiesce', 'resume', 'quiesce', 'release', 'startSuccessor', 'onHandedOff']);
    assert.deepEqual(atSuccessor, { record: true, socket: false, token: false, released: true });
  } finally { await w.settle(); }
});

test('cleanup during a second handoff attempt waits for that attempt, not for the first one that resumed', { timeout: 20_000 }, async t => {
  t.mock.method(console, 'error', () => {});
  let skew = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => now() + skew);
  const f = await fixture(); t.after(f.cleanup);
  let attempts = 0;
  let openFirst!: () => void, openSecond!: () => void;
  const first = new Promise<void>(resolve => { openFirst = resolve; });
  const second = new Promise<void>(resolve => { openSecond = resolve; });
  const w = await idleWorker(f, { idleMs: 10 * 60_000,
    // The second attempt pauses in two steps: cleanup opens the first, the test holds the second.
    quiesce: async () => { w.events.push('quiesce'); if (attempts++ === 0) throw new Error('flush failed after intake paused'); await first; w.events.push('quiesced'); await second; },
    resume: () => { w.events.push('resume'); },
    startSuccessor: () => { w.events.push('startSuccessor'); },
    onHandedOff: () => { w.events.push('onHandedOff'); } });
  let settling: Promise<void> | undefined;
  try {
    await w.ask();
    await until(() => w.events.includes('resume'));
    skew = 61_000;
    await until(() => w.events.filter(event => event === 'quiesce').length === 2);
    settling = w.settle(openFirst);
    await until(() => w.events.includes('quiesced'));
    // The second attempt is still under way: cleanup must not close the worker and release its lock meanwhile.
    await checks();
    assert.deepEqual(w.events, ['quiesce', 'resume', 'quiesce', 'quiesced'], 'nothing is closed or released while the current attempt has not finished');
    openSecond();
    await settling;
    assert.deepEqual(w.events, ['quiesce', 'resume', 'quiesce', 'quiesced', 'release', 'startSuccessor', 'onHandedOff']);
    assert.deepEqual(w.recordAtRelease, [true], 'the lock is released only after the record is on disk');
  } finally {
    openSecond();
    await (settling ?? w.settle(openFirst));
  }
});

test('an idle-shutdown fixture that fails before any handoff still closes its worker and frees the lock', { timeout: 20_000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  let w: Awaited<ReturnType<typeof idleWorker>> | undefined;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  // A test body that fails right after the worker started, before it asked for anything.
  await assert.rejects((async () => {
    w = await idleWorker(f, { idleMs: 10 * 60_000, quiesce: async () => { w!.events.push('quiesce'); await gate; } });
    try { throw new Error('early failure'); } finally { await w.settle(open); }
  })(), /early failure/);
  assert.deepEqual(w!.events, ['release']);
  assert.equal(existsSync(f.paths.socket), false);
  assert.equal(existsSync(f.paths.token), false);
  const again = await acquireStateLock(f.paths.runtime, 0);
  await again();
});

test('a pause that fails halfway is undone and the worker stays in service', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let resumed = 0, started = 0;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    quiesce: async () => { throw new Error('flush failed after intake paused'); }, resume: () => { resumed++; }, startSuccessor: () => { started++; } });
  t.after(() => host.close());
  const client = await f.connect();
  await client.requestHandoff(true);
  await until(() => resumed === 1);
  assert.equal(started, 0);
  assert.equal((await client.enqueue(f.session.id, 'Accepted after the failed pause')).status, 'queued');
});

test('the web keeps trying to start a worker until one answers after a silent successor', async t => {
  // The web's waits (for the successor, for a started worker, before its next try) are read from a clock that moves
  // only when the test moves it; the worker starts and the polls stay real.
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  let replacement: Awaited<ReturnType<typeof startRunnerHost>> | undefined;
  const first = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, quiesce: async () => {}, startSuccessor: () => {} });
  t.after(async () => { await first.close(); await replacement?.close(); });
  let attempts = 0;
  const client = new DurableRunManager({ stateDir: f.stateDir, pollMs: 20, successorTimeoutMs: 100, startupTimeoutMs: 200,
    spawn: () => { attempts++; if (attempts === 2) void startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs }).then(host => { replacement = host; }); } });
  t.after(() => client.close());
  await client.start();
  await client.requestHandoff(true);
  const internals = client as unknown as { unreachableSince?: number; recovery?: { nextAt: number }; snapshot?: { instance: string } };
  // The old worker handed off to a successor that never answers.
  await until(() => internals.unreachableSince !== undefined);
  assert.equal(attempts, 0, 'the successor is given its time first');
  clock += 100;
  await until(() => attempts === 1);
  // The started worker never answers either: its start fails once its own wait has passed.
  clock += 200;
  await until(() => (internals.recovery?.nextAt ?? 0) > clock);
  assert.equal(attempts, 1, 'no second try before the pause');
  clock += 1000;
  await until(() => replacement && internals.snapshot?.instance === replacement.instance);
  assert.equal(attempts, 2, 'the first failed start was retried after a pause');
});

test('trigger operations run in the worker as the owner and their state reaches the web snapshot', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const { TriggerService } = await import('../../../server/triggers/service.js');
  const { TowerApi } = await import('../../../server/api/tower-api.js');
  await importFixtureTriggers(f.runs.sqlFixture());
  const triggers = new TriggerService({ storage: f.runs.sqlFixture(), stateDir: f.stateDir, tickMs: 60_000, executor: {
    submitAutoPrompt: async () => { throw new Error('unused'); }, getAutoPrompt: () => undefined,
    create: (input, internal) => f.runs.create(input, internal), enqueue: (id, prompt, request, internal) => f.runs.enqueue(id, prompt, request, internal),
    runs: () => f.runs.list(), session: id => f.runs.getSession(id) } });
  await triggers.start();
  t.after(() => triggers.close());
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, triggers, api: new TowerApi({ stateDir: f.stateDir, triggers }) });
  t.after(() => host.close());
  const client = await f.connect();
  const input = { name: 'Nightly', enabled: true, source: { kind: 'schedule', schedule: { type: 'interval', everySeconds: 3600 }, catchUp: 'skip' },
    handler: { kind: 'task', instructions: 'Check the build', provider: 'codex', approvals: 'auto', target: { mode: 'folder', cwd: f.directory } }, policy: { overlap: 'skip', maxEventsPerHour: 5 } };
  const { trigger } = await client.api('triggers.create', { trigger: input }) as { trigger: { id: string; createdBy: { kind: string } } };
  assert.equal(trigger.createdBy.kind, 'owner');
  await until(() => client.triggerOverview()?.triggers.some(item => item.id === trigger.id));
  await assert.rejects(client.api('triggers.updateSettings', { settings: { maxTriggers: 0 } }), { kind: 'invalid' });
  await assert.rejects(client.api('sessions.destroyEverything', {}), { kind: 'not-found' });
  assert.equal(client.supports('triggers'), true);
  // Pages ask to read every few seconds, and the engine's state holds every session: only a change sends it again.
  const token = await readFile(f.paths.token, 'utf8');
  const { instance } = JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [] })).body) as { instance: string };
  const reply = async (operation: string, value: unknown) => JSON.parse((await rpc(host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'api', args: [operation, value], instance })).body) as { result: { triggers?: unknown[] }; snapshot?: { triggers: { triggers: { enabled: boolean }[] } } };
  const read = await reply('triggers.list', {});
  assert.equal(read.result.triggers?.length, 1); assert.equal(read.snapshot, undefined);
  assert.equal((await reply('triggers.setEnabled', { id: trigger.id, expectedRevision: 1, enabled: false })).snapshot?.triggers.triggers[0].enabled, false);
});

test('the worker names the provider\'s ID only of a session listed under another one', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const created = { ...f.session, id: 'codex:created' };
  f.sessions.list = () => [{ ...f.session }, created];
  f.runs.nativeSessionId = id => id === created.id ? 'codex:native' : id;
  const client = await f.connect();
  assert.equal(client.nativeSessionId(created.id), 'codex:native');
  assert.equal(client.getSession('codex:native')?.id, created.id);
  assert.equal(client.nativeSessionId(f.session.id), f.session.id);
  const { snapshot } = JSON.parse((await rpc(f.host.socketPath, await readFile(f.paths.token, 'utf8'), { protocol: RUNNER_PROTOCOL, method: 'snapshot', args: [] })).body) as { snapshot: { nativeIds: unknown } };
  assert.deepEqual(snapshot.nativeIds, { [created.id]: 'codex:native' });
});

test('the current worker says it takes requests that name their place', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.supports('autoPromptTargets'), true);
});

test('the current worker says it keeps the master to a subscription sign-in', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.supports('subscriptionOnly'), true);
});

test('worker records a verified calling turn without treating its message as owner approval', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.host.close();
  const capabilities = new CapabilityRegistry();
  const ownerMessages: string[] = [];
  const slack = { on: () => undefined, off: () => undefined, withOwnerTurnAdmission: <T>(admit: () => Promise<T>) => admit(), sessionWorkflow: () => undefined, sessionThread: () => undefined, coordinatorSessionIds: () => [],
    ownerChat: async (_id: string, prompt: string) => { ownerMessages.push(prompt); return { prompt };  } } as unknown as SlackService;
  const host = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, capabilities, slack });
  t.after(() => host.close());
  const client = await f.connect();
  const parent = await client.enqueue(f.session.id, 'Implement the goal');
  await until(() => f.starts() === 1);
  const token = capabilities.issue({ kind: 'caller-run', runId: parent.id, sessionId: parent.sessionId });
  const child = await client.enqueue(f.session.id, '1번 보내주세요', {}, { callerCapability: token });
  assert.deepEqual(child.delegation, { parentRunId: parent.id, rootRunId: parent.id });
  assert.deepEqual(child.origin, { kind: 'owner' }, 'reporting lineage never changes execution authority');
  assert.deepEqual(ownerMessages, ['Implement the goal'], 'an attributed agent message cannot consume owner approval');
  const before = f.runs.list().length;
  await assert.rejects(client.enqueue(f.session.id, 'Forged', {}, { callerCapability: 'f'.repeat(64) }), { kind: 'forbidden' });
  const mismatched = capabilities.issue({ kind: 'caller-run', runId: parent.id, sessionId: 'codex:someone-else' });
  await assert.rejects(client.enqueue(f.session.id, 'Wrong session', {}, { callerCapability: mismatched }), { kind: 'forbidden' });
  assert.equal(f.runs.list().length, before);
  await f.runs.cancel(child.id);
  f.finish();
  await until(() => f.runs.list().find(run => run.id === parent.id)?.status === 'completed');
  await assert.rejects(client.enqueue(f.session.id, 'Expired', {}, { callerCapability: token }), { kind: 'forbidden' });
  // Completion is published before its ordered save finishes; export only after the owner is quiet.
  await until(() => !f.runs.busy());
  await f.runs.flushState();
  const saved = JSON.stringify((await fixtureDocuments(f.runs)).runs);
  assert.equal(saved.includes(token), false, 'credentials never enter persisted run history');
  assert.ok(saved.includes(parent.id));
});


test('the receiving worker resolves master.worker for direct creation before RunManager admission', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const received: unknown[] = [];
  f.runs.create = async input => {
    received.push(input);
    return { session: f.session, run: { id: 'role-fixture', sessionId: f.session.id, prompt: input.prompt, status: 'queued', output: '', createdAt: '' } };
  };
  const client = await f.connect();
  assert.equal(client.supports('masterWorker'), true);
  await client.create({ modelRole: 'master.worker', cwd: f.directory, prompt: 'new work' });
  assert.deepEqual(received[0], { provider: 'codex', model: 'gpt-6.1-sol', cwd: f.directory, prompt: 'new work' });
  await client.create({ provider: 'codex', cwd: f.directory, prompt: 'ordinary' });
  assert.deepEqual(received[1], { provider: 'codex', cwd: f.directory, prompt: 'ordinary' });
});

/** `waitMs` bounds each wait; `keep` leaves the folder for the test to inspect (a later cleanup removes it). */
interface CleanupOptions { waitMs?: number; keep?: boolean }

/** The tick an engine has under way, read from its engine (the service's settle does not wait for it). */
const tickUnderWay = (service: TriggerService) => (service as unknown as { engine: { ticking?: Promise<void> } }).engine.ticking;

/** Waits for `work` up to `ms`; past that it fails with `what` rather than going on as if the work had ended. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end within ${ms}ms`)), ms); })]); }
  finally { clearTimeout(timer); }
}

/**
 * Something the fixture starts. Recorded before its start is awaited; three things are kept apart: its start settles
 * once (with the created value, without one, or failed), a failed start is reported once, and the value is closed.
 */
interface Started<T> { name: string; value?: T; settled: Promise<void>; isSettled: boolean; failure?: { error: unknown; reported: boolean }; closed: boolean; settle(failure?: { error: unknown; reported: boolean }): void }
function started<T>(name: string): Started<T> {
  let done!: () => void;
  const record: Started<T> = { name, settled: new Promise<void>(resolve => { done = resolve; }), isSettled: false, closed: false,
    settle: failure => { if (record.isSettled) return; record.isSettled = true; record.failure = failure; done(); } };
  return record;
}

/**
 * A trigger engine on the fixture's runs, handed over the way the production worker does it (hold, wait for nothing in
 * flight, pause and flush, close; the successor starts its own engine on the same state). `enqueues` counts submissions;
 * `hold()` holds submissions until the returned release.
 * Each host takes the state lock itself and releases it when it closes.
 *
 * The folder is removed only once everything this fixture started is confirmed to have ended (see `cleanup`). Cleanup is
 * registered as the test's after hook as soon as the fixture exists, so a failure while building it is cleaned up too.
 */
async function triggerHandoff(t: test.TestContext) {
  const f = await fixture();
  const events: string[] = [];
  let enqueues = 0;
  let gate: Promise<void> | undefined;
  /** Every barrier a test set; cleanup opens them all, whatever point the test stopped at. */
  const barriers: Array<() => void> = [];
  const barrier = () => {
    let open!: () => void;
    const held = new Promise<void>(resolve => { open = resolve; });
    barriers.push(open);
    return { held, open };
  };
  type Host = Awaited<ReturnType<typeof startRunnerHost>>;
  // The first engine and host are recorded together before anything is awaited; the successor's two are recorded
  // together when the first host asks for a successor, before its start awaits anything. Only the first host can ask,
  // so once it is closed no new record can appear.
  const engineRecords: Array<Started<TriggerService>> = [];
  const hostRecords: Array<Started<Host>> = [];
  const firstEngine = started<TriggerService>('first engine');
  const firstHost = started<Host>('first host');
  engineRecords.push(firstEngine); hostRecords.push(firstHost);
  let b: TriggerService | undefined;
  let successor: Host | undefined;
  const engines = () => engineRecords.flatMap(record => record.value ? [record.value] : []);
  const busy = (item: TriggerService) => item.inFlight() || Boolean(tickUnderWay(item));
  const count = (name: string) => events.filter(event => event === name).length;
  /** Every tick seen under way, with how it settled; kept across cleanups so a rejection after a timeout is still reported. */
  const ticks = new Map<Promise<void>, { settled: boolean; failure?: { error: unknown; reported: boolean } }>();
  const observeTicks = () => {
    for (const item of engines()) {
      const tick = tickUnderWay(item);
      if (!tick || ticks.has(tick)) continue;
      const seen: { settled: boolean; failure?: { error: unknown; reported: boolean } } = { settled: false };
      ticks.set(tick, seen);
      tick.then(() => { seen.settled = true; }, error => { seen.settled = true; seen.failure = { error, reported: false }; });
    }
  };
  /** Waits until no engine has work and every tick seen has settled; repeatable, so an engine started later is seen too. */
  const engineWork = async (ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) {
      observeTicks();
      if (!engines().some(busy) && [...ticks.values()].every(seen => seen.settled)) return;
      if (Date.now() > deadline) throw new Error(`engine work did not end within ${ms}ms`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  /** Closes what a record started, once its start has settled; a close that fails is tried again by the next cleanup. */
  const close = async <T>(record: Started<T>, ms: number, end: (value: T) => Promise<void>) => {
    if (record.closed) return;
    await within(record.settled, ms, `${record.name} start`);
    if (record.value !== undefined) await end(record.value);
    record.closed = true;
  };
  const closeHost = (record: Started<Host>, ms: number) => close(record, ms, async host => {
    // Every paused handoff ends first; the close follows the check without a turn of the event loop in between, so a
    // handoff not yet started finds the worker closing and never starts.
    if (record === firstHost) await until(() => count('quiesce') === count('onHandedOff') + count('resume'), ms).catch(() => { throw new Error(`a paused handoff did not end within ${ms}ms`); });
    await host.close();
  });
  const closeEngine = (record: Started<TriggerService>, ms: number) => close(record, ms, async engine => {
    engine.close();
    await within(engine.settle(), ms, `${record.name} settle`);
    if (busy(engine)) throw new Error(`${record.name} still had work after it settled`);
  });
  let fixtureClosed = false;
  let running: Promise<void> | undefined;
  /**
   * Ends everything this fixture started, then removes its folder unless `keep`. Each part that fails or cannot be
   * confirmed in time is reported and the parts that do not depend on it still run; engines are closed only after every
   * host (and so no new record can appear), the fixture's runs after the engines, and the state lock is then taken
   * back. A failed start or tick is reported once. Any report keeps the folder and fails; calling again resumes what
   * did not end, and removes the folder only when everything has.
   */
  const cleanup = (options: CleanupOptions = {}) => running ??= (async () => {
    const ms = options.waitMs ?? 8000;
    const errors: Error[] = [];
    const attempt = async (name: string, work: () => Promise<void>) => {
      try { await work(); } catch (error) { errors.push(Object.assign(new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`), { cause: error })); }
    };
    for (const open of barriers) open();
    gate = undefined;
    await attempt('engine work', () => engineWork(ms));
    await attempt('first host', () => closeHost(firstHost, ms));
    for (const record of hostRecords.slice(1)) await attempt(record.name, () => closeHost(record, ms));
    const hostsClosed = hostRecords.every(record => record.closed);
    if (hostsClosed) {
      // An engine that started late (the successor's) may have work of its own by now.
      await attempt('engine work', () => engineWork(ms));
      for (const record of engineRecords) await attempt(record.name, () => closeEngine(record, ms));
    }
    const enginesClosed = hostsClosed && engineRecords.every(record => record.closed);
    if (enginesClosed && !fixtureClosed) await attempt('fixture runs and clients', async () => { await f.close(); fixtureClosed = true; });
    // Confirms both hosts let go of the state.
    // A successful earlier removal already verified the lock and removed its runtime; acquiring again would recreate the fixture.
    if (fixtureClosed && existsSync(f.directory)) await attempt('state lock', async () => { await (await acquireStateLock(f.paths.runtime, 0))(); });
    // What failed along the way, each reported once: in this cleanup's error, which keeps the folder.
    for (const record of [...engineRecords, ...hostRecords]) {
      if (record.failure && !record.failure.reported) { record.failure.reported = true; errors.push(Object.assign(new Error(`${record.name} start failed: ${String(record.failure.error)}`), { cause: record.failure.error })); }
    }
    for (const seen of ticks.values()) {
      if (seen.failure && !seen.failure.reported) { seen.failure.reported = true; errors.push(Object.assign(new Error(`a tick failed: ${String(seen.failure.error)}`), { cause: seen.failure.error })); }
    }
    if (!errors.length && !(enginesClosed && fixtureClosed)) errors.push(new Error('not everything this fixture started was confirmed to have ended'));
    if (errors.length) throw new AggregateError(errors, `The trigger handoff fixture could not confirm that everything ended; ${f.directory} is kept.`);
    if (!options.keep) await f.remove();
  })().finally(() => { running = undefined; });
  t.after(() => cleanup());

  const executor: TriggerExecutor = {
    submitAutoPrompt: async () => { throw new Error('unused'); }, getAutoPrompt: () => undefined,
    create: async () => { throw new Error('unused'); },
    enqueue: async (sessionId, prompt, request, internal) => { enqueues++; await gate; return f.runs.enqueue(sessionId, prompt, request, internal); },
    runs: () => f.runs.list(), session: id => f.runs.getSession(id),
  };
  await importFixtureTriggers(f.runs.sqlFixture());
  const engine = () => new TriggerService({ storage: f.runs.sqlFixture(), stateDir: f.stateDir, executor, tickMs: 3_600_000 });
  let first: TriggerService;
  try {
    await f.host.close();
    first = firstEngine.value = engine();
    // A failure while building is thrown to the test, which counts as its report.
    try { await first.start(); firstEngine.settle(); } catch (error) { firstEngine.settle({ error, reported: true }); throw error; }
    const engineA = first;
    try {
      firstHost.value = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, triggers: engineA,
        busy: () => engineA.inFlight(),
        quiesce: async () => { events.push('quiesce'); engineA.pause(); await engineA.flush(); },
        resume: () => { events.push('resume'); engineA.resume(); },
        onHandedOff: () => { events.push('onHandedOff'); engineA.close(); },
        startSuccessor: (_command, nonce) => {
          events.push('startSuccessor');
          const nextEngine = started<TriggerService>('successor engine');
          const nextHost = started<Host>('successor host');
          engineRecords.push(nextEngine); hostRecords.push(nextHost);
          const next = b = nextEngine.value = engine();
          void (async () => {
            try { await next.start(); nextEngine.settle(); }
            // Its host is then never started: settled without a value.
            catch (error) { nextEngine.settle({ error, reported: false }); nextHost.settle(); return; }
            try {
              successor = nextHost.value = await startRunnerHost({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, triggers: next, handoffNonce: nonce });
              events.push('successorStarted');
              nextHost.settle();
            } catch (error) { nextHost.settle({ error, reported: false }); }
          })();
        } });
      firstHost.settle();
    } catch (error) { firstHost.settle({ error, reported: true }); throw error; }
  } finally {
    // Whatever was not started because something before it failed is settled without a value.
    firstEngine.settle(); firstHost.settle();
  }
  const trigger = await first.create({ name: 'Session follow-up', enabled: true, source: { kind: 'schedule', schedule: { type: 'cron', expression: '0 * * * *', timezone: 'UTC' }, catchUp: 'latest' },
    handler: { kind: 'task', instructions: 'Continue the work', provider: 'codex', approvals: 'auto', target: { node: 'local', mode: 'session', sessionId: f.session.id } },
    policy: { overlap: 'skip', maxEventsPerHour: 20 } }, { kind: 'owner', via: 'ui' });
  return { f, a: first, b: () => b, successor: () => successor, events, trigger, enqueues: () => enqueues, cleanup, engines,
    hold: () => { const { held, open } = barrier(); gate = held; return () => { open(); gate = undefined; }; } };
}

test('a trigger run in flight survives a worker handoff and is not submitted again', { timeout: 20_000 }, async t => {
  const h = await triggerHandoff(t);
  const f = h.f;
  const fired = await h.a.run(h.trigger.id, { kind: 'owner', via: 'ui' });
  await until(() => f.starts() === 1 && h.a.event(fired.id).status === 'running');
  const runId = h.a.event(fired.id).dispatch?.runId;
  const client = await f.connect();
  assert.equal(await client.requestHandoff(true), true);
  await checks();
  assert.deepEqual(h.events, [], 'a running turn keeps the old worker and its engine in service');
  f.finish();
  await until(() => h.events.includes('onHandedOff') && h.successor());
  assert.equal((h.a as unknown as { engine: { timer?: unknown } }).engine.timer, undefined, "the old engine's timer is stopped");
  const b = h.b()!;
  for (const deadline = performance.now() + 10_000; b.event(fired.id).status !== 'completed' && performance.now() < deadline;) { await b.tick(); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(b.event(fired.id).status, 'completed');
  assert.equal(b.event(fired.id).dispatch?.runId, runId, 'the successor follows the same run');
  assert.equal(h.enqueues(), 1, 'submitted exactly once');
  assert.equal(f.cancels(), 0, 'nothing is cancelled');
});

test('a handoff asked for while a trigger run is being claimed waits until the claim is recorded', { timeout: 20_000 }, async t => {
  const h = await triggerHandoff(t);
  const f = h.f;
  const release = h.hold();
  const fired = await h.a.run(h.trigger.id, { kind: 'owner', via: 'ui' });
  await until(() => h.enqueues() === 1 && h.a.event(fired.id).status === 'claimed');
  const client = await f.connect();
  assert.equal(await client.requestHandoff(true), true);
  await checks();
  assert.deepEqual(h.events, [], 'the claim keeps the old worker in service');
  release();
  await until(() => h.a.event(fired.id).status === 'running' && f.starts() === 1);
  f.finish();
  await until(() => h.events.includes('onHandedOff') && h.successor());
  const b = h.b()!;
  for (const deadline = performance.now() + 10_000; b.event(fired.id).status !== 'completed' && performance.now() < deadline;) { await b.tick(); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(b.event(fired.id).status, 'completed');
  assert.equal(h.enqueues(), 1, 'submitted exactly once');
  assert.equal(f.cancels(), 0);
});

test('worker error replies keep their status, message and disposition across the runner wire', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  const { errorDisposition, errorStatus } = await import('../../../server/http/requests.js');
  const { RunError } = await import('../../../server/runs/run-records.js');
  const { SteeringError } = await import('../../../server/runs/steering.js');
  const plain = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);
  const cases: Array<[name: string, thrown: unknown, expected: { status: number; message: string; disposition?: string; edge?: string }]> = [
    ['mapped status', plain('a', { statusCode: 404 }), { status: 404, message: 'a' }],
    ['unmapped status', plain('b', { statusCode: 599 }), { status: 599, message: 'b' }],
    ['zero', plain('c', { statusCode: 0 }), { status: 0, message: 'c' }],
    ['NaN travels as null and reads as 0', plain('d', { statusCode: Number.NaN }), { status: 0, message: 'd' }],
    ['numeric string', plain('e', { statusCode: '404' }), { status: 404, message: 'e' }],
    ['no status is 500', new Error('f'), { status: 500, message: 'f' }],
    ['not an Error', 'boom', { status: 500, message: 'Runner operation failed.' }],
    ['rejected is carried but not shown', plain('g', { statusCode: 409, disposition: 'rejected' }), { status: 409, message: 'g', disposition: 'rejected' }],
    ['uncertain', plain('h', { statusCode: 503, disposition: 'uncertain' }), { status: 503, message: 'h', disposition: 'uncertain', edge: 'uncertain' }],
    ['handoff', plain('i', { statusCode: 503, disposition: 'handoff' }), { status: 503, message: 'i', disposition: 'handoff', edge: 'not-admitted' }],
    ['a disposition without a status', plain('j', { disposition: 'not-admitted' }), { status: 500, message: 'j', disposition: 'not-admitted', edge: 'not-admitted' }],
    ['RunError', new RunError('k', 'not-found'), { status: 404, message: 'k' }],
    ['SteeringError', new SteeringError('l', 'rejected'), { status: 409, message: 'l', disposition: 'rejected' }],
  ];
  for (const [name, thrown, expected] of cases) {
    f.runs.create = async () => { throw thrown; };
    const error = await client.create({ provider: 'codex', cwd: f.directory, prompt: 'x' }).then(() => undefined, (caught: unknown) => caught);
    assert.ok(error instanceof Error, name);
    assert.deepEqual({ status: errorStatus(error), message: error.message, disposition: (error as { disposition?: string }).disposition, edge: errorDisposition(error) },
      { status: expected.status, message: expected.message, disposition: expected.disposition, edge: expected.edge }, name);
  }
});


test('temporary cleanup failure remains visible without blocking native retention checks', async t => {
  let fail=true,calls=0;
  const base={examined:0,removedEmpty:0,releasedOwned:0,eligibleEmpty:0,eligibleOwned:0,deferredActive:0,deferredUnproven:0,failed:0,issues:[],eligiblePaths:[],removedPaths:[]};
  const temporary={overview:()=>({...base}),cycle:async()=>{if(fail)throw Object.assign(new Error('private file location must not be exposed'),{code:'EACCES'});return {...base};}} as unknown as import('../../../server/temporary/directories.js').TemporaryCollector;
  const f=await fixture(true,true,undefined,temporary);t.after(f.cleanup);
  const cycle=f.retention!.service.cycle.bind(f.retention!.service);
  t.mock.method(f.retention!.service,'cycle',async()=>{calls++;return cycle();});
  const client=await f.connect();
  const first=await client.retention('check') as {temporary:typeof base};
  assert.equal(calls,1);assert.equal(first.temporary.failed,1);assert.deepEqual(first.temporary.issues,['Temporary cleanup failed: EACCES']);
  const persisted=await client.retention('overview') as {temporary:typeof base};assert.equal(persisted.temporary.failed,1);
  fail=false;const recovered=await client.retention('check') as {temporary:typeof base};assert.equal(calls,2);assert.equal(recovered.temporary.failed,0);assert.deepEqual(recovered.temporary.issues,[]);
  assert.equal(f.starts(),0);assert.equal(f.cancels(),0);
});


test('actual SDK thread exit holds new work while the active fake provider and diagnostic RPC survive; explicit failed reopen never resends', async t => {
  let diagnosis: WorkerStorageStatus = { state: 'ready', code: 'ready', reason: 'ready', admissionOpen: true, sessionsAvailable: true, healthStatus: 200 };
  let database!: import('../../../server/storage/client.js').StorageClient;
  const f = await fixture(false, false, undefined, undefined, async ({ runs }) => {
    database = runs.sqlFixture();
    return { storage: () => diagnosis, retryStorage: async () => {
      try { await database.reopen(); await database.prepare({ allowMigration: false }); if ((await database.gate('core')).open) { diagnosis = { ...diagnosis, state: 'ready', admissionOpen: true }; runs.releaseStorage(); } }
      catch { /* The SDK's typed failure stays in its unavailable callback. */ }
      return diagnosis;
    }, closeStorage: async () => { await stopFixtureWriter(runs); await database.close(); } };
  }, { onUnavailable: (status, runs) => {
    runs.holdStorage();
    diagnosis = { ...diagnosis, state: 'unavailable', code: status.failure?.code ?? 'unknown', reason: status.failure?.message ?? 'unknown', admissionOpen: false, healthStatus: 503, failure: status.failure };
    runs.emit('change');
  } }); t.after(f.cleanup);
  assert.equal(database, f.runs.sqlFixture(), 'fault and run owner share the same SDK');
  assert.deepEqual(database.context!.manifest.domains.map(domain => domain.scope).sort(), ['retention', 'runs', 'triggers', 'permissions', 'remote', 'auto-prompt', 'automation-workflows', 'fixture'].sort());
  const client = await f.connect();
  const run = await client.enqueue(f.session.id, 'accepted exactly once', {}, { origin: { kind: 'owner' } });
  await until(() => f.starts() === 1);
  const accepted = await client.enqueue(f.session.id, 'queued before failure', {}, { origin: { kind: 'owner' } });
  await assert.rejects(database.write('fixture', 'putThenDie', { key: 'unknown' }, 'consumer-unknown'), (error: unknown) => {
    assert.ok(error instanceof fixtureCommandError(database)); assert.equal(error.code, 'thread-exited'); assert.equal(error.disposition, 'unknown'); return true;
  });
  await until(() => client.storageStatus()?.state === 'unavailable');
  assert.equal(f.cancels(), 0);
  f.output('still running after DB exit');
  await until(() => client.list().find(item => item.id === run.id)?.output.includes('still running'));
  await assert.rejects(client.enqueue(f.session.id, 'new intake'), (error: unknown) => (error as { disposition?: string }).disposition === 'not-admitted');
  assert.equal(client.list().find(item => item.id === accepted.id)?.status, 'queued');
  assert.equal(client.storageStatus()?.failure?.sourcePreserved, true);
  f.finish();
  await until(() => client.list().find(item => item.id === run.id)?.status === 'completed');
  const before = client.list();
  await database.close();
  const preserved = databasePath(f.stateDir) + '.fixture-preserved';
  await rename(databasePath(f.stateDir), preserved);
  assert.equal((await client.storageRetry()).state, 'unavailable');
  assert.equal(f.starts(), 1); assert.equal(f.cancels(), 0);
  assert.deepEqual(client.list().map(item => [item.id, item.status]), before.map(item => [item.id, item.status]));
  await rename(preserved, databasePath(f.stateDir));
  await database.reopen();
  await database.prepare({ allowMigration: false });
  assert.equal((await database.receipt('consumer-unknown')).found, true, 'the unknown commit is looked up, never resent');
  assert.equal(f.starts(), 1);
  await until(() => !f.runs.busy());
  await f.close();
  assert.equal(database.status().state, 'closed');
  assert.equal(f.runs.fixtureIsClosed(), true);
  assert.equal(f.cancels(), 0);
  assert.equal(f.runs.list().find(item => item.id === accepted.id)?.status, 'queued');
});


test('storage-held queued work and paused workflow references hand off patiently only after active provider ends, with DB close ACK before lock release', async t => {
  const order: string[] = [];
  const f = await fixture(false, false, undefined, undefined, async ({ stateDir }) => {
    const paths = await runnerPaths(stateDir);
    const release = await acquireStateLock(paths.runtime, 0);
    return { releaseStateLock: async () => { await release(); order.push('lock-release'); } };
  }); t.after(f.cleanup);
  const database = f.runs.sqlFixture();
  let handed = false;
  const client = await f.connect();
  const first = await client.enqueue(f.session.id, 'accepted', {}, { origin: { kind: 'owner' } });
  await until(() => f.starts() === 1);
  const queued = await f.runs.enqueue(f.session.id, 'patient queued workflow', {}, { origin: { kind: 'trigger', triggerId: 'fixture-trigger', workflowId: 'paused-workflow' } });
  f.runs.holdStorage();
  const storageStatus: WorkerStorageStatus = { state: 'unavailable', code: 'thread-exited', reason: 'held', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 };
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, storage: () => storageStatus,
    busy: exit => exit === 'ordinary',
    quiesce: async () => { await f.sessions.quiesce(); await f.runs.flushState(); order.push('durable-flush'); },
    closeStorage: async () => { await stopFixtureWriter(f.runs); const result = await database.close(); assert.ok(['closed', 'already-closed'].includes(result.ack)); order.push('db-close-ack'); },
    startSuccessor: () => { order.push('successor'); handed = true; } });
  assert.equal(await client.requestHandoff(true, { patient: true }), true);
  await checks();
  assert.equal(handed, false); assert.equal(f.cancels(), 0);
  f.finish();
  await until(() => handed, 5000);
  assert.equal(f.starts(), 1); assert.equal(f.cancels(), 0);
  assert.equal(f.runs.list().find(run => run.id === first.id)?.status, 'completed');
  assert.equal(f.runs.list().find(run => run.id === queued.id)?.status, 'queued');
  assert.ok(order.indexOf('db-close-ack') < order.indexOf('lock-release'));
  assert.ok(order.indexOf('lock-release') < order.indexOf('successor'));
  const marker = JSON.parse(await readFile(join(f.paths.runtime, 'handoff.json'), 'utf8'));
  assert.equal(marker.storageTransition, true, 'held admission carries the cold barrier even with sessions available');
  assert.match(marker.successor, /^[a-f\d]{32}$/);
});

test('a handoff record ENOSPC leaves the existing record, diagnostic endpoint, provider and runtime lock intact and resumes partial quiesce', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const client = await f.connect();
  let resumed = 0; let released = 0; let successors = 0;
  const marker = join(f.paths.runtime, 'handoff.json');
  await writeFile(marker, 'existing marker bytes', { mode: 0o600 });
  const original = fsPromises.rename;
  fsPromises.rename = (async (from, to) => {
    if (String(to) === marker) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' });
    return original(from, to);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => { fsPromises.rename = original; syncBuiltinESMExports(); });
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    storage: () => ({ state: 'unavailable', code: 'held', reason: 'fixture', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 }),
    quiesce: async () => { await f.sessions.quiesce(); await f.runs.flushState(); },
    resume: () => { resumed++; f.sessions.resume(); }, releaseStateLock: async () => { released++; }, startSuccessor: () => { successors++; } });
  await client.requestHandoff(true, { patient: true });
  await until(() => resumed === 1, 5000);
  assert.deepEqual([released, successors, f.cancels()], [0, 0, 0]);
  assert.equal(await readFile(marker, 'utf8'), 'existing marker bytes');
  const second = await f.connect();
  assert.equal(second.storageStatus()?.admissionOpen, false);
  assert.equal(second.runnerVersion(), client.runnerVersion());
});


test('idle close keeps diagnosis and the runtime lock when close ACK is refused; an explicit second close releases only after ACK', async t => {
  let database: Awaited<ReturnType<typeof storage.openStorage>>;
  let fail = true; let released = 0; let diagnosed = 0;
  const f = await fixture(false, false, undefined, undefined, async ({ stateDir }) => {
    const paths = await runnerPaths(stateDir);
    const release = await acquireStateLock(paths.runtime, 0);
    return {
      closeStorage: async () => {
        if (fail) throw new Error('fixture close ACK unavailable');
        if (database) {
          await stopFixtureWriter(f.runs);
          const result = await database.close();
          assert.ok(['closed', 'already-closed'].includes(result.ack));
        }
      },
      onCloseFailure: () => { diagnosed++; }, releaseStateLock: async () => { await release(); released++; } };
  }); t.after(f.cleanup);
  try {
    database = f.runs.sqlFixture();
    const client = await f.connect();
    await assert.rejects(f.host.close(true), /close ACK unavailable/);
    assert.equal(released, 0); assert.equal(diagnosed, 1);
    assert.equal((await database.gate('core')).open, true, 'refused close preserves the actual SDK owner');
    await assert.rejects(acquireStateLock(f.paths.runtime, 0), MonitorAlreadyRunning);
    const second = await f.connect();
    assert.equal(second.runnerVersion(), client.runnerVersion());
    fail = false;
    await f.host.close();
    assert.equal(released, 1);
  } finally { fail = false; }
});

import { WorkspaceTerminals, type WorkspacePty } from '../../../server/workspace-terminals.js';
import { startTerminalHost } from '../../../server/terminals/host.js';
import { TerminalHostClient } from '../../../server/terminals/client.js';

class StorageFixturePty implements WorkspacePty {
  writes: string[] = []; killed = 0;
  exits = new Set<(event: { exitCode: number }) => void>();
  write(data: string) { this.writes.push(data); }
  resize() {}
  kill() { this.killed++; for (const exit of this.exits) exit({ exitCode: 0 }); }
  onData() { return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number }) => void) { this.exits.add(listener); return { dispose: () => { this.exits.delete(listener); } }; }
}

test('the terminal host and its shells survive a storage patient handoff, a web disconnect and the DB close', async t => {
  const f = await fixture();
  const independentPty = new StorageFixturePty();
  const independent = new WorkspaceTerminals({ spawnPty: () => independentPty, keepAliveOnDisconnect: true });
  const terminalHost = await startTerminalHost({ stateDir: f.stateDir, terminals: independent });
  const database = f.runs.sqlFixture();
  const shells: TerminalHostClient[] = [];
  t.after(async () => { for (const shell of shells) shell.dispose(); await terminalHost.close(); independent.dispose(); await f.cleanup(); });
  const terminal = new TerminalHostClient({ stateDir: f.stateDir, hostEntry: '/fixture/must-not-spawn.mjs' }); shells.push(terminal);
  const hosted = await terminal.create(f.directory, 80, 24);
  let handed = false;
  f.runs.holdStorage();
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs,
    storage: () => ({ state: 'unavailable', code: 'held', reason: 'fixture', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 }),
    closeStorage: async () => { await stopFixtureWriter(f.runs); await database.close(); }, startSuccessor: () => { handed = true; } });
  const client = await f.connect();
  terminal.dispose(); // A web disconnect does not close the independent host's shell.
  const reconnected = new TerminalHostClient({ stateDir: f.stateDir, hostEntry: '/fixture/must-not-spawn.mjs' }); shells.push(reconnected);
  await reconnected.input(hosted.id, 'after reconnect');
  assert.deepEqual(independentPty.writes, ['after reconnect']);
  await client.requestHandoff(true, { patient: true });
  await until(() => handed, 5000);
  assert.equal(independentPty.killed, 0);
  await reconnected.input(hosted.id, 'after worker handoff');
  assert.deepEqual(independentPty.writes, ['after reconnect', 'after worker handoff']);
  await reconnected.close(hosted.id);
  assert.equal(independentPty.killed, 1);
});


test('a worker still restoring its runs and jobs is not known, though its storage reads', async t => {
  const status: WorkerStorageStatus = { state: 'unavailable', code: 'held', reason: 'fixture', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 };
  const f = await fixture(false, false, undefined, undefined, async () => ({ restoring: true, storage: () => status })); t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.sessionsKnown(), false);
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, storage: () => status });
  await until(() => client.sessionsKnown());
});

test('held typed API permits verified reads and rejects invalid, write and unavailable session operations', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const status: WorkerStorageStatus = { state: 'unavailable', code: 'held', reason: 'fixture', admissionOpen: false, sessionsAvailable: true, healthStatus: 503 };
  const calls: string[] = [];
  const api = { call: async (operation: string) => { calls.push(operation); return []; } } as unknown as TowerApi;
  f.host.activate({ stateDir: f.stateDir, sessions: f.sessions, runs: f.runs, storage: () => status, api });
  const client = await f.connect();
  assert.deepEqual(await client.api('runs.list', {}), []);
  await assert.rejects(client.api('invalid.operation', {}));
  await assert.rejects(client.api('runs.enqueue', {}));
  status.sessionsAvailable = false;
  await assert.rejects(client.api('sessions.list', {}));
  assert.deepEqual(calls, ['runs.list']);
});


test('what an older web, left here by an undone update, still adds to a request is ignored', async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.connect();
  const token = await readFile(f.paths.token, 'utf8');
  const { result } = JSON.parse((await rpc(f.host.socketPath, token, { protocol: RUNNER_PROTOCOL, method: 'enqueue', instance: f.host.instance,
    args: [f.session.id, 'Owner follow-up', {}, { origin: { kind: 'owner' }, brokerOwnerAuthorized: true, authored: true }] })).body) as { result: { id: string } };
  const run = f.runs.list().find(item => item.id === result.id)!;
  for (const added of ['brokerOwnerAuthorized', 'authored']) assert.equal(added in run, false, 'nothing keeps or grants by it');
  await f.runs.cancel(run.id);
});

test('a worker refusal keeps its own code across the RPC; a system error code stays in the worker', async t => {
  const secrets = { initialized: () => false, subject: () => ({ mode: 'reviewed' }), control: async (action: string) => {
    if (action === 'named') throw Object.assign(new TowerError('conflict', 'Named refusal.'), { code: 'needs-recovery' });
    throw Object.assign(new Error('System failure.'), { code: 'ENOENT' });
  } } as unknown as import('../../../server/secrets/runtime.js').SecretRuntime;
  const f = await fixture(false, false, undefined, undefined, async () => ({ secrets })); t.after(f.cleanup);
  const client = await f.connect();
  await assert.rejects(client.secretCall('control', ['named', {}]), (error: Error & { kind?: string; code?: string }) => error.kind === 'conflict' && error.code === 'needs-recovery' && error.message === 'Named refusal.');
  await assert.rejects(client.secretCall('control', ['system', {}]), (error: Error & { code?: string }) => error.message === 'System failure.' && error.code === undefined);
});

test('official reopen finishes the worker closure write before releasing the secret session fence', async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  const reopened: string[] = [];
  const secrets = { initialized: () => false, subject: () => ({ mode: 'reviewed' }), reopenSession: async (id: string) => {
    assert.equal(f.closedSessions!.closedIds().has(id), false, 'closure store has committed reopening before the secret hook');
    reopened.push(id);
  } } as unknown as import('../../../server/secrets/runtime.js').SecretRuntime;
  f = await fixture(true, false, undefined, undefined, async () => ({ secrets })); t.after(f.cleanup);
  const client = await f.connect();
  await client.setClosed(f.session.id, true);
  assert.deepEqual(reopened, []);
  await client.setClosed(f.session.id, false);
  assert.deepEqual(reopened, [f.session.id]);
  assert.equal(f.starts(), 0, 'official reopening creates no provider work');
});

test('the owner’s approval of one retry reaches the worker as asked', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const asked: string[][] = [];
  f.runs.approveDenied = async (id, denialId) => { asked.push([id, denialId]); throw new TowerError('conflict', 'Already used.'); };
  const client = await f.connect();
  assert.equal(client.supports('deniedRetry'), true);
  await assert.rejects(client.approveDenied('run', 'review'), { kind: 'conflict', message: 'Already used.' });
  assert.deepEqual(asked, [['run', 'review']]);
});

test('one background task is stopped and read through the worker', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const asked: string[][] = [];
  f.runs.stopTask = async (id, taskId) => { asked.push(['stop', id, taskId]); throw new TowerError('not-found', 'It ended.'); };
  f.runs.taskOutput = async (id, taskId) => { asked.push(['read', id, taskId]); return { output: 'ready\n', truncated: false }; };
  const client = await f.connect();
  assert.equal(client.supports('backgroundTasks'), true);
  await assert.rejects(client.stopTask('run', 'build'), { kind: 'not-found', message: 'It ended.' });
  assert.deepEqual(await client.taskOutput('run', 'build'), { output: 'ready\n', truncated: false });
  assert.deepEqual(asked, [['stop', 'run', 'build'], ['read', 'run', 'build']]);
});

test('behind a worker that lists no background tasks, it is asked neither to stop one nor for its log', async t => {
  const directory = await temporaryFixture('tower-legacy-tasks-');
  const legacy = await startLegacyRunner(join(directory, 'state'), { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] }, {}, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir: join(directory, 'state'), pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await legacy.close(); await removeTemporaryFixture(directory); await rm(legacy.directory, { recursive: true, force: true }); });
  await client.start();
  for (const ask of [client.stopTask('run', 'build'), client.taskOutput('run', 'build')]) await assert.rejects(ask, { kind: 'unavailable', disposition: 'not-admitted' });
  assert.deepEqual(legacy.methods.filter(method => /task/i.test(method)), []);
});

test('a waiting limit continuation starts now through the worker, by run or by provider', async t => {
  const calls: string[] = [];
  const f = await fixture(false, false, undefined, undefined, async ({ runs }) => {
    runs.resumeLimited = async id => { calls.push(`run ${id}`); return { id, sessionId: 's', prompt: '', status: 'queued', createdAt: '', output: '' }; };
    runs.resumeProviderLimits = async provider => { calls.push(`provider ${provider}`); return 2; };
    return {};
  });
  t.after(f.cleanup);
  const client = await f.connect();
  assert.equal(client.supports('limitResume'), true);
  assert.equal((await client.resumeLimited('waiting')).id, 'waiting');
  assert.equal(await client.resumeProviderLimits('claude'), 2);
  assert.deepEqual(calls, ['run waiting', 'provider claude']);
});

test('behind a worker that cannot give a waiting message back, it is never asked to', async t => {
  const directory = await temporaryFixture('tower-legacy-take-back-');
  const legacy = await startLegacyRunner(join(directory, 'state'), { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] }, {}, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir: join(directory, 'state'), pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await legacy.close(); await removeTemporaryFixture(directory); await rm(legacy.directory, { recursive: true, force: true }); });
  await client.start();
  await assert.rejects(client.takeBack('run'), { kind: 'unavailable' });
  assert.equal(legacy.methods.includes('takeBack'), false);
});

test('behind a worker from before limit continuations there is nothing to bring forward, and it is never asked', async t => {
  const directory = await temporaryFixture('tower-legacy-limit-');
  const legacy = await startLegacyRunner(join(directory, 'state'), { runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] }, {}, MIN_WORKER_VERSION);
  const client = new DurableRunManager({ stateDir: join(directory, 'state'), pollMs: 10, workerEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 1000 });
  t.after(async () => { await client.close(); await legacy.close(); await removeTemporaryFixture(directory); await rm(legacy.directory, { recursive: true, force: true }); });
  await client.start();
  assert.equal(await client.resumeProviderLimits('claude'), 0, 'switching the account goes on as before');
  await assert.rejects(client.resumeLimited('run'), { kind: 'unavailable' });
  assert.equal(legacy.methods.includes('resumeLimited'), false);
});
