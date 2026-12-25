import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import test, { type TestContext } from 'node:test';
import { acquireStateLock } from '../../../server/instance/state-lock.js';
import { callWorkerTools } from '../../../server/mcp/stdio.js';
import { writeHandoff } from '../../../server/runs/handoff.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';

const CAPABILITY = 'a'.repeat(64);
const answers = (result: unknown): RequestListener => (_req, res) => { res.end(JSON.stringify({ result })); };
const leaving: RequestListener = (_req, res) => { res.writeHead(503).end(); };

/**
 * A state directory whose workers the test plays. `call` asks through the socket; each time it would wait, the next of
 * `steps` happens instead, a second later. One wait more than there are steps fails the test.
 */
async function fixture(t: TestContext) {
  const stateDir = await temporaryFixture('tower-worker-tools-'), paths = await runnerPaths(stateDir);
  const asked: string[] = [], open = new Set<() => Promise<void>>();
  t.after(async () => { for (const end of open) await end(); await removeTemporaryFixture(stateDir); });
  const worker = async (name: string, listener: RequestListener) => {
    const server = createServer((req, res) => { asked.push(name); listener(req, res); });
    await new Promise<void>(resolve => server.listen(paths.socket, resolve));
    const end = async () => { open.delete(end); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
    open.add(end);
    return end;
  };
  const running = async () => { const release = await acquireStateLock(paths.runtime, 0); open.add(release); return release; };
  let now = Date.parse('2026-12-25T00:00:00Z');
  const call = (...steps: Array<() => unknown>) => callWorkerTools(stateDir, CAPABILITY, { method: 'tools/list' }, { now: () => now, wait: async () => {
    now += 1000;
    const step = steps.shift();
    assert.ok(step, 'it asks again though it should not');
    await step();
  } });
  const handedOff = async (at: number) => {
    await mkdir(paths.runtime, { recursive: true, mode: 0o700 });
    await writeHandoff(paths.runtime, { previous: 'one', successor: 'two', version: '1', clean: true, at: new Date(at).toISOString() });
  };
  return { asked, worker, running, call, handedOff, now: () => now };
}
const FAILED = /Tower connection failed\. The operation was not retried/;
const NOT_BACK = /did not come back in time\. Nothing was carried out; try again/;

test('a call that meets a worker being replaced is made to the next one, once', async t => {
  const f = await fixture(t);
  const release = await f.running(), leave = await f.worker('old', leaving);
  const reply = await f.call(() => {}, leave, async () => { await release(); await f.handedOff(f.now()); }, f.running, () => f.worker('new', answers('done')));
  assert.equal(reply, 'done');
  assert.deepEqual(f.asked, ['old', 'old', 'new'], 'refused twice, met nobody in between, and was carried out once');
});

test('without Tower running a call fails at once, as with a worker that left long ago', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(), FAILED);
  await f.handedOff(f.now() - 50_000);
  await assert.rejects(f.call(), FAILED);
});

test('a call a worker may have taken is never made again', async t => {
  const f = await fixture(t);
  await f.running();
  await f.worker('only', req => { req.socket.destroy(); });
  await assert.rejects(f.call(), FAILED);
  assert.deepEqual(f.asked, ['only']);
});

test('a call is not made any more once the next worker is 50 seconds late, even to one that opens just then', async t => {
  const f = await fixture(t);
  await f.running();
  const leave = await f.worker('old', leaving);
  await assert.rejects(f.call(...Array.from({ length: 49 }, () => () => {}), async () => { await leave(); await f.worker('late', answers('done')); }), NOT_BACK);
  assert.deepEqual(f.asked, Array(50).fill('old'));
});

test('a call that was made again says so too when no worker is expected any more', async t => {
  const f = await fixture(t);
  const leave = await f.worker('old', leaving);
  await assert.rejects(f.call(leave), NOT_BACK);
});

test('a refusal is the worker’s answer, not a reason to ask again', async t => {
  const f = await fixture(t);
  await f.worker('only', (_req, res) => { res.end(JSON.stringify({ error: { message: 'Not yours.' } })); });
  await assert.rejects(f.call(), /Not yours/);
  assert.deepEqual(f.asked, ['only']);
});
