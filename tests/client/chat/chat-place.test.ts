import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h, type ComponentProps } from 'react';
import { mountRoot } from '../../helpers/mini-dom.js';
import type { ChatMessage, Session, SessionDetail } from '../../../shared/types.js';

const screen = await mountRoot();
Object.assign(document, { visibilityState: 'visible' });
Object.assign(globalThis, { innerWidth: 1440, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
const { ChatPanel } = await import('../../../client/src/chat/ChatPanel.js');
const { setLanguage } = await import('../../../client/src/i18n/i18n.js');
setLanguage('ko');

const session = (updatedAt: string): Session => ({ id: 'claude:s', nativeId: 's', provider: 'claude', title: 'Payments', cwd: '/work', project: 'work', status: 'idle', statusReason: '', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt, lastMessage: '', messageCount: 300, isSubagent: false, resumable: true });
const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
const messages = (from: number, to: number): ChatMessage[] => Array.from({ length: to - from }, (_, index) => ({ id: `m${from + index}`, role: 'assistant', text: `line ${from + index}.`, timestamp: at(from + index) }));
/** A conversation of 300 messages whose cursors are the messages' numbers. */
function answer(query: URLSearchParams): SessionDetail {
  const limit = Number(query.get('limit')), after = query.get('after');
  const from = after === null ? Math.max(0, Number(query.get('before') ?? 300) - limit) : Number(after);
  const to = after === null ? Number(query.get('before') ?? 300) : Math.min(300, from + limit);
  return { session: session(at(300)), messages: messages(from, to), hasMore: from > 0, ...(from > 0 ? { nextBefore: from } : {}), ...(after !== null && to < 300 ? { nextAfter: to } : {}) };
}

/** The chat of that conversation: `asked` is every page it read, `answers` what the next ones are answered with instead. */
function mounted(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [], read: string[] = [];
  const f = { asked, read, left: 0, next: [] as Array<() => Response | Promise<Response>>, sent: undefined as undefined | (() => Response | Promise<Response>),
    async show(props: Partial<ComponentProps<typeof ChatPanel>> = {}) {
      await screen.render(h(ChatPanel, { sessionId: 'claude:s', session: session(at(300)), allSessions: [], runs: [], token: 'token', connected: true, widthProperty: null, readRevision: 'r', onRead: id => { read.push(id); },
        onClose() {}, onNavigate() {}, onSnapshotRefresh() {}, onSessionUpdate() {}, onLeavePlace: () => { f.left++; }, ...props }));
      await f.settle();
    },
    // The reads wait on timers and answers, so both get their turn.
    async settle() { for (let round = 0; round < 3; round++) await act(async () => { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }); } };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://tower');
    if (pathname === '/api/sessions/claude%3As/messages') return f.sent!();
    if (pathname !== '/api/sessions/claude%3As') return Response.json({ compaction: null });
    asked.push(searchParams.toString());
    return f.next.shift()?.() ?? Response.json(answer(searchParams));
  });
  return f;
}
const placeAt = (n: number) => ({ messageId: `m${n}`, timestamp: at(n), cursor: n + 1 });

test('a conversation opened at a message stays there until it is left for the latest', async t => {
  const f = mounted(t), { asked, read, show } = f;
  const place = placeAt(119);
  const has = (n: number) => screen.text().includes(`line ${n}.`);

  await show({ place });
  assert.deepEqual(asked.splice(0).sort(), ['limit=50&after=120', 'limit=50&before=120']);
  assert.deepEqual([has(69), has(70), has(119), has(169), has(170)], [false, true, true, true, false]);
  assert.equal(screen.find('article').filter(props => String(props.className).includes('found')).length, 1);

  // New messages, a lost connection and its return leave it as it is, unread.
  await show({ place, session: { ...session(at(400)), messageCount: 340 } });
  await show({ place, connected: false });
  await show({ place, connected: true });
  assert.deepEqual(asked, []);
  assert.deepEqual(read, []);
  assert.equal(has(169), true);

  await screen.press('이후 대화 불러오기');
  await show({ place });
  assert.deepEqual(asked.splice(0), ['limit=100&after=170']);
  assert.deepEqual([has(70), has(269), has(270)], [true, true, false]);

  await screen.press('최신으로');
  assert.equal(f.left, 1);
  await show();
  assert.deepEqual(asked.splice(0), ['limit=100']);
  assert.deepEqual([has(119), has(200), has(299)], [false, true, true]);

  // Another result of the same conversation, whose message is not where it was: that is said, and the latest shown.
  const gone = { ...place, timestamp: at(118) };
  await show({ place: gone });
  assert.equal(f.left, 2);
  await show();
  assert.match(screen.text(), /검색 결과가 오래되었습니다/);
  assert.equal(has(299), true);
  await show({ place });
  assert.doesNotMatch(screen.text(), /검색 결과가 오래되었습니다/);
  assert.deepEqual([has(119), has(299)], [true, false]);
  await screen.render(null);
});

test('each result chosen brings its message into view, in a conversation that is open already too', async t => {
  const f = mounted(t);
  await f.show();
  const scroller = screen.element('.chat-scroll');
  Object.assign(scroller, { clientHeight: 400, scrollHeight: 5000 });
  for (const [n, top] of [[119, 900], [60, 1300], [60, 1300]] as const) {
    // Emptied for the new pages, the conversation is at its top until the message is brought into view.
    scroller.scrollTop = 0;
    screen.lay({ '.chat-scroll': 100, '.chat-message.found': top });
    await f.show({ place: placeAt(n) });
    assert.match(screen.element('.chat-message.found').textContent, new RegExp(`line ${n}\\.`));
    assert.equal(scroller.scrollTop, top - 100 - 90, `line ${n}`);
  }
  // Reading on leaves it where the owner scrolled to.
  scroller.scrollTop = 42;
  await screen.press('이후 대화 불러오기');
  await f.settle();
  assert.equal(scroller.scrollTop, 42);
  screen.lay({});
  await screen.render(null);
});

test('reading on again after a failure takes the error away', async t => {
  const f = mounted(t);
  const place = placeAt(119);
  await f.show({ place });
  f.next.push(() => Response.json({ error: 'the record is busy' }, { status: 503 }));
  await screen.press('이후 대화 불러오기');
  await f.settle();
  assert.match(screen.text(), /the record is busy/);
  await screen.press('이후 대화 불러오기');
  await f.settle();
  assert.match(screen.text(), /line 200\./);
  assert.doesNotMatch(screen.text(), /the record is busy/);
  await screen.render(null);
});

test('a message still being sent when a result is opened leaves that place once it is sent', async t => {
  const f = mounted(t);
  const provider = { provider: 'claude', available: true, models: [] } as unknown as ComponentProps<typeof ChatPanel>['provider'];
  let sent!: () => void;
  f.sent = () => new Promise(resolve => { sent = () => resolve(Response.json({ run: { id: 'r' } })); });
  await f.show({ provider });
  await screen.fire(screen.find('textarea')[0]!, 'onChange', { target: { value: 'go on' } });
  await screen.fire(screen.find('form')[0]!, 'onSubmit', { preventDefault() {} });
  const place = placeAt(119);
  await f.show({ provider, place });
  assert.equal(f.left, 0);
  sent();
  await f.settle();
  assert.equal(f.left, 1);
  await screen.render(null);
});
