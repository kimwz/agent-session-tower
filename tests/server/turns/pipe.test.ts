import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import type { JournalItem, StepPart } from '../../../server/turns/journal.js';
import { directPipe, MAX_LINE, type TurnPipe } from '../../../server/turns/pipe.js';
import { settle } from '../../helpers/until.ts';

const SPEC = { command: 'claude', args: ['-p'], env: {}, cwd: '/' };

/** A process as this side sees it. It has no PID, so that signals go to it and to no real group. */
class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly written: string[] = [];
  readonly signals: string[] = [];
  exitCode: number | null = null;
  /** What the next writes end with. */
  refuses?: Error;
  readonly stdin = new Writable({ decodeStrings: false, autoDestroy: false, write: (line, _encoding, done) => { if (!this.refuses) this.written.push(line); done(this.refuses); }, final: done => { this.written.push('(end)'); done(); } });
  kill(signal: string): boolean { this.signals.push(signal); return true; }
  /** Everything it wrote has been read, and its output is closed. */
  async close(code: number | null, signal: NodeJS.Signals | null = null): Promise<void> { await settle(); this.emit('close', code, signal); }
}
/** What a turn is told by its pipe, in order; an entry without its time. */
type Heard = JournalItem | { broke: string };
const unexpected = { unstarted: () => assert.fail('It is here.'), replaced: () => assert.fail('Nobody else has it.') };
async function opened(child = new FakeProcess(), maxLine?: number): Promise<{ child: FakeProcess; pipe: TurnPipe; heard: Heard[]; step: (key: string, ...step: StepPart[]) => Promise<void> }> {
  const heard: Heard[] = [];
  let entries = 0;
  const pipe = directPipe(() => child as unknown as ChildProcessWithoutNullStreams, maxLine)({
    take: ({ n, at: _at, ...item }) => { assert.equal(n, ++entries, 'entries are numbered one by one'); heard.push(item); },
    broke: message => heard.push({ broke: message }), ...unexpected });
  await pipe.start(SPEC);
  return { child, pipe, heard, step: (key, ...step) => { pipe.step({ seen: entries, key, step }); return settle(); } };
}
const clock = (t: TestContext): ((ms: number) => void) => { t.mock.timers.enable({ apis: ['setTimeout'] }); return ms => t.mock.timers.tick(ms); };

test('lines come whole however the process writes them, and one that never ends is given once, by its start', async () => {
  const { child, heard } = await opened();
  child.stdout.write('one\ntw'); child.stdout.write('o\n\n');
  for (const byte of Buffer.from('가\n')) child.stdout.write(Buffer.from([byte]));
  await settle();
  assert.deepEqual(heard.splice(0), [{ out: 'one' }, { out: 'two' }, { out: '' }, { out: '가' }]);
  child.stdout.write('x'.repeat(MAX_LINE)); await settle();
  assert.deepEqual(heard, [], 'it may still end');
  child.stdout.write('x'); await settle();
  assert.deepEqual(heard.splice(0), [{ out: 'x'.repeat(1000), cut: true }]);
  child.stdout.write('x'.repeat(MAX_LINE + 1)); child.stdout.write('its end\nnext\n'); await settle();
  assert.deepEqual(heard, [{ out: 'next' }]);
});

test('how long a line may be is its reader\'s to say, and one that comes in many pieces is whole', async () => {
  const { child, heard } = await opened(new FakeProcess(), MAX_LINE + 10);
  const image = 'x'.repeat(MAX_LINE + 9);
  for (let start = 0; start < image.length; start += 65_536) child.stdout.write(image.slice(start, start + 65_536));
  child.stdout.write('y\nnext\nla'); child.stdout.write('st\n'); await settle();
  assert.deepEqual(heard.splice(0), [{ out: `${image}y` }, { out: 'next' }, { out: 'last' }]);
  child.stdout.write(`${image}yz`); await settle();
  assert.deepEqual(heard, [{ out: 'x'.repeat(1000), cut: true }]);
});

test('the lines of a step leave in order, and one the process does not take is told by its place', async () => {
  const { child, heard, step } = await opened();
  await step('first', { note: 'only for workers' }, { in: 'a' }, { in: 'b' });
  assert.deepEqual(child.written.splice(0), ['a\n', 'b\n']);
  child.refuses = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  await step('second', { note: 'why' }, { in: 'c' });
  await settle();
  // The pipe's own error says no more than that.
  assert.deepEqual(heard, [{ sent: 'first' }, { failed: { key: 'second', line: 1 } }, { sent: 'second' }], 'and when none of a step\'s lines is on its way any more');
  child.stdin.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
  assert.deepEqual(heard.slice(3), [{ broke: 'read ECONNRESET' }]);
});

test('lines the process has not taken when it ends are lost, and say so before its end', async () => {
  const { child, pipe, heard } = await opened();
  // As a full pipe does: the first line waits there, and its write is told of only after the process is gone.
  let told: ((error?: Error) => void) | undefined;
  child.stdin._write = (_line, _encoding, done) => { told = done; };
  pipe.step({ seen: 0, key: 'answer', step: [{ in: 'yes' }] }); pipe.step({ seen: 0, key: 'message', step: [{ note: 'why' }, { in: 'more' }, { in: 'and more' }] });
  await child.close(1);
  assert.deepEqual(heard.splice(0), [{ failed: { key: 'answer', line: 0 } }, { sent: 'answer' }, { failed: { key: 'message', line: 1 } }, { failed: { key: 'message', line: 2 } }, { sent: 'message' }, { exit: { code: 1, signal: null, stderr: '' } }]);
  told!(Object.assign(new Error('write ECANCELED'), { code: 'ECANCELED' }));
  child.stdin.destroy();
  await settle();
  assert.deepEqual(heard, []);
});

test('the input ends after the lines of its step, and only once', async () => {
  const { child, heard, step } = await opened();
  await step('last', { in: 'a' }, { end: true });
  await step('again', { end: true });
  await settle();
  assert.deepEqual([child.written, heard], [['a\n', '(end)'], [{ sent: 'last' }]]);
});

test('a process that is told to stop has three seconds, counted from the first time', async t => {
  const pass = clock(t), { child, step } = await opened();
  await step('stop', { stop: true });
  pass(2000); await step('stop again', { stop: true });
  assert.deepEqual(child.signals.splice(0), ['SIGTERM', 'SIGTERM']);
  pass(999); assert.deepEqual(child.signals, []);
  pass(1); assert.deepEqual(child.signals, ['SIGKILL']);
});

test('a process that ended in time is not killed, and nothing more is done to it', async t => {
  const pass = clock(t), { child, heard, step } = await opened();
  await step('stop', { stop: true });
  await child.close(null, 'SIGTERM');
  pass(10_000);
  await step('late', { in: 'a' }, { stop: true });
  child.emit('error', new Error('late'));
  assert.deepEqual([child.signals, child.written], [['SIGTERM'], []]);
  assert.deepEqual(heard, [{ exit: { code: null, signal: 'SIGTERM', stderr: '' } }], 'its end is the last thing that is told');
});

test('that a process left is told at once, and its end once nothing holds its output any more', async () => {
  const { child, heard } = await opened();
  child.stderr.write('x'.repeat(8000)); child.stderr.write('why');
  child.exitCode = 1; child.emit('exit', 1, null);
  child.stdout.write('from what it started\nand a last line without its end');
  await settle();
  assert.deepEqual(heard.splice(0), [{ left: { code: 1, signal: null } }, { out: 'from what it started' }]);
  await child.close(1);
  assert.deepEqual(heard, [{ out: 'and a last line without its end' }, { exit: { code: 1, signal: null, stderr: `${'x'.repeat(7997)}why` } }]);
});

test('a process that cannot be started says why, and ends', async () => {
  for (const spawnProcess of [() => { throw new Error('spawn E2BIG'); }, undefined]) {
    const heard: Heard[] = [];
    let ended!: () => void;
    const end = new Promise<void>(resolve => { ended = resolve; });
    const pipe = directPipe(spawnProcess)({ take: ({ n: _n, at: _at, ...item }) => { heard.push(item); ended(); }, broke: message => heard.push({ broke: message }), ...unexpected });
    const pid = pipe.start({ ...SPEC, command: '/nowhere/claude' });
    // Whoever starts it is not told before `start` has returned.
    assert.deepEqual(heard, []);
    assert.equal(await pid, undefined);
    await end;
    assert.match((heard[0] as { broke: string }).broke, spawnProcess ? /E2BIG/ : /ENOENT/);
    assert.equal(heard.length, 2);
    assert.ok('exit' in heard[1]);
  }
});
