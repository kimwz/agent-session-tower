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
import type { Provider, Run, Session } from '../../../shared/types.js';
import { savedRows } from '../../helpers/row-writes.js';
import { until } from '../../helpers/until.ts';
import { actualStorage } from './sql-fixture.js';

/**
 * A run may start again after a restart only while its saved state says `queued` (see restoreRuns). So the provider
 * gets the prompt only once the saved state says `running`: whatever ends Tower after that, nothing sends it twice.
 */
const RUN = '10000000-0000-4000-8000-000000000001', NATIVE = '10000000-0000-4000-8000-000000000002';
type Start = Partial<Run> & { keepQueued?: true };
/** What a later worker may start by itself. */
const STARTS: Record<string, () => Start> = {
  'a scheduled continuation': () => ({ scheduled: { at: new Date(Date.now() - 1_000).toISOString(), afterRunId: NATIVE } }),
  "Tower's continuation after an update": () => ({ scheduled: { at: new Date().toISOString(), afterRunId: NATIVE, resume: 'update' } }),
  'a run carried to the new worker': () => ({ keepQueued: true }),
};

type Save = (write: () => Promise<unknown>) => Promise<unknown>;
/** One queued run in a real database, and a fake provider that reports each prompt; `save` takes the save of its start. */
async function queued(t: TestContext, provider: Provider, start: Start | undefined, save: Save) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'tower-start-saved-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session: Session = { id: `${provider}:${NATIVE}`, nativeId: NATIVE, provider, title: 'Fixture', cwd, project: 'fixture', status: 'completed', statusReason: '',
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const saved = { id: RUN, sessionId: session.id, prompt: 'fixture prompt', status: 'queued', createdAt: '2026-10-01T00:00:00Z', output: '', origin: { kind: 'owner' }, ...start } as Run;
  const client = await actualStorage(cwd, { runs: start ? [saved] : [], created: [], instructions: {} });
  t.after(() => client.close());
  const prompts: Run[][] = [], write = client.write.bind(client);
  let launched = false, ready = false, taken = false;
  client.write = (async (...args: Parameters<typeof client.write>) => {
    if (taken || !savedRows(args).some(row => row.kind === 'run' && row.value?.status === 'running')) return write(...args);
    taken = true;
    return save(() => write(...args));
  }) as typeof client.write;
  /** What a worker that starts now would take over, read the moment the provider gets the prompt. */
  const prompted = async () => {
    // A save committed while this reads refuses the read, never the other way round.
    const { documents } = await until(() => new RunsRepository(client).exportCurrent().catch(() => undefined));
    prompts.push(restoreRuns(documents.runs, new Map()).runs);
  };
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null }) as unknown as ChildProcessWithoutNullStreams;
  const exit = () => { if (child.exitCode !== null) return; Object.assign(child, { exitCode: 0 }); child.emit('close', 0, null); };
  const emit = (frame: object) => child.stdout.push(`${JSON.stringify(frame)}\n`);
  Object.assign(child, { kill: () => { exit(); return true; }, stdin: new Writable({ write(chunk, _encoding, next) {
    const frame = JSON.parse(String(chunk));
    if (frame.type === 'control_request') { launched = true; setImmediate(() => { emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } }); ready = true; }); }
    else void prompted().then(() => { emit({ type: 'system', subtype: 'init', session_id: NATIVE }); emit({ type: 'result', session_id: NATIVE, is_error: false }); exit(); });
    next();
  } }) });
  const manager = new RunManager({ stateDir: cwd, storage: client, getSession: () => session, refreshSessions: async () => {}, findExecutable: async () => '/fixture/provider', pollMs: 10,
    spawnProcess: () => child, openCodexStdio: async config => {
      let finish!: () => void, over = false;
      const done = new Promise<void>(resolve => { finish = resolve; });
      const end = (result: Parameters<typeof config.onFinished>[0]) => { if (over) return; over = true; config.onFinished(result); finish(); };
      return { done, close: finish, respondToApproval: async () => {}, cancel: async () => { end({ status: 'cancelled' }); }, start: async () => {
        launched = true;
        // As the real adapter: the thread is open, and `turn/start` follows once onSession allows it.
        try { const session = config.onSession(NATIVE); ready = true; await session; } catch (error) { end({ status: 'error', error: (error as Error).message }); return; }
        if (over) return;
        await prompted(); config.onStarted?.('turn'); end({ status: 'completed' });
      } };
    } });
  await manager.start(); manager.markReady();
  if (!start) await manager.enqueue(session.id, saved.prompt);
  /** Tower has everything it needs from the provider to send the prompt, and had time to. */
  const waiting = async () => { await until(() => launched && ready); for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };
  return { manager, prompts, waiting, run: () => manager.list()[0] };
}

for (const provider of ['claude', 'codex'] as const) {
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
      assert.deepEqual(f.prompts[0].map(run => run.status), ['error'], 'a worker starting now would not send it again');
      await f.manager.close();
    });
  }

  test(`${provider}: a start that was refused by storage sends nothing and ends the run`, async t => {
    const f = await queued(t, provider, STARTS['a scheduled continuation'](), async () => {
      throw new StorageCommandError({ phase: 'command', code: 'sqlite-error', message: 'database or disk is full', disposition: 'not-committed', retryable: false });
    });
    await until(() => f.run().status === 'error');
    assert.match(f.run().error!, /Cannot save the start of this turn, so no message was submitted: .*disk is full/s);
    assert.equal(f.prompts.length, 0);
    await f.manager.flushState(); await f.manager.close();
  });

  for (const committed of [true, false]) test(`${provider}: a start whose answer was lost waits for its receipt (${committed ? 'committed' : 'not committed'})`, async t => {
    const f = await queued(t, provider, STARTS['a scheduled continuation'](), async write => {
      if (committed) await write();
      throw new StorageCommandError({ phase: 'command', code: 'deadline-exceeded', message: 'answer lost', disposition: 'unknown', retryable: false });
    });
    await f.waiting(); await until(() => f.manager.pendingAdmission());
    assert.equal(f.prompts.length, 0);
    await f.manager.resolveAdmission(f.manager.pendingAdmission()!.commandId);
    await until(() => f.run().status === (committed ? 'completed' : 'error'));
    assert.equal(f.prompts.length, committed ? 1 : 0);
    await f.manager.flushState(); await f.manager.close();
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
