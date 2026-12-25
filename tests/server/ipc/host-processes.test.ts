import assert from 'node:assert/strict';
import childProcess, { type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { globalAgent } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { MasterCheckpoint } from '../../../shared/master.js';
import { MasterClient } from '../../../server/master/client.js';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { TerminalHostClient } from '../../../server/terminals/client.js';
import { startTerminalHost } from '../../../server/terminals/host.js';
import { TurnHostClient } from '../../../server/turns/client.js';
import { WorkspaceTerminals } from '../../../server/workspace-terminals.js';
import { ownChild, readLines } from '../../helpers/child-processes.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { until } from '../../helpers/until.ts';
import { filesOf, follow, HOSTS, send, vanish, WEB } from './fixtures/hosts.ts';

/** The hosts as processes of their own, started by this build's web side: no Claude Code, Codex or account is reached. */
const SERVER = fileURLToPath(new URL('../../../server/index.ts', import.meta.url));
/** The product worker with nothing of it replaced, and one whose turn runs a fake provider. */
const WORKER = fileURLToPath(new URL('../runs/fixtures/storage-diagnostic-worker.ts', import.meta.url));
const TURN_WORKER = fileURLToPath(new URL('../runs/fixtures/durable-process.ts', import.meta.url));
/** Hosts look after their files every 5 s; this only bounds a broken test. */
const LIMIT = 60_000;
const there = (path: string) => stat(path).then(info => info, () => undefined);

async function machine(t: TestContext, workerEntry = WORKER) {
  const directory = await temporaryFixture('tower-host-process-');
  // Registered before any child: it runs once every process of the test has ended.
  const stateDir = join(directory, 'state');
  for (const name of ['home', 'codex', 'claude', 'state']) await mkdir(join(directory, name));
  const children: ChildProcess[] = [];
  const lets: Array<() => unknown> = [];
  t.after(async () => {
    for (const letGo of lets) await letGo();
    // The web side let go of them, so waiting for one to end has to hold this process again.
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.ref(); child.kill('SIGKILL'); await once(child, 'close'); }
    await removeTemporaryFixture(directory);
  });
  // What the web side starts is a real process of this test's own home, and stays known here though it is detached.
  const real = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: SpawnOptions) => {
    const child = real(file, args, { ...options, env: { ...process.env, HOME: join(directory, 'home'), CODEX_HOME: join(directory, 'codex'), CLAUDE_CONFIG_DIR: join(directory, 'claude'),
      SHELL: '/bin/sh', FIXTURE_PROVIDER: 'codex', FIXTURE_ROOT: directory } });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const web = {
    'execution worker': () => {
      const client = new DurableRunManager({ stateDir, workerEntry, pollMs: 10, startupTimeoutMs: LIMIT }); lets.push(() => client.close());
      const host = () => (client as unknown as { snapshot: { instance: string } }).snapshot.instance;
      return { client, start: async () => { await client.start(); return host(); }, host: async () => host() };
    },
    'terminal host': () => {
      const client = new TerminalHostClient({ stateDir, hostEntry: SERVER, startupTimeoutMs: LIMIT });
      // Its shells first: they would outlive a host that is killed.
      lets.push(async () => { await Promise.all((await client.list().catch(() => []) ?? []).map(shell => client.close(shell.id).catch(() => {}))); client.dispose(); });
      const host = async () => (await client.list())!.map(shell => shell.id).sort().join();
      return { client, start: () => client.create(directory, 80, 24).then(() => undefined), host };
    },
    'master host': () => {
      const client = new MasterClient({ stateDir, credentials: () => WEB, hostEntry: SERVER, startupTimeoutMs: LIMIT }); lets.push(() => client.dispose());
      const host = async () => (await client.call('checkpoint') as MasterCheckpoint).epoch;
      return { client, start: host, host };
    },
    'turn host': () => {
      // Two starts of the same worker, as the turns of one are: the tool port tells one host from another.
      const client = new TurnHostClient({ stateDir, instance: 'worker', hostEntry: SERVER, startupTimeoutMs: LIMIT }); lets.push(() => client.dispose());
      const host = async () => String((await client.open()).toolPort);
      return { client, start: host, host };
    },
  };
  return { directory, stateDir, children, web, running: () => children.filter(child => child.exitCode === null && child.signalCode === null) };
}

for (const { name } of HOSTS) {
  test(`${name}: two webs that start it at once end up with the same one`, { timeout: 2 * LIMIT }, async t => {
    const f = await machine(t);
    const webs = [0, 1].map(() => f.web[name as keyof typeof f.web]());
    await Promise.all(webs.map(web => web.start()));
    assert.equal(f.children.length, 2, 'neither saw a host, so each started one');
    await until(() => f.running().length === 1, LIMIT);
    const [first, second] = await Promise.all(webs.map(web => web.host()));
    assert.ok(first);
    assert.equal(first, second);
  });
}

/** Those a page works with; the turn host keeps its files by the same code. */
const PAGE_HOSTS = HOSTS.slice(0, 3);
test('all three open again after their sockets or their whole folder are deleted, and their work goes on', { timeout: 2 * LIMIT }, async t => {
  const f = await machine(t, TURN_WORKER);
  const files = await Promise.all(PAGE_HOSTS.map(host => filesOf(host, f.stateDir)));
  // Work underway in each: a turn that waits for an approval, a shell being watched, and a page following the master.
  const worker = f.web['execution worker'](), shells = f.web['terminal host'](), master = f.web['master host']();
  const instance = await worker.start(); await shells.start();
  const { epoch, seq } = await master.client.call('checkpoint') as MasterCheckpoint;
  const hosts = [...f.children];
  const run = await worker.client.enqueue(worker.client.sessionList()[0].id, 'approval-while-files-vanish');
  const waiting = () => worker.client.list().find(value => value.id === run.id);
  await until(() => waiting()?.approvals?.length, LIMIT);
  const shell = await shells.host();
  const credentials = await Promise.all(files.map(({ token }) => readFile(token, 'utf8')));
  const watched = follow(t, files[1].socket, credentials[1], `/terminals/${shell}/events`);
  const page = follow(t, files[2].socket, credentials[2], `/events?${new URLSearchParams({ epoch, after: String(seq) })}`);
  await until(() => watched().includes('event: ') && page().includes(': connected'), LIMIT);

  let round = 0;
  for (const lost of [() => Promise.all(files.map(({ socket }) => rm(socket))), () => vanish(files[0].directory)]) {
    round++;
    // Held still, so it cannot open its files again before the page asks: its shell is out of reach meanwhile, not gone.
    hosts[1].kill('SIGSTOP');
    await lost();
    globalAgent.destroy();
    for (const ask of [() => shells.client.input(shell, 'x'), () => shells.client.list()]) await assert.rejects(ask(), { kind: 'unavailable', disposition: 'not-admitted' });
    hosts[1].kill('SIGCONT');
    for (const [index, { directory, socket, token }] of files.entries()) {
      await until(async () => await there(socket) && await there(token), LIMIT);
      assert.equal(await readFile(token, 'utf8'), credentials[index]);
      const { asked, answers } = PAGE_HOSTS[index];
      const reply = await send(socket, `Bearer ${credentials[index]}`, { protocol: 1, ...asked, ...(index === 2 ? { web: WEB } : {}) });
      assert.equal(reply.status, 200);
      assert.equal(JSON.parse(reply.text).protocol, answers.protocol);
      assert.deepEqual(await Promise.all([directory, socket, token].map(async path => (await stat(path)).mode & 0o777)), [0o700, 0o600, 0o600]);
    }
    // The same hosts with the same work, and what was open before never broke.
    assert.equal(await worker.host(), instance);
    assert.equal(waiting()?.status, 'running');
    assert.equal(await shells.host(), shell);
    await shells.client.input(shell, `echo tower-$((${round}+100))\n`);
    await until(() => watched().includes(`tower-${100 + round}`), LIMIT);
    await master.client.call('settings', { body: { voice: { endSilenceMs: 1400 + round } } });
    await until(() => page().includes(`"endSilenceMs":${1400 + round}`), LIMIT);
    assert.equal((await master.client.call('checkpoint') as MasterCheckpoint).epoch, epoch);
  }

  const { approvals } = waiting()!;
  await worker.client.respondToApproval(run.id, approvals![0].id, 'allow');
  await until(() => waiting()?.status === 'completed', LIMIT);
  assert.equal((await readFile(join(f.directory, 'provider-pids.jsonl'), 'utf8')).trim().split('\n').length, 1, 'the turn was never started again');
  // A web that saw no host may have started one: the lock is still held, so it left at once.
  await until(() => f.running().length === hosts.length, LIMIT);
  assert.deepEqual(f.running(), hosts);
  // Killed, it leaves its files and its lock behind: now its shells are gone.
  await shells.client.close(shell);
  hosts[1].kill('SIGKILL');
  await until(() => !f.running().includes(hosts[1]), LIMIT);
  await assert.rejects(shells.client.input(shell, 'x'), { kind: 'not-found' });
  assert.deepEqual(await shells.client.list(), []);
});

test('a path another live process holds is left to it, and taken back once that process ended', { timeout: LIMIT }, async t => {
  const directory = await temporaryFixture('tower-host-process-');
  const terminals = new WorkspaceTerminals({ keepAliveOnDisconnect: true });
  t.after(() => removeTemporaryFixture(directory));
  t.mock.method(console, 'error', () => {});
  const files = await filesOf(HOSTS[1], directory);
  const start = async () => {
    const host = await startTerminalHost({ stateDir: directory, terminals, keepIntervalMs: 20 });
    t.after(async () => { await host.close(); terminals.dispose(); });
    return host;
  };
  /** Another process that listens at the host's path with a credential of its own; `asked` counts who connected. */
  const take = async () => {
    const child = childProcess.spawn(process.execPath, ['-e', `require('node:net').createServer(c => { console.log('asked'); c.destroy(); }).listen(process.argv[1], () => console.log('listening'))`, `${files.socket}.other`], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    ownChild(t, child, closed);
    const lines: string[] = [];
    readLines(child.stdout!, line => { lines.push(line); });
    await until(() => lines.includes('listening'));
    await rename(`${files.socket}.other`, files.socket);
    const { ino } = await stat(files.socket);
    // Its credential comes once the host has met it there: beside its own socket the host takes back any other credential.
    await until(() => lines.includes('asked'));
    await writeFile(files.token, 'c'.repeat(64), { mode: 0o600 });
    return { kill: async () => { child.kill('SIGKILL'); await closed; },
      asked: () => lines.length - 1,
      untouched: async () => { assert.equal((await stat(files.socket)).ino, ino); assert.equal(await readFile(files.token, 'utf8'), 'c'.repeat(64)); } };
  };

  const host = await start();
  const credential = await readFile(files.token, 'utf8');
  const other = await take();
  await until(() => other.asked() >= 3);
  await other.untouched();
  await other.kill();
  // Its files stay behind with nobody listening, as those of any killed process.
  await until(async () => await readFile(files.token, 'utf8').catch(() => '') === credential);
  assert.equal((await send(files.socket, `Bearer ${credential}`, { protocol: 1, ...HOSTS[1].asked })).status, 200);

  const next = await take();
  await until(() => next.asked() >= 1);
  await host.close();
  await next.untouched();
});
