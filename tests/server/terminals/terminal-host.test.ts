import { temporaryFixture, removeTemporaryFixture } from '../../helpers/temporary.js';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, globalAgent, request } from 'node:http';
import { dirname } from 'node:path';
import test, { type TestContext } from 'node:test';
import { startTerminalHost, terminalHostPaths } from '../../../server/terminals/host.js';
import { TerminalHostClient } from '../../../server/terminals/client.js';
import { runnerPaths } from '../../../server/runs/runner-protocol.js';
import { WorkspaceTerminals, type WorkspacePty } from '../../../server/workspace-terminals.js';
import { until } from '../../helpers/until.ts';
import { statusOf } from '../../../shared/errors.js';
import { sseSink } from '../../../server/http/sinks.js';
import { localRelay, serveTerminalSocket } from '../../../server/http/terminal-socket.js';
import { openTerminalSocket, type TerminalConnection } from '../../../client/src/workspace/terminal-connection.js';
import { TypedInput } from '../../../client/src/workspace/terminal-input.js';
import { WebSocket, WebSocketServer } from 'ws';
import type { StreamSink } from '../../../server/streams/sink.js';
import { Writable } from 'node:stream';

class Pty implements WorkspacePty {
  written: string[] = [];
  killed = 0;
  data = new Set<(data: string) => void>();
  exits = new Set<(event: { exitCode: number }) => void>();
  write(data: string) { this.written.push(data); }
  resize() {}
  kill() { this.killed++; }
  onData(listener: (data: string) => void) { this.data.add(listener); return { dispose: () => { this.data.delete(listener); } }; }
  onExit(listener: (event: { exitCode: number }) => void) { this.exits.add(listener); return { dispose: () => { this.exits.delete(listener); } }; }
  output(data: string) { for (const listener of this.data) listener(data); }
}

async function fixture(t: TestContext, options: { idleMs?: number; keepIntervalMs?: number } = {}) {
  const stateDir = await temporaryFixture('tower-terminal-host-');
  const ptys: Pty[] = [];
  const terminals = new WorkspaceTerminals({ keepAliveOnDisconnect: true, env: { SHELL: '/bin/fixture-shell' }, platform: 'darwin', spawnPty: () => { const pty = new Pty(); ptys.push(pty); return pty; } });
  let idle = 0;
  const host = await startTerminalHost({ stateDir, terminals, idleMs: options.idleMs, keepIntervalMs: options.keepIntervalMs, onIdle: options.idleMs === undefined ? undefined : () => { idle++; terminals.dispose(); } });
  const client = new TerminalHostClient({ stateDir, hostEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 500 });
  t.after(async () => { client.dispose(); await host.close(); terminals.dispose(); await removeTemporaryFixture(stateDir); });
  return { stateDir, ptys, terminals, host, client, idle: () => idle };
}

/** Streams one terminal through the client the way the web server does. */
async function stream(client: TerminalHostClient, id: string, until: RegExp): Promise<string> {
  const server = createServer((_req, res) => { void client.attach(id, sseSink(res)).catch(error => { res.writeHead(statusOf(error) || 500); res.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise<string>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: (server.address() as { port: number }).port }, res => {
        let text = '';
        res.on('data', chunk => { text += chunk; if (until.test(text)) { req.destroy(); resolve(text); } });
        res.on('end', () => resolve(text));
      });
      req.on('error', reject);
      req.end();
    });
  } finally { server.closeAllConnections(); server.close(); }
}

test('shells run in the terminal host and replay their output to a reconnecting page', async t => {
  const f = await fixture(t);
  const { id } = await f.client.create('/fixture', 80, 24);
  await f.client.input(id, 'pwd\r');
  assert.deepEqual(f.ptys[0].written, ['pwd\r']);
  f.ptys[0].output('/fixture\r\n');
  assert.match(await stream(f.client, id, /fixture/), /event: output\ndata: \{"data":"\/fixture\\r\\n"\}/);
  await f.client.close(id);
  assert.equal(f.ptys[0].killed, 1);
});

test('the terminal host answers only with its own credential', async t => {
  const f = await fixture(t);
  const paths = await terminalHostPaths(f.stateDir);
  const status = (authorization: string) => new Promise<number>((resolve, reject) => {
    const req = request({ socketPath: paths.socket, method: 'POST', path: '/rpc', headers: { authorization } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject); req.end('{}');
  });
  assert.equal(await status('Bearer wrong'), 403);
  const runnerToken = await readFile((await runnerPaths(f.stateDir)).token, 'utf8').catch(() => 'absent');
  assert.equal(await status(`Bearer ${runnerToken}`), 403, 'the execution worker credential does not open shells');
  assert.equal(await status(`Bearer ${await readFile(paths.token, 'utf8')}`), 200);
});

test('a running host writes its credential again when /tmp cleaning removed it', async t => {
  const f = await fixture(t, { keepIntervalMs: 20 });
  const paths = await terminalHostPaths(f.stateDir);
  const { id } = await f.client.create('/fixture', 80, 24);
  const token = await readFile(paths.token, 'utf8');
  await rm(paths.token);
  await until(() => existsSync(paths.token) && readFileSync(paths.token, 'utf8') === token);
  assert.equal((await stat(paths.token)).mode & 0o777, 0o600);
  await f.client.input(id, 'ls\r');
  assert.deepEqual(f.ptys[0].written, ['ls\r']);
});

/** The host's once-a-second idle check and its clock, faked from before it starts; I/O stays real. */
const fakeIdleClock = (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  /** Moves the clock on by `ms`, then lets the host's check and what it starts run. */
  return async (ms: number) => { t.mock.timers.tick(ms); for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve)); };
};
/**
 * Moves the fake clock on `step` at a time until `done`: a check that found a request still under way is followed by
 * the next one, however long the real requests take. The real deadline only bounds a broken test.
 */
const passUntil = async (pass: (ms: number) => Promise<void>, done: () => boolean, step = 1000) => {
  for (const deadline = performance.now() + 10_000; !done() && performance.now() < deadline;) { await pass(step); await new Promise(resolve => setTimeout(resolve, 2)); }
  assert.ok(done(), `not reached: ${done}`);
};

test('while a host whose files were deleted has not opened them again, its shells are out of reach, not gone', async t => {
  const pass = fakeIdleClock(t);
  const f = await fixture(t);
  const paths = await terminalHostPaths(f.stateDir);
  const { id } = await f.client.create('/fixture', 80, 24);
  const attach = () => stream(f.client, id, /event: output/);
  f.ptys[0].output('before');
  for (const lost of [paths.socket, paths.token, dirname(paths.socket)]) {
    await rm(lost, { recursive: true });
    // Connections kept open from before would still reach it.
    globalAgent.destroy();
    for (const ask of [() => f.client.input(id, 'x'), () => f.client.resize(id, 100, 30), () => f.client.close(id), () => f.client.list(), () => f.client.hostVersion()]) {
      const error = await ask().then(() => undefined, (caught: unknown) => caught) as Error & { disposition?: string };
      assert.deepEqual([statusOf(error), error?.disposition], [503, 'not-admitted'], `${lost}: ${ask}`);
    }
    await assert.rejects(f.client.attach(id, { body: new Writable(), opened: false, open: () => assert.fail('nothing to stream') } as unknown as StreamSink), { kind: 'unavailable', disposition: 'not-admitted' });
    await pass(5000);
    await until(() => existsSync(paths.socket) && existsSync(paths.token));
    await f.client.input(id, 'after');
    assert.deepEqual((await f.client.list())!.map(shell => shell.id), [id]);
    assert.match(await attach(), /before/);
  }
  assert.deepEqual(f.ptys[0].written, ['after', 'after', 'after']);
  assert.equal(f.ptys[0].killed, 0);
  // The host itself says that a shell is gone, and so does the end of the host.
  await assert.rejects(f.client.input('00000000-0000-4000-8000-000000000000', 'x'), { kind: 'not-found' });
  await f.host.close();
  await assert.rejects(f.client.input(id, 'x'), { kind: 'not-found' });
  assert.deepEqual(await f.client.list(), []);
});

test('a command whose end was typed while the host was out of reach does not run without it', async t => {
  const pass = fakeIdleClock(t);
  const f = await fixture(t);
  const paths = await terminalHostPaths(f.stateDir);
  const { id } = await f.client.create('/fixture', 80, 24);
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise<void>(resolve => { for (const client of wss.clients) client.terminate(); wss.close(() => resolve()); }));
  await new Promise(resolve => wss.once('listening', resolve));
  wss.on('connection', ws => serveTerminalSocket(ws, id, localRelay(f.client), () => true));
  const typed = new TypedInput();
  let ready = 0, gone = 0;
  const lost: boolean[] = [];
  const connect = () => {
    const connection: TerminalConnection = openTerminalSocket(`ws://127.0.0.1:${(wss.address() as { port: number }).port}/`, 'fixture', undefined, { ready: () => { ready++; typed.listening(connection); }, output: () => {}, exit: () => {}, refused: () => {},
      gone: () => { gone++; }, lost: (_opened, undelivered) => { lost.push(undelivered); typed.lost(undelivered); } }, { create: url => new WebSocket(url) as unknown as globalThis.WebSocket });
  };
  connect();
  await until(() => ready === 1);
  typed.type('git push ');
  await until(() => f.ptys[0].written.length === 1);
  await rm(dirname(paths.socket), { recursive: true });
  // A request connection kept open from before would still reach it; the shell's output goes on.
  for (const socket of Object.values(globalAgent.freeSockets).flat()) socket!.destroy();
  typed.type('-n');
  await until(() => lost.length === 1);
  await pass(5000);
  await until(() => existsSync(paths.socket) && existsSync(paths.token));
  typed.type('\r');
  connect();
  await until(() => ready === 2);
  typed.type('\x03');
  await until(() => f.ptys[0].written.length > 1);
  assert.deepEqual(f.ptys[0].written, ['git push ', '\x03']);
  assert.deepEqual([lost, gone, f.ptys[0].killed], [[true], 0, 0]);
});

test('a web that lets go of the host does not call its shells gone', async t => {
  const f = await fixture(t);
  const { id } = await f.client.create('/fixture', 80, 24);
  f.client.dispose();
  const sink = { body: new Writable(), opened: false, open: () => assert.fail('nothing to stream') } as unknown as StreamSink;
  await assert.rejects(f.client.attach(id, sink), { kind: 'unavailable' });
});

test('the terminal host leaves once no shell is open and no page has called for a while', async t => {
  const pass = fakeIdleClock(t);
  const f = await fixture(t, { idleMs: 0 });
  const { id } = await f.client.create('/fixture', 80, 24);
  await pass(1200);
  assert.equal(f.idle(), 0, 'an open shell keeps its host');
  await f.client.close(id);
  await passUntil(pass, () => f.idle() === 1);
});

test('asking a terminal host its version or its shells never keeps it from leaving', async t => {
  const pass = fakeIdleClock(t);
  const f = await fixture(t, { idleMs: 300 });
  const { id } = await f.client.create('/fixture', 80, 24);
  await f.client.close(id);
  // A page and its controllers look every few seconds; that is not using a shell.
  const looking = setInterval(() => { void f.client.hostVersion().catch(() => {}); void f.client.list().catch(() => {}); }, 50);
  t.after(() => clearInterval(looking));
  await passUntil(pass, () => f.idle() === 1, 50);
});

test('the ping before opening a shell keeps an idle host for it', async t => {
  const pass = fakeIdleClock(t);
  const f = await fixture(t, { idleMs: 400 });
  const call = (f.client as unknown as { call: (method: string, args?: unknown[]) => Promise<unknown> }).call.bind(f.client);
  await pass(700);
  await call('ping', ['opening']);
  // The check a second after the start comes 300 ms after the ping: too soon.
  await pass(300);
  assert.equal(f.idle(), 0, 'not idle for long enough since the opening ping');
  await passUntil(pass, () => f.idle() === 1);
});

test('a terminal host says its revision, and one with this revision needs no restart for an update', async t => {
  const { TERMINAL_HOST_REVISION } = await import('../../../server/terminals/host.js');
  const f = await fixture(t);
  assert.equal(f.client.hostCurrent(), undefined, 'not known before it answered');
  await f.client.displayVersion();
  assert.equal(f.client.hostCurrent(), true);
  assert.ok(Number.isInteger(TERMINAL_HOST_REVISION) && TERMINAL_HOST_REVISION >= 1);
  // A host from before revisions answered without one: it is older than every revision.
  (f.client as unknown as { seen: { token: string; version: string } }).seen = { token: 'x', version: '1.0.0' };
  assert.equal(f.client.hostCurrent(), false);
});

test('the worker credential cannot reach shells and the terminal credential cannot reach the worker', async t => {
  const f = await fixture(t);
  const { RunManager } = await import('../runs/sql-fixture.js');
  const { startRunnerHost } = await import('../../../server/runs/worker-host.js');
  const { EventEmitter } = await import('node:events');
  const runs = new RunManager({ stateDir: f.stateDir, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => undefined });
  await runs.start();
  const sessions = Object.assign(new EventEmitter(), { list: () => [] }) as unknown as import('../../../server/sessions/service.js').SessionService;
  const worker = await startRunnerHost({ stateDir: f.stateDir, sessions, runs });
  t.after(async () => { await worker.close(); await runs.close(); });
  const runner = await runnerPaths(f.stateDir);
  const terminal = await terminalHostPaths(f.stateDir);
  const status = (socketPath: string, token: string) => new Promise<number>((resolve, reject) => {
    const req = request({ socketPath, method: 'POST', path: '/rpc', headers: { authorization: `Bearer ${token}` } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on('error', reject); req.end('{}');
  });
  const [runnerToken, terminalToken] = await Promise.all([readFile(runner.token, 'utf8'), readFile(terminal.token, 'utf8')]);
  assert.notEqual(runnerToken, terminalToken);
  assert.equal(await status(terminal.socket, runnerToken), 403);
  assert.equal(await status(runner.socket, terminalToken), 403);
});

test('the version shown on the page asks a terminal host once, so looking never keeps it alive', async t => {
  const f = await fixture(t);
  const asked: string[] = [];
  const exchange = (f.client as unknown as { exchange: (method: string, args?: unknown[]) => Promise<unknown> }).exchange.bind(f.client);
  (f.client as unknown as { exchange: typeof exchange }).exchange = (method, args) => { asked.push(method); return exchange(method, args); };
  const version = await f.client.displayVersion();
  assert.match(version ?? '', /^\d+\.\d+\.\d+/);
  for (let index = 0; index < 3; index++) assert.equal(await f.client.displayVersion(), version);
  assert.deepEqual(asked, ['ping'], 'one request, then what its reply said');
  // A host that crashed leaves its credential file behind; it no longer listens, so it shows as not running.
  const token = await readFile((await terminalHostPaths(f.stateDir)).token, 'utf8');
  await f.host.close();
  await writeFile((await terminalHostPaths(f.stateDir)).token, token, { mode: 0o600 });
  assert.equal(await f.client.displayVersion(), null, 'a host that left shows as not running, without asking');
  assert.deepEqual(asked, ['ping']);
});

test('the terminal client reads host failures as before: absent host, old host, unknown shell, refusals and replies', async t => {
  const { errorStatus } = await import('../../../server/http/requests.js');
  const { RUNNER_PROTOCOL } = await import('../../../server/runs/runner-protocol.js');
  const { chmod } = await import('node:fs/promises');
  const stateDir = await temporaryFixture('tower-terminal-client-');
  const paths = await terminalHostPaths(stateDir);
  const plain = new TerminalHostClient({ stateDir, hostEntry: '/nonexistent/must-not-spawn.js', startupTimeoutMs: 200 });
  let answer: { status: number; body?: unknown } = { status: 200 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (answer.status !== 200) { res.writeHead(answer.status); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ protocol: RUNNER_PROTOCOL, stateDir: paths.stateDir, instance: 'i', version: '1', ...answer.body as object }));
    });
  });
  t.after(async () => {
    server.closeAllConnections(); server.close(); plain.dispose();
    // Its runner folder is found before the state goes: finding it makes the state folder again.
    const runner = (await runnerPaths(stateDir)).directory;
    await removeTemporaryFixture(stateDir); await rm(runner, { recursive: true, force: true });
  });
  const failed = async (work: Promise<unknown>) => { const error = await work.then(() => undefined, (caught: unknown) => caught) as Error & { hostAbsent?: boolean }; return { status: errorStatus(error), message: error.message, hostAbsent: error.hostAbsent }; };
  /** An event-stream sink as the web server gives one: what was written to it, and how often its head was written. */
  const fakeSink = () => {
    const written: string[] = [];
    let opened = false; let heads = 0;
    const body = new Writable({ write(chunk, _encoding, done) { written.push(String(chunk)); done(); } });
    const sink: StreamSink = { body, get opened() { return opened; }, open() { opened = true; heads++; }, refuse() { throw new Error('a terminal stream is never refused'); }, cutOff() { throw new Error('a terminal stream is never cut off'); } };
    return { sink, written, heads: () => heads };
  };

  // No host: list is empty, and every shell is gone with it.
  assert.deepEqual(await plain.list(), []);
  for (const ask of [() => plain.input('a', 'x'), () => plain.resize('a', 80, 24), () => plain.close('a')]) assert.deepEqual(await failed(ask()), { status: 404, message: '터미널을 찾을 수 없습니다. 새 터미널을 여세요.', hostAbsent: undefined });
  const unanswered = fakeSink();
  assert.deepEqual(await failed(plain.attach('a', unanswered.sink)), { status: 404, message: '터미널을 찾을 수 없습니다. 새 터미널을 여세요.', hostAbsent: undefined });
  assert.deepEqual([unanswered.heads(), unanswered.written], [0, []], 'nothing is written to a sink the host could not serve');
  assert.equal(await plain.hostVersion(), null);
  assert.equal(await plain.displayVersion(), null);

  // A host that answers.
  await writeFile(paths.token, 'a'.repeat(64), { mode: 0o600 }); await chmod(paths.token, 0o600);
  await new Promise<void>(resolve => server.listen(paths.socket, resolve));
  answer = { status: 200, body: { error: { message: 'Unknown method.', statusCode: 400 } } };
  assert.equal(await plain.list(), undefined, 'a host too old to list answers 400');
  answer = { status: 200, body: { error: { message: 'Unknown terminal.', statusCode: 404 } } };
  assert.deepEqual(await failed(plain.input('c', 'x')), { status: 404, message: 'Unknown terminal.', hostAbsent: undefined });
  for (const statusCode of [409, 599, 0]) {
    answer = { status: 200, body: { error: { message: `m${statusCode}`, statusCode } } };
    assert.deepEqual(await failed(plain.input('d', 'x')), { status: statusCode, message: `m${statusCode}`, hostAbsent: undefined }, String(statusCode));
  }
  answer = { status: 403 };
  assert.deepEqual(await failed(plain.input('e', 'x')), { status: 503, message: 'The terminal host refused the request.', hostAbsent: undefined });
  answer = { status: 500 };
  assert.deepEqual(await failed(plain.input('e', 'x')), { status: 500, message: 'The terminal host refused the request.', hostAbsent: undefined });
  answer = { status: 200, body: { result: 'ok' } };
  assert.equal(await plain.hostVersion(), '1');
});
