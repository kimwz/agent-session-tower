import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import fs, { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer, request, type ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer as createListener } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Endpoint } from '../../../server/ipc/host.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.ts';
import { send, vanish } from './fixtures/hosts.ts';

const CREDENTIAL = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const mode = (path: string) => statSync(path).mode & 0o777;

/** An open endpoint in a folder of its own. It looks after its files only when the test says so (`look`), or every `intervalMs`. */
async function endpoint(t: TestContext, intervalMs = 60 * 60_000) {
  const stateDir = await temporaryFixture('tower-endpoint-');
  const paths = await runnerPaths(stateDir);
  const logged: string[] = [];
  t.mock.method(console, 'error', (line: string) => { logged.push(line); });
  const streams: ServerResponse[] = [];
  const server = createServer((req, res) => { if (req.url === '/stream') { streams.push(res); res.write('one '); } else res.end('answered'); });
  const made = new Endpoint(server, paths, CREDENTIAL);
  t.after(async () => { await made.close(); await removeTemporaryFixture(stateDir); });
  await made.open(intervalMs);
  return { ...paths, made, logged, streams, look: () => (made as unknown as { look(): Promise<void> }).look(),
    vanish: () => vanish(paths.directory),
    answers: () => send(paths.socket, undefined, {}).then(reply => reply.text, (error: NodeJS.ErrnoException) => error.code) };
}
/** Replaces one file operation until the test ends or `restore` is called. */
function patch<Name extends 'writeFile' | 'link'>(t: TestContext, name: Name, replacement: (original: typeof fs[Name]) => unknown) {
  const mocked = t.mock.method(fs, name, replacement(fs[name]) as never); syncBuiltinESMExports();
  const restore = () => { mocked.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test('files older than an hour are touched so /tmp cleaners keep them', async t => {
  const f = await endpoint(t, 5);
  const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
  await utimes(f.token, old, old);
  await utimes(f.socket, old, old);
  const fresh = (path: string) => { const info = statSync(path); return Date.now() - info.mtimeMs < 60_000 && Date.now() - info.atimeMs < 60_000; };
  await until(() => fresh(f.token) && fresh(f.socket));
});

test('nothing is written once closed, and a credential of another process is not this host’s to remove', async t => {
  const f = await endpoint(t, 5);
  await rm(f.token);
  await until(() => readFile(f.token, 'utf8').then(text => text === CREDENTIAL, () => false));
  clearInterval((f.made as unknown as { timer: ReturnType<typeof setInterval> }).timer);
  await f.look();
  await writeFile(f.token, OTHER, { mode: 0o600 });
  await f.made.close();
  assert.deepEqual(await readdir(f.directory), ['token']);
  await rm(f.token);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(await readdir(f.directory), []);
});

test('a credential that is not its own beside its own socket is replaced, however often that takes', async t => {
  const f = await endpoint(t);
  // What a process that held the path left: its socket is gone, its credential is not, and the disk is full.
  await rm(f.socket); await writeFile(f.token, OTHER, { mode: 0o600 });
  const restore = patch(t, 'writeFile', () => async () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
  await f.look(); await f.look();
  assert.equal(await f.answers(), 'answered');
  assert.equal(await readFile(f.token, 'utf8'), OTHER);
  restore();
  await f.look();
  assert.equal(await readFile(f.token, 'utf8'), CREDENTIAL, 'every web was refused until then');
  assert.deepEqual((await readdir(f.directory)).sort(), ['rpc.sock', 'token']);
});

test('closing waits for a credential being written, so it never lands after the files were removed', async t => {
  const f = await endpoint(t);
  let finish!: () => void;
  const writing = new Promise<void>(resolve => { finish = resolve; });
  const started = new Promise<void>(resolve => {
    patch(t, 'writeFile', original => async (...args: Parameters<typeof original>) => { resolve(); await writing; await original(...args); });
  });
  await rm(f.token);
  const looked = f.look();
  await started;
  let closed = false;
  const closing = f.made.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(closed, false, 'closing waits for the write underway');
  finish();
  await Promise.all([looked, closing]);
  assert.deepEqual(await readdir(f.directory), []);
});

test('a credential that could not be written whole is never published, and a later check writes it', async t => {
  const f = await endpoint(t);
  const restore = patch(t, 'writeFile', original => async (path: string, data: string, options: object) => {
    await original(path, data.slice(0, 10), options); throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  });
  await rm(f.token);
  await f.look(); await f.look();
  assert.deepEqual(await readdir(f.directory), ['rpc.sock'], 'neither half a credential nor its draft');
  assert.equal(f.logged.length, 1, 'a failing streak is said once');
  restore();
  await f.look();
  assert.equal(await readFile(f.token, 'utf8'), CREDENTIAL);
});

test('a socket or a whole folder that vanished comes back with the same credential, and open connections go on', async t => {
  const f = await endpoint(t);
  let heard = '';
  const listening = request({ socketPath: f.socket, path: '/stream', agent: false }, res => { res.on('data', chunk => { heard += String(chunk); }); });
  listening.on('error', () => {}); listening.end();
  await until(() => heard === 'one ');
  for (const lose of [() => rm(f.socket), f.vanish, f.vanish]) {
    await lose();
    assert.equal(await f.answers(), 'ENOENT');
    await f.look();
    assert.equal(await f.answers(), 'answered');
    assert.equal(await readFile(f.token, 'utf8'), CREDENTIAL);
    assert.deepEqual([f.directory, f.socket, f.token].map(mode), [0o700, 0o600, 0o600]);
    assert.deepEqual((await readdir(f.directory)).sort(), ['rpc.sock', 'token']);
  }
  assert.equal(f.logged.length, 3);
  f.streams[0].write('two');
  await until(() => heard === 'one two');
  // Closing ends the connections made since as well, also one that sent nothing.
  const idle = connect(f.socket); idle.on('error', () => {});
  const ended = new Promise(resolve => idle.once('close', resolve));
  await new Promise<void>(resolve => idle.once('connect', () => resolve()));
  await f.made.close(); await ended;
  assert.deepEqual(await readdir(f.directory), []);
});

test('a socket that could not be put back is tried again, and so is a credential that did not follow it', async t => {
  const f = await endpoint(t);
  let refused = f.socket;
  patch(t, 'link', original => async (from: string, to: string) => {
    if (to === refused) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    await original(from, to);
  });
  await f.vanish();
  await f.look();
  assert.deepEqual(await readdir(f.directory), [], 'nothing is left of the attempt');
  refused = f.token;
  await f.look();
  assert.equal(await f.answers(), 'answered');
  assert.deepEqual(await readdir(f.directory), ['rpc.sock']);
  refused = '';
  await f.look();
  assert.equal(await readFile(f.token, 'utf8'), CREDENTIAL);
});

test('a folder that others can enter is not used; once it is this user’s alone, the files come back', async t => {
  const f = await endpoint(t);
  await f.vanish();
  await mkdir(f.directory, { mode: 0o755 });
  await f.look();
  assert.deepEqual(await readdir(f.directory), []);
  assert.match(f.logged[0], /could not be kept in place/);
  await fs.chmod(f.directory, 0o700);
  await f.look();
  assert.equal(await f.answers(), 'answered');
});

test('a path another listener holds is left alone with its credential, until nobody listens there any more', async t => {
  const f = await endpoint(t);
  const other = createListener(connection => { connection.end(); });
  await new Promise<void>(resolve => other.listen(`${f.socket}.other`, resolve));
  t.after(() => { other.close(); });
  await rename(`${f.socket}.other`, f.socket);
  await writeFile(f.token, OTHER, { mode: 0o600 });
  const { ino } = await stat(f.socket);
  await f.look(); await f.look();
  assert.equal((await stat(f.socket)).ino, ino);
  assert.equal(await readFile(f.token, 'utf8'), OTHER);
  assert.deepEqual((await readdir(f.directory)).sort(), ['rpc.sock', 'token']);
  // It ends without its files, as a killed process does: they are nobody's, and this host still has its lock.
  await new Promise(resolve => other.close(resolve));
  assert.equal(await f.answers(), 'ECONNREFUSED');
  await f.look();
  assert.equal(await f.answers(), 'answered');
  assert.equal(await readFile(f.token, 'utf8'), CREDENTIAL);
});

test('a host that ends while another one holds its path leaves that one its files', async t => {
  const f = await endpoint(t);
  const other = createListener(connection => { connection.end(); });
  await new Promise<void>(resolve => other.listen(`${f.socket}.other`, resolve));
  t.after(() => { other.close(); });
  await rename(`${f.socket}.other`, f.socket);
  await writeFile(f.token, OTHER, { mode: 0o600 });
  await f.made.close();
  assert.deepEqual((await readdir(f.directory)).sort(), ['rpc.sock', 'token']);
  assert.equal(await readFile(f.token, 'utf8'), OTHER);
});
