import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { SteeringError, type SteeringInput } from '../../../server/runs/steering.js';
import type { Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';
import { RunManager } from './sql-fixture.js';

/**
 * The same three things reach a running turn whoever runs it: an instruction to insert, an answer, a stop. This gives
 * each provider the same ones and says where they are to differ: who confirms, and when the run shows it.
 */
const NATIVE = '10000000-0000-4000-8000-000000000001';
type Kind = 'claude' | 'codex' | 'codex-app';
const KINDS: readonly Kind[] = ['claude', 'codex', 'codex-app'];
const owner = { kind: 'owner' } as const;
const NOT_STOPPED = 'The stop was not confirmed.';
const conflict = (error: { kind?: string }) => error.kind === 'conflict';

/** One turn as its provider has it. `told` is what reached the provider, in order. */
interface Turn { told: string[]; takes(): void; loses(): void; asks(): void; stops(): void; doesNotStop(): void; ends(): void }

function waiting() { let settle!: (error?: Error) => void; const promise = new Promise<void>((resolve, reject) => { settle = error => error ? reject(error) : resolve(); }); return { promise, settle }; }

/** A Codex adapter, Tower's own or the app's: it confirms an insert and a stop itself. */
function codexTurn(config: { onStarted?(id: string, startedAt: string): void; onFinished(result: { status: 'completed' | 'cancelled' | 'error'; error?: string }): void; onApproval?(approval: { id: string; toolName: string; input: Record<string, unknown> }): void; onSession?(id: string): void | Promise<void> }) {
  const told: string[] = [], insert = waiting(), stop = waiting(), done = waiting();
  let live = true;
  const end = (status: 'completed' | 'cancelled' | 'error', error?: string) => { if (!live) return; live = false; config.onFinished({ status, error }); done.settle(); };
  const turn: Turn = { told, takes: () => insert.settle(), loses: () => insert.settle(new SteeringError('No answer came.', 'uncertain')),
    asks: () => config.onApproval!({ id: 'ask', toolName: 'Codex command', input: {} }),
    stops: () => { end('cancelled'); stop.settle(); }, ends: () => end('completed'),
    // Both adapters give up on it: the turn is reported as over, then the stop is refused.
    doesNotStop: () => { end('error', NOT_STOPPED); stop.settle(new Error(NOT_STOPPED)); } };
  const adapter = { done: done.promise, close: () => end('cancelled'), canSteer: () => live,
    start: async () => { await config.onSession?.(NATIVE); config.onStarted?.('turn', new Date().toISOString()); },
    steer: (input: SteeringInput) => { told.push(`insert ${input.prompt}`); return insert.promise; },
    cancel: () => { told.push('stop'); return stop.promise; },
    respondToApproval: async (_id: string, decision: unknown) => { told.push(`answer ${decision}`); } };
  return { turn, adapter };
}

/** A Claude Code process: it takes an insert by repeating it, and a stop by ending. */
function claudeTurn() {
  const told: string[] = [], frames: Record<string, any>[] = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null }) as unknown as ChildProcessWithoutNullStreams;
  const says = (frame: Record<string, unknown>) => { child.stdout.push(JSON.stringify(frame) + '\n'); };
  const exit = (code: number) => setImmediate(() => { if (child.exitCode !== null) return; Object.assign(child, { exitCode: code }); child.emit('close', code, null); });
  let ends = false;
  Object.assign(child, { kill: () => { told.push('stop'); return true; }, stdin: new Writable({ write(chunk, _encoding, done) {
    const frame = JSON.parse(String(chunk));
    if (frame.type === 'control_request') { if (frame.request.subtype === 'initialize') setImmediate(() => says({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } })); }
    else if (frame.type === 'control_response') told.push(`answer ${frame.response.response.behavior === 'allow' ? 'allow' : 'deny'}`);
    else if (frame.uuid) { frames.push(frame); told.push(`insert ${frame.message.content[0].text}`); }
    else says({ type: 'system', subtype: 'init', session_id: NATIVE });
    done();
  } }) });
  child.stdin.on('finish', () => { if (ends) exit(0); });
  const turn: Turn = { told, takes: () => says({ ...frames.at(-1), isReplay: true }), loses: () => exit(1),
    asks: () => says({ type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } }),
    stops: () => exit(143), doesNotStop: () => {}, ends: () => { ends = true; says({ type: 'result', session_id: NATIVE, is_error: false }); } };
  return { turn, child };
}

async function fixture(t: TestContext, kind: Kind) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-live-turns-')), provider = kind === 'claude' ? 'claude' : 'codex', turns: Turn[] = [];
  const session: Session = { id: `${provider}:${NATIVE}`, nativeId: NATIVE, provider, title: 'Fixture', cwd: directory, project: 'fixture', status: 'completed', statusReason: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const made = <T>({ turn, ...rest }: { turn: Turn } & T) => { turns.push(turn); return rest; };
  const manager = new RunManager({ stateDir: join(directory, 'state'), getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 3_600_000,
    findExecutable: async () => `/fixture/${provider}`,
    spawnProcess: () => { assert.equal(kind, 'claude'); return made(claudeTurn()).child; },
    openCodexStdio: async config => { assert.equal(kind, 'codex'); return made(codexTurn(config)).adapter; },
    ...(kind === 'codex-app' ? { openCodexBridge: async config => made(codexTurn(config)).adapter } : {}) });
  await manager.start();
  t.after(async () => { for (const turn of turns) { turn.stops(); } await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const send = async (prompt: string) => (await manager.enqueue(session.id, prompt, {}, { origin: owner })).id;
  const read = (id: string) => manager.get(id)!;
  const running = async () => { const id = await send('work'); await until(() => read(id).startedAt && turns.length === 1); return { id, turn: turns[0]! }; };
  const queued = async (prompt: string) => { const id = await send(prompt); await until(() => read(id).canSteer); return id; };
  return { manager, turns, send, read, running, queued };
}

for (const kind of KINDS) {
  test(`${kind}: an inserted instruction belongs to the turn once the provider has it, and ends with it`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running(), added = await f.queued('and the docs');
    let answered = false;
    const steer = f.manager.steer(added).then(run => { answered = true; return run.steering?.state; });
    await until(() => turn.told.length > 0);
    // Claude can be minutes away from taking it, so the request is answered once it is written; Codex says so itself.
    if (kind === 'claude') assert.equal(await steer, 'sending');
    else assert.equal(answered, false);
    assert.deepEqual([f.read(added).status, f.read(added).steering?.state, f.read(added).steering?.targetRunId], ['running', 'sending', id]);
    turn.takes();
    await until(() => f.read(added).steering?.state === 'delivered');
    if (kind !== 'claude') assert.equal(await steer, 'delivered');
    turn.ends();
    await until(() => f.read(id).status === 'completed');
    assert.equal(f.read(added).status, 'completed');
    assert.deepEqual([turn.told, f.turns.length], [['insert and the docs'], 1]);
  });

  test(`${kind}: an insert nobody confirmed is an error and is not sent again`, async t => {
    const f = await fixture(t, kind), { turn } = await f.running(), added = await f.queued('and the docs');
    const steer = f.manager.steer(added).catch(() => {});
    await until(() => turn.told.length > 0);
    turn.loses();
    await until(() => f.read(added).status === 'error');
    await steer;
    assert.equal(f.read(added).steering?.state, 'uncertain');
    assert.match(f.read(added).error!, /could not be confirmed/);
    assert.deepEqual([turn.told, f.turns.length], [['insert and the docs'], 1]);
  });

  test(`${kind}: a question is answered once, by whoever shows it`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running();
    // The app asks its own user: nothing of it reaches Tower, so there is nothing to answer here.
    if (kind === 'codex-app') { await assert.rejects(f.manager.respondToApproval(id, 'ask', 'allow'), conflict); assert.deepEqual(turn.told, []); return; }
    turn.asks();
    await until(() => f.read(id).approvals?.length);
    await assert.rejects(f.manager.respondToApproval(id, 'another', 'allow'), conflict);
    await f.manager.respondToApproval(id, 'ask', 'allow');
    assert.deepEqual(turn.told, ['answer allow']);
  });

  test(`${kind}: a stop ends the turn when the provider has stopped, and only then does the next message start`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running(), next = await f.queued('next');
    const stop = f.manager.cancel(id);
    await until(() => turn.told.length > 0);
    // Tower ends its own process whatever it answers, so the run is over at once; a Codex turn is asked to stop.
    assert.equal(f.read(id).status, kind === 'claude' ? 'cancelled' : 'running');
    f.manager.table.wake();
    assert.deepEqual([f.read(next).status, f.turns.length, f.manager.busy()], ['queued', 1, true]);
    turn.stops();
    await stop;
    await until(() => f.turns.length === 2 && f.read(next).startedAt);
    assert.deepEqual([f.read(id).status, f.read(id).ownerStopped, turn.told], ['cancelled', true, ['stop']]);
  });

  test(`${kind}: a stop that is not confirmed ends a Codex turn with that error; a Claude process holds its conversation until it is gone`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running();
    const stop = f.manager.cancel(id);
    turn.doesNotStop();
    if (kind === 'claude') await stop; else await assert.rejects(stop, { message: NOT_STOPPED });
    assert.deepEqual([f.read(id).status, f.read(id).error, f.manager.live.size], kind === 'claude' ? ['cancelled', undefined, 1] : ['error', NOT_STOPPED, 0]);
    if (kind === 'claude') { assert.equal(f.manager.busy(), true); turn.stops(); }
    await until(() => !f.manager.busy());
  });

  test(`${kind}: at an update's deadline what a finished run left is stopped, and a stop that is not confirmed harms nothing`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running();
    f.manager.table.finish(f.manager.table.find(id), 'cancelled', 'Ended while its turn was live.');
    f.manager.beginUpdateDrain(Date.now(), () => false); f.manager.driveUpdateDrain();
    // The Codex app goes on with its turn whatever becomes of this worker, which need not stop it to leave.
    assert.deepEqual(turn.told, kind === 'codex-app' ? [] : ['stop']);
    if (kind === 'codex-app') turn.ends();
    // A rejection nobody takes would end the worker, and fails this test.
    else turn.doesNotStop();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.manager.live.size, kind === 'claude' ? 1 : 0);
    assert.equal(f.read(id).error, 'Ended while its turn was live.');
  });

  test(`${kind}: closing the manager stops the turn and waits until it is gone`, async t => {
    const f = await fixture(t, kind), { id, turn } = await f.running();
    let closed = false;
    const close = f.manager.close().then(() => { closed = true; });
    await until(() => turn.told.length > 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([turn.told, closed], [['stop'], false]);
    turn.stops();
    await close;
    assert.equal(f.manager.table.runs.get(id)?.status, 'cancelled');
  });
}
