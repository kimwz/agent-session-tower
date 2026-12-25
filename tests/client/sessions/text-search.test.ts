import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { answersTextSearch, markWords, mergeHits, TextSearch, type TextSearchState } from '../../../client/src/sessions/text-search.js';
import { TextSearchResults, TextSearchStart } from '../../../client/src/sessions/SessionTextSearch.js';
import type { SessionSearchHit, SessionSearchPage } from '../../../shared/session-search.js';

const hit = (id: string, ...at: number[]): SessionSearchHit => ({ id, title: `About ${id}`, provider: 'claude', cwd: `/work/${id}`, project: id, updatedAt: '2026-12-01T00:00:00.000Z', matchCount: at.length,
  matches: at.map(n => ({ messageId: `${id}-${n}`, role: 'user' as const, timestamp: `2026-12-01T00:00:0${n}.000Z`, excerpt: `a Webhook at ${n}`, cursor: n })) });
const page = (sessions: SessionSearchHit[], nextCursor?: string, more: Partial<SessionSearchPage> = {}): SessionSearchPage => ({ sessions, searched: 100, ...(nextCursor ? { nextCursor } : {}), ...more });

/** Answers given one by one, each to a request that waits for it. */
function scripted() {
  const asked: Array<{ params: Record<string, string>; signal: AbortSignal; answer(page: SessionSearchPage): void; fail(error: Error): void }> = [];
  const search = new TextSearch((params, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    asked.push({ params: Object.fromEntries(params), signal, answer: resolve, fail: reject });
  }));
  return { search, asked };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('a search goes on by itself through short answers until everything is read', async () => {
  const { search, asked } = scripted();
  const states: TextSearchState[] = [];
  search.subscribe(() => states.push(search.current()));
  const done = search.start({ query: 'webhook', days: 7, provider: 'claude', cwd: '/work/a' });
  assert.deepEqual(asked[0]!.params, { q: 'webhook', days: '7', provider: 'claude', cwd: '/work/a' });
  asked[0]!.answer(page([], 'inside-a'));
  await settled();
  assert.equal(asked[1]!.params.cursor, 'inside-a');
  assert.deepEqual([search.current().phase, search.current().searched], ['searching', 100]);
  asked[1]!.answer(page([hit('a', 2)], 'later-in-a', { unreadable: 1, partial: 1 }));
  await settled();
  asked[2]!.answer(page([hit('a', 5, 4, 3), hit('b', 1)]));
  await done;
  const found = search.current();
  assert.deepEqual([found.phase, found.searched, found.unreadable, found.partial], ['done', 300, 1, 1]);
  assert.deepEqual(found.hits.map(item => [item.id, item.matchCount, item.matches.map(match => match.cursor)]), [['a', 4, [5, 4, 3]], ['b', 1, [1]]]);
  assert.equal(asked.length, 3);
});

test('a search pauses once it found enough, and goes on from there when asked', async () => {
  const { search, asked } = scripted();
  const first = search.start({ query: 'x' });
  asked[0]!.answer(page(Array.from({ length: 10 }, (_, n) => hit(`s${n}`, 1)), 'c1'));
  await first;
  assert.deepEqual([search.current().phase, asked.length], ['paused', 1]);
  const more = search.more();
  asked[1]!.answer(page([hit('t', 1)], 'c2'));
  await settled();
  assert.deepEqual([search.current().phase, asked[2]!.params.cursor], ['searching', 'c2'], 'ten more were asked for');
  asked[2]!.answer(page([]));
  await more;
  assert.deepEqual([search.current().phase, search.current().hits.length], ['done', 11]);
});

test('a stopped search keeps what it found, a new one drops it, and a late answer of either changes nothing', async () => {
  const { search, asked } = scripted();
  void search.start({ query: 'first' });
  asked[0]!.answer(page([hit('a', 1)], 'c1'));
  await settled();
  search.pause();
  assert.equal(asked[1]!.signal.aborted, true);
  asked[1]!.answer(page([hit('late', 1)]));
  await settled();
  assert.deepEqual([search.current().phase, search.current().hits.map(item => item.id)], ['paused', ['a']]);
  void search.more();
  assert.equal(asked[2]!.params.cursor, 'c1', 'the answer that was cut off is asked for again');
  void search.start({ query: 'second' });
  assert.equal(asked[2]!.signal.aborted, true);
  assert.equal(asked[3]!.params.cursor, undefined);
  assert.deepEqual([search.current().phase, search.current().hits, search.current().request], ['searching', [], { query: 'second' }]);
  search.clear();
  assert.equal(search.current().request, undefined);
});

test('a conversation read again from its start replaces what was found in it, also when nothing is found again', async () => {
  const { search, asked } = scripted();
  const done = search.start({ query: 'x' });
  asked[0]!.answer(page([hit('b', 1), hit('a', 3, 2)], 'inside-a'));
  await settled();
  asked[1]!.answer(page([hit('a', 2)], 'later-in-a', { reread: 'a', searched: 0 }));
  await settled();
  assert.deepEqual(search.current().hits.map(item => [item.id, item.matchCount]), [['b', 1], ['a', 1]]);
  asked[2]!.answer(page([hit('a', 3)], 'inside-a-again', { searched: 0 }));
  await settled();
  assert.deepEqual(search.current().hits.map(item => [item.id, item.matchCount, item.matches.map(match => match.cursor)]), [['b', 1, [1]], ['a', 2, [3, 2]]]);
  asked[3]!.answer(page([], undefined, { reread: 'a', searched: 0 }));
  await done;
  assert.deepEqual([search.current().hits.map(item => item.id), search.current().searched], [['b'], 100]);
});

test('a search started over by a new worker replaces everything shown', async () => {
  const { search, asked } = scripted();
  const done = search.start({ query: 'x' });
  asked[0]!.answer(page([hit('b', 1), hit('a', 1)], 'c1', { unreadable: 2, partial: 1 }));
  await settled();
  asked[1]!.answer(page([hit('c', 1), hit('b', 1)], 'c2', { restarted: true }));
  await settled();
  assert.deepEqual([search.current().hits.map(item => [item.id, item.matchCount]), search.current().searched, search.current().unreadable, search.current().partial], [[['c', 1], ['b', 1]], 100, 0, 0]);
  assert.deepEqual(search.current().request, { query: 'x' });
  asked[2]!.answer(page([hit('a', 1)]));
  await done;
  assert.deepEqual([search.current().hits.length, search.current().searched], [3, 200]);
});

test('a failure says why, and the search goes on from where it was', async () => {
  const { search, asked } = scripted();
  void search.start({ query: 'x' });
  asked[0]!.answer(page([hit('a', 1)], 'c1'));
  await settled();
  asked[1]!.fail(new Error('worker is being replaced'));
  await settled();
  assert.deepEqual([search.current().phase, search.current().error, search.current().hits.length], ['failed', 'worker is being replaced', 1]);
  void search.more();
  assert.deepEqual([search.current().phase, search.current().error, asked[2]!.params.cursor], ['searching', '', 'c1']);
  search.clear();
});

test('results stay while they answer what the sidebar is set to', () => {
  const found = { query: 'a', days: 7 };
  assert.equal(answersTextSearch(found, { query: 'a', days: 7 }), true);
  for (const wanted of [{ query: 'ab', days: 7 }, { query: 'a', days: 1 }, { query: 'a' }, { query: 'a', days: 7, provider: 'codex' as const }, { query: 'a', days: 7, cwd: '/x' }]) assert.equal(answersTextSearch(found, wanted), false);
  assert.equal(answersTextSearch({ query: 'a' }, { query: 'a', days: 7 }), true, 'every period was searched');
  assert.equal(answersTextSearch(undefined, { query: 'a' }), false);
});

test('the searched words are marked in either case, whatever characters they hold', () => {
  assert.deepEqual(markWords('…a Webhook, webhook (v2)…', ['webhook', '(v2)']), [{ text: '…a ', found: false }, { text: 'Webhook', found: true }, { text: ', ', found: false }, { text: 'webhook', found: true }, { text: ' ', found: false }, { text: '(v2)', found: true }, { text: '…', found: false }]);
  assert.deepEqual(markWords('plain', []), [{ text: 'plain', found: false }]);
});

test('one conversation found in several answers is one result', () => {
  assert.deepEqual(mergeHits([hit('a', 1), hit('b', 1)], [hit('a', 3, 2)]).map(item => [item.id, item.matchCount, item.matches.map(match => match.cursor)]), [['a', 3, [3, 2, 1]], ['b', 1, [1]]]);
});

const state = (patch: Partial<TextSearchState>): TextSearchState => ({ request: { query: 'webhook', days: 7 }, phase: 'done', hits: [], searched: 12, unreadable: 0, partial: 0, error: '', ...patch });
const render = (value: TextSearchState, onlyHere = false) => renderToStaticMarkup(createElement(TextSearchResults, { state: value, onlyHere, onOpen() {}, onMore() {}, onPause() {}, onAllTime() {}, onClose() {} }));

test('a result shows its conversation, when it was said and the marked words around the match', () => {
  const html = render(state({ hits: [{ ...hit('a', 5, 4), matchCount: 6, closed: true, master: true }] }));
  assert.match(html, /About a/);
  assert.match(html, /<time dateTime="2026-12-01T00:00:05.000Z">/);
  assert.match(html, /a <mark>Webhook<\/mark> at 5/);
  assert.match(html, /이 대화에 4곳 더 있습니다/);
  assert.match(html, /마스터/);
  assert.match(html, /종료됨/);
});

test('each state of a search says how far it is and offers what can be done next', () => {
  const searching = render(state({ phase: 'searching' }), true);
  assert.match(searching, /찾는 중 · 대화 12개를 읽었습니다/);
  assert.match(searching, /멈추기/);
  assert.match(searching, /이 컴퓨터의 대화만 찾습니다/);
  assert.match(render(state({ phase: 'paused' })), /더 찾기/);
  const none = render(state({ unreadable: 2, partial: 3 }));
  assert.match(none, /대화 12개를 모두 읽었지만 찾지 못했습니다/);
  assert.match(none, /2개는 기록을 읽지 못했습니다/);
  assert.match(none, /3개는 기록이 너무 커서 앞부분만 찾았습니다/);
  assert.match(none, /본문 검색 결과 · 최근 7일/);
  assert.match(none, /전체 기록에서 찾기/);
  assert.doesNotMatch(render(state({ request: { query: 'webhook' } })), /전체 기록에서 찾기/);
  assert.match(render(state({ phase: 'failed', error: 'no' })), /role="alert".*no.*다시 시도/);
});

test('the start says when it cannot search: an older worker, or another computer’s list', () => {
  const start = (blocked?: 'worker' | 'computer') => renderToStaticMarkup(createElement(TextSearchStart, { ...(blocked ? { blocked } : {}), onStart() {} }));
  assert.match(start(), /<button.*본문에서 찾기/);
  assert.match(start('worker'), /실행 워커가 업데이트된 뒤에/);
  assert.match(start('computer'), /이 컴퓨터의 대화에서만/);
  assert.doesNotMatch(start('worker') + start('computer'), /<button/);
});
