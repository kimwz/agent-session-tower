import { externalStorageFixture } from './external-storage-fixture.js';
import { RunAdmissionUncertain } from '../../../server/runs/run-records.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { until } from '../../helpers/until.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunError } from '../../../server/runs/run-records.js';
import { remoteRows } from '../../../server/remote/storage-codec.js';
import { RemoteRequestLedger, REMOTE_REQUEST_RETENTION_MS, requestFingerprint, type RemoteResult } from '../../../server/remote/request-ledger.js';
import { remoteRequestTime } from '../../../server/remote/request-id.js';

const CONTROLLER = 'controllera1b2c3d4e5f6';
/** A UUIDv7 whose timestamp is `at`. */
function requestId(at: number, tail = '8abc-0123456789ab'): string {
  const hex = at.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7123-${tail}`;
}
async function fixture(t: TestContext, now = () => Date.now()) {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-ledger-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let storage: Awaited<ReturnType<typeof externalStorageFixture>> | undefined;
  /** `saved`: records an earlier worker left in the remote authority, which then starts with them. */
  const open = async (saved?: unknown[]) => {
    if (saved && !storage) { storage = await externalStorageFixture(t, stateDir, false); await storage.remote.importPrepared(remoteRows(saved), 'a'.repeat(64), 'saved-requests', storage.checkActivation); }
    storage ??= await externalStorageFixture(t, stateDir);
    const ledger = new RemoteRequestLedger(stateDir, now, 20_000, storage.remote, storage.effectGate); await ledger.start(); return ledger; };
  return { stateDir, open };
}
const record = (value: { runId: string }): RemoteResult => ({ kind: 'run', runId: value.runId });

test('a retried remote request runs once and answers with what the first one produced', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  const id = requestId(Date.now());
  let runs = 0;
  const execute = async () => ({ runId: `run-${++runs}` });
  const replay = (result: RemoteResult) => result.kind === 'run' ? { runId: `${result.runId} (current)` } : undefined;
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'hi' }, execute, record, replay), { runId: 'run-1' });
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'hi' }, execute, record, replay), { runId: 'run-1 (current)' });
  assert.equal(runs, 1);
  // The same ID from another controller, or for another operation, is a different request.
  await ledger.once('controllerffffffffffff', 'enqueue', id, { prompt: 'hi' }, execute, record, replay);
  await ledger.once(CONTROLLER, 'create', id, { prompt: 'hi' }, execute, record, replay);
  assert.equal(runs, 3);
  const restarted = await f.open();
  assert.deepEqual(await restarted.once(CONTROLLER, 'enqueue', id, { prompt: 'hi' }, execute, record, replay), { runId: 'run-1 (current)' }, 'a restart remembers it');
  assert.equal(runs, 3);
});

test('the same request ID with different content is refused, and so is a replay whose record has expired', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  const id = requestId(Date.now());
  await ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'hi' }, async () => ({ runId: 'run-1' }), record, () => undefined);
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'different' }, async () => ({ runId: 'run-2' }), record, () => undefined), /다른 내용/);
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'hi' }, async () => ({ runId: 'run-2' }), record, () => undefined),
    (error: Error & { disposition?: string }) => /이미 처리된 요청/.test(error.message) && error.disposition === 'uncertain', 'it ran, so sending it again is not safe');
});

test('a request refused before admission can be sent again with the same ID', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  const id = requestId(Date.now());
  let attempts = 0;
  const refuse = async (): Promise<{ runId: string }> => { attempts++; throw Object.assign(new Error('The task queue is full.'), { statusCode: 429, disposition: 'not-admitted' }); };
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, {}, refuse, record, () => undefined), /queue is full/);
  const handoff = async (): Promise<{ runId: string }> => { attempts++; throw Object.assign(new Error('Replacing the worker.'), { statusCode: 503, disposition: 'not-admitted' }); };
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, {}, handoff, record, () => undefined), /Replacing/);
  // Tower's own refusals come before anything is admitted, whatever their status: a missing CLI is fixed and sent again.
  const missingCli = async (): Promise<{ runId: string }> => { attempts++; throw new RunError('Install the codex CLI and ensure it is in PATH before sending instructions.', 'unavailable', { disposition: 'not-admitted' }); };
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, {}, missingCli, record, () => undefined), /Install the codex CLI/);
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', id, {}, async () => ({ runId: 'run-1' }), record, () => undefined), { runId: 'run-1' });
  assert.equal(attempts, 3);
});

test('a retry that arrives while the first attempt is still running gets that attempt’s outcome', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  const id = requestId(Date.now());
  let release!: () => void;
  let runs = 0;
  const execute = async () => { runs++; await new Promise<void>(resolve => { release = resolve; }); return { runId: 'run-1' }; };
  const first = ledger.once(CONTROLLER, 'autoPrompt', id, { prompt: 'x' }, execute, record, () => undefined);
  // The retry arrives once the first attempt is under way, however long its claim took to save.
  await until(() => runs === 1);
  const retry = ledger.once(CONTROLLER, 'autoPrompt', id, { prompt: 'x' }, execute, record, () => undefined);
  release();
  assert.deepEqual(await Promise.all([first, retry]), [{ runId: 'run-1' }, { runId: 'run-1' }]);
  assert.equal(runs, 1);
});

test('a controller whose clock runs ahead cannot reopen a request after this machine forgot it', async t => {
  let now = Date.parse('2026-09-24T00:00:00.000Z');
  const f = await fixture(t, () => now);
  const ledger = await f.open();
  // The controller's clock is twelve hours ahead of this machine's.
  const id = requestId(now + 12 * 60 * 60 * 1000);
  let runs = 0;
  const execute = async () => ({ runId: `run-${++runs}` });
  const replay = (result: RemoteResult) => result.kind === 'run' ? { runId: result.runId } : undefined;
  await ledger.once(CONTROLLER, 'enqueue', id, {}, execute, record, replay);
  now += REMOTE_REQUEST_RETENTION_MS + 60_000;
  await ledger.once(CONTROLLER, 'enqueue', requestId(now, '8abc-000000000099'), {}, execute, record, replay);
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', id, {}, execute, record, replay), { runId: 'run-1' });
  assert.equal(runs, 2);
});

test('an outcome lost to a crash is reported as uncertain instead of running the request a second time', async t => {
  const f = await fixture(t);
  const id = requestId(Date.now());
  // The entry is written before the work starts; a crash in between leaves it without a result.
  const ledger = await f.open([{ key: `${CONTROLLER}\nenqueue\n${id}`, fingerprint: requestFingerprint({ prompt: 'x' }), at: Date.now() }]);
  let runs = 0;
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, { prompt: 'x' }, async () => { runs++; return { runId: 'second' }; }, record, () => undefined),
    (error: Error & { disposition?: string }) => error.disposition === 'uncertain' && /확실하지 않습니다/.test(error.message));
  assert.equal(runs, 0);
});

test('remote request IDs must be recent UUIDv7 values, so an old retry is refused rather than run again', async t => {
  const now = Date.parse('2026-09-24T00:00:00.000Z');
  const f = await fixture(t, () => now);
  const ledger = await f.open();
  assert.equal(remoteRequestTime(requestId(now)), now);
  assert.equal(remoteRequestTime('3d6f4c1e-9a2b-4c3d-8e4f-0123456789ab'), undefined, 'a random UUIDv4 has no time');
  const execute = async () => ({ runId: 'run' });
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', '3d6f4c1e-9a2b-4c3d-8e4f-0123456789ab', {}, execute, record, () => undefined), /형식/);
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', requestId(now - REMOTE_REQUEST_RETENTION_MS - 1), {}, execute, record, () => undefined),
    (error: Error & { disposition?: string }) => /너무 오래된/.test(error.message) && error.disposition === 'uncertain', 'it may have run before its record expired');
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', requestId(now + 2 * 24 * 60 * 60 * 1000), {}, execute, record, () => undefined), /시계/);
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', requestId(now - 60_000), {}, execute, record, () => undefined), { runId: 'run' });
});

test('a full ledger refuses new remote requests instead of forgetting ones that could still be retried', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-ledger-full-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const storage = await externalStorageFixture(t, stateDir);
  const ledger = new RemoteRequestLedger(stateDir, Date.now, 2, storage.remote, storage.effectGate);
  await ledger.start();
  let runs = 0;
  const execute = async () => ({ runId: `run-${++runs}` });
  const first = requestId(Date.now(), '8abc-000000000001');
  await ledger.once(CONTROLLER, 'enqueue', first, {}, execute, record, result => result.kind === 'run' ? { runId: result.runId } : undefined);
  await ledger.once(CONTROLLER, 'enqueue', requestId(Date.now(), '8abc-000000000002'), {}, execute, record, () => undefined);
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', requestId(Date.now(), '8abc-000000000003'), {}, execute, record, () => undefined),
    (error: Error & { disposition?: string }) => error.disposition === 'not-admitted');
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', first, {}, execute, record, result => result.kind === 'run' ? { runId: result.runId } : undefined), { runId: 'run-1' });
  assert.equal(runs, 2, 'the first request was not run again');
});

test('records saved before the issue time was kept still use the time inside their request ID', async t => {
  let now = Date.parse('2026-09-24T00:00:00.000Z');
  const f = await fixture(t, () => now);
  const id = requestId(now + 12 * 60 * 60 * 1000);
  const saved = [{ key: `${CONTROLLER}\nenqueue\n${id}`, fingerprint: requestFingerprint({}), at: now, result: { kind: 'run', runId: 'run-1' } }];
  now += REMOTE_REQUEST_RETENTION_MS + 60_000;
  const ledger = await f.open(saved);
  let runs = 0;
  assert.deepEqual(await ledger.once(CONTROLLER, 'enqueue', id, {}, async () => ({ runId: `new-${++runs}` }), record, result => result.kind === 'run' ? { runId: result.runId } : undefined), { runId: 'run-1' });
  assert.equal(runs, 0);
});

test('a refusal that came before anything ran tells the controller it is safe to send again', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', requestId(Date.now()), {}, async () => { throw new RunError('Install the codex CLI and ensure it is in PATH before sending instructions.', 'unavailable', { disposition: 'not-admitted' }); }, record, () => undefined),
    (error: Error & { disposition?: string }) => error.disposition === 'not-admitted');
});

test('whether a failed request may be sent again with its ID requires a definite admission disposition, including RunError', async t => {
  const f = await fixture(t);
  const ledger = await f.open();
  const plain = (fields: Record<string, unknown>) => Object.assign(new Error('failed'), fields);
  const again = async (thrown: unknown) => {
    const id = requestId(Date.now(), `8abc-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`);
    await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, {}, async () => { throw thrown; }, record, () => undefined));
    return ledger.once(CONTROLLER, 'enqueue', id, {}, async () => ({ runId: 'ran' }), record, () => undefined).then(() => true, () => false);
  };
  assert.equal(await again(plain({ statusCode: 404 })), false, 'status alone cannot prove non-admission');
  assert.equal(await again(plain({ statusCode: 0 })), false, 'zero cannot prove non-admission');
  assert.equal(await again(plain({ statusCode: null })), false, 'null cannot prove non-admission');
  assert.equal(await again(plain({ statusCode: 599 })), false);
  assert.equal(await again(plain({ statusCode: 503 })), false);
  assert.equal(await again(new Error('no status')), false);
  assert.equal(await again(plain({ statusCode: 503, disposition: 'not-admitted' })), true);
  assert.equal(await again(plain({ statusCode: 404, disposition: 'uncertain' })), false, 'uncertain always wins');
  assert.equal(await again(new RunError('own refusal', 'unavailable')), false);
  assert.equal(await again(new RunError('definite own refusal', 'unavailable', { disposition: 'not-admitted' })), true);
  assert.equal(await again(Object.assign(new RunError('own but uncertain', 'invalid'), { disposition: 'uncertain' })), false);
});

 test('uncertain DB admission is a RunError but never frees the remote ledger for retry', async t => {
  const f = await fixture(t), ledger = await f.open(), id = requestId(Date.now());
  let attempts = 0;
  const execute = async (): Promise<{ runId: string }> => { attempts++; throw new RunAdmissionUncertain('receipt unresolved', { commandId: 'fixed-run-commit', sha256: 'a'.repeat(64) }); };
  await assert.rejects(ledger.once(CONTROLLER,'create',id,{},execute,record,() => undefined), (error: { disposition?: string; retryable?: boolean }) => error.disposition === 'uncertain' && error.retryable === false);
  await assert.rejects(ledger.once(CONTROLLER,'create',id,{},execute,record,() => undefined), /확실하지/);
  const restarted = await f.open();
  await assert.rejects(restarted.once(CONTROLLER,'create',id,{},execute,record,() => undefined), /확실하지/);
  assert.equal(attempts,1);
});

for (const receiptFailure of ['record', 'sql'] as const) test(`effect success then ${receiptFailure} failure is uncertain and never replayed after restart`, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-ledger-receipt-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const storage = await externalStorageFixture(t, stateDir, true, receiptFailure === 'sql' ? 'remote-completed-refused' : 'normal');
  const ledger = new RemoteRequestLedger(stateDir, Date.now, 20_000, storage.remote, storage.effectGate);
  await ledger.start();
  const id = requestId(Date.now()); let effects = 0;
  const execute = async () => { effects++; return { runId: 'effect-1' }; };
  await assert.rejects(ledger.once(CONTROLLER, 'enqueue', id, {}, execute, value => {
    if (receiptFailure === 'record') throw new Error('fixture record failure');
    return record(value);
  }, () => undefined), (error: Error & { disposition?: string; requestIdentity?: string; cause?: unknown }) => {
    assert.equal(error.disposition, 'uncertain'); assert.equal(error.requestIdentity, `${CONTROLLER}\nenqueue\n${id}`);
    assert.ok(error.cause);
    if (receiptFailure === 'sql') assert.equal((error.cause as { disposition?: string }).disposition, 'not-committed');
    return true;
  });
  assert.equal(effects, 1);
  await storage.storage.close();
  const reopened = await externalStorageFixture(t, stateDir, false, receiptFailure === 'sql' ? 'remote-completed-refused' : 'normal');
  const restarted = new RemoteRequestLedger(stateDir, Date.now, 20_000, reopened.remote, reopened.effectGate);
  await restarted.start(); effects = 0;
  await assert.rejects(restarted.once(CONTROLLER, 'enqueue', id, {}, execute, record, () => undefined), { disposition: 'uncertain' });
  assert.equal(effects, 0);
});
