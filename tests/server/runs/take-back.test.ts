import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import '../../helpers/skip-fsync.js';
import { statusOf } from '../../../shared/errors.js';
import type { Run, Session } from '../../../shared/types.js';
import type { RunAdmission } from '../../../server/runs/manager.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import { savedRows } from '../../helpers/row-writes.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.js';
import { fixtureDocuments, RunManager } from './sql-fixture.js';

const ID = '10000000-0000-4000-8000-000000000001', OWNER = { kind: 'owner' as const };
const conflict = (error: unknown) => statusOf(error) === 409 && (error as { disposition?: string }).disposition !== 'uncertain';
function gate() { let open!: () => void; const wait = new Promise<void>(resolve => { open = resolve; }); return { open, wait }; }

/** A manager over a real database whose Codex is a fake: `opening` holds a turn back while it is prepared, `inserting` an insert on its way. */
async function fixture(t: TestContext, { app = false, pollMs = 10 } = {}) {
  const directory = await temporaryFixture('tower-take-back-');
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'fixture', cwd: directory, project: 'fixture', status: 'completed', statusReason: '', createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const prompts: string[] = [], inserted: string[] = [], turns: { finish(status?: 'completed' | 'cancelled'): void }[] = [], stopped: string[] = [];
  const hold: { opening?: Promise<void>; inserting?: Promise<void>; opened?: number } = {};
  const manager = new RunManager({ stateDir: `${directory}/state`, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs, findExecutable: async () => '/fixture/codex',
    spawnProcess: () => { throw new Error('No process starts in this fixture.'); },
    // The Codex app takes the message and says nothing yet.
    ...(app ? { openCodexBridge: async options => ({ start: async () => { prompts.push(options.prompt); }, cancel: async () => { stopped.push(options.prompt); }, close: () => {}, canSteer: () => false }) as never } : {}),
    openCodexStdio: async options => {
      hold.opened = (hold.opened ?? 0) + 1;
      await hold.opening;
      let over = () => {}, active = false;
      const done = new Promise<void>(resolve => { over = resolve; });
      const finish = (status: 'completed' | 'cancelled' = 'completed') => { if (!active) return; active = false; options.onFinished({ status }); over(); };
      return { done, close: over, cancel: async () => { stopped.push(options.prompt); finish('cancelled'); }, respondToApproval: async () => {},
        start: async () => { active = true; await options.onSession?.(options.threadId ?? randomUUID()); prompts.push(options.prompt); turns.push({ finish }); options.onStarted?.('turn'); },
        canSteer: () => active, steer: async input => { inserted.push(input.prompt); await hold.inserting; } };
    } });
  await manager.start();
  t.after(async () => { await manager.close(); await removeTemporaryFixture(directory); });
  const read = (id: string) => manager.list().find(run => run.id === id)!;
  const send = (prompt: string, admission: RunAdmission = {}, attachments = {}) => manager.enqueue(session.id, prompt, attachments, { origin: OWNER, ...admission });
  /** A turn that has begun, so what is sent after it waits. */
  const busy = async () => { const run = await send('running'); await until(() => read(run.id).startedAt); return run; };
  return { manager, directory, session, prompts, inserted, turns, stopped, hold, read, send, busy };
}

test('a waiting message is taken back whole, and the turn before it goes on', async t => {
  const f = await fixture(t), running = await f.busy();
  const waiting = await f.send('wrong words', {}, { attachments: [{ name: 'note.txt', mimeType: 'text/plain', data: Buffer.from('note').toString('base64') }] });
  assert.equal(f.read(waiting.id).editable, true);
  assert.equal(f.read(running.id).editable, undefined, 'a turn that has begun is no waiting message');

  const taken = await f.manager.takeBack(waiting.id);
  assert.deepEqual([taken.id, taken.status, taken.startedAt, taken.prompt, taken.attachments?.map(file => file.name)], [waiting.id, 'cancelled', undefined, 'wrong words', ['note.txt']]);
  assert.equal((await fixtureDocuments(f.manager)).runs.find(run => run.id === waiting.id)?.status, 'cancelled', 'saved before it is answered');
  assert.deepEqual([f.read(running.id).status, f.stopped], ['running', []]);

  // Its files are still here for the corrected message, which is a request of its own.
  const corrected = await f.send('right words', {}, { attachmentIds: taken.attachments!.map(file => file.id) });
  assert.notEqual(corrected.id, waiting.id);
  f.turns[0].finish();
  await until(() => f.read(corrected.id).startedAt);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1], /^right words/);
});

test('an answer that was lost is given again, for as long as nothing else became of the message', async t => {
  const f = await fixture(t), running = await f.busy(), waiting = await f.send('words');
  await f.manager.takeBack(waiting.id);
  assert.equal((await f.manager.takeBack(waiting.id)).status, 'cancelled');
  await f.manager.cancel(running.id);
  await until(() => f.read(running.id).status === 'cancelled');
  await assert.rejects(f.manager.takeBack(running.id), conflict, 'one stopped after it began was never taken back');
  await f.busy();
  const dropped = await f.send('words');
  await f.manager.cancel(dropped.id);
  await assert.rejects(f.manager.takeBack(dropped.id), conflict, 'nor was one cancelled while it waited');
  await assert.rejects(f.manager.takeBack('unknown'), error => statusOf(error) === 404);
});

test('taken back while its start is prepared, it never reaches the provider', async t => {
  const f = await fixture(t), opening = gate();
  f.hold.opening = opening.wait;
  const run = await f.send('words');
  await until(() => f.hold.opened);
  await f.manager.takeBack(run.id);
  opening.open();
  const next = await f.send('next');
  await until(() => f.read(next.id).startedAt);
  assert.deepEqual([f.prompts, f.read(run.id).status, f.read(run.id).startedAt], [['next'], 'cancelled', undefined]);
});

test('asked in the very moment its turn begins, it is refused and the turn goes on', async t => {
  const f = await fixture(t);
  let asked: Promise<unknown> | undefined;
  // The first word of the start: the same step in which the manager registered the turn.
  const changed = () => { const run = f.manager.list().find(item => item.prompt === 'words'); if (run?.status === 'running') asked ??= f.manager.takeBack(run.id).then(() => 'taken', error => error); };
  const internals = f.manager as unknown as { changed(...runs: Run[]): void }, original = internals.changed.bind(f.manager);
  internals.changed = (...runs) => { original(...runs); changed(); };
  const run = await f.send('words');
  await until(() => asked);
  assert.equal(conflict(await asked), true);
  await until(() => f.read(run.id).startedAt);
  assert.deepEqual([f.read(run.id).status, f.prompts, f.stopped], ['running', ['words'], []]);
  f.turns[0].finish();
  await until(() => f.read(run.id).status === 'completed');
  await assert.rejects(f.manager.takeBack(run.id), conflict, 'nor once it has ended');
});

test('while it is inserted into the running turn it cannot be taken back, and taken back first it is not inserted', async t => {
  const f = await fixture(t), running = await f.busy(), reading = gate(), inserting = gate();
  const waiting = await f.send('insert me');
  await until(() => f.read(waiting.id).canSteer);
  const store = t.mock.method(AttachmentStore.prototype, 'resolve', async () => { await reading.wait; return []; });
  f.hold.inserting = inserting.wait;
  const steering = f.manager.steer(waiting.id);
  await until(() => store.mock.callCount() > 0);
  assert.equal(f.read(waiting.id).editable, undefined);
  await assert.rejects(f.manager.takeBack(waiting.id), conflict, 'reserved for the insert');
  reading.open();
  await until(() => f.inserted.length > 0);
  await assert.rejects(f.manager.takeBack(waiting.id), conflict, 'on its way into the turn');
  inserting.open();
  await steering;
  await assert.rejects(f.manager.takeBack(waiting.id), conflict, 'delivered');
  assert.equal(f.read(waiting.id).steering?.state, 'delivered');

  const other = await f.send('take me');
  await until(() => f.read(other.id).canSteer);
  const [insert, back] = await Promise.allSettled([f.manager.steer(other.id), f.manager.takeBack(other.id)]);
  assert.deepEqual([insert.status, back.status], ['rejected', 'fulfilled']);
  assert.deepEqual([f.inserted, f.read(running.id).status, f.stopped], [['insert me'], 'running', []]);
});

test('a message the Codex app already has is not taken back, though it still waits there', async t => {
  const f = await fixture(t, { app: true }), run = await f.send('words');
  await until(() => f.prompts.length > 0);
  assert.deepEqual([f.read(run.id).status, f.read(run.id).editable], ['queued', undefined]);
  await assert.rejects(f.manager.takeBack(run.id), conflict);
  assert.deepEqual([f.read(run.id).status, f.stopped], ['queued', []]);
});

test('only what the owner wrote into the conversation can be taken back', async t => {
  const f = await fixture(t);
  await f.busy();
  const caller = { parentRunId: randomUUID(), rootRunId: randomUUID() };
  const others: Record<string, RunAdmission> = {
    trigger: { origin: { kind: 'trigger', triggerId: 'daily' } }, slack: { origin: { kind: 'slack', workflowId: 'thread' } }, agent: { origin: { kind: 'agent' } },
    'another turn': { delegation: caller }, master: { sender: 'master' }, 'with instructions that must go along': { instructions: { text: 'Tower acted on it when it came.', required: true } },
    "a controlling computer's issue master": { origin: { ...OWNER, controllerId: 'office' }, hostTodo: { assignment: randomUUID(), todo: 'todo' } },
  };
  for (const [who, admission] of Object.entries(others)) {
    const run = await f.send(who, admission);
    assert.equal(f.read(run.id).editable, undefined, who);
    await assert.rejects(f.manager.takeBack(run.id), conflict, who);
    assert.equal(f.read(run.id).status, 'queued', who);
  }
  for (const admission of [{}, { instructions: { text: 'a note' } }, { origin: { ...OWNER, controllerId: 'office' } }] satisfies RunAdmission[]) assert.equal(f.read((await f.send('mine', admission)).id).editable, true);
  // A continuation Tower waits with is no message.
  const internals = f.manager as unknown as { runs: Map<string, Run> }, mine = await f.send('later');
  internals.runs.get(mine.id)!.scheduled = { at: '2999-01-01T00:00:00.000Z', afterRunId: 'before', resume: 'limit' } as Run['scheduled'];
  assert.equal(f.read(mine.id).editable, undefined);
  await assert.rejects(f.manager.takeBack(mine.id), conflict);
});

test('the first message of a conversation stays: without it there is nothing to write in', async t => {
  const f = await fixture(t), opening = gate();
  f.hold.opening = opening.wait;
  t.after(opening.open);
  const { run } = await f.manager.create({ provider: 'codex', cwd: f.directory, prompt: 'begin' }, { origin: OWNER });
  assert.deepEqual([f.read(run.id).status, f.read(run.id).editable], ['queued', undefined]);
  await assert.rejects(f.manager.takeBack(run.id), conflict);
  opening.open();
  await until(() => f.read(run.id).startedAt);
});

test('one whose save failed is saved when it is asked again', async t => {
  // No poll comes by to save it meanwhile.
  const f = await fixture(t, { pollMs: 3_600_000 });
  await f.busy();
  const waiting = await f.send('words'), client = f.manager.sqlFixture(), write = client.write.bind(client);
  await until(() => !(f.manager as unknown as { pumping: boolean }).pumping);
  let full = true;
  client.write = async (...args) => { if (full && savedRows(args).length) throw new Error('The disk is full.'); return write(...args); };
  await assert.rejects(f.manager.takeBack(waiting.id), /disk is full/);
  full = false;
  assert.equal((await f.manager.takeBack(waiting.id)).status, 'cancelled');
  assert.equal((await fixtureDocuments(f.manager)).runs.find(run => run.id === waiting.id)?.status, 'cancelled');
});
