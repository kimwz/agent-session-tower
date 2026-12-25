import assert from 'node:assert/strict';
import test from 'node:test';
import { Reading, type Page, type Reader, type ReadState } from '../../../client/src/common/reading.js';

const flush = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
class Clock implements Page {
  time = 1; off = false; next = 0;
  jobs = new Map<number, { at: number; call: () => void }>();
  hidden = () => this.off;
  now = () => this.time;
  late = () => 'timed out';
  setTimeout = (call: () => void, delay: number) => { const id = ++this.next; this.jobs.set(id, { at: this.time + delay, call }); return id; };
  clearTimeout = (id: unknown) => { this.jobs.delete(id as number); };
  advance(ms: number) { this.time += ms; for (const [id, job] of [...this.jobs]) if (job.at <= this.time && this.jobs.delete(id)) job.call(); }
  waits() { return [...this.jobs.values()].map(job => job.at - this.time).sort((a, b) => a - b); }
}
interface Request<T> { signal: AbortSignal; resolve(value: T): void; reject(error: Error): void }
/** One reading with one viewer, its server and its clock; `shown` is every state drawn. */
function fixture<T>(options: Partial<Reader<T>> = {}) {
  const clock = new Clock(), requests: Request<T>[] = [], shown: unknown[] = [];
  const read = (signal: AbortSignal) => new Promise<T>((resolve, reject) => requests.push({ signal, resolve, reject }));
  const reading = new Reading<T>(clock, read);
  const reader: Reader<T> = { every: 3000, deadline: 15_000, ...options };
  const detach = reading.attach(() => { if (!reading.state.loading) shown.push(reading.state.error?.message ?? reading.state.value); }, () => reader);
  return { clock, requests, shown, reading, reader, detach };
}

test('a first look that failed can be tried again, and a later failure stands beside the last answer', async () => {
  const f = fixture<string>();
  assert.equal(f.requests.length, 1);
  f.requests[0]!.reject(new Error('offline')); await flush();
  assert.deepEqual(f.shown, ['offline']);
  const retry = f.reading.refresh();
  f.requests[1]!.resolve('a'); await retry;
  assert.deepEqual(f.reading.state, { value: 'a', loading: false });
  f.clock.advance(3000);
  f.requests[2]!.reject(new Error('offline again')); await flush();
  assert.equal(f.reading.state.value, 'a');
  assert.equal((f.reading.state as ReadState<string>).error?.message, 'offline again');
});

test('a look that ignores its abort still ends, allows another, and publishes nothing late', async () => {
  const f = fixture<string>();
  f.clock.advance(15_000); await flush();
  assert.equal(f.requests[0]!.signal.aborted, true);
  assert.deepEqual(f.shown, ['timed out']);
  const retry = f.reading.refresh();
  f.requests[1]!.resolve('new'); await retry;
  f.requests[0]!.resolve('old'); await flush();
  assert.deepEqual(f.shown, ['timed out', 'new']);
});

test('a refresh joins the look under way; a renewal gives it up and shows only what is asked after it', async () => {
  const f = fixture<string>();
  void f.reading.refresh(); void f.reading.refresh();
  assert.equal(f.requests.length, 1);
  void f.reading.renew();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0]!.signal.aborted, true);
  f.requests[0]!.resolve('before'); f.requests[1]!.resolve('after'); await flush();
  assert.equal(f.reading.state.value, 'after');
  assert.ok(!f.shown.includes('before'));
  f.clock.advance(3000);
  assert.equal(f.requests.length, 3);
});

test('off, what was read stays, nothing lands and nothing is asked; on again it is read at once', async () => {
  const f = fixture<string>();
  f.requests[0]!.resolve('a'); await flush();
  f.clock.advance(3000);
  f.reader.on = false; f.reading.look();
  assert.equal(f.requests[1]!.signal.aborted, true);
  f.requests[1]!.resolve('late'); await flush();
  assert.equal(f.reading.state.value, 'a');
  assert.deepEqual(f.clock.waits(), []);
  await f.reading.refresh();
  assert.equal(f.requests.length, 2);
  f.reader.on = true; f.reading.look();
  assert.equal(f.requests.length, 3);
});

test('when the last viewer leaves the look is given up and none follows', async () => {
  const f = fixture<string>();
  f.detach();
  assert.equal(f.requests[0]!.signal.aborted, true);
  f.requests[0]!.resolve('late'); await flush();
  assert.deepEqual(f.clock.waits(), []);
  await f.reading.refresh(); await f.reading.renew();
  assert.equal(f.requests.length, 1);
  assert.equal(f.reading.unseen, true);
});

test('a page nobody sees reads the first time only, and at once when it is seen and it is time', async () => {
  const f = fixture<string>();
  f.clock.off = true;
  f.requests[0]!.resolve('a'); await flush();
  f.clock.advance(60_000);
  assert.equal(f.requests.length, 1);
  f.clock.off = false; f.reading.look();
  assert.equal(f.requests.length, 2);
  f.requests[1]!.resolve('b'); await flush();
  f.clock.off = true; f.reading.look(); f.clock.advance(1000);
  f.clock.off = false; f.reading.look();
  assert.equal(f.requests.length, 2, 'seen again before it is time');
  assert.deepEqual(f.clock.waits(), [2000]);
});

test('two viewers share one look, at the shorter interval, and one leaving stops nothing', async () => {
  const f = fixture<string>();
  const leave = f.reading.attach(() => {}, () => ({ every: 1000 }));
  assert.equal(f.requests.length, 1);
  f.requests[0]!.resolve('a'); await flush();
  assert.deepEqual(f.clock.waits(), [1000]);
  f.clock.advance(1000);
  leave();
  assert.equal(f.requests[1]!.signal.aborted, false);
  f.requests[1]!.resolve('b'); await flush();
  assert.deepEqual(f.clock.waits(), [3000]);
});

test('when to read next can depend on the answer and on failures, or be never', async () => {
  const f = fixture<{ active: boolean }>({ every: (value, failures) => failures ? 1000 * failures : value?.active ? 500 : undefined });
  f.requests[0]!.resolve({ active: true }); await flush();
  assert.deepEqual(f.clock.waits(), [500]);
  f.clock.advance(500); f.requests[1]!.reject(new Error('x')); await flush();
  assert.deepEqual(f.clock.waits(), [1000]);
  f.clock.advance(1000); f.requests[2]!.reject(new Error('x')); await flush();
  assert.deepEqual(f.clock.waits(), [2000]);
  f.clock.advance(2000); f.requests[3]!.resolve({ active: false }); await flush();
  assert.deepEqual(f.clock.waits(), []);
});

test('one read only when asked is tried again 15 seconds after it failed, while somebody sees the page, and then left alone', async () => {
  for (const every of [undefined, () => undefined]) {
    const f = fixture<string>({ every });
    f.requests[0]!.reject(new Error('no worker')); await flush();
    assert.deepEqual(f.clock.waits(), [15_000]);
    f.clock.off = true; f.reading.look();
    f.clock.advance(60_000);
    assert.equal(f.requests.length, 1);
    f.clock.off = false; f.reading.look();
    assert.equal(f.requests.length, 2);
    assert.equal(f.reading.state.loading, false);
    f.requests[1]!.reject(new Error('no worker')); await flush();
    f.clock.advance(15_000);
    f.requests[2]!.resolve('a'); await flush();
    assert.deepEqual(f.shown, ['no worker', 'a']);
    assert.deepEqual(f.clock.waits(), []);
  }
});

test('what was asked for with nobody there to read for is read once somebody is', async () => {
  const f = fixture<string>({ every: undefined });
  f.requests[0]!.resolve('a'); await flush();
  const ends: Array<(value: string) => void> = [];
  const send = () => f.reading.during(() => new Promise<string>(resolve => ends.push(resolve)), result => result);
  const both = [send(), send()];
  f.reader.on = false; f.reading.look();
  ends[0]!('first'); ends[1]!('second'); await Promise.all(both);
  assert.equal(f.requests.length, 1);
  f.reader.on = true; f.reading.look();
  assert.equal(f.requests.length, 2, 'neither answer has both changes');
});

test('an unchanged answer and an unchanged failure draw nothing; only a look somebody asked for says it is loading', async () => {
  const f = fixture<string>();
  let draws = 0;
  f.reading.attach(() => { draws++; }, () => f.reader);
  assert.equal(f.reading.state.loading, true);
  f.requests[0]!.resolve('a'); await flush();
  assert.equal(draws, 1);
  f.clock.advance(3000); f.requests[1]!.resolve('a'); await flush();
  assert.equal(draws, 1);
  f.clock.advance(3000); f.requests[2]!.reject(new Error('x')); await flush();
  f.clock.advance(3000); f.requests[3]!.reject(new Error('x')); await flush();
  assert.equal(draws, 2);
  void f.reading.refresh();
  assert.equal(f.reading.state.loading, true);
  assert.equal(draws, 3);
});

test('nothing asked before or during a change shows; what the change answers does', async () => {
  const f = fixture<string>();
  let end!: (value: string) => void;
  const change = f.reading.during(() => new Promise<string>(resolve => { end = resolve; }), result => `answer ${result}`);
  assert.equal(f.requests[0]!.signal.aborted, true);
  f.requests[0]!.resolve('before'); await flush();
  assert.equal(f.reading.state.value, undefined);
  f.clock.advance(60_000);
  assert.equal(f.requests.length, 1, 'no look on the clock meanwhile');
  end('one');
  assert.equal(await change, 'one');
  assert.equal(f.reading.state.value, 'answer one');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.clock.waits(), [3000]);
});

test('a change that answers nothing to show ends once what is read after it shows; one that failed is read after too', async () => {
  const f = fixture<string>({ every: undefined });
  f.requests[0]!.resolve('a'); await flush();
  let ended = false;
  const change = f.reading.during(async () => 'done').then(() => { ended = true; });
  await flush();
  assert.equal(f.requests.length, 2);
  assert.equal(ended, false);
  f.requests[1]!.resolve('b'); await change;
  assert.equal(f.reading.state.value, 'b');
  await assert.rejects(f.reading.during(async () => { throw new Error('refused'); }), /refused/);
  assert.equal(f.requests.length, 3);
  assert.equal(f.reading.state.value, 'b');
});

test('with two changes at once, or a refresh asked for meanwhile, it is read again after the last of them; none that answered waits for that', async () => {
  const f = fixture<string>();
  f.requests[0]!.resolve('a'); await flush();
  const ends: Array<(value: string) => void> = [];
  const send = () => f.reading.during(() => new Promise<string>(resolve => ends.push(resolve)), result => result);
  const first = send(), second = send();
  ends[1]!('second'); await second;
  assert.equal(f.requests.length, 1, 'the first is still under way');
  ends[0]!('first'); await first;
  assert.equal(f.reading.state.value, 'first');
  assert.equal(f.requests.length, 2);
  f.requests[1]!.resolve('both'); await flush();
  assert.equal(f.reading.state.value, 'both');
  const third = send();
  await f.reading.refresh();
  assert.equal(f.requests.length, 2);
  ends[2]!('third'); await third;
  assert.equal(f.reading.state.value, 'third');
  assert.equal(f.requests.length, 3);
  f.requests[2]!.resolve('read'); await flush();
  assert.equal(f.reading.state.value, 'read');
});
