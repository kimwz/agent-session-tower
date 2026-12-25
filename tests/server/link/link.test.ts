import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { connect as tlsConnect } from 'node:tls';
import { connect, type Socket } from 'node:net';
import { ControllerLinks } from '../../../server/link/controller.js';
import { NodeLinks, type NodeLinkOptions } from '../../../server/link/node.js';
import type { UpdateStatus } from '../../../shared/link.js';
import { loadLinkIdentity, type LinkIdentity } from '../../../server/link/identity.js';
import { decodeJoinCode, encodeJoinCode } from '../../../server/link/join-code.js';
import { linkRequest, openControllerEnd, openNodeEnd, pairingProof } from '../../../server/link/transport.js';
import { until } from '../../helpers/until.ts';
import '../../helpers/skip-fsync.js';

async function computer(t: TestContext, name: string, options: { pingMs?: number; refreshMs?: number; updatePollMs?: number; now?: () => number; version?: string; features?: string[]; update?: NodeLinkOptions['update'] } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), `tower-link-${name}-`));
  const identity = await loadLinkIdentity(stateDir);
  const served: Array<{ controllerId: string; path: string }> = [];
  const open = async () => {
    const { version = '1.23.0', features = ['work'], ...timing } = options;
    const controller = new ControllerLinks({ stateDir, identity, version, hostname: () => name, ...timing });
    const node = new NodeLinks({ stateDir, identity, version, hostname: () => name, features: () => features, ...timing,
      handle: (req, res, principal) => { served.push({ controllerId: principal.controllerId, path: req.url }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hostname: name, controllerId: principal.controllerId })); } });
    await controller.start();
    await node.start();
    return { controller, node };
  };
  let current = await open();
  const self = {
    name, stateDir, identity, served,
    get controller() { return current.controller; },
    get node() { return current.node; },
    /** Starts listening for joining computers on a loopback port. */
    async listen() {
      await current.controller.setHub({ enabled: true, port: 0, bind: '127.0.0.1' });
      const port = current.controller.hub().port;
      await current.controller.setHub({ custom: [`ws://127.0.0.1:${port}/tower-link`] });
      return port;
    },
    async restart() { await current.node.close(); await current.controller.close(); current = await open(); },
    async stop() { await current.node.close(); await current.controller.close(); },
  };
  t.after(async () => { await self.stop(); await rm(stateDir, { recursive: true, force: true }); });
  return self;
}
// A code lists every address this computer has, a .local name among them; where that name does not resolve, trying it
// can take seconds.
const connected = (controller: ControllerLinks, name: string) => until(() => controller.list().find(node => node.name === name && node.status === 'connected'), 20_000);
/** A code that names only `port` on loopback: a try that fails ends at once instead of going on to names that do not resolve. */
const loopbackOnly = (code: string, port: number) => encodeJoinCode({ ...decodeJoinCode(code), addresses: [`ws://127.0.0.1:${port}/tower-link`] });
/** The joining computer's first try is over and was turned away (refused, or dropped after connecting), so the controller has decided. */
const triedOnce = (node: NodeLinks) => until(() => ['offline', 'refused'].includes(node.list()[0]?.status ?? '') || undefined, 5000);

test('a computer joins with a code; each side then knows the other and requests reach the joined computer', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  const invite = await a.controller.invite();
  assert.match(invite.command, /^npx --yes github:kimwz\/agent-session-tower#v1\.23\.0 join tower-link:/);
  await b.node.join(invite.code);
  const joined = await connected(a.controller, 'computer-b');
  assert.equal(joined.fingerprint, b.identity.fingerprint);
  assert.deepEqual(joined.features, ['work']);
  const controller = await until(() => b.node.list().find(item => item.status === 'connected' && item.state === 'paired'), 5000);
  assert.equal(controller.name, 'computer-a');
  assert.equal(controller.fingerprint, a.identity.fingerprint);
  const answer = await linkRequest(a.controller.session(joined.id)!, 'GET', '/api/snapshot');
  assert.deepEqual(answer.json, { hostname: 'computer-b', controllerId: a.identity.id });
  assert.equal((await stat(join(a.stateDir, 'link', 'controller.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(b.stateDir, 'link', 'controllers.json'))).mode & 0o777, 0o600);
});

test('a new link is used only once the joined computer has recorded its pairing, so the first request is served', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  const first = new Promise<number>(resolve => a.controller.once('connected', (id: string) => {
    linkRequest(a.controller.session(id)!, 'GET', '/api/snapshot').then(answer => resolve(answer.status), () => resolve(0));
  }));
  await b.node.join((await a.controller.invite()).code);
  assert.equal(await first, 200);
});

test('a computer removed while it is being told it joined is told to stop instead, and never attached', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  let attached = false;
  a.controller.once('paired', (id: string) => { void a.controller.remove(id); });
  a.controller.on('connected', () => { attached = true; });
  await b.node.join((await a.controller.invite()).code);
  await until(() => b.node.list().find(item => item.status === 'removed'), 5000);
  assert.equal(attached, false);
  assert.deepEqual(a.controller.list(), []);
});

test('a controller asks a joined computer on an older version to move to its own, follows it, and asks again on the schedule or when told', async t => {
  const asked: unknown[] = [];
  let update: UpdateStatus | undefined;
  // Nothing is asked for while the controller reads three more reports (it reads one each refresh).
  let reports = 0;
  const readAgain = async () => { const from = reports; await until(() => reports >= from + 3, 5000); };
  let clock = Date.now();
  const at = new Date(clock).toISOString();
  const a = await computer(t, 'computer-a', { version: '1.140.0', refreshMs: 50, updatePollMs: 20, now: () => clock });
  const b = await computer(t, 'computer-b', { version: '1.139.0', features: ['work', 'status', 'update'], update: {
    // Each request starts an update of its own, told apart by when it started.
    request: async version => { asked.push(version); const started = new Date(clock + asked.length * 1000).toISOString(); update = { version: String(version), previous: '1.139.0', stage: 'installing', startedAt: started, updatedAt: started }; return { status: 202, body: { update } }; },
    report: async () => { reports++; return { versions: { web: '1.139.0', worker: '1.138.0' }, service: true, ...(update ? { update } : {}), diskFree: 5e9 }; },
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await until(() => a.controller.list()[0]?.report?.update?.stage === 'installing', 5000);
  await readAgain();
  assert.deepEqual(asked, ['1.140.0'], 'asked once for the controller\'s own version, not again while it installs');
  assert.deepEqual(a.controller.list()[0].report?.versions, { web: '1.139.0', worker: '1.138.0' });
  update = { ...update!, stage: 'failed', code: 'start-failed', failedStage: 'verifying', updatedAt: at };
  await until(() => a.controller.list()[0]?.retryAt, 5000);
  assert.equal(a.controller.list()[0].retryAt, new Date(clock + 60 * 60_000).toISOString(), 'the first retry is an hour after the failure');
  await readAgain();
  assert.deepEqual(asked, ['1.140.0'], 'a failed update is not asked for again before its time');
  update = { ...update, version: '1.141.0', code: 'check-failed', startedAt: new Date(clock + 1).toISOString() };
  await until(() => a.controller.list()[0]?.report?.update?.version === '1.141.0', 5000);
  await readAgain();
  assert.deepEqual(asked, ['1.140.0'], 'another controller’s failure does not make this one forget its own');
  await a.controller.update(joined.id);
  assert.deepEqual(asked, ['1.140.0', '1.140.0'], 'the owner asks again at once');
  update = { ...update!, stage: 'failed', code: 'start-failed', failedStage: 'verifying' };
  await until(() => a.controller.list()[0]?.report?.update?.stage === 'failed' && a.controller.list()[0].report?.update?.version === '1.140.0', 5000);
  await readAgain();
  assert.equal(a.controller.list()[0].retryAt, new Date(clock + 60 * 60_000).toISOString(), 'the owner’s own attempt failing leaves the schedule as it was: only attempts made by the schedule count');
  assert.deepEqual(asked, ['1.140.0', '1.140.0'], 'and nothing is asked for by itself before its time');
  clock += 60 * 60_000 + 10;
  await until(() => asked.length === 3, 5000);
  assert.deepEqual(asked, ['1.140.0', '1.140.0', '1.140.0'], 'asked again by itself once the retry is due, as if the owner had not tried');
});

test('a computer away in the middle of an update shows it as updating, until nothing has been heard for a long time', async t => {
  let clock = Date.now();
  const at = new Date(clock).toISOString();
  const update: UpdateStatus = { version: '1.140.0', previous: '1.139.0', stage: 'switching', startedAt: at, updatedAt: at };
  const a = await computer(t, 'computer-a', { version: '1.140.0', now: () => clock });
  const b = await computer(t, 'computer-b', { version: '1.139.0', features: ['work', 'status', 'update'], update: {
    request: async () => ({ status: 202, body: { update } }),
    report: async () => ({ versions: { web: '1.139.0' }, service: true, update }),
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await until(() => a.controller.list()[0]?.report?.update, 5000);
  await b.stop();
  await until(() => a.controller.list()[0]?.status === 'offline', 5000);
  assert.equal(a.controller.list()[0].report?.update?.stage, 'switching', 'a computer restarting into a new version is expected back');
  clock += 11 * 60_000;
  assert.equal(a.controller.list()[0].report?.update, undefined);
});

test('an update that keeps being cut short is asked for again on the schedule, never in a loop', async t => {
  const asked: unknown[] = [];
  let update: UpdateStatus | undefined;
  // Nothing is asked for while the controller reads three more reports (it reads one each refresh).
  let reports = 0;
  const readAgain = async () => { const from = reports; await until(() => reports >= from + 3, 5000); };
  let clock = Date.now();
  const a = await computer(t, 'computer-a', { version: '1.140.0', refreshMs: 30, updatePollMs: 20, now: () => clock });
  const b = await computer(t, 'computer-b', { version: '1.139.0', features: ['work', 'status', 'update'], update: {
    // Its helper never starts: each request is reported as cut short right away.
    request: async version => { asked.push(version); const at = new Date(clock + asked.length).toISOString(); update = { version: String(version), previous: '1.139.0', stage: 'failed', code: 'interrupted', failedStage: 'installing', startedAt: at, updatedAt: at }; return { status: 202, body: { update } }; },
    report: async () => { reports++; return { versions: { web: '1.139.0' }, service: true, ...(update ? { update } : {}) }; },
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await until(() => a.controller.list()[0]?.retryAt, 5000);
  await readAgain();
  assert.equal(asked.length, 1);
  clock += 61 * 60_000;
  await until(() => asked.length === 2, 5000);
  await until(() => a.controller.list()[0]?.retryAt && Date.parse(a.controller.list()[0].retryAt!) > clock + 60 * 60_000, 5000);
  clock += 61 * 60_000;
  await readAgain();
  assert.equal(asked.length, 2, 'the second retry waits two hours');
  clock += 60 * 60_000;
  await until(() => asked.length === 3, 5000);
});

test('a joined computer that cannot update itself is never asked to', async t => {
  let asked = 0;
  let reports = 0;
  const a = await computer(t, 'computer-a', { version: '1.140.0', refreshMs: 50 });
  const b = await computer(t, 'computer-b', { version: '1.139.0', features: ['work', 'status'], update: {
    request: async () => { asked++; return { status: 409, body: { code: 'not-service' } }; },
    report: async () => { reports++; return { versions: { web: '1.139.0' }, service: false }; },
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  // Three reports read: each would have been followed by a request.
  await until(() => reports >= 3, 5000);
  assert.equal(asked, 0);
  await assert.rejects(a.controller.update(joined.id), { kind: 'conflict' });
});

test('a joined computer older than the storage this build takes over (below 1.125.0) is never asked to update, and the owner is told why', async t => {
  let asked = 0;
  let reports = 0;
  const a = await computer(t, 'computer-a', { version: '1.140.0', refreshMs: 50 });
  const b = await computer(t, 'computer-b', { version: '1.124.9', features: ['work', 'status', 'update'], update: {
    request: async () => { asked++; return { status: 202, body: {} }; },
    report: async () => { reports++; return { versions: { web: '1.124.9' }, service: true }; },
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  // Three reports read: each would have been followed by a request, behind as it is and due from the start.
  await until(() => reports >= 3, 5000);
  assert.equal(asked, 0, 'it would install this build and then refuse its storage: its turns would stop');
  await assert.rejects(a.controller.update(joined.id), (error: Error & { kind?: string }) => error.kind === 'conflict' && error.message.includes('storage-too-old'));
  assert.equal(asked, 0, 'the owner\'s own request is refused too, before anything is sent');
});

test('a code works once: a second computer using it is not accepted', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const c = await computer(t, 'computer-c');
  const port = await a.listen();
  const invite = await a.controller.invite();
  await b.node.join(invite.code);
  await connected(a.controller, 'computer-b');
  await c.node.join(loopbackOnly(invite.code, port));
  await triedOnce(c.node);
  assert.deepEqual(a.controller.list().map(node => node.name), ['computer-b']);
  assert.equal(c.node.list()[0].status === 'connected', false);
});

test('an expired code, a code from this computer, and text that is not a code are refused before connecting', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  await assert.rejects(b.node.join(encodeJoinCode({ ...invite, expiresAt: Date.now() - 1 })), /만료/);
  await assert.rejects(a.node.join(encodeJoinCode(invite)), /이 컴퓨터에서 만든 코드/);
  for (const text of ['hello', 'tower-link:', `tower-link:${Buffer.from('{"v":1}').toString('base64url')}`,
    encodeJoinCode({ ...invite }).replace('tower-link:', 'tower-lnk:')]) await assert.rejects(b.node.join(text), /연결 코드가 아닙니다/);
  assert.throws(() => encodeJoinCode({ ...invite, addresses: ['http://127.0.0.1:1/tower-link'] }));
  assert.throws(() => encodeJoinCode({ ...invite, addresses: ['ws://user:pass@127.0.0.1:1/tower-link'] }));
  assert.deepEqual(b.node.list(), []);
});

test('a joining computer refuses to connect when another computer answers in place of the one the code names', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const port = await a.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  // Only the loopback address: every address in a code is tried, and names that do not resolve here take seconds
  // (trying the next address is its own test below).
  await b.node.join(encodeJoinCode({ ...invite, addresses: [`ws://127.0.0.1:${port}/tower-link`], pin: randomBytes(32).toString('base64url') }));
  const refused = await until(() => b.node.list().find(item => item.status === 'refused'), 20_000);
  assert.match(refused.error ?? '', /다른 컴퓨터가 응답/);
  assert.deepEqual(a.controller.list(), []);
});

test('without the code’s secret a computer cannot join, even with the right controller and invitation', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const port = await a.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  await b.node.join(encodeJoinCode({ ...invite, addresses: [`ws://127.0.0.1:${port}/tower-link`], secret: randomBytes(32).toString('base64url') }));
  await triedOnce(b.node);
  assert.deepEqual(a.controller.list(), []);
  assert.equal(b.served.length, 0);
});

test('after both computers restart they reconnect by their pinned keys alone', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const port = await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  await a.restart();
  await a.controller.setHub({ enabled: true, port, bind: '127.0.0.1' });
  await b.restart();
  await connected(a.controller, 'computer-b');
  assert.equal(b.node.list()[0].state, 'paired');
});

test('removing a computer on the controller tells it to stop connecting, and it is refused if it comes back', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await a.controller.remove(joined.id);
  await until(() => b.node.list().find(item => item.state === 'removed' && item.status === 'removed'), 5000);
  assert.deepEqual(a.controller.list(), []);
});

test('a computer that stops trusting its controller shows there as having left', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
  await b.node.remove(b.node.list()[0].id);
  await until(() => a.controller.list().find(node => node.status === 'removed-by-node'), 5000);
  assert.deepEqual(b.node.list(), []);
});

test('one computer can be joined to two controllers at once', async t => {
  const a = await computer(t, 'computer-a');
  const d = await computer(t, 'computer-d');
  const c = await computer(t, 'computer-c');
  await a.listen();
  await d.listen();
  await c.node.join((await a.controller.invite()).code);
  await c.node.join((await d.controller.invite()).code);
  await connected(a.controller, 'computer-c');
  await connected(d.controller, 'computer-c');
  assert.deepEqual(c.node.list().map(item => item.name).sort(), ['computer-a', 'computer-d']);
});

test('the link port serves nothing to a browser or to plain web requests', async t => {
  const a = await computer(t, 'computer-a');
  const port = await a.listen();
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/snapshot`)).status, 404);
  const opened = await new Promise<boolean>(resolve => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/tower-link`, { headers: { Origin: 'https://attacker.example' } });
    socket.once('open', () => { socket.close(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  assert.equal(opened, false);
});

test('a link identity is made once, kept private, and reused', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-link-identity-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const first: LinkIdentity = await loadLinkIdentity(stateDir);
  const again = await loadLinkIdentity(stateDir);
  assert.equal(again.pin, first.pin);
  assert.match(first.id, /^[a-f0-9]{32}$/);
  assert.match(first.fingerprint, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal((await stat(join(stateDir, 'link', 'identity.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(stateDir, 'link'))).mode & 0o777, 0o700);
});

test('a computer removed while it was away is told to stop connecting when it comes back', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
  await b.stop();
  await a.controller.remove(joined.id);
  await b.restart();
  await until(() => b.node.list().find(item => item.state === 'removed' && item.status === 'removed'), 5000);
  assert.deepEqual(a.controller.list(), []);
});

test('joining finishes after the joining computer restarts part-way', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  const invite = await a.controller.invite();
  await b.node.join(invite.code);
  // Stopped before the link came up: only the saved claim remains.
  await b.stop();
  await b.restart();
  await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
});

test('a computer removed on the controller can join again with a new code', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await a.controller.remove(joined.id);
  await until(() => b.node.list().find(item => item.state === 'removed' && item.status === 'removed'), 5000);
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
});

test('a computer whose confirmation was lost finishes joining on its next connection', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  await b.node.join(encodeJoinCode(invite));
  await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
  await b.stop();
  // As if the controller's "paired" message never arrived: the computer still offers its invitation.
  const path = join(b.stateDir, 'link', 'controllers.json');
  const saved = JSON.parse(await readFile(path, 'utf8')) as Array<Record<string, unknown>>;
  await writeFile(path, JSON.stringify(saved.map(record => ({ ...record, state: 'claiming', inviteId: invite.inviteId, secret: invite.secret, expiresAt: invite.expiresAt }))));
  await b.restart();
  await until(() => b.node.list().find(item => item.state === 'paired' && item.status === 'connected'), 5000);
});

test('a computer whose link breaks mid-request is dropped cleanly on both sides and reconnects', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  const session = a.controller.session(joined.id)!;
  const pending = linkRequest(session, 'GET', '/api/snapshot').catch(error => error as Error);
  // Capture the offline state in the actual event before a fast reconnect can replace it.
  let offlineAtDisconnect = false;
  let disconnectedId: string | undefined;
  const disconnected = (id: string) => {
    if (id !== joined.id) return;
    offlineAtDisconnect = a.controller.list().some(node => node.id === id && node.status === 'offline');
    disconnectedId = id;
    a.controller.off('disconnected', disconnected);
  };
  a.controller.on('disconnected', disconnected);
  t.after(() => a.controller.off('disconnected', disconnected));
  // The joined computer's second before dialling again runs on a fake clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  session.destroy(new Error('network went away'));
  assert.ok(await pending instanceof Error, 'the request in flight fails instead of hanging');
  await until(() => disconnectedId && b.node.list()[0]?.status === 'offline');
  assert.equal(offlineAtDisconnect, true, 'actual disconnected event observes this computer offline');
  // Dropped, its next try is due in a second and a fifth at most.
  t.mock.timers.tick(1200);
  t.mock.timers.reset();
  await connected(a.controller, 'computer-b');
});

test('a computer removed while it was away joins again with a new code', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const port = await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
  // The controller stops listening, then listens elsewhere: the joined computer keeps trying the old port. The
  // pauses between its tries run on a fake clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await a.controller.setHub({ enabled: false });
  await until(() => b.node.list().find(item => item.status !== 'connected'));
  await a.controller.remove(joined.id);
  await a.controller.setHub({ enabled: true, port: 0 });
  const again = decodeJoinCode((await a.controller.invite()).code);
  // Only the old loopback address (see the refused join above): names that do not resolve here take seconds.
  await b.node.join(encodeJoinCode({ ...again, addresses: [`ws://127.0.0.1:${port}/tower-link`] }));
  await a.controller.setHub({ port });
  // Once its current try is over and the next is waiting, that wait passes at once.
  const dialer = b.node as unknown as { dialing: Map<string, unknown>; connecting: Set<string> };
  const controllerId = b.node.list()[0]!.id;
  await until(() => dialer.dialing.has(controllerId) && !dialer.connecting.has(controllerId));
  t.mock.timers.tick(36_000);
  t.mock.timers.reset();
  const rejoined = await connected(a.controller, 'computer-b');
  assert.equal(rejoined.id, joined.id);
  await until(() => b.node.list().find(item => item.state === 'paired' && item.status === 'connected'), 5000);
});

test('joining again while already joined keeps the computer’s name and label on the controller', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  await a.controller.rename(joined.id, 'Studio');
  await b.node.join((await a.controller.invite()).code);
  await b.restart();
  const back = await connected(a.controller, 'computer-b');
  assert.equal(back.label, 'Studio');
  assert.equal(back.pairedAt, joined.pairedAt);
  assert.equal(a.controller.list().length, 1);
});

test('a code used to join again cannot be used by another computer afterwards', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const c = await computer(t, 'computer-c');
  const port = await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  await until(() => b.node.list().find(item => item.state === 'paired'), 5000);
  // This computer stops trusting the controller, then joins it again with a new code the controller still knows it by.
  await b.node.remove(b.node.list()[0].id);
  await until(() => a.controller.list().find(node => node.status === 'removed-by-node'), 5000);
  const again = await a.controller.invite();
  await b.node.join(again.code);
  await connected(a.controller, 'computer-b');
  await c.node.join(loopbackOnly(again.code, port));
  await triedOnce(c.node);
  assert.deepEqual(a.controller.list().map(node => node.name), ['computer-b']);
});

test('connections that never ask for the link are limited per address and closed', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const port = await a.listen();
  const sockets = await Promise.all(Array.from({ length: 12 }, () => new Promise<Socket>(resolve => { const socket = connect(port, '127.0.0.1', () => resolve(socket)); socket.on('error', () => {}); })));
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  const closed = await Promise.all(sockets.map(socket => new Promise<boolean>(resolve => { socket.once('close', () => resolve(true)); setTimeout(() => resolve(false), 300); })));
  assert.equal(closed.filter(Boolean).length, 8, 'only four silent connections from one address are kept');
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => setTimeout(resolve, 50));
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
});

test('closing stops a link that is still being set up', async t => {
  const b = await computer(t, 'computer-b');
  const silent = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise(resolve => { for (const client of silent.clients) client.terminate(); silent.close(resolve); }));
  await new Promise(resolve => silent.once('listening', resolve));
  const opened = new Promise<WebSocket>(resolve => silent.once('connection', ws => resolve(ws)));
  const a = decodeJoinCode(encodeJoinCode({ v: 1, name: 'silent', pin: randomBytes(32).toString('base64url'), addresses: [`ws://127.0.0.1:${(silent.address() as { port: number }).port}/tower-link`],
    inviteId: '00000000-0000-4000-8000-000000000000', secret: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60_000, version: '1.23.0' }));
  await b.node.join(encodeJoinCode(a));
  const socket = await opened;
  const gone = new Promise(resolve => socket.once('close', resolve));
  await b.node.close();
  await gone;
});

test('a joined computer that stops answering is dropped quickly and the controller keeps running', async t => {
  const a = await computer(t, 'computer-a', { pingMs: 50 });
  const b = await computer(t, 'computer-b');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  const joined = await connected(a.controller, 'computer-b');
  // As if the other computer went to sleep: its end stops reading without closing anything.
  const live = (b.node as unknown as { live: Map<string, { ws: { _socket: Socket } }> }).live;
  const socket = [...live.values()][0].ws._socket;
  socket.pause();
  await until(() => a.controller.list().find(node => node.id === joined.id && node.status === 'offline'), 2000);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(a.controller.session(joined.id), undefined);
  socket.resume();
});

test('a computer cannot join by replaying a pairing proof made for another connection', async t => {
  const a = await computer(t, 'computer-a');
  const port = await a.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  const strangerRoot = await mkdtemp(join(tmpdir(), 'tower-link-stranger-'));
  t.after(() => rm(strangerRoot, { recursive: true, force: true }));
  const stranger = await loadLinkIdentity(strangerRoot);
  const attempt = new WebSocket(`ws://127.0.0.1:${port}/tower-link`, { perMessageDeflate: false });
  const closed = new Promise(resolve => attempt.once('close', resolve));
  attempt.once('open', () => {
    void openNodeEnd(createWebSocketStream(attempt), stranger, { accept: () => true, handle: (req, res) => {
      // The proof is right in every way except the connection it was made for.
      const proof = pairingProof(invite.secret, randomBytes(32), { inviteId: invite.inviteId, controllerPin: invite.pin, nodePin: stranger.pin });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/link/hello' ? { protocol: 1, name: 'stranger', version: '1.23.0', features: [], pairing: { inviteId: invite.inviteId, proof } } : {}));
    } }).catch(() => {});
  });
  await closed;
  assert.deepEqual(a.controller.list(), []);
});

test('a controller without a certificate is refused by the joining computer and gets no answers', async t => {
  const b = await computer(t, 'computer-b');
  const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise(resolve => { for (const client of fake.clients) client.terminate(); fake.close(resolve); }));
  await new Promise(resolve => fake.once('listening', resolve));
  const handshake = new Promise<void>(resolve => fake.once('connection', ws => {
    const secure = tlsConnect({ socket: createWebSocketStream(ws), rejectUnauthorized: false, ALPNProtocols: ['h2'], minVersion: 'TLSv1.3' });
    secure.on('error', () => resolve());
    secure.on('secureConnect', () => resolve());
  }));
  await b.node.join(encodeJoinCode({ v: 1, name: 'fake', pin: randomBytes(32).toString('base64url'), addresses: [`ws://127.0.0.1:${(fake.address() as { port: number }).port}/tower-link`],
    inviteId: '00000000-0000-4000-8000-000000000000', secret: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60_000, version: '1.23.0' }));
  await handshake;
  await until(() => b.node.list().find(item => item.status === 'refused'), 5000);
  assert.equal(b.served.length, 0);
});

test('an expired code is refused by the controller even if the joining computer still tries it', async t => {
  let now = Date.now();
  const a = await computer(t, 'computer-a', { now: () => now });
  const b = await computer(t, 'computer-b');
  await a.listen();
  const invite = await a.controller.invite();
  now += 11 * 60_000;
  await b.node.join(invite.code);
  await until(() => b.node.list().find(item => item.status === 'offline'), 5000);
  assert.deepEqual(a.controller.list(), []);
});

test('a joining computer answers nothing but its introduction until the controller confirms it', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  // A stand-in for computer A holding A's own key: it can connect, but has not confirmed the pairing.
  const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => new Promise(resolve => { for (const client of fake.clients) client.terminate(); fake.close(resolve); }));
  await new Promise(resolve => fake.once('listening', resolve));
  const answers = new Promise<number[]>(resolve => fake.once('connection', ws => {
    void openControllerEnd(createWebSocketStream(ws), a.identity).then(async end => {
      const hello = await linkRequest(end.session, 'GET', '/link/hello');
      const snapshot = await linkRequest(end.session, 'GET', '/api/snapshot');
      resolve([hello.status, snapshot.status]);
    });
  }));
  const code = decodeJoinCode((await (async () => { await a.listen(); return a.controller.invite(); })()).code);
  await b.node.join(encodeJoinCode({ ...code, addresses: [`ws://127.0.0.1:${(fake.address() as { port: number }).port}/tower-link`] }));
  assert.deepEqual(await answers, [200, 404]);
  assert.equal(b.served.length, 0);
});

test('a joining computer tries the next address when another computer answers at one of them', async t => {
  const a = await computer(t, 'computer-a');
  const d = await computer(t, 'computer-d');
  const b = await computer(t, 'computer-b');
  const aPort = await a.listen();
  const dPort = await d.listen();
  const invite = decodeJoinCode((await a.controller.invite()).code);
  await b.node.join(encodeJoinCode({ ...invite, addresses: [`ws://127.0.0.1:${dPort}/tower-link`, `ws://127.0.0.1:${aPort}/tower-link`] }));
  await connected(a.controller, 'computer-b');
  assert.deepEqual(d.controller.list(), []);
});

test('unreadable saved link state stops changes instead of being saved over', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-link-broken-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const identity = await loadLinkIdentity(stateDir);
  await writeFile(join(stateDir, 'link', 'controller.json'), '{"version":2}', { mode: 0o600 });
  await writeFile(join(stateDir, 'link', 'controllers.json'), 'not json', { mode: 0o600 });
  const controller = new ControllerLinks({ stateDir, identity, version: '1.23.0', hostname: () => 'broken' });
  const node = new NodeLinks({ stateDir, identity, version: '1.23.0', hostname: () => 'broken', features: () => [], handle: () => {} });
  await controller.start();
  await node.start();
  t.after(async () => { await node.close(); await controller.close(); });
  assert.match(controller.error ?? '', /controller\.json/);
  assert.match(node.error ?? '', /controllers\.json/);
  await assert.rejects(controller.setHub({ enabled: true, port: 0, bind: '127.0.0.1' }), /읽을 수 없어/);
  await assert.rejects(node.join(encodeJoinCode({ v: 1, name: 'x', pin: randomBytes(32).toString('base64url'), addresses: ['ws://127.0.0.1:9/tower-link'],
    inviteId: '00000000-0000-4000-8000-000000000000', secret: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60_000, version: '1.23.0' })), /읽을 수 없어/);
  assert.equal(await readFile(join(stateDir, 'link', 'controller.json'), 'utf8'), '{"version":2}');
  assert.equal(await readFile(join(stateDir, 'link', 'controllers.json'), 'utf8'), 'not json');
});

test('an unreadable link identity is reported instead of being replaced', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-link-identity-broken-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  await loadLinkIdentity(stateDir);
  await writeFile(join(stateDir, 'link', 'identity.json'), '');
  await assert.rejects(loadLinkIdentity(stateDir));
  assert.equal(await readFile(join(stateDir, 'link', 'identity.json'), 'utf8'), '');
});

test('a code run on a computer that is already joined is spent, and names the computer that used it', async t => {
  const a = await computer(t, 'computer-a');
  const b = await computer(t, 'computer-b');
  const c = await computer(t, 'computer-c');
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  const again = await a.controller.invite();
  await b.node.join(again.code);
  await until(() => a.controller.list().find(node => node.invite === again.id && node.status === 'connected'), 5000);
  await until(() => b.node.list().find(item => item.state === 'paired' && item.status === 'connected'), 5000);
  await c.node.join(again.code);
  await until(() => c.node.list().find(item => item.status !== 'connecting'), 5000);
  assert.deepEqual(a.controller.list().map(node => node.name), ['computer-b']);
});

test('what a joined computer reports about keeping itself current reaches the controller as fixed facts only', async t => {
  const a = await computer(t, 'computer-a', { version: '1.25.0', refreshMs: 50 });
  const checkedAt = '2026-09-24T00:00:00.000Z';
  const b = await computer(t, 'computer-b', { version: '1.25.0', features: ['work', 'status', 'update'], update: {
    request: async () => ({ status: 200, body: { current: true } }),
    report: async () => ({ versions: { web: '1.25.0' }, service: true, autoUpdate: {
      enabled: true, tower: { kind: 'service', latest: '1.25.0', checkedAt, followsController: true, serviceCommand: 'npx never-shown' },
      tools: {
        claude: { method: 'native', state: 'current', version: '2.1.281', target: '2.1.281', checkedAt, path: '/root/.local/bin/claude' },
        codex: { method: 'npm', state: 'failed', reason: 'command-failed', version: '0.155.1', target: '0.156.1', checkedAt, nextAt: checkedAt, output: 'npm ERR! secret', fix: "npm install -g --prefix '/home/me/.npm-global' @openai/codex@0.156.1" },
        gemini: { method: 'npm', state: 'current', checkedAt },
      } } }),
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await until(() => a.controller.list()[0]?.report?.autoUpdate, 5000);
  assert.deepEqual(a.controller.list()[0].report?.autoUpdate, {
    enabled: true, tower: { kind: 'service', latest: '1.25.0', checkedAt, followsController: true },
    tools: {
      claude: { method: 'native', state: 'current', version: '2.1.281', target: '2.1.281', checkedAt },
      codex: { method: 'npm', state: 'failed', reason: 'command-failed', version: '0.155.1', target: '0.156.1', checkedAt, nextAt: checkedAt },
    } });
});

test('a joined computer reports whether new work can start there and how far the followed Tower\'s settings reached; nothing else gets through', async t => {
  const a = await computer(t, 'computer-a', { version: '1.24.0' });
  const b = await computer(t, 'computer-b', { version: '1.24.0', features: ['work', 'status'], update: {
    request: async () => ({ status: 409, body: {} }),
    report: async () => ({ versions: { web: '1.24.0' }, service: true, logins: { claude: 'ok', codex: 'missing', gh: 'token gho_123' },
      codexLogin: { state: 'missing', readAt: '2026-10-15T00:00:00.000Z', account: 'someone@example.com' },
      managed: { revision: 'r1', appliedAt: '2026-10-15T00:00:00.000Z', errors: { skills: 'clash: 이 컴퓨터에 같은 이름의 Tower 스킬이 있어', secrets: 'not a section' } } }) as never,
  } });
  await a.listen();
  await b.node.join((await a.controller.invite()).code);
  await connected(a.controller, 'computer-b');
  const report = await until(() => a.controller.list()[0]?.report, 5000);
  assert.deepEqual(report.logins, { claude: 'ok', codex: 'missing', gh: 'unknown' });
  assert.deepEqual(report.codexLogin, { state: 'missing', readAt: '2026-10-15T00:00:00.000Z' });
  assert.deepEqual(report.managed, { revision: 'r1', appliedAt: '2026-10-15T00:00:00.000Z', errors: { skills: 'clash: 이 컴퓨터에 같은 이름의 Tower 스킬이 있어' } });
});
