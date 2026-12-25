import assert from 'node:assert/strict';
import { savedText } from '../../helpers/row-writes.js';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { spawn as nodeSpawn } from 'node:child_process';
import { RunManager, fixtureDocuments } from './sql-fixture.js';
import { parseRunDocuments } from '../../../server/runs/storage-codec.js';
import type { Run, Session } from '../../../shared/types.js';

const NATIVE = '30000000-0000-4000-8000-000000000001';
const OTHER = '30000000-0000-4000-8000-000000000002';
const now = '2026-09-23T00:00:00.000Z';
const nativeSession = (nativeId: string, cwd: string): Session => ({ id: `codex:${nativeId}`, nativeId, provider: 'codex', title: 'Native', cwd, project: 'fixture',
  status: 'completed', statusReason: 'Finished', createdAt: now, updatedAt: now, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true });
const createdRecord = (id: string, runId: string, cwd: string, values: Record<string, unknown> = {}) => ({
  session: { id, nativeId: '', provider: 'codex', title: 'Created', cwd, project: 'fixture', status: 'idle', statusReason: '', createdAt: now, updatedAt: now,
    lastMessage: '', messageCount: 0, isSubagent: false, resumable: false }, runId, confirmed: false, ...values });
const savedRun = (id: string, sessionId: string, values: Omit<Partial<Run>, 'origin'> & Record<string, unknown> = {}) => ({
  id, sessionId, prompt: 'Earlier work', status: 'completed', createdAt: now, finishedAt: now, output: 'done', ...values });

async function fixture(t: TestContext, saved: { created?: unknown[]; runs?: unknown[] } = {}, holdUntilReady = false) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-run-origin-'));
  const stateDir = join(directory, 'state');
  await mkdir(stateDir, { recursive: true });
  if (saved.created) await writeFile(join(stateDir, 'created-sessions.json'), JSON.stringify(saved.created), { mode: 0o600 });
  if (saved.runs) await writeFile(join(stateDir, 'runs.json'), JSON.stringify(saved.runs), { mode: 0o600 });
  const natives = new Map([NATIVE, OTHER].map(id => [`codex:${id}`, nativeSession(id, directory)]));
  const managers: RunManager[] = [];
  let providerStarts = 0;
  const sqlObservations: Array<Record<string, unknown>> = [];
  const observe = (manager: RunManager) => {
    const client = manager.sqlFixture();
    const read = client.read.bind(client), write = client.write.bind(client);
    const fenceValue = (value: unknown) => value === null || typeof value === 'number' ? value : undefined;
    const record = (op: 'read' | 'write', scope: string, command: string, payload: unknown) => {
      const fence = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const entry: Record<string, unknown> = { op, scope, command,
        fence: { revision: fenceValue(fence.revision), generation: fenceValue(fence.generation) } };
      if (sqlObservations.length === 64) sqlObservations.shift();
      sqlObservations.push(entry);
      return entry;
    };
    const observeResult = <T>(entry: Record<string, unknown>, promise: Promise<T>): Promise<T> => {
      // Observe existing RPCs only; return their original promise and rejection unchanged.
      void promise.then(value => {
        entry.status = 'fulfilled';
        if (entry.op === 'read' && entry.command === 'head' && value && typeof value === 'object') {
          const head = value as { revision?: unknown; authority?: { generation?: unknown } | null };
          entry.head = { revision: fenceValue(head.revision), generation: fenceValue(head.authority?.generation) };
        }
      }, error => { entry.status = 'rejected'; entry.error = error instanceof Error ? error.message.slice(0, 1024) : String(error).slice(0, 1024); });
      return promise;
    };
    client.read = <T>(...args: Parameters<typeof client.read>) => {
      const entry = record('read', args[0], args[1], args[2]);
      try { return observeResult(entry, read<T>(...args)); }
      catch (error) { entry.status = 'threw'; entry.error = error instanceof Error ? error.message.slice(0, 1024) : String(error).slice(0, 1024); throw error; }
    };
    client.write = <T>(...args: Parameters<typeof client.write>) => {
      const entry = record('write', args[0], args[1], args[2]);
      try { return observeResult(entry, write<T>(...args)); }
      catch (error) { entry.status = 'threw'; entry.error = error instanceof Error ? error.message.slice(0, 1024) : String(error).slice(0, 1024); throw error; }
    };
  };
  const open = async () => {
    const initial = managers.length === 0 ? parseRunDocuments({ runs: Buffer.from(JSON.stringify(saved.runs ?? [])), created: Buffer.from(JSON.stringify(saved.created ?? [])), instructions: Buffer.from('{}') }) : undefined;
    const manager = new RunManager({ stateDir, fixtureInitial: initial, holdUntilReady, getSession: id => natives.get(id), refreshSessions: async () => {}, pollMs: 60_000,
      findExecutable: async () => '/fixture/codex',
      spawnProcess: () => { providerStarts++; throw new Error('Provenance fixtures never launch providers.'); },
      openCodexStdio: async () => { providerStarts++; throw new Error('Provenance fixtures never launch providers.'); } });
    await manager.start();
    observe(manager);
    managers.push(manager);
    return manager;
  };
  t.after(async () => { for (const manager of managers) await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const createdFile = async () => {
    const manager = managers.at(-1)!;
    await manager.flushState();
    return (await fixtureDocuments(manager)).created as Array<{ session: { id: string }; origin?: unknown }>;
  };
  return { directory, stateDir, open, createdFile, sqlObservations, providerStarts: () => providerStarts };
}

test('a new session records who created it before any provider starts', async t => {
  const f = await fixture(t, {}, true);
  try {
    const manager = await f.open();
    const owner = await manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Owner task' }, { origin: { kind: 'owner' } });
    const workflowId = randomUUID();
    const slack = await manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Slack thread' }, { origin: { kind: 'slack', workflowId }, untrustedInput: true });
    const unmarked = await manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Internal caller' });
    assert.deepEqual(owner.run.origin, { kind: 'owner' });
    assert.deepEqual([owner.run.status, slack.run.status, unmarked.run.status], ['queued', 'queued', 'queued']);
    const saved = new Map((await f.createdFile()).map(record => [record.session.id, record.origin]));
    assert.deepEqual(saved.get(owner.session.id), { kind: 'owner', untrustedInput: false });
    assert.deepEqual(saved.get(slack.session.id), { kind: 'slack', workflowId, untrustedInput: true });
    assert.deepEqual(saved.get(unmarked.session.id), { kind: 'unknown', untrustedInput: false });
    const durable = await fixtureDocuments(manager);
    assert.deepEqual(durable.runs.map(run => run.status), ['queued', 'queued', 'queued']);
    assert.equal(f.providerStarts(), 0);
  } catch (error) {
    assert.fail(`${error instanceof Error ? error.stack ?? error.message : String(error)}\nBounded existing SQL RPC observations (last 64):\n${JSON.stringify(f.sqlObservations, null, 2)}`);
  }
});

test('external content marks a conversation for good, through owner follow-ups, native IDs and restarts', async t => {
  const monitorId = `codex:monitor-${randomUUID()}`;
  const runId = randomUUID();
  const f = await fixture(t, {
    created: [{ ...createdRecord(monitorId, runId, '/'), confirmed: true, session: { ...createdRecord(monitorId, runId, '/').session, nativeId: NATIVE }, origin: { kind: 'owner', untrustedInput: false } }],
    runs: [savedRun(runId, monitorId, { origin: { kind: 'owner' } })],
  });
  let manager = await f.open();
  assert.deepEqual(manager.sessionOrigin(monitorId), { kind: 'owner', untrustedInput: false });
  const workflowId = randomUUID();
  const external = await manager.enqueue(monitorId, 'Slack thread content', {}, { origin: { kind: 'slack', workflowId }, untrustedInput: true });
  assert.deepEqual(external.origin, { kind: 'slack', workflowId });
  await manager.enqueue(monitorId, 'Owner follow-up', {}, { origin: { kind: 'owner' } });
  assert.equal(manager.sessionOrigin(monitorId)?.untrustedInput, true);
  assert.equal(manager.sessionOrigin(`codex:${NATIVE}`)?.untrustedInput, true, 'the native alias is the same conversation');
  await manager.close();
  manager = await f.open();
  assert.equal(manager.sessionOrigin(monitorId)?.untrustedInput, true);
});

test('external trigger content cannot continue a conversation Tower did not create', async t => {
  const f = await fixture(t);
  const manager = await f.open();
  await assert.rejects(manager.enqueue(`codex:${OTHER}`, 'Issue body from GitHub', {}, { origin: { kind: 'trigger', triggerId: 'issues' }, untrustedInput: true }),
    /only continue a conversation Tower created/);
  assert.equal(manager.list().length, 0);
  assert.equal(manager.sessionOrigin(`codex:${OTHER}`), undefined, 'a native session stays the owner’s own conversation');
});

test('an upgrade keeps every session and run and classifies old sessions only from surviving evidence', async t => {
  const ids = Array.from({ length: 5 }, () => `codex:monitor-${randomUUID()}`);
  const runIds = Array.from({ length: 5 }, () => randomUUID());
  const slackRequest = randomUUID();
  const webRequest = randomUUID();
  const f = await fixture(t, {
    created: ids.map((id, index) => createdRecord(id, runIds[index], '/')),
    runs: [savedRun(runIds[0], ids[0]), savedRun(runIds[1], ids[1], { autoPromptId: slackRequest }), savedRun(runIds[4], ids[4], { autoPromptId: webRequest })],
  });
  const manager = await f.open();
  const classified = manager.backfillSessionOrigins({ sessionIds: new Set([ids[2]]), requestIds: new Set([slackRequest]) });
  assert.equal(classified, 5);
  assert.deepEqual(ids.map(id => manager.sessionOrigin(id)), [
    { kind: 'owner', untrustedInput: false },
    { kind: 'slack', untrustedInput: true },
    { kind: 'slack', untrustedInput: true },
    { kind: 'unknown', untrustedInput: true },
    { kind: 'owner', untrustedInput: false },
  ]);
  assert.equal(manager.backfillSessionOrigins({ sessionIds: new Set(), requestIds: new Set() }), 0, 'classification happens once');
  assert.equal(manager.list().length, 3);
  await manager.close();
  const saved = await f.createdFile();
  assert.equal(saved.length, 5);
  assert.ok(saved.every(record => record.origin));
  const restarted = await f.open();
  assert.deepEqual(ids.map(id => restarted.sessionOrigin(id)?.kind), ['owner', 'slack', 'slack', 'unknown', 'owner'], 'classified Slack sessions stay Slack after a restart');
  assert.equal(restarted.backfillSessionOrigins({ sessionIds: new Set(), requestIds: new Set() }), 0);
});

test('a session is not started when its provenance cannot be saved', async t => {
  const f = await fixture(t);
  let launches = 0;
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000,
    findExecutable: async () => '/fixture/codex', spawnProcess: () => { launches++; throw new Error('never'); }, openCodexStdio: async () => { launches++; throw new Error('never'); } });
  await manager.start();
  const client = manager.sqlFixture(), write = client.write.bind(client);
  client.write = async <T>(...args: Parameters<typeof client.write>) => { if (savedText(args)) throw new Error('Cannot save provenance SQL'); return write<T>(...args); };
  try {
    await assert.rejects(manager.create({ provider: 'codex', cwd: f.directory, prompt: 'Owner task' }, { origin: { kind: 'owner' } }), /Cannot save/);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(launches, 0);
  } finally {
    client.write = write;
    await manager.close().catch(() => {});
  }
});

test('a session linked to Slack work later is treated as external input even if its record says otherwise', async t => {
  const monitorId = `codex:monitor-${randomUUID()}`;
  const f = await fixture(t, { created: [createdRecord(monitorId, randomUUID(), '/', { origin: { kind: 'owner', untrustedInput: false } })] });
  const manager = await f.open();
  let linked = false;
  manager.setExternalLinkResolver(ids => linked && ids.includes(monitorId));
  assert.equal(manager.sessionOrigin(monitorId)?.untrustedInput, false);
  linked = true;
  assert.equal(manager.sessionOrigin(monitorId)?.untrustedInput, true);
  await manager.close();
  const restarted = await f.open();
  assert.equal(restarted.sessionOrigin(monitorId)?.untrustedInput, true, 'the mark outlives the ledger link that revealed it');
});

test('a damaged origin record never reads back as owner work', async t => {
  const [a, b] = [`codex:monitor-${randomUUID()}`, `codex:monitor-${randomUUID()}`];
  const runId = randomUUID();
  const f = await fixture(t, {
    created: [createdRecord(a, randomUUID(), '/', { origin: { kind: 'owner', untrustedInput: 'no' } }), createdRecord(b, randomUUID(), '/', { origin: { kind: 'root', untrustedInput: false } })],
    runs: [savedRun(runId, a, { origin: { kind: 'owner', grant: 'everything' } })],
  });
  const manager = await f.open();
  assert.deepEqual(manager.sessionOrigin(a), { kind: 'unknown', untrustedInput: true });
  assert.deepEqual(manager.sessionOrigin(b), { kind: 'unknown', untrustedInput: true });
  assert.deepEqual(manager.list().find(run => run.id === runId)?.origin, { kind: 'unknown' }, 'the run itself is kept');
});

test('trigger sessions never create folders, pre-trust only chosen folders, and run Claude in auto mode when unattended; every turn gets the owner\'s allow rules', async t => {
  const f = await fixture(t);
  const launches: string[][] = [];
  const trusted: string[] = [];
  const allowed = JSON.stringify({ permissions: { allow: ['Bash(gh pr merge *)'] } });
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000,
    findExecutable: async provider => `/fixture/${provider}`, trustWorkspace: async (_provider, cwd) => { trusted.push(cwd); }, claudeSettings: cwd => cwd === f.directory ? allowed : undefined,
    spawnProcess: (_file, args) => { launches.push(args); throw new Error('stop after recording arguments'); } });
  await manager.start();
  t.after(async () => { await manager.close().catch(() => {}); });
  const origin = { kind: 'trigger' as const, triggerId: 'daily', eventId: 'slot' };
  await assert.rejects(manager.create({ provider: 'claude', cwd: join(f.directory, 'missing'), prompt: 'x' }, { origin, createFolder: false }), /does not exist/);
  const untrusted = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Scheduled work' }, { origin, createFolder: false, trustWorkspace: false, unattended: true });
  const chosen = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Owner-chosen folder' }, { origin, createFolder: false, trustWorkspace: true });
  assert.deepEqual(trusted, [f.directory]);
  assert.equal(untrusted.run.unattended, true);
  assert.equal(chosen.run.unattended, undefined);
  assert.deepEqual(untrusted.session.launchedBy, { kind: 'trigger', triggerId: 'daily' });
  const { until } = await import('../../helpers/until.ts');
  await until(() => launches.length === 2);
  const unattendedArgs = launches.find(args => args.includes('--permission-mode'))!;
  assert.equal(unattendedArgs[unattendedArgs.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(launches.filter(args => args.includes('--permission-mode')).length, 1);
  // Trigger work gets the rules the owner allowed, whether or not it approves automatically.
  assert.deepEqual(launches.map(args => args[args.indexOf('--settings') + 1]), [allowed, allowed]);
  // So do the owner's own turn, a public agent's or GitHub watch's turn on outside content, and a Slack turn.
  await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Mine' }, { origin: { kind: 'owner' } });
  await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Outside request' }, { origin: { kind: 'trigger', triggerId: 'public-agent', eventId: 'r1' }, untrustedInput: true, unattended: true, createFolder: false });
  await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'From Slack' }, { origin: { kind: 'slack' }, untrustedInput: true, createFolder: false });
  await until(() => launches.length === 5);
  assert.deepEqual(launches.slice(2).map(args => args[args.indexOf('--settings') + 1]), [allowed, allowed, allowed]);
  // A folder without rules gets no settings.
  await manager.create({ provider: 'claude', cwd: join(f.directory, '..'), prompt: 'Elsewhere' }, { origin: { kind: 'owner' } });
  await until(() => launches.length === 6);
  assert.ok(!launches[5].includes('--settings'));
  await manager.close();
});

test('a slow folder trust answer never lets the same request ID be admitted twice', async t => {
  const f = await fixture(t);
  let release!: () => void;
  const trusting = new Promise<void>(resolve => { release = resolve; });
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000,
    findExecutable: async provider => `/fixture/${provider}`, trustWorkspace: () => trusting,
    spawnProcess: () => { throw new Error('never launched in this test'); } });
  await manager.start();
  try {
    const autoPromptId = randomUUID();
    const first = manager.create({ provider: 'claude', cwd: f.directory, prompt: 'One' }, { autoPromptId, origin: { kind: 'owner' } });
    await new Promise(resolve => setTimeout(resolve, 20));
    await assert.rejects(manager.create({ provider: 'claude', cwd: f.directory, prompt: 'One' }, { autoPromptId, origin: { kind: 'owner' } }), { kind: 'conflict' });
    release();
    await first;
    assert.equal(manager.list().filter(run => run.autoPromptId === autoPromptId).length, 1);
  } finally { await manager.close(); }
});

test('Slack and trigger work share one limit on turns running at once; owner work is never held back', async t => {
  const f = await fixture(t);
  const launches: string[] = [];
  const children: ReturnType<typeof spawnHold>[] = [];
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`,
    spawnProcess: (_file, args) => { const id = args[args.indexOf('--session-id') + 1]; launches.push(id); const child = spawnHold(id); children.push(child); return child; } });
  await manager.start();
  try {
    manager.setAutomationLimit(1);
    const { until } = await import('../../helpers/until.ts');
    const slack = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Slack work' }, { origin: { kind: 'slack', workflowId: randomUUID() } });
    await until(() => launches.length === 1);
    const trigger = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Trigger work' }, { origin: { kind: 'trigger', triggerId: 'daily' } });
    const owner = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'My work' }, { origin: { kind: 'owner' } });
    await until(() => launches.length === 2);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(launches, [slack.session.nativeId, owner.session.nativeId]);
    assert.match(manager.list().find(run => run.id === trigger.run.id)?.output ?? '', /limit set in Triggers/);
  } finally { for (const child of children) child.kill(); await manager.close().catch(() => {}); }
});

/** A Claude-like child that confirms its conversation and then keeps working, so the turn stays running. */
function spawnHold(sessionId: string) {
  const script = `const rl=require('node:readline').createInterface({input:process.stdin});const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
rl.on('line',line=>{const m=JSON.parse(line);if(m.type==='control_request'&&m.request.subtype==='initialize')send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}});
else if(m.type==='user'){send({type:'system',subtype:'init',session_id:${JSON.stringify(sessionId)}});}});setInterval(()=>{},1000);`;
  return nodeSpawn(process.execPath, ['-e', script], { stdio: 'pipe' });
}

test('a queued trigger run whose trigger was turned off never starts', async t => {
  const f = await fixture(t);
  let launches = 0;
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`, spawnProcess: () => { launches++; throw new Error('never'); } });
  await manager.start();
  try {
    manager.setLaunchGate(run => run.origin?.kind === 'trigger' ? 'The trigger was turned off before this run started, so it did not run.' : undefined);
    const { run } = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Scheduled' }, { origin: { kind: 'trigger', triggerId: 'daily' } });
    const { until } = await import('../../helpers/until.ts');
    const ended = await until(() => manager.list().find(item => item.id === run.id && item.status === 'cancelled'));
    assert.match(ended.error ?? '', /turned off/);
    assert.equal(launches, 0);
  } finally { await manager.close(); }
});

test('a trigger turned off while its run is being prepared stops it before the provider starts', async t => {
  const f = await fixture(t);
  let allowed = true;
  let spawned = 0;
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 20,
    // The owner turns the trigger off while Tower is still looking for the provider executable.
    findExecutable: async provider => { await new Promise(resolve => setTimeout(resolve, 30)); if (spawned === 0 && !allowed) return `/fixture/${provider}`; allowed = false; return `/fixture/${provider}`; },
    spawnProcess: () => { spawned++; throw new Error('never'); } });
  await manager.start();
  try {
    manager.setLaunchGate(run => run.origin?.kind === 'trigger' && !allowed ? 'The trigger was turned off before this run started, so it did not run.' : undefined);
    const { run } = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Scheduled' }, { origin: { kind: 'trigger', triggerId: 'daily' } });
    const { until } = await import('../../helpers/until.ts');
    const ended = await until(() => manager.list().find(item => item.id === run.id && ['cancelled', 'error', 'running'].includes(item.status)));
    assert.equal(ended.status, 'cancelled');
    assert.equal(spawned, 0);
  } finally { await manager.close(); }
});

test('what the gate needs is looked at again after the last step before the provider starts', async t => {
  const f = await fixture(t);
  let spawned = 0;
  let private_ = false;
  const looked: string[] = [];
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`, spawnProcess: () => { spawned++; throw new Error('never'); } });
  await manager.start();
  try {
    // The folder is kept from sharing only as the last look is taken; the gate answers from that look.
    manager.setLaunchGate(run => run.origin?.controllerId && private_ ? 'kept out of sharing' : undefined,
      async run => { looked.push(run.id); await new Promise(resolve => setTimeout(resolve, 10)); private_ = true; });
    const { run } = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Scheduled' }, { origin: { kind: 'trigger', triggerId: 'daily', controllerId: 'controllera1b2c3d4e5f6' } });
    const { until } = await import('../../helpers/until.ts');
    const ended = await until(() => manager.list().find(item => item.id === run.id && ['cancelled', 'error', 'running'].includes(item.status)));
    assert.equal(ended.status, 'cancelled');
    assert.equal(ended.error, 'kept out of sharing');
    assert.equal(spawned, 0);
    assert.ok(looked.includes(run.id));
  } finally { await manager.close(); }
});

test('a waiting run is judged by a look taken for it, not by an old one', async t => {
  const f = await fixture(t);
  let spawned = 0;
  // The last look is old until one is taken for the run.
  let old = true;
  const manager = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`, spawnProcess: () => { spawned++; throw new Error('spawn is not needed here'); } });
  await manager.start();
  try {
    manager.setLaunchGate(run => run.origin?.controllerId && old ? 'kept out of sharing' : undefined, async () => { old = false; });
    const { run } = await manager.create({ provider: 'claude', cwd: f.directory, prompt: 'Scheduled' }, { origin: { kind: 'trigger', triggerId: 'daily', controllerId: 'controllera1b2c3d4e5f6' } });
    const { until } = await import('../../helpers/until.ts');
    const ended = await until(() => manager.list().find(item => item.id === run.id && ['cancelled', 'error', 'running'].includes(item.status)));
    assert.notEqual(ended.error, 'kept out of sharing');
    assert.equal(spawned, 1, 'it went on to start');
  } finally { await manager.close(); }
});
