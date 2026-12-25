import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NotificationService, terminalWaitMessage, type NotificationContext, type WatchedComputer } from '../../../server/notifications/service.js';
import { applyStatus, initial } from '../../../server/sessions/parser.js';
import type { ProjectGroup, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';

const start = Date.parse('2026-12-25T00:00:00Z');
const NODE = 'b'.repeat(32), HOST = 'a'.repeat(32);
const waiting = (id: string, since = start, fields: Partial<Session> = {}): Session => ({ id: `claude:${id}`, nativeId: id, provider: 'claude', title: `Session ${id}`, cwd: '/work/game', project: 'game', status: 'working', statusReason: '',
  createdAt: new Date(start).toISOString(), updatedAt: new Date(start).toISOString(), lastMessage: 'rm -rf build', messageCount: 1, isSubagent: false, resumable: true, waiting: { for: 'approval', since: new Date(since).toISOString() }, ...fields });
const computer = (sessions: Session[], id?: string, groups?: ProjectGroup[]): WatchedComputer => ({ ...(id ? { id } : {}), name: id ? 'gpu-box' : 'this-mac', snapshot: { providers: [], sessions, ...(groups ? { groups } : {}) } });

/** The service on a clock the test moves; `sent` counts the pushes one device took. */
async function service(t: TestContext, state: { computers: WatchedComputer[]; host?: string }, dir?: string) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'tower-wait-push-'));
    const folder = dir;
    t.after(() => rm(folder, { recursive: true, force: true }));
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: start });
  }
  const sent: string[] = [];
  const context: NotificationContext = { runs: () => [], session: () => undefined, project: session => session.project, trigger: () => undefined, computers: () => state.computers, followedHost: () => state.host };
  const notifications = new NotificationService(dir, context, (async (url: string | URL | Request) => { sent.push(String(url)); return new Response(null, { status: 201 }); }) as typeof fetch);
  await notifications.start();
  let closed = false;
  // Closing waits for every push being sent, so what was not sent by then never is.
  const close = async () => { if (!closed) { closed = true; await notifications.close(); } };
  t.after(close);
  const subscribe = (events?: object) => {
    const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
    return notifications.subscribe({ subscription: { endpoint: `https://push.example/${randomBytes(4).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }, ...(events ? { events } : {}) });
  };
  return { dir, sent, close, notifications, subscribe, changed: () => { notifications.changed(); t.mock.timers.tick(300); } };
}

/** A wait is told of a minute after it began, and the quarter of a minute that what is known of it may be behind. */
const TOLD_MS = 75_000;

test('a terminal session that waits is told of once after a minute, with nothing else happening meanwhile', async t => {
  const state = { computers: [computer([])] };
  const f = await service(t, state);
  await f.subscribe(); await f.subscribe({ runWaiting: false });
  state.computers = [computer([waiting('one')])];
  f.changed();
  t.mock.timers.tick(TOLD_MS - 1_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 0);
  t.mock.timers.tick(1_000);
  await until(() => f.sent.length === 1);
  t.mock.timers.tick(10 * 60_000); f.changed();
  // Asked again after going on, it is another wait.
  state.computers = [computer([waiting('one', Date.now())])];
  f.changed(); t.mock.timers.tick(TOLD_MS);
  await until(() => f.sent.length === 2);
  await f.close();
  assert.equal(f.sent.length, 2);
  const again = await service(t, state, f.dir);
  again.changed(); t.mock.timers.tick(TOLD_MS);
  await again.close();
  assert.equal(again.sent.length, 0, 'a restart tells of nothing twice');
});

test('one that was answered, or that a turn of Tower took over, within the minute is not told of', async t => {
  const state = { computers: [computer([waiting('one'), waiting('two')])] };
  const f = await service(t, state);
  await f.subscribe();
  f.changed(); t.mock.timers.tick(50_000);
  // Nobody says anything changed: the check when its time is over looks at how it is then.
  state.computers = [computer([waiting('one', start, { waiting: undefined }), waiting('two', start + 40_000)])];
  t.mock.timers.tick(TOLD_MS - 50_000);
  await f.close();
  assert.equal(f.sent.length, 0);
});

test('one answered just before the minute is not told of, though the registry is read only seconds after it', async t => {
  const state = { computers: [computer([waiting('one')])] };
  const f = await service(t, state);
  await f.subscribe();
  f.changed(); t.mock.timers.tick(59_000);
  // Answered now; other sessions change meanwhile, and the answer is read and arrives ten seconds later.
  for (let second = 0; second < 10; second++) { f.changed(); t.mock.timers.tick(700); }
  state.computers = [computer([waiting('one', start, { waiting: undefined })])];
  t.mock.timers.tick(60_000);
  await f.close();
  assert.equal(f.sent.length, 0);
});

test('a second approval right after the first is told of too, though nothing was read between them', async t => {
  const state = { computers: [computer([])] };
  const f = await service(t, state);
  await f.subscribe();
  const file = { ino: 1, size: 0, mtimeMs: start, birthtimeMs: start, birthtime: new Date(start), mtime: new Date(start) } as unknown as Parameters<typeof initial>[2];
  const record = initial('/claude/projects/test/11111111-1111-4111-8111-111111111111.jsonl', 'claude', file, false);
  /** One reading of the registry of a terminal whose status changed at `statusUpdatedAt`. */
  const read = (statusUpdatedAt: number) => {
    applyStatus(record, { claude: new Map([[record.session.nativeId, { status: 'waiting', waitingFor: 'permission prompt', entrypoint: 'cli', statusUpdatedAt, updatedAt: statusUpdatedAt }]]), codex: new Set(), providerRunning: { claude: true, codex: false } }, Date.now());
    state.computers = [computer([{ ...record.session }])];
    f.changed();
  };
  read(start);
  t.mock.timers.tick(TOLD_MS);
  await until(() => f.sent.length === 1);
  // Approved, went on for two seconds, and asked again before the next reading.
  const again = Date.now() + 2_000;
  t.mock.timers.tick(8_000);
  read(again);
  t.mock.timers.tick(TOLD_MS);
  await until(() => f.sent.length === 2);
  read(again); t.mock.timers.tick(TOLD_MS);
  await f.close();
  assert.equal(f.sent.length, 2);
});

test('a wait found late is told of at once, and one still open keeps its mark however much else is told', async t => {
  const state = { computers: [computer([waiting('one', start - 3 * 86_400_000)])] };
  const f = await service(t, { computers: [] });
  await f.subscribe(); await f.close();
  const second = await service(t, state, f.dir);
  const saved = async (): Promise<string[]> => JSON.parse(await readFile(join(f.dir, 'notifications.json'), 'utf8')).delivered.keys;
  const one = state.computers[0].snapshot.sessions[0], mark = `waiting:claude:one:${one.waiting!.since}`;
  await until(async () => (await saved()).includes(mark));
  // 600 others in all, of which 500 marks are kept; whether a device hears of them makes no difference.
  await second.notifications.update({ id: second.notifications.overview().devices[0].id, events: { runWaiting: false } });
  for (let batch = 1; batch <= 3; batch++) {
    const others = Array.from({ length: 200 }, (_, index) => waiting(`${batch}-${index}`, start - 120_000));
    state.computers = [computer([one, ...others])];
    second.notifications.check();
    await until(async () => (await saved()).filter(key => key.startsWith(`waiting:claude:${batch}-`)).length === others.length);
  }
  await second.close();
  assert.equal(second.sent.length, 1);
  const keys = await saved();
  assert.ok(keys.includes(mark));
  assert.ok(keys.length <= 500);
});

test('sessions the owner does not see as their own are left out, and so are records without a time', async t => {
  const f = await service(t, { computers: [computer([
    waiting('agent', start - 120_000, { launchedByAgent: true }), waiting('master', start - 120_000, { master: true }), waiting('closed', start - 120_000, { closed: true }),
    waiting('put-away', start - 120_000, { archiveRequested: true }), waiting('timeless', start, { waiting: { for: 'answer', since: 'yesterday' } }), waiting('older worker', start, { waiting: undefined })])] });
  await f.subscribe();
  f.changed(); t.mock.timers.tick(120_000);
  await f.close();
  assert.equal(f.sent.length, 0);
});

test('the host tells of the computers joined to it; one that follows a host leaves its own sessions to it, for good', async t => {
  const state: Parameters<typeof service>[1] = { computers: [computer([waiting('one')]), computer([waiting('one')], NODE)], host: HOST };
  const f = await service(t, state);
  await f.subscribe();
  f.changed(); t.mock.timers.tick(TOLD_MS);
  await until(() => f.sent.length === 1);
  await new Promise(resolve => setImmediate(resolve));
  state.host = undefined;
  f.changed();
  await f.close();
  assert.equal(f.sent.length, 1, 'the joined one only');
});

test('one that follows a host tells itself of a session that host does not get to see', async t => {
  const f = await service(t, { computers: [{ ...computer([waiting('one'), waiting('kept-here')]), unshared: new Set(['claude:kept-here']) }], host: HOST });
  await f.subscribe();
  f.changed(); t.mock.timers.tick(TOLD_MS);
  await until(() => f.sent.length === 1);
  await f.close();
  assert.equal(f.sent.length, 1, 'the host tells of the other one');
});

test('the push names the folder, the computer and the conversation, never what would be run', () => {
  const one = waiting('one', start, { customTitle: 'Clean the build' });
  assert.deepEqual(terminalWaitMessage(one, 'My game', `waiting:${one.id}`, 'ko'), { title: 'My game · 승인 필요', body: 'Clean the build\n터미널에서 승인을 기다리고 있습니다. 그 터미널에서 답하세요.', url: '/?session=claude%3Aone', tag: 'waiting:claude:one' });
  const there = { ...one, id: `@${NODE}/${one.id}`, customTitle: undefined, waiting: { for: 'answer' as const, since: one.waiting!.since } };
  const message = terminalWaitMessage(there, 'game (gpu-box)', 'tag', 'en');
  assert.deepEqual([message.title, message.body, message.url], ['game (gpu-box) · Question for you', 'Session one\nIt waits for your answer in its terminal. Answer it there.', `/?session=${encodeURIComponent(there.id)}`]);
  assert.doesNotMatch(JSON.stringify([message, terminalWaitMessage(one, 'My game', 'tag', 'en')]), /rm -rf/);
});
