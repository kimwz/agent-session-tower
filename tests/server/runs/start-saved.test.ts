import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { RunManager } from '../../../server/runs/manager.js';
import { restoreRuns } from '../../../server/runs/run-history.js';
import { RunsRepository } from '../../../server/runs/storage-repository.js';
import { StorageCommandError } from '../../../server/storage/contract.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import type { Provider, Run, Session } from '../../../shared/types.js';
import { savedRows } from '../../helpers/row-writes.js';
import { until } from '../../helpers/until.ts';
import { actualStorage } from './sql-fixture.js';

/**
 * A run may start again after a restart only while its saved state is a plain `queued` (see restoreRuns). So the provider
 * gets the prompt only once the saved state says `running`, or `queued` but handed to the open Codex app: whatever ends
 * Tower after that, nothing sends it twice.
 */
const RUN = '10000000-0000-4000-8000-000000000001', NATIVE = '10000000-0000-4000-8000-000000000002', OTHER = '10000000-0000-4000-8000-000000000003';
type Start = Partial<Run> & { keepQueued?: true };
/** What a later worker may start by itself. */
const STARTS: Record<string, () => Start> = {
  'a scheduled continuation': () => ({ scheduled: { at: new Date(Date.now() - 1_000).toISOString(), afterRunId: NATIVE } }),
  "Tower's continuation after an update": () => ({ scheduled: { at: new Date().toISOString(), afterRunId: NATIVE, resume: 'update' } }),
  'a run carried to the new worker': () => ({ keepQueued: true }),
};

type Save = (write: () => Promise<unknown>) => Promise<unknown>;
type Through = Provider | 'codex app';
/** How a worker that starts after the prompt went out ends the run. */
const AFTERWARDS: Record<Through, { status: Run['status']; error: RegExp }> = {
  claude: { status: 'error', error: /stopped before this task finished/ }, codex: { status: 'error', error: /stopped before this task finished/ },
  'codex app': { status: 'cancelled', error: /may have run it.*check the conversation/ },
};
/**
 * One queued run in a real database, and a fake provider that reports each prompt; `save` takes the save of its start.
 * Without `start` it is sent as an ordinary message; with `create` it begins a new conversation, whose Claude names it
 * before it has the prompt. `other` takes the saves of another conversation's run, the first of which goes ahead of the start's.
 * `opening` is how long Codex takes to open the conversation.
 */
async function queued(t: TestContext, through: Through, start: Start | undefined, save: Save, { create = false, other, opening }: { create?: boolean; other?: Save; opening?: Promise<void> } = {}) {
  const app = through === 'codex app', provider: Provider = app ? 'codex' : through;
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'tower-start-saved-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session: Session = { id: `${provider}:${NATIVE}`, nativeId: NATIVE, provider, title: 'Fixture', cwd, project: 'fixture', status: 'completed', statusReason: '',
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', lastMessage: '', messageCount: 0, isSubagent: false, resumable: true, ...(app ? { activeProcess: true } : {}) };
  const saved = { id: RUN, sessionId: session.id, prompt: 'fixture prompt', status: 'queued', createdAt: '2026-10-01T00:00:00Z', output: '', origin: { kind: 'owner' }, ...start } as Run;
  const later = { ...saved, id: OTHER, sessionId: `${provider}:${OTHER}`, scheduled: { at: new Date(Date.now() + 3_600_000).toISOString(), afterRunId: NATIVE } } as Run;
  const client = await actualStorage(cwd, { runs: [...(start ? [saved] : []), ...(other ? [later] : [])], created: [], instructions: {} });
  t.after(() => client.close());
  /** One entry per prompt, made the moment it arrives; then what a worker that starts now would take over. */
  const prompts: { restored?: Run[] }[] = [], write = client.write.bind(client);
  let ready = false, taken = false, named = false, ahead: Save | undefined, interfered = false;
  client.write = (async (...args: Parameters<typeof client.write>) => {
    if (ahead && savedRows(args).some(row => row.id === OTHER)) return ahead(() => write(...args));
    if (taken || !savedRows(args).some(row => row.kind === 'run' && (row.value?.status === 'running' || row.value?.handedToApp))) return write(...args);
    taken = true;
    return save(() => write(...args));
  }) as typeof client.write;
  const restored = async () => {
    // A save committed while this reads refuses the read, never the other way round.
    const { documents } = await until(() => new RunsRepository(client).exportCurrent().catch(() => undefined));
    return restoreRuns(documents.runs, new Map()).runs;
  };
  const prompted = async () => {
    const prompt: (typeof prompts)[number] = {};
    prompts.push(prompt);
    prompt.restored = await restored();
  };
  let argv: string[] = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null }) as unknown as ChildProcessWithoutNullStreams;
  const exit = () => { if (child.exitCode !== null) return; Object.assign(child, { exitCode: 0 }); child.emit('close', 0, null); };
  const nativeId = () => create ? argv[argv.indexOf('--session-id') + 1] : NATIVE;
  const emit = (frame: object) => child.stdout.push(`${JSON.stringify(frame)}\n`);
  Object.assign(child, { kill: () => { exit(); return true; }, stdin: new Writable({ write(chunk, _encoding, next) {
    const frame = JSON.parse(String(chunk));
    if (frame.type === 'control_request') setImmediate(() => { emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } }); ready = true; if (create) { emit({ type: 'system', subtype: 'init', session_id: nativeId() }); named = true; } });
    else void prompted().then(() => { emit({ type: 'system', subtype: 'init', session_id: nativeId() }); emit({ type: 'result', session_id: nativeId(), is_error: false }); exit(); });
    next();
  } }) });
  /** The other conversation's change, between the last look before a launch and the launch's own save. */
  const interfere = () => { if (!other || interfered) return; interfered = true; ahead = other; void manager.cancel(OTHER).catch(() => {}); };
  const manager: RunManager = new RunManager({ stateDir: cwd, storage: client, getSession: () => create ? undefined : session, refreshSessions: async () => {}, findExecutable: async () => '/fixture/provider', pollMs: 10,
    spawnProcess: (_command, args) => { argv = [...args]; interfere(); return child; }, ...(app ? { openCodexBridge: async config => {
      let over = false;
      const end = (result: Parameters<typeof config.onFinished>[0]) => { if (over) return; over = true; config.onFinished(result); };
      ready = true; interfere();
      return { done: Promise.resolve(), close: () => { end({ status: 'error', error: 'The connection was closed.' }); }, cancel: async () => { end({ status: 'cancelled' }); },
        withdraw: async () => { end({ status: 'cancelled', withdrawn: true }); return 'withdrawn' as const; },
        start: async () => { if (over) return; await prompted(); config.onStarted('turn'); end({ status: 'completed' }); } };
    } } : {}), openCodexStdio: async config => {
      let finish!: () => void, over = false;
      interfere();
      const done = new Promise<void>(resolve => { finish = resolve; });
      const end = (result: Parameters<typeof config.onFinished>[0]) => { if (over) return; over = true; config.onFinished(result); finish(); };
      return { done, close: finish, respondToApproval: async () => {}, cancel: async () => { end({ status: 'cancelled' }); }, start: async () => {
        // As the real adapter: the thread is open, and `turn/start` follows once onSession allows it.
        await opening;
        try { const session = config.onSession(NATIVE); ready = true; await session; } catch (error) { end({ status: 'error', error: (error as Error).message }); return; }
        if (over) return;
        await prompted(); config.onStarted?.('turn', new Date().toISOString()); end({ status: 'completed' });
      } };
    } });
  await manager.start(); manager.markReady();
  if (create) await manager.create({ provider, cwd, prompt: saved.prompt }, { trustWorkspace: false });
  else if (!start) await manager.enqueue(session.id, saved.prompt);
  const run = () => manager.list().find(item => item.id !== OTHER)!;
  /** Tower has everything it needs from the provider to send the prompt, and had time to. */
  const waiting = async () => { await until(() => taken && ready); for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };
  return { cwd, manager, prompts, restored, waiting, run, named: () => named, started: () => until(() => run().status !== 'queued' || run().handedToApp) };
}

const refusal = () => new StorageCommandError({ phase: 'command', code: 'sqlite-error', message: 'database or disk is full', disposition: 'not-committed', retryable: false });
const lostAnswer = () => new StorageCommandError({ phase: 'command', code: 'deadline-exceeded', message: 'answer lost', disposition: 'unknown', retryable: false });

for (const provider of ['claude', 'codex', 'codex app'] as const) {
  for (const [name, start] of [...Object.entries(STARTS), ['an ordinary message', undefined] as const]) {
    test(`${provider}: ${name} gets its prompt only once its start is saved`, async t => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const f = await queued(t, provider, start?.(), async write => { await held; return write(); });
      await f.waiting();
      assert.equal(f.prompts.length, 0, 'nothing goes out while the start is not saved');
      release();
      await until(() => f.run().status === 'completed');
      assert.equal(f.prompts.length, 1);
      const [restored] = f.prompts[0].restored!;
      assert.equal(restored.status, AFTERWARDS[provider].status, 'a worker starting now would not send it again');
      assert.match(restored.error!, AFTERWARDS[provider].error);
      await f.manager.close();
    });
  }

  test(`${provider}: a start that was refused by storage sends nothing and ends the run`, async t => {
    const f = await queued(t, provider, STARTS['a scheduled continuation'](), async () => { throw refusal(); });
    await until(() => f.run().status === 'error');
    assert.match(f.run().error!, /Cannot save the start of this turn, so no message was submitted: .*disk is full/s);
    assert.equal(f.prompts.length, 0);
    await f.manager.flushState(); await f.manager.close();
  });

  for (const committed of [true, false]) test(`${provider}: a start whose answer was lost goes on once its receipt was looked up (${committed ? 'committed' : 'not committed, so saved again'})`, async t => {
    const f = await queued(t, provider, STARTS['a scheduled continuation'](), async write => { if (committed) await write(); throw lostAnswer(); });
    await f.waiting(); await until(() => f.manager.pendingAdmission());
    assert.equal(f.prompts.length, 0);
    await f.manager.resolveAdmission(f.manager.pendingAdmission()!.commandId);
    await until(() => f.run().status === 'completed');
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].restored![0].status, AFTERWARDS[provider].status);
    await f.manager.flushState(); await f.manager.close();
  });

  for (const outcome of ['lost and not committed', 'refused'] as const) test(`${provider}: another conversation's save that was ${outcome} does not end a turn whose own start is saved`, async t => {
    let f: Awaited<ReturnType<typeof queued>> | undefined, over = false;
    f = await queued(t, provider, STARTS['a scheduled continuation'](), write => write(), { other: async write => {
      if (over) return write();
      // The turn's own save waits behind this one.
      await until(() => f); await f!.started();
      if (outcome === 'refused') throw refusal();
      over = true; throw lostAnswer();
    } });
    if (outcome !== 'refused') {
      await until(() => f!.manager.pendingAdmission());
      await f.manager.resolveAdmission(f.manager.pendingAdmission()!.commandId);
    }
    await until(() => !['queued', 'running'].includes(f!.run().status));
    assert.equal(f.run().error, undefined); assert.equal(f.run().status, 'completed');
    assert.equal(f.prompts.length, 1);
    over = true; await f.manager.flushState(); await f.manager.close();
  });

  test(`${provider}: a run stopped while its start is being saved gets no prompt`, async t => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const f = await queued(t, provider, STARTS['a run carried to the new worker'](), async write => { await held; return write(); });
    await f.waiting();
    const stopped = f.manager.cancel(RUN);
    release(); await stopped;
    assert.equal(f.run().status, 'cancelled');
    assert.equal(f.prompts.length, 0);
    await f.manager.close();
  });
}

test('a run taken back for an update before the Codex app got it is not given to the app, and is left for the new worker', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await queued(t, 'codex app', STARTS["Tower's continuation after an update"](), async write => { await held; return write(); });
  await f.waiting();
  f.manager.beginUpdateDrain(Date.now() + 60_000, () => false); f.manager.driveUpdateDrain();
  await until(() => !f.run().handedToApp);
  release(); await f.manager.flushState();
  assert.equal(f.prompts.length, 0);
  assert.deepEqual((await f.restored()).map(run => run.status), ['queued']);
  await f.manager.close();
});

test('a conversation Codex opens while a lost save is still being settled gets no prompt before its start is saved', async t => {
  let open!: () => void, remove!: () => void, lose!: () => void, saving = false;
  const opening = new Promise<void>(resolve => { open = resolve; }), removing = new Promise<void>(resolve => { remove = resolve; }), lost = new Promise<void>(resolve => { lose = resolve; });
  const f = await queued(t, 'codex', STARTS["Tower's continuation after an update"](), async () => { saving = true; await lost; throw lostAnswer(); }, { opening });
  await until(() => saving);
  // Another request, with a file, waits behind that save. Settling the lost one undoes it, and removing its file takes a while.
  const refused = assert.rejects(f.manager.create({ provider: 'codex', cwd: f.cwd, prompt: 'another request', attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: 'YQ==' }] }, { trustWorkspace: false }),
    (error: { disposition?: string }) => error.disposition === 'uncertain');
  await until(() => f.manager.list().length === 2);
  lose(); await refused;
  const rollback = AttachmentStore.prototype.rollback;
  const rollbacks = t.mock.method(AttachmentStore.prototype, 'rollback', async function (this: AttachmentStore, ids: readonly string[]) { await removing; return rollback.call(this, ids); });
  const settled = f.manager.resolveAdmission(f.manager.pendingAdmission()!.commandId);
  await until(() => rollbacks.mock.callCount() === 1);
  open();
  const [restored] = await until(() => f.prompts[0]?.restored);
  assert.deepEqual([restored.id, restored.status], [RUN, AFTERWARDS.codex.status], 'a worker starting now would not send it again');
  remove(); assert.equal((await settled).disposition, 'not-committed');
  await until(() => f.run().status === 'completed');
  assert.deepEqual(f.manager.list().map(run => run.id), [RUN]); assert.equal(f.prompts.length, 1);
  await f.manager.close();
});

test('a new conversation Claude names before it has the prompt: its start and its identity wait for the same receipt, and both go on', async t => {
  let f: Awaited<ReturnType<typeof queued>> | undefined;
  f = await queued(t, 'claude', undefined, async write => { await until(() => f?.named()); await write(); throw lostAnswer(); }, { create: true });
  await until(() => f!.manager.pendingAdmission());
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.prompts.length, 0);
  await f.manager.resolveAdmission(f.manager.pendingAdmission()!.commandId);
  await until(() => f!.run().status === 'completed');
  assert.equal(f.prompts.length, 1);
  await f.manager.flushState(); await f.manager.close();
});
