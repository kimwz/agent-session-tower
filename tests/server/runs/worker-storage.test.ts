import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { WorkerStorage } from '../../../server/runs/worker-storage.js';
import { captureStorageBundle, storageBuildContext } from '../../../server/storage/index.js';
import { until } from '../../helpers/until.js';
import { stateDir } from '../storage/helpers.js';

const settled = () => new Promise(resolve => setImmediate(resolve));

/** A worker's storage with its real database, and what it asks of the rest written down in order. */
async function fixture(t: TestContext) {
  const calls: string[] = [];
  const bundle = await captureStorageBundle();
  const f = { calls, admission: undefined as { commandId: string } | undefined, ending: Promise.resolve() };
  const storage = new WorkerStorage({
    stateDir: await stateDir(t), bundle, build: storageBuildContext(bundle),
    runs: { pendingAdmission: () => f.admission as never, resolveAdmission: async id => { calls.push(`resolve ${id}`); f.admission = undefined; return { disposition: 'committed', runIds: [] }; }, flushState: async () => {} },
    sessions: { resume: () => { calls.push('sessions'); } },
    services: { hold: async reason => { calls.push(`hold ${reason}`); await f.ending; }, release: reason => { calls.push(`release ${reason}`); } },
    serve: async () => { calls.push('serve'); }, changed: () => {},
  });
  t.after(() => storage.close());
  assert.equal(await storage.attempt(), true, storage.status.reason);
  storage.domainsReady = true;
  storage.bindPermissions = async () => { calls.push('bind'); };
  const taken = () => calls.splice(0);
  /** The start is done and the worker serves. */
  const serving = async () => { await storage.startupGate(); storage.wired = true; storage.admit(); taken(); };
  return Object.assign(f, { storage, taken, serving });
}

test('a start waits at the gate while storage is held, served with its diagnosis, and goes on with the owner’s retry', async t => {
  const f = await fixture(t), { storage } = f;
  storage.fail({ code: 'fixture-fault', reason: 'fixture' });
  let passed = false;
  const gate = storage.startupGate().then(() => { passed = true; });
  await until(() => f.calls.includes('serve'));
  assert.equal(passed, false);
  assert.deepEqual([storage.status.state, storage.status.code, storage.status.healthStatus], ['unavailable', 'fixture-fault', 503]);
  assert.deepEqual(f.taken(), ['hold storage', 'hold storage', 'serve']);
  const status = await storage.retry();
  assert.equal(status.state, 'ready');
  await gate;
  assert.deepEqual(f.taken(), ['hold storage', 'bind', 'release storage']);
  assert.equal(storage.status.admissionOpen, false, 'admission opens at the end of the start');
});

test('a run whose receipt is unresolved parks the start until its outcome is known, whatever the owner retries', async t => {
  const f = await fixture(t), { storage } = f;
  f.admission = { commandId: 'fixture-command' };
  let passed = false;
  const gate = storage.startupGate().then(() => { passed = true; });
  await until(() => f.calls.includes('serve'));
  assert.match(storage.status.reason, /Run admission receipt fixture-command remains unresolved/);
  f.taken();
  await storage.retry();
  await until(() => f.calls.includes('serve'));
  assert.equal(passed, false);
  assert.equal(storage.status.code, 'storage-gate-held');
  await storage.recover('runs-receipt', { commandId: 'fixture-command' });
  await storage.retry();
  await gate;
});

test('a serving worker opens again with the owner’s retry only: services last, after what the hold was ending', async t => {
  const f = await fixture(t), { storage } = f;
  await f.serving();
  assert.equal(storage.status.admissionOpen, true);
  f.admission = { commandId: 'fixture-command' };
  storage.fail();
  await assert.rejects(storage.requireEffects(), { disposition: 'not-admitted' });
  assert.equal(storage.status.admissionOpen, false);
  let ended!: () => void;
  f.ending = new Promise<void>(resolve => { ended = resolve; });
  f.taken();
  const retry = storage.retry();
  assert.equal(storage.retry(), retry, 'one retry at a time');
  await settled();
  assert.deepEqual(f.taken(), ['hold storage'], 'nothing is opened while a service still ends its work');
  ended();
  assert.equal((await retry).admissionOpen, true);
  assert.deepEqual(f.taken(), ['resolve fixture-command', 'bind', 'release storage']);
  await storage.requireEffects();
});

test('storage that fails during the last steps of a start keeps admission closed at its end; the retry opens it', async t => {
  const f = await fixture(t), { storage } = f;
  await storage.startupGate();
  storage.wired = true;
  storage.fail();
  storage.admit();
  assert.equal(storage.status.admissionOpen, false);
  assert.equal((await storage.retry()).admissionOpen, true);
});

const LOSSES: Record<string, (storage: WorkerStorage) => Promise<void>> = {
  'the storage fails': async storage => { storage.fail({ code: 'thread-exited' }); throw new Error('The write did not go through.'); },
  'the storage refuses a command': async storage => { await storage.database!.close(); await storage.database!.write('runs', 'apply', {}, 'fixture-write'); },
  'effects are refused': async storage => { await storage.database!.close(); await storage.requireEffects(); },
};
for (const [how, lose] of Object.entries(LOSSES)) test(`a step of the start in which ${how} is done again with the owner’s retry, and the start goes on from it`, async t => {
  const f = await fixture(t), { storage } = f;
  await storage.startupGate();
  storage.wired = true;
  f.taken();
  const steps: string[] = [];
  const start = (async () => {
    await storage.step(async () => { steps.push('first'); });
    await storage.step(async () => {
      steps.push('second');
      if (steps.length === 2) await lose(storage);
      await storage.requireEffects();
      steps.push('second done');
    });
    storage.admit();
  })();
  await until(() => f.calls.includes('serve'));
  assert.equal(storage.status.state, 'unavailable');
  assert.notEqual(storage.status.reason, 'Storage is ready.');
  assert.deepEqual(steps, ['first', 'second']);
  f.taken();
  const status = await storage.retry();
  assert.equal(status.state, 'ready');
  assert.deepEqual(steps, ['first', 'second', 'second', 'second done'], 'the retry answers once the step is done');
  assert.deepEqual(f.taken(), ['hold storage', 'bind', 'release storage']);
  await start;
  assert.equal(storage.status.admissionOpen, true);
});

test('a step the storage still refuses is the retry’s answer; one that fails for another reason ends the start', async t => {
  const f = await fixture(t), { storage } = f;
  let journal = 'broken';
  const start = storage.step(async () => { if (journal !== 'sound') throw new Error(`journal ${journal}`); return journal; }, error => ({ code: 'cold-journal-unavailable', reason: String(error) }));
  await until(() => f.calls.includes('serve'));
  assert.equal(storage.status.code, 'cold-journal-unavailable');
  journal = 'still broken';
  const held = await storage.retry();
  assert.deepEqual([held.state, held.code, held.reason, held.admissionOpen], ['unavailable', 'cold-journal-unavailable', 'Error: journal still broken', false]);
  journal = 'sound';
  assert.equal((await storage.retry()).state, 'ready');
  assert.equal(await start, 'sound');
  await assert.rejects(storage.step(async () => { throw new Error('another account'); }), /another account/);
  assert.equal(storage.status.state, 'ready', 'it says nothing about the storage');
});

test('a retry never overlaps the start: it opens nothing while the start is on its way, and the start waits for all of it', async t => {
  const f = await fixture(t), { storage } = f;
  await storage.startupGate();
  storage.wired = true;
  storage.fail();
  f.taken();
  let read!: () => void;
  const permissionsRead = new Promise<void>(resolve => { read = resolve; });
  storage.bindPermissions = async () => { f.calls.push('bind'); await permissionsRead; f.calls.push('bound'); };
  const early = storage.retry();
  await Promise.race([early, until(() => f.calls.includes('bind'))]);
  const gate = storage.startupGate();
  await Promise.race([gate, until(() => f.calls.includes('serve'))]);
  const retry = storage.retry();
  await until(() => f.calls.includes('bind'));
  read();
  await Promise.all([early, retry, gate]);
  assert.deepEqual(f.taken().filter(call => ['bind', 'bound', 'release storage'].includes(call)), ['bind', 'bound', 'release storage']);
  assert.equal(storage.status.admissionOpen, false, 'admission opens at the end of the start');
});

test('a retry does nothing while a start is not waiting for one, or has failed for good; a recovery command refuses it', async t => {
  const f = await fixture(t), { storage } = f;
  storage.fail();
  f.taken();
  assert.equal((await storage.retry()).state, 'unavailable');
  assert.deepEqual(f.taken(), []);
  let resolved!: () => void;
  const waits = new Promise<void>(resolve => { resolved = resolve; });
  (storage as unknown as { options: { runs: { resolveAdmission: unknown } } }).options.runs.resolveAdmission = () => waits;
  storage.wired = true;
  const recovery = storage.recover('runs-receipt', { commandId: 'fixture-command' });
  assert.equal(storage.busy(), true, 'the worker does not leave halfway through it');
  await assert.rejects(storage.retry(), { kind: 'conflict' });
  resolved(); await recovery;
  assert.equal(storage.busy(), false);
});
