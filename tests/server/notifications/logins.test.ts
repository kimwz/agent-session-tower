import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loginMessage, LoginWatch } from '../../../server/notifications/logins.js';
import { NotificationService, type NotificationContext, type WatchedComputer } from '../../../server/notifications/service.js';
import type { LoginState } from '../../../shared/link.js';
import { until } from '../../helpers/until.js';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const start = Date.parse('2026-12-25T00:00:00Z');
const NODE = 'b'.repeat(32), HOST = 'a'.repeat(32);
const at = (days: number) => new Date(start + days * DAY).toISOString();
/** `codex` is what its last reading of Codex said, made at `readAt`. */
const computer = (fields: { id?: string; name?: string; endsAt?: string; codex?: LoginState; readAt?: number; installed?: boolean } = {}): WatchedComputer => ({ ...(fields.id ? { id: fields.id } : {}), name: fields.name ?? 'this-mac',
  snapshot: { providers: [{ provider: 'claude', available: true, sessionCount: 0, ...(fields.endsAt ? { loginEndsAt: fields.endsAt } : {}) }, { provider: 'codex', available: fields.installed ?? true, sessionCount: 0 }], sessions: [] },
  ...(fields.codex ? { codexLogin: { state: fields.codex, readAt: new Date(fields.readAt ?? start).toISOString() } } : {}) });

/** The watch on a clock the test moves; `told` is what it tells and settles at each moment. */
function watch(marks = {}) {
  const logins = new LoginWatch(marks);
  return (now: number, ...computers: WatchedComputer[]) => logins.due(computers, now).map(notice => { logins.told(notice); return `${notice.computer.name} ${notice.provider} ${notice.stage}`; });
}

test('a Claude sign-in is told of a week before, a day before and when it ended, once each', () => {
  const told = watch(), here = computer({ endsAt: at(30) });
  const days = [0, 22, 23, 23.5, 28, 29, 29.5, 30, 31, 60].map(day => [day, told(start + day * DAY, here)]);
  assert.deepEqual(days.filter(([, notices]) => (notices as string[]).length), [[23, ['this-mac claude week']], [29, ['this-mac claude day']], [30, ['this-mac claude ended']]]);
});

test('a Tower that was off tells only of the stage it finds, and nothing without a date', () => {
  const told = watch();
  assert.deepEqual(told(start, computer({ endsAt: at(0.5) })), ['this-mac claude day']);
  assert.deepEqual(told(start + DAY, computer({ endsAt: at(0.5) })), ['this-mac claude ended']);
  // An older joined computer, an environment sign-in, a storage that could not be read, or a date that is none.
  assert.deepEqual(told(start, computer({ id: NODE, name: 'gpu-box' }), computer({ id: HOST, endsAt: 'soon' })), []);
});

test('signing in again starts over, while the same date written a little off does not', () => {
  const told = watch();
  assert.deepEqual(told(start, computer({ endsAt: at(5) })), ['this-mac claude week']);
  assert.deepEqual(told(start + MINUTE, computer({ endsAt: new Date(start + 5 * DAY + 40_000).toISOString() })), []);
  assert.deepEqual(told(start + 2 * MINUTE, computer()), [], 'a moment without a date forgets nothing');
  assert.deepEqual(told(start + 3 * MINUTE, computer({ endsAt: at(5) })), []);
  assert.deepEqual(told(start + 4 * MINUTE, computer({ endsAt: at(40) })), []);
  assert.deepEqual(told(start + 34 * DAY, computer({ endsAt: at(40) })), ['this-mac claude week']);
});

test('two accounts signed in one after the other are two sign-ins: the end of one says nothing of the other', () => {
  const told = watch(), first = computer({ endsAt: at(5) }), second = computer({ endsAt: new Date(start + 5 * DAY + 30 * MINUTE).toISOString() });
  assert.deepEqual(told(start + 5 * DAY, first), ['this-mac claude ended']);
  assert.deepEqual(told(start + 5 * DAY + 5 * MINUTE, second), ['this-mac claude day']);
  assert.deepEqual(told(start + 5 * DAY + 30 * MINUTE, second), ['this-mac claude ended']);
});

test('Codex is told of once it has stayed signed out for over ten minutes on a computer where it was signed in', () => {
  const told = watch();
  const look = (minute: number, codex: LoginState, installed = true) => told(start + minute * MINUTE, computer({ codex, readAt: start + minute * MINUTE, installed }));
  // Never signed in here: nothing was lost.
  for (let minute = 0; minute <= 20; minute++) assert.deepEqual(look(minute, 'missing'), []);
  assert.deepEqual(look(21, 'ok'), []);
  // One refusal, then signed in again.
  assert.deepEqual([look(22, 'missing'), look(23, 'ok'), look(33, 'missing'), look(34, 'ok')].flat(), []);
  const minutes = Array.from({ length: 30 }, (_, index) => 40 + index).filter(minute => look(minute, minute === 45 ? 'unknown' : 'missing').length);
  assert.deepEqual(minutes, [51], 'over ten minutes after the first refusal, once; a look that says nothing neither counts nor clears');
  assert.deepEqual(look(80, 'ok'), []);
  assert.deepEqual(Array.from({ length: 12 }, (_, index) => look(81 + index, 'missing')).flat(), ['this-mac codex ended'], 'told again after signing in again');
});

test('only a reading of Codex made after the ten minutes says it is still signed out, not an old one seen again', () => {
  const told = watch();
  const look = (minute: number, readMinute: number, codex: LoginState = 'missing') => told(start + minute * MINUTE, computer({ codex, readAt: start + readMinute * MINUTE }));
  look(0, 0, 'ok');
  look(1, 1);
  // Sessions change all the while; the next reading is late.
  assert.deepEqual(Array.from({ length: 14 }, (_, index) => look(2 + index, 1)).flat(), []);
  assert.deepEqual(look(16, 9), [], 'a reading from within the ten minutes, arriving late');
  assert.deepEqual(look(17, 12), ['this-mac codex ended']);
  // Every five minutes is how far apart failing readings can be.
  const slow = watch(), at = (minute: number, codex: LoginState) => slow(start + minute * MINUTE, computer({ codex, readAt: start + minute * MINUTE }));
  at(0, 'ok');
  assert.deepEqual([5.2, 10.4, 15.6].map(minute => at(minute, 'missing').length), [0, 0, 1]);
  // An older joined computer says nothing of when it read Codex.
  assert.deepEqual(told(start + 60 * MINUTE, computer({ id: NODE })), []);
});

test('how long Codex was signed out is not guessed over a gap, and a computer without Codex lost no sign-in', () => {
  const told = watch();
  const look = (minute: number, installed = true) => told(start + minute * MINUTE, computer({ codex: 'missing', readAt: start + minute * MINUTE, installed }));
  told(start - MINUTE, computer({ codex: 'ok', readAt: start - MINUTE }));
  look(0);
  assert.deepEqual(look(8 * 60), [], 'asleep for hours after one refusal');
  for (let minute = 8 * 60 + 1; minute <= 8 * 60 + 10; minute++) assert.deepEqual(look(minute), []);
  assert.deepEqual(look(8 * 60 + 11), ['this-mac codex ended']);
  const removed = watch();
  removed(start, computer({ codex: 'ok' }));
  for (let minute = 1; minute < 30; minute++) assert.deepEqual(removed(start + minute * MINUTE, computer({ codex: 'missing', readAt: start + minute * MINUTE, installed: false })), []);
});

test('the push names the computer and what is left, and opens Tower', () => {
  const message = (fields: Parameters<typeof computer>[0], now: number, language: 'ko' | 'en', codex = false) => {
    const logins = new LoginWatch(codex ? { [`${NODE}/codex`]: {} } : {});
    const [notice] = Array.from({ length: codex ? 12 : 1 }, (_, minute) => logins.due([computer({ id: NODE, name: 'gpu-box', readAt: now + minute * MINUTE, ...fields })], now + minute * MINUTE)).flat();
    return loginMessage(notice!, language, now);
  };
  const soon = message({ endsAt: at(3) }, start, 'ko');
  assert.deepEqual(soon, { title: '로그인 만료 예정', body: 'gpu-box의 Claude 로그인이 3일 뒤 끝납니다. 그 전에 다시 로그인하세요.', url: '/', tag: `login:${NODE}/claude:${at(3)}:week` });
  assert.equal(message({ endsAt: at(6.2) }, start, 'en').body, 'The Claude sign-in on gpu-box ends in 7 days. Sign in again before then.');
  assert.match(message({ endsAt: at(0.9) }, start, 'ko').body, /하루 안에 끝납니다/);
  assert.match(message({ endsAt: at(-1) }, start, 'ko').body, /gpu-box의 Claude 로그인이 끝났습니다/);
  assert.match(message({ codex: 'missing' }, start, 'ko', true).body, /gpu-box의 Codex 로그인이 끝났습니다/);
});

async function service(t: TestContext, dir: string, state: { now: number; computers: WatchedComputer[]; host?: string }) {
  const sent: string[] = [];
  const context: NotificationContext = { runs: () => [], session: () => undefined, project: () => '', trigger: () => undefined, computers: () => state.computers, followedHost: () => state.host };
  const fetcher = (async (url: string | URL | Request) => { sent.push(String(url)); return new Response(null, { status: 201 }); }) as typeof fetch;
  const notifications = new NotificationService(dir, context, fetcher, () => state.now);
  await notifications.start();
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await notifications.close(); } };
  t.after(close);
  return { sent, close, notifications };
}
const folder = async (t: TestContext) => { const dir = await mkdtemp(join(tmpdir(), 'tower-login-push-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const subscription = () => {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://push.example/${randomBytes(4).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
};

test('a stage is pushed once to devices that hear what waits on the owner, also over restarts and many other events', async t => {
  const dir = await folder(t), state = { now: start, computers: [computer({ endsAt: at(6) }), computer({ id: NODE, name: 'gpu-box', endsAt: at(0.5) })] };
  const first = await service(t, dir, { ...state, computers: [] });
  const phone = subscription();
  await first.notifications.subscribe({ subscription: phone });
  await first.notifications.subscribe({ subscription: subscription(), events: { runWaiting: false } });
  await first.close();
  const second = await service(t, dir, state);
  second.notifications.check();
  await second.close();
  assert.deepEqual(second.sent, [phone.endpoint, phone.endpoint], 'this computer and the joined one');
  // The marks alone keep it: the keys of what was announced go as newer ones come.
  const saved = JSON.parse(await readFile(join(dir, 'notifications.json'), 'utf8'));
  assert.deepEqual(saved.logins, { 'here/claude': { endsAt: at(6), told: 'week' }, [`${NODE}/claude`]: { endsAt: at(0.5), told: 'day' } });
  state.now += MINUTE;
  const third = await service(t, dir, state);
  third.notifications.check();
  await third.close();
  assert.deepEqual(third.sent, []);
});

test('changing to another saved account and back tells of neither stage again', async t => {
  const state: Parameters<typeof service>[2] = { now: start, computers: [] };
  const dir = await folder(t), f = await service(t, dir, state);
  await f.notifications.subscribe({ subscription: subscription() });
  const settled = async (): Promise<string[]> => JSON.parse(await readFile(join(dir, 'notifications.json'), 'utf8')).delivered.keys;
  // The first account, the second, and the first again, whose end was written a little off when it was renewed meanwhile.
  for (const [endsAt, told] of [[at(5), 1], [at(0.5), 2], [new Date(start + 5 * DAY + 20_000).toISOString(), 2], [at(0.5), 2]] as const) {
    state.computers = [computer({ endsAt })];
    f.notifications.check();
    // Settled, not only sent: one still being sent is passed over for that alone.
    await until(async () => (await settled()).length === told);
    state.now += MINUTE;
  }
  await f.close();
  assert.equal(f.sent.length, 2, 'one for each account');
});

test('a computer that follows a host leaves its own sign-in to it, for good, and still tells of those joined to it', async t => {
  const state: Parameters<typeof service>[2] = { now: start, computers: [computer({ endsAt: at(5) })], host: HOST };
  const f = await service(t, await folder(t), state);
  await f.notifications.subscribe({ subscription: subscription() });
  f.notifications.check();
  // What was found is settled a moment later; the host then goes silent.
  await new Promise(resolve => setImmediate(resolve));
  state.host = undefined;
  f.notifications.check();
  state.host = HOST;
  state.computers = [...state.computers, computer({ id: NODE, name: 'gpu-box', endsAt: at(5) })];
  f.notifications.check();
  await f.close();
  assert.equal(f.sent.length, 1);
});
