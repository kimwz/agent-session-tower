import assert from 'node:assert/strict';
import { latestNativeUserMessage } from '../../../server/runs/native-user-message.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { type RunAdmission } from '../../../server/runs/manager.js';
import { RunManager, fixtureDocuments, fixtureReplaceRuns } from './sql-fixture.js';
import { savedRun } from '../../../server/runs/run-history.js';
import { parseRunDocuments } from '../../../server/runs/storage-codec.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import { SteeringError, type SteeringInput } from '../../../server/runs/steering.js';
import type { CodexStdioResult } from '../../../server/runs/codex-stdio.js';
import type { PermissionRequest } from '../../../shared/permissions.js';
import { randomUUID } from 'node:crypto';
import type { Run, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';
import { SECRET_CONNECTION_INSTRUCTIONS, SECRET_USE_INSTRUCTIONS } from '../../../server/secrets/notices.js';
import { parseMessages, towerInstructionsBlock } from '../../../server/sessions/parser.js';

const ID = '10000000-0000-4000-8000-000000000001';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t: TestContext, options: { external?: boolean; onSteer?: (input: SteeringInput) => Promise<void>; resolveRunTools?: ConstructorParameters<typeof RunManager>[0]['resolveRunTools']; latestUserMessage?: ConstructorParameters<typeof RunManager>[0]['latestUserMessage']; onOpen?: (count: number) => Promise<void>; nativeHistory?: Map<string, { text: string; timestamp: string }>; historyReads?: string[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-runner-steering-'));
  const stateDir = join(directory, 'state');
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Steering fixture', cwd: directory,
    project: 'fixture', status: options.external ? 'working' : 'completed', statusReason: 'Fixture', createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, model: 'model-a' };
  const inputs: SteeringInput[] = [];
  let nativeStarts = 0;
  const controls: { finish(result?: CodexStdioResult): void }[] = [];
  const manager: RunManager = new RunManager({ stateDir, getSession: id => id === session.id ? session : undefined,
    refreshSessions: async () => {}, latestUserMessage: options.nativeHistory ? id => latestNativeUserMessage(manager, id, async nativeId => {
      options.historyReads?.push(nativeId); const message = options.nativeHistory!.get(nativeId);
      return { messages: message ? [{ id: 'native-user', role: 'user', ...message }] : [] };
    }) : options.latestUserMessage, pollMs: 10000, findExecutable: async () => '/fixture/codex', resolveRunTools: options.resolveRunTools,
    spawnProcess: () => { throw new Error('Native providers must never launch in steering fixtures'); },
    openCodexStdio: async config => {
      let active = false; let ended = false; let inserting = false;
      const done = deferred();
      const finish = (result: CodexStdioResult = { status: 'completed' }) => {
        if (ended) return; ended = true; active = false; config.onFinished(result); done.resolve();
      };
      controls.push({ finish });
      await options.onOpen?.(controls.length);
      return { start: async () => { nativeStarts++; await config.onSession(ID); active = true; config.onStarted?.('fixture-turn'); },
        done: done.promise, close: () => finish({ status: 'cancelled' }), cancel: async () => finish({ status: 'cancelled' }),
        respondToApproval: async () => {}, canSteer: () => active && !inserting,
        // Like the Codex adapters, one insert at a time.
        steer: async input => { assert.equal(active, true); inserting = true; try { inputs.push(input); await options.onSteer?.(input); } finally { inserting = false; } } };
    },
  });
  // What the page last received: the run list as it was when the worker published a change.
  const published = new Map<string, Run>();
  manager.on('change', () => { for (const run of manager.list()) published.set(run.id, run); });
  await manager.start();
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const read = (id: string) => manager.list().find(run => run.id === id)!;
  const pair = async () => {
    const first = await manager.enqueue(session.id, 'Original instruction');
    await until(() => controls.length === 1 && read(first.id).status === 'running');
    const second = await manager.enqueue(session.id, 'Inserted instruction');
    await until(() => Boolean(read(second.id).canSteer));
    return { first, second };
  };
  const running = async (origin?: RunAdmission['origin']) => {
    const first = await manager.enqueue(session.id, 'Original instruction', {}, { origin });
    // A run counts as running before its provider turn starts; one that ends in between has no start time.
    await until(() => controls.length === 1 && Boolean(read(first.id).startedAt));
    return first;
  };
  return { manager, session, controls, inputs, read, pair, running, stateDir, published, nativeStarts: () => nativeStarts };
}

const secretTools = () => ({ required: true, towerTools: 'attached' as const, instructions: SECRET_USE_INSTRUCTIONS,
  servers: { tower_secrets: { command: '/fixture/secret-tool', args: [] } } });

test('an instruction from another turn’s calling credential is never inserted into a turn it did not start', async t => {
  const f = await fixture(t, { resolveRunTools: secretTools });
  const caller = { parentRunId: randomUUID(), rootRunId: randomUUID() };
  const owner = await f.running({ kind: 'owner' });
  // Admitted as the owner's, but its secret use is reviewed: it must not ride the owner turn's credential.
  const delegated = await f.manager.enqueue(f.session.id, 'Delegated instruction', {}, { origin: { kind: 'owner' }, delegation: caller });
  await delay(5);
  assert.equal(f.read(delegated.id).canSteer, false);
  assert.equal(f.read(delegated.id).steerBlocked, 'delegation');
  await assert.rejects(f.manager.steer(delegated.id, { targetRunId: owner.id }));
  assert.equal(f.inputs.length, 0);
  const typed = await f.manager.enqueue(f.session.id, 'Owner instruction', {}, { origin: { kind: 'owner' } });
  await until(() => Boolean(f.read(typed.id).canSteer));
  await f.manager.steer(typed.id, { targetRunId: owner.id });
  assert.deepEqual(f.inputs.map(input => input.prompt), ['Owner instruction'], 'the owner’s own message still joins the owner’s turn');
  f.controls[0].finish(); await until(() => f.read(owner.id).status === 'completed');
  await until(() => f.controls.length === 2 && f.read(delegated.id).status === 'running');
  assert.deepEqual(f.read(delegated.id).delegation, caller, 'it runs as its own turn');
});

test('an instruction from the same calling turn joins the delegated turn it started', async t => {
  const f = await fixture(t, { resolveRunTools: secretTools });
  const caller = { parentRunId: randomUUID(), rootRunId: randomUUID() };
  const first = await f.manager.enqueue(f.session.id, 'Delegated work', {}, { origin: { kind: 'owner' }, delegation: caller });
  await until(() => f.controls.length === 1 && f.read(first.id).status === 'running');
  const other = await f.manager.enqueue(f.session.id, 'Another caller', {}, { origin: { kind: 'owner' }, delegation: { ...caller, parentRunId: randomUUID() } });
  const same = await f.manager.enqueue(f.session.id, 'Same caller follow-up', {}, { origin: { kind: 'owner' }, delegation: { ...caller } });
  await until(() => Boolean(f.read(same.id).canSteer));
  assert.equal(f.read(other.id).steerBlocked, 'delegation', 'another calling turn, even under the same root');
  await f.manager.steer(same.id, { targetRunId: first.id });
  assert.deepEqual(f.inputs.map(input => input.prompt), ['Same caller follow-up']);
  const typed = await f.manager.enqueue(f.session.id, 'Owner instruction', {}, { origin: { kind: 'owner' } });
  await delay(5);
  assert.equal(f.read(typed.id).steerBlocked, 'delegation', 'the owner’s own message does not join delegated work either');
});

test('work for a controlling Tower’s todo joins only a turn for that todo; that Tower’s other messages join as before', async t => {
  const f = await fixture(t, { resolveRunTools: () => ({ required: true }) });
  const origin = { kind: 'owner' as const, controllerId: 'c'.repeat(32) };
  const work = (todo?: string) => f.manager.enqueue(f.session.id, `For ${todo}`, {}, { origin, ...(todo ? { hostTodo: { assignment: randomUUID(), todo } } : {}) });
  const first = await work('issue');
  await until(() => f.controls.length === 1 && Boolean(f.read(first.id).startedAt));
  const other = await work('other'), same = await work('issue'), typed = await work();
  await until(() => Boolean(f.read(same.id).canSteer));
  assert.deepEqual([f.read(other.id).canSteer, f.read(other.id).steerBlocked], [false, 'delegation'], 'its comments would go to the running turn’s todo');
  assert.equal(f.read(typed.id).canSteer, true);
  for (const run of [other, same, typed]) await f.manager.cancel(run.id);
  f.controls[0].finish(); await until(() => f.read(first.id).status === 'completed');
  const plain = await work();
  await until(() => f.controls.length === 2 && Boolean(f.read(plain.id).startedAt));
  const later = await work('issue');
  assert.equal(await until(() => f.read(later.id).steerBlocked), 'delegation', 'a turn without a todo has no tools for one');
});

test('private tool changes reach only the active owner turn, with no new run or visible history', async t => {
  const f = await fixture(t, { resolveRunTools: secretTools });
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await delay(5); assert.equal(f.controls.length, 0, 'idle notices do not start providers');
  const first = await f.running({ kind: 'owner' });
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, 'another-session');
  await delay(5); assert.equal(f.inputs.length, 0);
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await until(() => f.inputs.length === 1);
  assert.equal(f.inputs[0].prompt, towerInstructionsBlock(SECRET_CONNECTION_INSTRUCTIONS));
  assert.deepEqual(parseMessages('codex', { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: f.inputs[0].prompt }] } }), []);
  assert.deepEqual(parseMessages('claude', { type: 'attachment', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: f.inputs[0].prompt }] } }), []);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.read(first.id).prompt, 'Original instruction');
  await f.manager.flushState();
  assert.doesNotMatch(JSON.stringify((await fixtureDocuments(f.manager)).runs), /explicitly connected a secret/);
  assert.doesNotMatch(JSON.stringify([...f.published.values()]), /explicitly connected a secret/);
});

test('unscoped notices cannot broadcast to unrelated owner turns', async t => {
  const f = await fixture(t, { resolveRunTools: secretTools });
  await f.running({ kind: 'owner' });
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, undefined as unknown as string);
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, '');
  await delay(5);
  assert.equal(f.inputs.length, 0);
});

test('private changes wait during approvals, coalesce and disappear when their original turn ends', async t => {
  const f = await fixture(t, { resolveRunTools: secretTools });
  const first = await f.running({ kind: 'owner' });
  const internal = f.manager as unknown as { runs: Map<string, Run>; flushToolNotices(): void };
  internal.runs.get(first.id)!.approvals = [{ id: 'approval', kind: 'command', title: 'Approve' } as never];
  f.manager.notifyToolChange('Older private hint', f.session.id);
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await delay(5); assert.equal(f.inputs.length, 0);
  delete internal.runs.get(first.id)!.approvals;
  internal.flushToolNotices(); await until(() => f.inputs.length === 1);
  assert.equal(f.inputs[0].prompt, towerInstructionsBlock(SECRET_CONNECTION_INSTRUCTIONS));
  internal.runs.get(first.id)!.approvals = [{ id: 'approval' } as never];
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await delay(5); f.controls[0].finish(); internal.flushToolNotices();
  assert.equal(f.inputs.length, 1);
  assert.equal(f.controls.length, 1, 'nothing resumes merely to deliver an expired notice');
});

test('unconfirmed hidden delivery is not resent and holds worker lifetime until it settles', async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const f = await fixture(t, { resolveRunTools: secretTools, onSteer: async () => { await gate.promise; throw new SteeringError('provider private canary', 'uncertain'); } });
  await f.running({ kind: 'owner' });
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await until(() => f.inputs.length === 1);
  f.controls[0].finish(); assert.equal(f.manager.busy(), true);
  gate.resolve(); await until(() => !f.manager.busy());
  (f.manager as unknown as { flushToolNotices(): void }).flushToolNotices();
  assert.equal(f.inputs.length, 1);
});

test('secret notices reach every turn with the secret broker, whoever started it, and no turn without it', async t => {
  for (const origin of [{ kind: 'agent' }, { kind: 'slack', workflowId: '11111111-1111-4111-8111-111111111111' }, { kind: 'trigger', triggerId: 'fixture' }] as const) {
    const f = await fixture(t, { resolveRunTools: secretTools });
    await f.running(origin);
    f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
    await until(() => f.inputs.length === 1);
    assert.equal(f.inputs[0].prompt, towerInstructionsBlock(SECRET_CONNECTION_INSTRUCTIONS), origin.kind);
  }
  const outsider = await fixture(t, { resolveRunTools: run => run.origin?.triggerId?.startsWith('public:') ? { required: false } : secretTools() });
  await outsider.running({ kind: 'trigger', triggerId: 'public:agent' });
  outsider.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, outsider.session.id); await delay(5); assert.equal(outsider.inputs.length, 0, 'a turn the broker was not given');
  const missing = await fixture(t, { resolveRunTools: () => ({ required: false, towerTools: 'attached', instructions: SECRET_USE_INSTRUCTIONS }) });
  await missing.running({ kind: 'owner' }); missing.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, missing.session.id);
  await delay(5); assert.equal(missing.inputs.length, 0);
});

test('a turn given the secret broker is told of a connection even once the resolver would no longer give it one', async t => {
  // A delegated turn's calling turn can leave the run history; asked again, the resolver refuses the unknown caller,
  // but the credential the running turn holds still works.
  const callers = new Set<string>();
  const f = await fixture(t, { resolveRunTools: run => !run.delegation || callers.has(run.delegation.parentRunId) ? secretTools() : { required: false } });
  const caller = { parentRunId: randomUUID(), rootRunId: randomUUID() }; callers.add(caller.parentRunId);
  const delegated = await f.manager.enqueue(f.session.id, 'Delegated work', {}, { origin: { kind: 'owner' }, delegation: caller });
  await until(() => f.controls.length === 1 && f.read(delegated.id).status === 'running');
  callers.delete(caller.parentRunId);
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id);
  await until(() => f.inputs.length === 1);
  assert.equal(f.inputs[0].prompt, towerInstructionsBlock(SECRET_CONNECTION_INSTRUCTIONS));
  f.controls[0].finish(); await until(() => f.read(delegated.id).status === 'completed');
  // A later turn composed without the broker is not told.
  const next = await f.manager.enqueue(f.session.id, 'Later delegated work', {}, { origin: { kind: 'owner' }, delegation: caller });
  await until(() => f.controls.length === 2 && f.read(next.id).status === 'running');
  f.manager.notifyToolChange(SECRET_CONNECTION_INSTRUCTIONS, f.session.id); await delay(5);
  assert.equal(f.inputs.length, 1);
});

test('queued same-session instruction is persisted before delivery and follows original completion', async t => {
  const gate = deferred();
  let f: Awaited<ReturnType<typeof fixture>>;
  f = await fixture(t, { onSteer: async input => {
    const saved: Run[] = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs));
    assert.equal(saved.find(run => run.id === input.id)?.steering?.state, 'sending');
    await gate.promise;
  } });
  const { first, second } = await f.pair();
  const sending = f.manager.steer(second.id);
  await until(() => f.inputs.length === 1);
  assert.equal(f.read(second.id).steering?.state, 'sending');
  const duplicate = f.manager.steer(second.id);
  assert.equal(duplicate, sending);
  let successes = 0;
  void duplicate.then(() => { successes++; });
  await delay(5); assert.equal(successes, 0);
  assert.equal(f.inputs.length, 1);
  gate.resolve();
  const delivered = await sending;
  assert.equal(await duplicate, delivered);
  assert.equal(delivered.steering?.state, 'delivered');
  assert.equal(delivered.steering?.targetRunId, first.id);
  assert.equal(delivered.status, 'running');
  assert.equal(f.inputs[0].id, second.id);
  assert.equal(f.inputs[0].prompt, 'Inserted instruction');
  await assert.rejects(f.manager.cancel(second.id), /Stop the active turn/);
  f.controls[0].finish();
  assert.equal(f.read(second.id).status, 'completed');
  assert.equal(f.read(first.id).status, 'completed');
  await f.manager.steer(second.id); // Idempotent after delivery, including completed runs.
  assert.equal(f.inputs.length, 1);
  assert.equal(f.controls.length, 1);
});

test('external activity and requested model changes cannot receive steering', async t => {
  const external = await fixture(t, { external: true });
  const queued = await external.manager.enqueue(external.session.id, 'Wait for external writer');
  assert.equal(external.read(queued.id).canSteer, false);
  await assert.rejects(external.manager.steer(queued.id), { kind: 'conflict' });
  assert.equal(external.controls.length, 0);
  const f = await fixture(t);
  await f.pair();
  const differentModel = await f.manager.enqueue(f.session.id, 'Different model', { model: 'model-b' });
  assert.equal(f.read(differentModel.id).canSteer, false);
  await assert.rejects(f.manager.steer(differentModel.id), { kind: 'conflict' });
  assert.equal(f.inputs.length, 0);
});

test('a queued instruction that cannot join the running turn says why, and says nothing without one', async t => {
  const external = await fixture(t, { external: true });
  const alone = await external.manager.enqueue(external.session.id, 'Wait for external writer');
  assert.equal(external.read(alone.id).steerBlocked, undefined);
  const f = await fixture(t);
  await f.running({ kind: 'owner' });
  const owner = { origin: { kind: 'owner' as const } };
  const cases = [
    [await f.manager.enqueue(f.session.id, 'Other model', { model: 'model-b' }, owner), 'model'],
    [await f.manager.enqueue(f.session.id, 'Other effort', { effort: 'high' }, owner), 'effort'],
    [await f.manager.enqueue(f.session.id, 'Needs receipts', {}, { ...owner, instructions: { text: 'Tower receipt', required: true } }), 'instructions'],
    [await f.manager.enqueue(f.session.id, 'From elsewhere', {}, { origin: { kind: 'unknown' } }), 'origin'],
    [await f.manager.enqueue(f.session.id, 'Same work', { model: 'model-a' }, owner), undefined],
  ] as const;
  for (const [run, reason] of cases) {
    assert.equal(f.read(run.id).steerBlocked, reason, run.prompt);
    assert.equal(f.read(run.id).canSteer, reason === undefined, run.prompt);
  }
  await f.manager.flushState();
  const saved: Run[] = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs));
  assert.ok(saved.every(run => run.steerBlocked === undefined && run.canSteer === undefined));
});

test('an owner message behind a trigger’s turn says the turn started elsewhere', async t => {
  const f = await fixture(t);
  await f.running({ kind: 'trigger', triggerId: 'trigger-1', eventId: 'event-1' });
  const queued = await f.manager.enqueue(f.session.id, 'check again', {}, { origin: { kind: 'owner' } });
  assert.equal(f.read(queued.id).canSteer, false);
  assert.equal(f.read(queued.id).steerBlocked, 'origin');
});

test('while one instruction goes into a Codex turn, the others are published as waiting for it', async t => {
  const gate = deferred();
  const f = await fixture(t, { onSteer: () => gate.promise });
  const { second } = await f.pair();
  const third = await f.manager.enqueue(f.session.id, 'And another');
  assert.equal(f.read(third.id).canSteer, true);
  const sending = f.manager.steer(second.id);
  await until(() => f.inputs.length === 1);
  assert.equal(f.published.get(third.id)?.steerBlocked, 'starting');
  assert.equal(f.published.get(third.id)?.canSteer, false);
  gate.resolve(); await sending;
  assert.equal(f.published.get(third.id)?.canSteer, true);
});

for (const disposition of ['rejected', 'uncertain'] as const) {
  test(`steering ${disposition} preserves the correct queue and retry behavior`, async t => {
    const f = await fixture(t, { onSteer: async () => { throw new SteeringError('Fixture delivery failure', disposition); } });
    const { second } = await f.pair();
    await assert.rejects(f.manager.steer(second.id), { disposition });
    const run = f.read(second.id);
    if (disposition === 'rejected') {
      assert.equal(run.status, 'queued'); assert.equal(run.steering, undefined); assert.equal(run.canSteer, true);
      assert.equal(run.startedAt, undefined);
      await f.manager.cancel(second.id);
    } else {
      assert.equal(run.status, 'error'); assert.equal(run.steering?.state, 'uncertain'); assert.equal(run.canSteer, false);
      await f.manager.steer(second.id);
      f.controls[0].finish();
      await delay(20);
      assert.equal(f.read(second.id).status, 'error');
    }
    assert.equal(f.inputs.length, 1); assert.equal(f.controls.length, 1);
  });
}

test('duplicate delivery and an active turn finishing during attachment preparation cannot inject twice', async t => {
  const f = await fixture(t);
  const { second } = await f.pair();
  const gate = deferred();
  const entered = deferred();
  const original = AttachmentStore.prototype.resolve;
  t.mock.method(AttachmentStore.prototype, 'resolve', async function(this: AttachmentStore, ...args: Parameters<typeof original>) {
    entered.resolve(); await gate.promise; return original.apply(this, args);
  });
  const sending = f.manager.steer(second.id);
  const rejected = assert.rejects(sending, { disposition: 'rejected' });
  await entered.promise;
  const duplicate = f.manager.steer(second.id);
  assert.equal(duplicate, sending);
  const duplicateRejected = assert.rejects(duplicate, { disposition: 'rejected' });
  let successes = 0;
  void duplicate.then(() => { successes++; }, () => {});
  await delay(5); assert.equal(successes, 0);
  f.controls[0].finish();
  // Keep the normal scheduler waiting on external activity after the original finishes.
  f.session.status = 'working';
  f.session.activeProcess = true;
  gate.resolve(); await Promise.all([rejected, duplicateRejected]);
  assert.equal(f.inputs.length, 0);
  assert.equal(successes, 0);
  assert.equal(f.read(second.id).status, 'queued');
  assert.equal(f.read(second.id).steering, undefined);
});

test('restart recovers an unacknowledged sending instruction as uncertain without resubmission', async t => {
  const f = await fixture(t);
  const { first, second } = await f.pair();
  const saved = f.manager.list().map(run => savedRun(run.id === second.id ? { ...run, status: 'running', steering: { targetRunId: first.id, state: 'sending', requestedAt: new Date().toISOString() } } : run,
    { required: false, carried: false, retained: false }));
  assert.ok(saved.every(run => ['instructions', 'approvals', 'canSteer', 'steerBlocked'].every(key => !(key in run))), 'only the persistable projection enters SQL');
  await f.manager.close();
  await f.manager.close();
  await fixtureReplaceRuns(f.manager, parseRunDocuments({
    runs: Buffer.from(JSON.stringify(saved)), created: Buffer.from('[]'), instructions: Buffer.from('{}'),
  }).runs);
  let providerEffects = 0;
  const restored = new RunManager({ stateDir: f.stateDir, getSession: () => f.session, refreshSessions: async () => {},
    spawnProcess: () => { providerEffects++; throw new Error('Recovery must not spawn providers'); },
    openCodexStdio: async () => { providerEffects++; throw new Error('Recovery must not open a provider adapter'); } });
  await restored.start();
  try {
    const recovered = restored.list().find(run => run.id === second.id)!;
    assert.equal(recovered.status, 'error'); assert.equal(recovered.steering?.state, 'uncertain');
    assert.equal(recovered.canSteer, false);
    await restored.steer(second.id);
    await restored.flushState();
    assert.equal(providerEffects, 0, 'the uncertain instruction is never resubmitted');
    assert.equal((await fixtureDocuments(restored)).runs.find(run => run.id === second.id)?.steering?.state, 'uncertain');
  } finally { await restored.close(); }
});

test('an owner message is inserted into the owner’s active turn', async t => {
  const f = await fixture(t);
  const first = await f.running({ kind: 'owner' });
  const second = await f.manager.enqueue(f.session.id, 'Also check the tests', {}, { origin: { kind: 'owner' } });
  await until(() => Boolean(f.read(second.id).canSteer));
  const delivered = await f.manager.steer(second.id);
  assert.equal(delivered.steering?.targetRunId, first.id);
  assert.deepEqual(delivered.origin, { kind: 'owner' });
});

test('work from another origin is never inserted into an active turn and keeps waiting', async t => {
  const f = await fixture(t);
  const first = await f.running({ kind: 'owner' });
  const agent = await f.manager.enqueue(f.session.id, 'Agent follow-up', {}, { origin: { kind: 'agent', runId: first.id } });
  const scheduled = await f.manager.enqueue(f.session.id, 'Scheduled check', {}, { origin: { kind: 'trigger', triggerId: 'daily', eventId: 'slot-1' } });
  for (const run of [agent, scheduled]) {
    assert.equal(f.read(run.id).canSteer, false);
    await assert.rejects(f.manager.steer(run.id), /cannot be inserted/);
    assert.equal(f.read(run.id).status, 'queued');
    assert.equal(f.read(run.id).origin?.kind, run.origin?.kind, 'the insert attempt does not relabel the run');
  }
  assert.equal(f.inputs.length, 0);
});


test('listing runs never re-enters tool resolution, even when the resolver reads the run list itself', async t => {
  let manager: RunManager | undefined;
  let resolutions = 0;
  // Slack's resolver reads the run list to find its conversation, as the real SlackService does.
  const f = await fixture(t, { resolveRunTools: () => { resolutions++; manager?.list(); return { required: false }; } });
  manager = f.manager;
  await f.running({ kind: 'owner' });
  const second = await f.manager.enqueue(f.session.id, 'Queued follow-up', {}, { origin: { kind: 'owner' } });
  await until(() => Boolean(f.read(second.id).canSteer));
  const before = resolutions;
  for (let index = 0; index < 5; index++) assert.equal(f.manager.list().find(run => run.id === second.id)?.canSteer, true);
  assert.equal(resolutions, before, 'computing steering does not resolve tools');
});

test('an insert meant for one turn is refused once another turn runs, and the message keeps waiting', async t => {
  const f = await fixture(t);
  const { first, second } = await f.pair();
  await assert.rejects(f.manager.steer(second.id, { targetRunId: 'some-other-turn' }), (error: unknown) => error instanceof SteeringError && error.disposition === 'rejected');
  assert.equal(f.read(second.id).status, 'queued');
  assert.deepEqual(f.inputs, []);
  const delivered = await f.manager.steer(second.id, { targetRunId: first.id });
  assert.equal(delivered.steering?.state, 'delivered');
  assert.equal(delivered.steering?.targetRunId, first.id);
});

function permissionRequest(f: Awaited<ReturnType<typeof fixture>>, runId: string, status: PermissionRequest['status'] = 'approved'): PermissionRequest {
  return { id: randomUUID(), sessionId: f.session.id, runId, status, rule: { kind: 'command', value: 'gh pr merge', providers: ['codex'], scope: 'project', cwd: f.session.cwd }, reason: 'Fixture', cwd: f.session.cwd, createdAt: new Date().toISOString() };
}

test('permission approval persists one protected next turn and a turn-only notice, preserving authority', async t => {
  const f = await fixture(t); const parent = await f.running({ kind: 'owner' });
  const request = permissionRequest(f, parent.id);
  const resume = await f.manager.permissionDecision(request, 'Approved for the next provider turn.');
  assert.equal(resume.scheduled?.resume, 'permission'); assert.equal(resume.status, 'queued');
  assert.equal(f.controls.length, 1); assert.equal(f.inputs.length, 1);
  assert.match(f.inputs[0].prompt, /next provider turn/);
  const notice = f.manager.list().find(run => run.permissionNotice)!;
  assert.equal(notice.steering?.targetRunId, parent.id);
  assert.equal((await f.manager.permissionDecision(request, 'Repeated')).id, resume.id);
  assert.equal(f.inputs.length, 1);
  await assert.rejects(f.manager.steer(resume.id), /cannot be inserted/);
  f.controls[0].finish();
  await until(() => f.controls.length === 2 && f.read(resume.id).status === 'running');
  assert.deepEqual(f.read(resume.id).origin, parent.origin);
  f.controls[1].finish(); await until(() => f.read(resume.id).status === 'completed');
  assert.equal((await f.manager.permissionDecision(request, 'Late retry')).id, resume.id);
  assert.equal(f.controls.length, 2);
});

test('Tower’s own notices reach a delegated turn: a permission decision and an update’s wrap-up request carry its delegation', async t => {
  const f = await fixture(t);
  const caller = { parentRunId: randomUUID(), rootRunId: randomUUID() };
  const parent = await f.manager.enqueue(f.session.id, 'Delegated work', {}, { origin: { kind: 'owner' }, delegation: caller });
  await until(() => f.controls.length === 1 && f.read(parent.id).status === 'running');
  const resume = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved for the next provider turn.');
  assert.equal(f.inputs.length, 1); assert.match(f.inputs[0].prompt, /next provider turn/);
  assert.deepEqual(f.manager.list().find(run => run.permissionNotice)?.delegation, caller);
  assert.deepEqual(f.read(resume.id).delegation, caller);
  f.manager.beginUpdateDrain(Date.now() + 60000, () => false); f.manager.driveUpdateDrain();
  await until(() => f.inputs.length === 2);
  assert.match(f.inputs[1].prompt, /about to restart to apply an update/);
  f.manager.endUpdateDrain(); f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
});

test('approvals of steering aliases merge into one next turn with separate durable receipts', async t => {
  const f = await fixture(t); const { first, second } = await f.pair(); await f.manager.steer(second.id);
  const one = permissionRequest(f, second.id); const two = permissionRequest(f, first.id);
  const [a, b] = await Promise.all([f.manager.permissionDecision(one, 'One'), f.manager.permissionDecision(two, 'Two')]);
  assert.equal(a.id, b.id); assert.equal(f.read(a.id).scheduled?.afterRunId, first.id);
  assert.deepEqual(new Set(f.read(a.id).permissionRequestIds), new Set([one.id, two.id]));
  f.controls[0].finish(); await until(() => f.controls.length === 2); f.controls[1].finish();
});

test('permission denial and explicit parent cancellation never launch a continuation', async t => {
  const f = await fixture(t); const parent = await f.running();
  const denied = await f.manager.permissionDecision(permissionRequest(f, parent.id, 'denied'), 'Refused.');
  assert.equal(denied.status, 'cancelled'); assert.equal(denied.scheduled, undefined);
  const request = permissionRequest(f, parent.id); const resume = await f.manager.permissionDecision(request, 'Allowed.');
  await f.manager.cancel(parent.id); await until(() => f.read(resume.id).status === 'cancelled');
  assert.equal((await f.manager.permissionDecision(request, 'Retry')).status, 'cancelled');
  assert.equal(f.controls.length, 1);
});

test('failed permission notice is never launched as standalone work and a newer owner instruction supersedes resume', async t => {
  const f = await fixture(t, { onSteer: async () => { throw new SteeringError('Not delivered', 'rejected'); } });
  const parent = await f.running(); const request = permissionRequest(f, parent.id);
  const resume = await f.manager.permissionDecision(request, 'Allowed.');
  const notice = f.manager.list().find(run => run.permissionNotice)!;
  assert.equal(notice.status, 'cancelled'); assert.equal(notice.steering, undefined);
  await f.manager.enqueue(f.session.id, 'New owner instruction');
  assert.equal(f.read(resume.id).status, 'cancelled');
  f.controls[0].finish(); await until(() => f.controls.length === 2);
  assert.equal((await f.manager.permissionDecision(request, 'Retry')).status, 'cancelled');
  f.controls[1].finish(); assert.equal(f.controls.length, 2);
});

test('permission continuation survives queued restore but never restarts an uncertain parent', async t => {
  const f = await fixture(t); const parent = await f.running(); const request = permissionRequest(f, parent.id);
  const resume = await f.manager.permissionDecision(request, 'Allowed.'); await f.manager.flushState();
  // Restore the committed SQL projection in an isolated owner; the live predecessor keeps its lifetime.
  const restored = new RunManager({ stateDir: join(f.stateDir, 'restored-permission'), fixtureInitial: await fixtureDocuments(f.manager), getSession: () => f.session, refreshSessions: async () => {}, pollMs: 10000,
    spawnProcess: () => { throw new Error('Native provider forbidden'); }, findExecutable: async () => { throw new Error('Launch forbidden'); } });
  await restored.start(); t.after(() => restored.close());
  assert.equal(restored.list().find(run => run.id === parent.id)?.status, 'error');
  assert.equal((await restored.permissionDecision(request, 'Retry')).id, resume.id);
  await until(() => restored.list().find(run => run.id === resume.id)?.status === 'cancelled');
});


test('forced update merges permission receipts into one continuation rather than starting both', async t => {
  const f = await fixture(t); const parent = await f.running(); const request = permissionRequest(f, parent.id);
  const resume = await f.manager.permissionDecision(request, 'Approved.');
  f.manager.beginUpdateDrain(Date.now() + 60000, () => false); f.manager.driveUpdateDrain();
  await until(() => f.inputs.length === 2);
  f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
  assert.equal(f.read(resume.id).scheduled?.resume, 'update');
  assert.deepEqual(f.read(resume.id).permissionRequestIds, [request.id]);
  assert.equal(f.manager.list().filter(run => run.status === 'queued' && run.scheduled?.afterRunId === parent.id).length, 1);
  f.manager.endUpdateDrain(); await until(() => f.controls.length === 2); f.controls[1].finish();
  assert.equal((await f.manager.permissionDecision(request, 'Retry')).id, resume.id);
});

test('a parent completed while waiting for permission resumes, but a closed conversation does not', async t => {
  const f = await fixture(t); const parent = await f.running(); f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
  const denied = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved.', { closed: true });
  assert.equal(denied.status, 'cancelled'); assert.equal(f.inputs.length, 0);
  const request = permissionRequest(f, parent.id); const resume = await f.manager.permissionDecision(request, 'Approved.');
  await until(() => f.controls.length === 2); assert.equal(f.inputs.length, 0); f.controls[1].finish();
  assert.match(resume.prompt, /Continue only unfinished work/);
});


test('an exact completed task outcome and missing requesting run cannot restart work', async t => {
  const f = await fixture(t); const parent = await f.running(); f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
  const ended = f.read(parent.id);
  f.session.outcome = 'done'; f.session.lastRequestAt = ended.startedAt; f.session.updatedAt = ended.finishedAt!;
  const receipt = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved.');
  assert.equal(receipt.status, 'cancelled'); assert.equal(f.controls.length, 1);
  await assert.rejects(f.manager.permissionDecision(permissionRequest(f, randomUUID()), 'Approved.'), /can no longer be reached/);
});

test('a saved queued turn-only notice is cancelled on restore and owner stop evidence survives', async t => {
  const f = await fixture(t); const parent = await f.running(); await f.manager.cancel(parent.id); await f.manager.flushState();
  const saved = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs)) as Run[];
  saved.push({ id: randomUUID(), sessionId: f.session.id, prompt: 'Turn only', createdAt: new Date().toISOString(), output: '', status: 'queued', permissionNotice: { targetRunId: parent.id } });
  await f.manager.close();
  await fixtureReplaceRuns(f.manager, saved as Run[]);
  const restored = new RunManager({ stateDir: f.stateDir, getSession: () => f.session, refreshSessions: async () => {}, pollMs: 10000,
    spawnProcess: () => { throw new Error('Native provider forbidden'); } });
  await restored.start(); t.after(() => restored.close());
  assert.equal(restored.list().find(run => run.id === parent.id)?.ownerStopped, true);
  assert.equal(restored.list().find(run => run.permissionNotice)?.status, 'cancelled');
});


test('permission continuation allows its exact delivered native notice but a new native instruction cancels it', async t => {
  let latest: { text: string; timestamp: string } | undefined;
  const f = await fixture(t, { latestUserMessage: async () => latest }); const parent = await f.running();
  const resume = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved.');
  const notice = f.manager.list().find(run => run.permissionNotice)!;
  latest = { text: notice.prompt, timestamp: new Date(Date.parse(notice.steering!.deliveredAt!) + 100).toISOString() }; f.session.lastRequestAt = latest.timestamp;
  f.controls[0].finish(); await until(() => f.controls.length === 2); f.controls[1].finish();
  assert.notEqual(f.read(resume.id).status, 'cancelled');
  const other = await fixture(t, { latestUserMessage: async () => latest }); const next = await other.running();
  const receipt = await other.manager.permissionDecision(permissionRequest(other, next.id), 'Approved.');
  latest = { text: 'Stop this task and do another one', timestamp: new Date(Date.now() + 10).toISOString() }; other.session.lastRequestAt = latest.timestamp;
  other.controls[0].finish(); await until(() => other.read(receipt.id).status === 'cancelled');
  assert.equal(other.controls.length, 1);
});

test('permission continuation checks native replacement again after asynchronous adapter preparation', async t => {
  let latest: { text: string; timestamp: string } | undefined;
  const f = await fixture(t, { latestUserMessage: async () => latest, onOpen: async count => {
    if (count === 2) latest = { text: 'A new owner request arrived during preparation', timestamp: new Date(Date.now() + 10).toISOString() };
  } });
  const parent = await f.running(); const resume = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved.');
  f.controls[0].finish(); await until(() => f.read(resume.id).status === 'cancelled');
  assert.equal(f.read(resume.id).startedAt, undefined);
});

test('rejected and unavailable refusal notices remain failed durable receipts and retries never send again', async t => {
  const f = await fixture(t, { onSteer: async () => { throw new SteeringError('Refused insert', 'rejected'); } });
  const parent = await f.running(); const request = permissionRequest(f, parent.id, 'withdrawn');
  await assert.rejects(f.manager.permissionDecision(request, 'Ask for narrower permission'), /could not be delivered/);
  await assert.rejects(f.manager.permissionDecision(request, 'Retry'), /could not be delivered/);
  assert.equal(f.inputs.length, 1); assert.equal(f.read(request.id).scheduled, undefined);
  f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
  await assert.rejects(f.manager.permissionDecision(permissionRequest(f, parent.id, 'denied'), 'Refused'), /could not be delivered/);
  assert.equal(f.controls.length, 1);
});


test('a reopened withdrawn request can receive a new owner approval without retrying its failed notice', async t => {
  let rejectNotice = true;
  const f = await fixture(t, { onSteer: async () => { if (rejectNotice) throw new SteeringError('Refused insert', 'rejected'); } });
  const parent = await f.running(); const request = permissionRequest(f, parent.id, 'withdrawn'); request.decidedAt = new Date().toISOString();
  await assert.rejects(f.manager.permissionDecision(request, 'Ask narrower'), /could not be delivered/);
  rejectNotice = false;
  const approval = { ...request, status: 'approved' as const, decidedAt: new Date(Date.now() + 1).toISOString() };
  const resume = await f.manager.permissionDecision(approval, 'The owner approved the request.');
  assert.equal(resume.status, 'queued'); assert.equal(resume.error, undefined);
  assert.equal((await f.manager.permissionDecision(approval, 'Retry')).id, resume.id);
  assert.equal(f.inputs.length, 2);
  f.controls[0].finish(); await until(() => f.controls.length === 2); f.controls[1].finish();
});


test('manager-created synthetic sessions use the production native mapper for own notice and pre-approval replacement', async t => {
  const nativeHistory = new Map<string, { text: string; timestamp: string }>(); const historyReads: string[] = [];
  const f = await fixture(t, { nativeHistory, historyReads });
  const created = await f.manager.create({ provider: 'codex', cwd: f.session.cwd, prompt: 'Created permission fixture' });
  await until(() => f.read(created.run.id).status === 'running');
  assert.match(created.session.id, /codex:monitor-/);
  const nativeId = f.manager.nativeSessionId(created.session.id); assert.equal(nativeId, f.session.id); assert.notEqual(nativeId, created.session.id);
  const request = { ...permissionRequest(f, created.run.id), sessionId: created.session.id };
  const resume = await f.manager.permissionDecision(request, 'Approved.');
  const notice = f.manager.list().find(run => run.permissionNotice)!;
  nativeHistory.set(nativeId, { text: notice.prompt, timestamp: new Date(Date.parse(notice.steering!.deliveredAt!) + 1).toISOString() });
  f.controls[0].finish(); await until(() => f.read(resume.id).status === 'running');
  assert.ok(historyReads.length > 0 && historyReads.every(id => id === nativeId));
  // The native owner message came after the request but before Tower recorded its approval continuation.
  const awaiting = { ...permissionRequest(f, resume.id), sessionId: created.session.id, createdAt: new Date(Date.now() - 100).toISOString() };
  nativeHistory.set(nativeId, { text: 'New native owner instruction', timestamp: new Date(Date.now() - 50).toISOString() });
  const replacement = await f.manager.permissionDecision(awaiting, 'Approved later.');
  assert.ok(Date.parse(nativeHistory.get(nativeId)!.timestamp) < Date.parse(replacement.createdAt));
  assert.equal(replacement.permissionRequestedAt, awaiting.createdAt);
  // Restore the actual newer owner message after the injected Tower notice; native latest remains authoritative.
  f.controls[1].finish(); await until(() => f.read(replacement.id).status === 'cancelled');
  assert.equal(f.controls.length, 2);
});


test('native user history rejects unavailable or skipped records instead of treating them as no new instruction', async () => {
  const mapper = { nativeSessionId: () => `codex:${ID}` };
  await assert.rejects(latestNativeUserMessage(mapper, 'codex:monitor-fixture', async () => undefined), /could not be read completely/);
  await assert.rejects(latestNativeUserMessage(mapper, 'codex:monitor-fixture', async () => ({ messages: [], skipped: 1 })), /could not be read completely/);
});

test('a slash command Claude does not answer is no newer instruction for a waiting continuation', async () => {
  const mapper = { nativeSessionId: () => `claude:${ID}` };
  const at = (second: number) => new Date(Date.UTC(2026, 10, 12, 12, 0, second)).toISOString();
  const page = (messages: { role: 'user' | 'assistant'; text: string }[]) => async () => ({ messages: messages.map((message, index) => ({ id: String(index), timestamp: at(index), ...message })) });
  const request = { role: 'user' as const, text: 'Deploy it' };
  const model = await latestNativeUserMessage(mapper, 'claude:fixture', page([request, { role: 'assistant', text: 'Waiting for approval.' },
    { role: 'user', text: '<command-name>/model</command-name>' }, { role: 'user', text: '<local-command-stdout>Kept model as `Fable 5.2`</local-command-stdout>' }]));
  assert.equal(model?.text, 'Deploy it');
  const goal = await latestNativeUserMessage(mapper, 'claude:fixture', page([request, { role: 'assistant', text: 'Waiting for approval.' },
    { role: 'user', text: '<command-name>/goal</command-name><command-args>Do it differently</command-args>' }, { role: 'assistant', text: 'On it.' }]));
  assert.equal(goal?.text, '<command-name>/goal</command-name><command-args>Do it differently</command-args>');
  // Claude may answer with a tool call alone.
  const tool = await latestNativeUserMessage(mapper, 'claude:fixture', async () => ({ messages: [
    { id: '0', role: 'user' as const, text: 'Deploy it', timestamp: at(0) },
    { id: '1', role: 'user' as const, text: '<command-name>/goal</command-name><command-args>Do it differently</command-args>', timestamp: at(1) },
    { id: '2', role: 'tool' as const, toolName: 'Bash', text: '{}', timestamp: at(2) }] }));
  assert.equal(tool?.text, '<command-name>/goal</command-name><command-args>Do it differently</command-args>');
});

test('an approved continuation is consumed when its still-running parent finishes the goal', async t => {
  const f = await fixture(t); const parent = await f.running(); const request = permissionRequest(f, parent.id);
  const resume = await f.manager.permissionDecision(request, 'Approved.');
  assert.equal(resume.status, 'queued');
  f.session.outcome = 'done'; f.session.lastRequestAt = f.read(parent.id).startedAt;
  f.session.updatedAt = new Date(Date.now() + 1000).toISOString();
  f.controls[0].finish();
  await until(() => f.read(resume.id).status === 'cancelled');
  assert.equal(f.controls.length, 1, 'finishing the goal consumes the pending resume without another provider turn');
  assert.equal((await f.manager.permissionDecision(request, 'Retry')).id, resume.id);
});

test('two decisions for the same request return the same delivery', async t => {
  const f = await fixture(t); const parent = await f.running();
  const request = permissionRequest(f, parent.id);
  const first = f.manager.permissionDecision(request, 'Approved.');
  const second = f.manager.permissionDecision(request, 'Approved again.');
  assert.equal(first, second);
  assert.equal((await first).id, request.id);
  f.controls[0].finish(); await until(() => f.controls.length === 2); f.controls[1].finish();
});

test('a reopened decision after a withdrawn one records a new revision', async t => {
  let rejectNotice = true;
  const f = await fixture(t, { onSteer: async () => { if (rejectNotice) throw new SteeringError('Refused insert', 'rejected'); } });
  const parent = await f.running(); const request = permissionRequest(f, parent.id, 'withdrawn'); request.decidedAt = new Date().toISOString();
  await assert.rejects(f.manager.permissionDecision(request, 'Ask narrower'), /could not be delivered/);
  assert.equal(f.read(request.id).permissionDecisionRevisions?.[request.id], `withdrawn:${request.decidedAt}`);
  rejectNotice = false;
  const approval = { ...request, status: 'approved' as const, decidedAt: new Date(Date.now() + 1).toISOString() };
  const resume = await f.manager.permissionDecision(approval, 'Approved.');
  assert.equal(f.read(resume.id).permissionDecisionRevisions?.[request.id], `approved:${approval.decidedAt}`);
  f.controls[0].finish(); await until(() => f.controls.length === 2); f.controls[1].finish();
});

test('a permission continuation whose native history cannot be read completely is superseded with its reason', async t => {
  const f = await fixture(t, { latestUserMessage: async () => { throw new Error('The native user history could not be read completely.'); } });
  const parent = await f.running();
  const resume = await f.manager.permissionDecision(permissionRequest(f, parent.id), 'Approved.');
  await until(() => f.read(resume.id).status === 'cancelled');
  assert.equal(f.read(resume.id).output, 'Scheduled continuation not started: The latest native user instruction could not be verified.');
  f.controls[0].finish(); await until(() => f.read(parent.id).status === 'completed');
  assert.equal(f.controls.length, 1);
});
