import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import { acquireStateLock } from '../../../server/instance/state-lock.js';
import { hostAbsent } from '../../../server/ipc/client.js';
import { statusOf } from '../../../shared/errors.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { filesOf, HOSTS, send } from './fixtures/hosts.ts';

/** What every build of the web, the execution worker and the local hosts relies on, whichever is the newer one. */
async function state(t: TestContext) {
  const stateDir = await temporaryFixture('tower-host-contract-');
  const steps: Array<() => unknown> = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); await removeTemporaryFixture(stateDir); });
  return { stateDir, after: (step: () => unknown) => { steps.push(step); } };
}

for (const kind of HOSTS) {
  test(`${kind.name}: an older web finds it where it always was, and is answered as before`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    const host = await kind.start(f.stateDir); f.after(() => host.close());
    assert.equal((await stat(files.directory)).mode & 0o777, 0o700);
    assert.equal((await stat(files.socket)).mode & 0o777, 0o600);
    assert.equal((await stat(files.token)).mode & 0o777, 0o600);
    const token = await readFile(files.token, 'utf8');
    assert.match(token, /^[a-f\d]{64}$/);
    const { status, text } = await send(files.socket, `Bearer ${token}`, { protocol: 1, ...kind.asked });
    assert.equal(status, 200);
    const reply = JSON.parse(text) as Record<string, unknown>;
    assert.equal(reply.stateDir, files.canonical);
    for (const [key, value] of Object.entries(kind.answers)) assert.deepEqual(reply[key], value, key);
    const refused = JSON.parse((await send(files.socket, `Bearer ${token}`, { protocol: 2, ...kind.asked })).text) as { error?: { statusCode: number } };
    assert.equal(refused.error?.statusCode, 409, 'another protocol is refused in the reply, not by the connection');
    assert.deepEqual(await send(files.socket, `Bearer ${token}`, { protocol: 1, ...kind.asked }, '/other'), { status: 404, text: '' });
    await host.close();
    assert.deepEqual(await readdir(files.directory), [], 'a host that ends takes its files with it');
  });

  test(`${kind.name}: without its own credential nothing is answered`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    // A crashed host leaves these behind: they are replaced, and its credential opens nothing.
    await mkdir(files.directory, { mode: 0o700 });
    await writeFile(files.socket, ''); await writeFile(files.token, 'd'.repeat(64), { mode: 0o600 });
    const host = await kind.start(f.stateDir); f.after(() => host.close());
    const token = await readFile(files.token, 'utf8');
    const body = { protocol: 1, ...kind.asked };
    for (const authorization of [undefined, '', 'Bearer ', `Bearer ${'d'.repeat(64)}`, `Bearer ${token}0`, token, `bearer ${token}`]) {
      assert.deepEqual(await send(files.socket, authorization, body), { status: 403, text: '' }, String(authorization));
    }
    assert.equal((await send(files.socket, `Bearer ${token}`, body)).status, 200);
  });

  test(`${kind.name}: a second one started while it runs leaves without touching it`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    const release = await acquireStateLock(files.runtime, 0); f.after(release);
    await mkdir(files.directory, { mode: 0o700 });
    await writeFile(files.socket, 'socket of the first'); await writeFile(files.token, 'token of the first', { mode: 0o600 });
    await kind.run(f.stateDir);
    assert.equal(await readFile(files.socket, 'utf8'), 'socket of the first');
    assert.equal(await readFile(files.token, 'utf8'), 'token of the first');
    assert.deepEqual((await readdir(files.directory)).sort(), [kind.files.socket, kind.files.token].sort());
  });

  test(`${kind.name}: the web asks an older one as before, and only with a private credential`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    const asked: unknown[] = [];
    const older = createServer((req, res) => {
      let text = '';
      req.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => {
        asked.push({ method: req.method, url: req.url, authorization: req.headers.authorization, type: req.headers['content-type'], length: Number(req.headers['content-length']) === Buffer.byteLength(text), body: JSON.parse(text) });
        // Only what the oldest builds still met say of themselves.
        res.end(JSON.stringify({ protocol: 1, stateDir: files.canonical, instance: 'older', version: '1.181.0', result: [],
          snapshot: { instance: 'older', version: '1.181.0', revision: 1, runs: [], sessions: [], nativeIds: {}, settled: [], autoPrompts: [] } }));
      });
    });
    await mkdir(files.directory, { mode: 0o700 });
    await new Promise<void>((resolve, reject) => { older.once('error', reject); older.listen(files.socket, resolve); });
    f.after(() => new Promise(resolve => { older.close(resolve); older.closeAllConnections(); }));
    const failed = async () => {
      const web = kind.web(f.stateDir);
      try { return await web.ask().then(() => assert.fail('nothing may be asked'), (error: Error) => ({ status: statusOf(error), message: error.message })); } finally { await web.close(); }
    };
    assert.equal((await failed()).status, kind.absent, 'no credential: no host runs');
    for (const [content, mode] of [['c'.repeat(64), 0o640], ['c'.repeat(63), 0o600]] as const) {
      await writeFile(files.token, content); await chmod(files.token, mode);
      assert.match((await failed()).message, /^Invalid (runner|terminal host|master host|turn host) credentials\.$/);
      await rm(files.token);
    }
    assert.deepEqual(asked, [], 'nothing was sent without a credential of this user alone');
    await writeFile(files.token, 'c'.repeat(64), { mode: 0o600 });
    const web = kind.web(f.stateDir); f.after(() => web.close());
    await web.ask();
    assert.deepEqual(asked[0], { method: 'POST', url: '/rpc', authorization: `Bearer ${'c'.repeat(64)}`, type: 'application/json', length: true, body: { protocol: 1, ...kind.sent } });
  });

  test(`${kind.name}: one that runs without its files is out of reach, not gone`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    const failed = async () => {
      const web = kind.web(f.stateDir);
      try { return await web.ask().then(() => assert.fail('nobody listens'), (error: Error & { disposition?: string }) => ({ status: statusOf(error), disposition: error.disposition, absent: hostAbsent(error) })); } finally { await web.close(); }
    };
    const away = { status: 503, disposition: 'not-admitted', absent: false };
    const release = await acquireStateLock(files.runtime, 0); f.after(release);
    assert.deepEqual(await failed(), away, 'neither socket nor credential');
    await mkdir(files.directory, { mode: 0o700, recursive: true });
    await writeFile(files.token, 'c'.repeat(64), { mode: 0o600 });
    assert.deepEqual(await failed(), away, 'no socket');
    await release();
    assert.equal((await failed()).status, kind.absent, 'nobody runs');
  });

  test(`${kind.name}: a request it refuses at the door was not taken`, async t => {
    const f = await state(t);
    const files = await filesOf(kind, f.stateDir);
    const ending = createServer((req, res) => { req.resume(); res.writeHead(403).end(); });
    await mkdir(files.directory, { mode: 0o700 });
    await writeFile(files.token, 'c'.repeat(64), { mode: 0o600 });
    await new Promise<void>((resolve, reject) => { ending.once('error', reject); ending.listen(files.socket, resolve); });
    f.after(() => new Promise(resolve => { ending.close(resolve); ending.closeAllConnections(); }));
    const web = kind.web(f.stateDir); f.after(() => web.close());
    const error = await web.ask().then(() => assert.fail('it is refused'), (caught: Error & { sent?: boolean }) => caught);
    assert.equal(statusOf(error), 503);
    assert.notEqual(error.sent, true);
  });
}
