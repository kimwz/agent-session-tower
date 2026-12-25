import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AppServerClient, RequestRefused, stdioClient, type Fault } from '../../../server/providers/codex-app-server.js';

/** A client over a process that is only its events, so each arrives exactly when a test says; its deadlines run on a fake clock. */
function fixture(t: TestContext, maxLine = 1000) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: any[] = [], seen: string[] = [], lost: string[] = [], faults: Fault['kind'][] = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new Writable({ write(chunk, _encoding, done) { sent.push(JSON.parse(String(chunk))); done(); } }) }) as unknown as ChildProcessWithoutNullStreams;
  const client = stdioClient(child, { maxLine, explain: fault => { faults.push(fault.kind); return fault.message; } });
  client.onMethod = frame => { seen.push(frame.id === undefined ? frame.method : `${frame.method}#${frame.id}`); };
  client.onLost = error => { lost.push(error.message); };
  const print = (text: string) => { child.stdout.emit('data', text); };
  const line = (value: object) => `${JSON.stringify(value)}\n`;
  return { client, child, sent, seen, lost, faults, print, line, answer: (result: unknown, index = sent.length - 1) => print(line({ id: sent[index].id, result })) };
}

test('messages are read whole and in order, however the output is cut', async t => {
  const f = fixture(t);
  const order: string[] = [];
  f.client.onMethod = frame => { order.push(frame.method); };
  const answered = f.client.request('one', { a: 1 }).then(result => { order.push(`answer ${result}`); });
  assert.deepEqual(f.sent, [{ id: f.sent[0].id, method: 'one', params: { a: 1 } }]);
  const text = f.line({ method: 'before', params: {} }) + '\n' + f.line({ id: f.sent[0].id, result: 'yes' }) + f.line({ method: 'after', params: {} });
  for (const character of text) f.print(character);
  await answered;
  // Notifications are seen at once and an answer resolves its promise, so what follows the answer is seen before its use.
  assert.deepEqual(order, ['before', 'after', 'answer yes']);
  f.print('{"method":"last","params":{}}');
  assert.equal(order.at(-1), 'answer yes', 'an unfinished line waits');
  f.child.emit('close', 0, null);
  assert.equal(order.at(-1), 'last', 'the end of the output finishes it');
  assert.deepEqual(f.lost, ['Codex exited with code 0.']);
});

test("only Codex's own error is a refusal; a request of its own is never taken for an answer", async t => {
  const f = fixture(t);
  const refused = f.client.request('one', {}), empty = f.client.request('two', {}), answered = f.client.request('three', {});
  f.print(f.line({ id: f.sent[0].id, error: { code: -1, message: 'No.' } }));
  await assert.rejects(refused, (error: Error) => error instanceof RequestRefused && error.message === 'No.');
  f.print(f.line({ id: f.sent[1].id }));
  await assert.rejects(empty, (error: Error) => !(error instanceof RequestRefused) && /without a result/.test(error.message));
  f.print(f.line({ id: f.sent[2].id, method: 'ask', params: {} }) + f.line({ id: 'unknown', result: 1 }));
  assert.deepEqual(f.seen, [`ask#${f.sent[2].id}`]);
  f.client.respond(f.sent[2].id, { result: 'told' });
  assert.deepEqual(f.sent.at(-1), { id: f.sent[2].id, result: 'told' });
  f.answer(null, 2);
  assert.equal(await answered, null);
  assert.deepEqual(f.lost, []);
});

test('an answer that does not come gives up the request alone, or with `fatal` the connection', async t => {
  const f = fixture(t);
  const alone = assert.rejects(f.client.request('one', {}, false), { message: 'Codex did not acknowledge one within 15 seconds.' });
  t.mock.timers.tick(5_000);
  const fatal = assert.rejects(f.client.request('two', {}), /acknowledge two/), other = assert.rejects(f.client.request('three', {}, false), /acknowledge two/);
  t.mock.timers.tick(10_000);
  await alone;
  assert.deepEqual(f.lost, []);
  t.mock.timers.tick(5_000);
  await Promise.all([fatal, other]);
  assert.deepEqual(f.lost, ['Codex did not acknowledge two within 15 seconds.']);
  assert.deepEqual(f.faults, ['timeout', 'timeout']);
});

test('output that is not the protocol, or too long, ends the connection once, and so does what the caller cannot take', async t => {
  for (const [name, text, error] of [
    ['no JSON', 'Welcome!\n', /Could not read the Codex protocol: Unexpected token/],
    ['no message', '[]\n', /Invalid protocol frame/],
    ['a long line', `"${'x'.repeat(1000)}"\n`, /oversized/],
    ['a long line without an end', 'x'.repeat(1001), /oversized/],
    ['refused by the caller', '{"method":"refuse"}\n', /Could not read the Codex protocol: Not this\./],
  ] as const) await t.test(name, async t => {
    const f = fixture(t);
    f.client.onMethod = frame => { if (frame.method === 'refuse') throw new Error('Not this.'); f.seen.push(frame.method); };
    const waiting = assert.rejects(f.client.request('one', {}), error);
    f.print(text + '{"method":"later","params":{}}\n');
    await waiting;
    assert.deepEqual([f.lost.length, f.faults, f.seen], [1, ['invalid'], []]);
  });
});

test('a process that exits while something else holds its output open gets a moment for its last messages', async t => {
  const f = fixture(t);
  const first = f.client.request('one', {}), second = assert.rejects(f.client.request('two', {}), { message: 'Codex exited with signal SIGKILL.' });
  f.child.emit('exit', null, 'SIGKILL');
  t.mock.timers.tick(99);
  f.answer('in time', 0);
  assert.equal(await first, 'in time');
  assert.deepEqual(f.lost, []);
  t.mock.timers.tick(1);
  await second;
  assert.deepEqual([f.lost.length, f.faults], [1, ['exited']]);
});

test('a process that does not start ends the connection with the reason the system gave', async t => {
  const f = fixture(t);
  const waiting = assert.rejects(f.client.request('one', {}), { message: 'spawn ENOENT' });
  f.child.emit('error', new Error('spawn ENOENT'));
  assert.deepEqual([f.lost, f.faults], [['spawn ENOENT'], ['lost']]);
  await waiting;
});

test('a process that stops reading ends the connection, and later errors of it are harmless', async t => {
  const f = fixture(t);
  const waiting = assert.rejects(f.client.request('one', {}), { message: 'write EPIPE' });
  f.child.stdin.emit('error', new Error('write EPIPE'));
  await waiting;
  f.child.emit('error', new Error('spawn ENOENT'));
  f.child.emit('error', new Error('kill EPERM'));
  assert.deepEqual([f.lost, f.faults], [['write EPIPE'], ['lost']]);
});

test('after the caller closed it, nothing is sent or read and nothing is reported', async t => {
  const f = fixture(t);
  const waiting = assert.rejects(f.client.initialize({ name: 'fixture', version: '1' }), /over/);
  f.client.close(new Error('It is over.'));
  await waiting;
  await assert.rejects(f.client.request('one', {}), /It is over/);
  f.client.respond(1, { result: {} });
  f.print('{"method":"later","params":{}}\nnonsense\n');
  f.child.emit('close', 0, null);
  assert.deepEqual([f.sent.map(frame => frame.method), f.seen, f.lost], [['initialize'], [], []]);
});

test('the handshake says who calls and is confirmed before anything else is asked', async t => {
  const f = fixture(t);
  const ready = f.client.initialize({ name: 'fixture', version: '1' });
  assert.deepEqual(f.sent[0].params, { clientInfo: { name: 'fixture', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  f.answer({});
  await ready;
  assert.deepEqual(f.sent[1], { method: 'initialized' });
});

test('a waiter is told in the step that brings its answer, and the clock may be its caller\'s', () => {
  const sent: any[] = [], told: string[] = [], dues = new Map<string, () => void>();
  const client = new AppServerClient(text => { sent.push(JSON.parse(text)); }, { later: (name, ms, act) => { told.push(`${name} ${ms}`); dues.set(name, act); return () => { dues.delete(name); }; } });
  client.onMethod = frame => { told.push(frame.method); };
  client.onLost = error => { told.push(`lost: ${error.message}`); };
  const waiter = (name: string) => ({ resolve: (result: unknown) => { told.push(`${name}: ${result}`); }, reject: (error: Error) => { told.push(`${name} failed: ${error.message}`); } });
  client.ask('one', {}, waiter('one')); client.ask('two', {}, waiter('two'), { fatal: false, withinMs: 5000 }); client.ask('three', {}, waiter('three'));
  client.receive(JSON.stringify({ id: sent[0].id, result: 'yes' })); client.receive(JSON.stringify({ method: 'after', params: {} }));
  assert.deepEqual(told.splice(0), ['tower-1 15000', 'tower-2 5000', 'tower-3 15000', 'one: yes', 'after']);
  assert.deepEqual([...dues.keys()], ['tower-2', 'tower-3']);
  const late = dues.get('tower-2')!; dues.delete('tower-2'); late();
  // Who keeps the connection is told first, so that it can say what the end means to those who still wait.
  client.fail({ kind: 'lost', message: 'gone' });
  client.ask('late', {}, waiter('late'));
  assert.deepEqual(told, ['two failed: Codex did not acknowledge two within 5 seconds.', 'lost: gone', 'three failed: gone', 'late failed: gone']);
  assert.deepEqual([...dues.keys()], [], 'what is over is not waited for');
});
