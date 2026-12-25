import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { notificationMessage, NotificationService, pendingEvents, type NotificationContext } from '../../../server/notifications/service.js';
import type { AgentQuestion, Run, Session } from '../../../shared/types.js';
import { answerText } from '../../../shared/questions.js';

const start = Date.parse('2026-12-20T00:00:00Z');
const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
const run = (id: string, fields: Partial<Run> = {}): Run => ({ id, sessionId: 's1', prompt: 'Paint it', status: 'running', createdAt: at(0), startedAt: at(0), output: '', origin: { kind: 'owner' }, ...fields });
const colour: AgentQuestion = { title: 'Which colour?', options: ['Red', 'Blue'] }, size: AgentQuestion = { title: 'Which size?' };
const asked = (id: string, minutes: number, questions = [colour]) => ({ id, askedAt: at(minutes), questions });
const session: Session = { id: 's1', nativeId: 'n1', provider: 'codex', title: 'Paint', cwd: '/work/app', project: 'app', status: 'working', statusReason: '',
  createdAt: at(0), updatedAt: at(0), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };

/** A service on a clock and a run list the test moves; `check` waits until what it found was sent or decided. */
async function service(t: TestContext, dir: string, state: { now: number; runs: Run[] }, context: Partial<NotificationContext> = {}) {
  const sent: string[] = [];
  const fetcher = (async (url: string | URL | Request) => { sent.push(String(url)); return new Response(null, { status: 201 }); }) as typeof fetch;
  const notifications = new NotificationService(dir, { runs: () => state.runs, session: () => session, project: () => 'App', trigger: () => undefined, ...context }, fetcher, () => state.now);
  await notifications.start();
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await notifications.close(); } };
  t.after(close);
  return { sent, close, notifications };
}
const folder = async (t: TestContext) => { const dir = await mkdtemp(join(tmpdir(), 'tower-question-push-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const subscription = () => {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://push.example/${randomBytes(4).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
};

test('each new question is one event, whichever run reports it, and old ones are none', () => {
  const runs = [run('a', { asked: [asked('call_1', 1), asked('call_2', 2, [colour, size])] }), run('b', { asked: [asked('call_2', 3), asked('call_old', -90)] })];
  assert.deepEqual(pendingEvents(runs, 0, new Set(), start + 5 * 60_000).map(event => event.key), ['asked:s1:call_1', 'asked:s1:call_2']);
  assert.deepEqual(pendingEvents(runs, Date.parse(at(1)), new Set(), start + 5 * 60_000).map(event => event.key), ['asked:s1:call_2'], 'asked before this Tower started');
  assert.deepEqual(pendingEvents(runs, 0, new Set(['asked:s1:call_1', 'asked:s1:call_2']), start + 5 * 60_000), []);
});

test('the push names the question and opens its conversation', () => {
  const context: NotificationContext = { runs: () => [], session: () => session, project: () => 'App', trigger: () => undefined };
  const [event] = pendingEvents([run('a', { asked: [asked('call_1', 1, [colour, size])] })], 0, new Set(), start + 60_000);
  assert.deepEqual(notificationMessage(event, context, 'ko'), { title: 'App · 답을 기다리는 질문', body: 'Paint\nWhich colour? / Which size?', url: '/?session=s1', tag: 'asked:s1:call_1' });
  assert.equal(notificationMessage(event, context, 'en').title, 'App · Question waiting for you');
  const [linked] = pendingEvents([run('a', { asked: [asked('call_1', 1, [{ title: 'Approved on [the **device** page](https://device.test/auth?code=QW)?' }])] })], 0, new Set(), start + 60_000);
  assert.equal(notificationMessage(linked, context, 'en').body, 'Paint\nApproved on the device page?');
});

test('a question is pushed once, not again after a restart, and none that an old history holds', async t => {
  const dir = await folder(t), state = { now: start, runs: [run('old', { asked: [asked('call_old', -5)] })] };
  const first = await service(t, dir, state);
  await first.notifications.subscribe({ subscription: subscription() });
  state.now = Date.parse(at(2));
  state.runs = [...state.runs, run('a', { asked: [asked('call_1', 1)] })];
  first.notifications.check(); first.notifications.check();
  await first.close();
  assert.equal(first.sent.length, 1);
  state.now = Date.parse(at(3));
  const second = await service(t, dir, state);
  second.notifications.check();
  await second.close();
  assert.equal(second.sent.length, 0);
});

test('a question answered before it is told of, asked in the master\'s own chat, or left by a stopped turn is not pushed', async t => {
  const reply = (question: AgentQuestion, minutes: number) => run(`reply-${question.title}`, { prompt: answerText(question, 'Red'), status: 'queued', createdAt: at(minutes) });
  const cases: [string, Run[], Partial<NotificationContext>, number][] = [
    ['waiting', [run('a', { asked: [asked('call_1', 1, [colour, size])] }), reply(colour, 2)], {}, 1],
    ['answered', [run('a', { asked: [asked('call_1', 1, [colour, size])] }), reply(colour, 2), reply(size, 2)], {}, 0],
    ['answered by a message that was stopped before it went out', [run('a', { asked: [asked('call_1', 1)] }), { ...reply(colour, 2), status: 'cancelled', startedAt: undefined }], {}, 1],
    ['answered by a turn that was stopped later', [run('a', { asked: [asked('call_1', 1)] }), { ...reply(colour, 2), status: 'cancelled' }], {}, 0],
    ['another question in the same words was answered', [run('a', { asked: [asked('call_0', 0, [{ title: colour.title, options: ['Red', 'Green'] }]), asked('call_1', 1, [{ title: colour.title, options: ['Blue'] }])] }), reply(colour, 2)], {}, 1],
    ['asked again after an answer', [run('a', { asked: [asked('call_1', 3)] }), reply(colour, 2)], {}, 1],
    ['master', [run('a', { asked: [asked('call_1', 1)] })], { session: () => ({ ...session, master: true }) }, 0],
    ['stopped', [run('a', { asked: [asked('call_1', 1)], status: 'cancelled', finishedAt: at(2) })], {}, 0],
  ];
  for (const [name, runs, context, pushes] of cases) await t.test(name, async t => {
    const state = { now: start, runs: [] as Run[] };
    const f = await service(t, await folder(t), state, context);
    await f.notifications.subscribe({ subscription: subscription() });
    state.now = Date.parse(at(4)); state.runs = runs;
    f.notifications.check();
    await f.close();
    assert.equal(f.sent.length, pushes);
  });
});
