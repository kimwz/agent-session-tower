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

test('a conversation opened at a message stays there until it is left for the latest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked: string[] = [], read: string[] = [];
  let left = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url, 'http://tower');
    if (pathname !== '/api/sessions/claude%3As') return Response.json({ compaction: null });
    asked.push(searchParams.toString());
    return Response.json(answer(searchParams));
  });
  const place = { messageId: 'm119', timestamp: at(119), cursor: 120 };
  const show = async (props: Partial<ComponentProps<typeof ChatPanel>> = {}) => {
    await screen.render(h(ChatPanel, { sessionId: 'claude:s', session: session(at(300)), allSessions: [], runs: [], token: 'token', connected: true, widthProperty: null, readRevision: 'r', onRead: id => { read.push(id); },
      onClose() {}, onNavigate() {}, onSnapshotRefresh() {}, onSessionUpdate() {}, onLeavePlace: () => { left++; }, ...props }));
    // The reads wait on timers and answers, so both get their turn.
    for (let round = 0; round < 3; round++) await act(async () => { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); });
  };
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
  assert.equal(left, 1);
  await show();
  assert.deepEqual(asked.splice(0), ['limit=100']);
  assert.deepEqual([has(119), has(200), has(299)], [false, true, true]);

  // Another result of the same conversation, whose message is not where it was: that is said, and the latest shown.
  const gone = { ...place, timestamp: at(118) };
  await show({ place: gone });
  assert.equal(left, 2);
  await show();
  assert.match(screen.text(), /검색 결과가 오래되었습니다/);
  assert.equal(has(299), true);
  await show({ place });
  assert.doesNotMatch(screen.text(), /검색 결과가 오래되었습니다/);
  assert.deepEqual([has(119), has(299)], [true, false]);
  await screen.render(null);
});
