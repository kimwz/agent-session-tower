import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { SessionService } from '../../../server/sessions/service.js';
import { PageSearch } from '../../../server/sessions/page-search.js';
import type { SearchConversation } from '../../../server/sessions/search.js';
import type { SessionSearchPage } from '../../../shared/session-search.js';
import type { Session } from '../../../shared/types.js';

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const day = (n: number, minute = 0) => `2026-09-0${n}T10:${String(minute).padStart(2, '0')}:00.000Z`;
type Said = ['user' | 'assistant' | 'tool' | 'notice', string];

/** Claude rows of a conversation, a minute apart. */
const claude = (n: number, said: Said[]) => said.map(([role, text], index) => JSON.stringify(role === 'tool'
  ? { type: 'assistant', sessionId: id(n), cwd: '/work/app', uuid: `m${index}`, timestamp: day(n, index), message: { role: 'assistant', content: [{ type: 'tool_use', id: `tool${index}`, name: 'Bash', input: { command: text } }] } }
  : role === 'notice'
    ? { type: 'user', sessionId: id(n), cwd: '/work/app', uuid: `m${index}`, timestamp: day(n, index), message: { role: 'user', content: `<task-notification><task-id>x</task-id><status>completed</status><summary>${text}</summary></task-notification>` } }
    : { type: role, sessionId: id(n), cwd: '/work/app', uuid: `m${index}`, timestamp: day(n, index), message: { role, content: text } })).join('\n') + '\n';
/** A Codex rollout, whose messages have no id of their own. */
const codex = (n: number, texts: string[]) => [
  { type: 'session_meta', timestamp: day(n), payload: { id: id(n), cwd: '/work/other', timestamp: day(n) } },
  ...texts.map((text, index) => ({ type: 'response_item', timestamp: day(n, index), payload: { type: 'message', role: index % 2 ? 'assistant' : 'user', content: [{ type: index % 2 ? 'output_text' : 'input_text', text }], ...(index % 2 ? { phase: 'final' } : {}) } })),
].map(row => JSON.stringify(row)).join('\n') + '\n';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-page-search-')));
  const claudeHome = join(root, 'claude'), codexHome = join(root, 'codex');
  await Promise.all([mkdir(join(claudeHome, 'projects', 'app'), { recursive: true }), mkdir(join(codexHome, 'sessions'), { recursive: true })]);
  const sessions = new SessionService({ claudeHome, codexHome, inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  t.after(async () => { sessions.stop(); await rm(root, { recursive: true, force: true }); });
  return { sessions,
    claude: (n: number, said: Said[]) => writeFile(join(claudeHome, 'projects', 'app', `${id(n)}.jsonl`), claude(n, said)),
    archived: async (n: number, texts: string[]) => {
      const path = join(codexHome, 'sessions', `rollout-2026-09-0${n}T10-00-00-${id(n)}.jsonl.zst`);
      await writeFile(path, zstdCompressSync(Buffer.from(codex(n, texts))));
      await utimes(path, new Date(day(n)), new Date(day(n)));
    },
    search: (budget?: { ms: number; bytes: number }) => new PageSearch({ sessions: () => sessions.list(), search: (session, query) => sessions.search(session, query), ...(budget ? { budget } : {}) }) };
}

test('a result names the message, when it was said and the words around the match, newest conversation first', async t => {
  const f = await fixture(t);
  await f.claude(1, [['user', 'Why does the webhook fail?'], ['assistant', 'It answers 500.'], ['user', 'Retry the webhook']]);
  await f.archived(2, [`${'context '.repeat(30)}the webhook secret is old ${'more '.repeat(60)}`, 'Changed it.']);
  await f.sessions.refresh();
  const page = await f.search().run({ query: '  Webhook ' });
  assert.deepEqual(page.sessions.map(item => [item.id, item.provider, item.cwd, item.matchCount]), [[`codex:${id(2)}`, 'codex', '/work/other', 1], [`claude:${id(1)}`, 'claude', '/work/app', 2]]);
  assert.equal(page.searched, 2);
  assert.equal(page.nextCursor, undefined);
  assert.deepEqual(page.sessions[1]!.matches.map(match => [match.role, match.timestamp, match.excerpt]), [['user', day(1, 2), 'Retry the webhook'], ['user', day(1), 'Why does the webhook fail?']]);
  const around = page.sessions[0]!.matches[0]!.excerpt;
  assert.match(around, /^….{0,30}webhook secret is old .*…$/);
  // The cursor pages back to just after the match, archived records included, so the conversation opens there.
  for (const hit of page.sessions) for (const match of hit.matches) {
    const opened = (await f.sessions.detail(hit.id, match.cursor, 1))!;
    assert.deepEqual([opened.messages.at(-1)?.id, opened.messages.at(-1)?.timestamp], [match.messageId, match.timestamp]);
  }
});

test('only what the person and the agent said is searched, and agents’ own searches keep finding notices', async t => {
  const f = await fixture(t);
  await f.claude(1, [['tool', 'grep checkpoint'], ['notice', 'checkpoint job ended']]);
  await f.claude(2, [['assistant', 'The checkpoint holds.']]);
  await f.sessions.refresh();
  assert.deepEqual((await f.search().run({ query: 'checkpoint' })).sessions.map(item => item.id), [`claude:${id(2)}`]);
  assert.equal((await f.sessions.search(`claude:${id(1)}`, { terms: ['checkpoint'], keep: 3 }))!.count, 1);
});

test('a search that spends its budget goes on from the cursor, inside a long or archived conversation too, and finds everything once', async t => {
  const f = await fixture(t);
  // Larger than one read, so a budget of one byte stops inside each conversation.
  const long = 'x'.repeat(40_000);
  await f.claude(1, Array.from({ length: 12 }, (_, n): Said => ['assistant', `needle ${n} ${long}`]));
  await f.archived(2, Array.from({ length: 12 }, (_, n) => `needle ${n} ${long}`));
  await f.claude(3, [['user', 'nothing here']]);
  await f.claude(4, [['user', 'needle once']]);
  await f.sessions.refresh();
  const whole = await f.search().run({ query: 'needle' });
  assert.deepEqual(whole.sessions.map(item => item.matchCount), [1, 12, 12]);
  for (const budget of [{ ms: 60_000, bytes: 1 }, { ms: 0, bytes: Number.MAX_SAFE_INTEGER }]) {
    const search = f.search(budget);
    const counts = new Map<string, number>();
    let cursor: string | undefined, pages = 0, searched = 0;
    do {
      const page: SessionSearchPage = await search.run({ query: 'needle', ...(cursor ? { cursor } : {}) });
      for (const hit of page.sessions) counts.set(hit.id, (counts.get(hit.id) ?? 0) + hit.matchCount);
      assert.notEqual(page.nextCursor, cursor ?? '', 'every page moves forward');
      cursor = page.nextCursor;
      searched += page.searched;
      pages++;
    } while (cursor);
    assert.deepEqual([...counts], [[`claude:${id(4)}`, 1], [`codex:${id(2)}`, 12], [`claude:${id(1)}`, 12]]);
    assert.equal(searched, 4, 'a conversation read in parts counts once');
    assert.ok(pages > 4, `one budget covers less than one of the long conversations: ${pages} pages`);
  }
});

test('a cancelled search ends while an archived record is being read', async t => {
  const f = await fixture(t);
  await f.archived(1, Array.from({ length: 40 }, (_, n) => `needle ${n} ${'x'.repeat(40_000)}`));
  await f.sessions.refresh();
  const controller = new AbortController();
  const reason = new Error('replaced');
  let read = 0;
  // The first match is found well before the end; from there on nothing more may be read.
  const reading = f.sessions.search(`codex:${id(1)}`, { terms: ['needle'], keep: 1, signal: controller.signal, get since() { if (read++ === 0) controller.abort(reason); return undefined; } });
  await assert.rejects(reading, error => error === reason);
  assert.ok(read < 80, `the rest was still read: ${read}`);
});

/** A search that waits inside its first conversation until it is cancelled or let go on. */
function waiting() {
  const started: Array<{ query: string; finish(): void }> = [];
  const session = { id: 'claude:a', provider: 'claude', title: 'A', cwd: '/a', project: 'a', createdAt: day(1), updatedAt: day(1) } as Session;
  const search: SearchConversation = (_id, query) => new Promise((resolve, reject) => {
    started.push({ query: query.terms[0]!, finish: () => resolve({ count: 0, matches: [], bytes: 1 }) });
    query.signal!.addEventListener('abort', () => reject(query.signal!.reason));
  });
  return { started, search: new PageSearch({ sessions: () => [session], search }) };
}

test('a new search ends only the same screen’s earlier one', async () => {
  const { started, search } = waiting();
  const first = search.run({ query: 'first', screen: 'one' });
  const other = search.run({ query: 'other', screen: 'two' });
  const unnamed = search.run({ query: 'unnamed' });
  const second = search.run({ query: 'second', screen: 'one' });
  await assert.rejects(first, { kind: 'conflict' });
  assert.deepEqual(started.map(item => item.query), ['first', 'other', 'unnamed', 'second']);
  for (const item of started) item.finish();
  assert.deepEqual((await Promise.all([other, unnamed, second])).map(page => page.searched), [1, 1, 1]);
  // A finished search leaves nothing behind to cancel.
  const third = search.run({ query: 'third', screen: 'one' });
  started.at(-1)!.finish();
  assert.equal((await third).searched, 1);
});

test('the period, provider and folder narrow a search, and a conversation that cannot be read is counted', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(day(9)) });
  const f = await fixture(t);
  await f.claude(1, [['user', 'needle old']]);
  await f.claude(8, [['user', 'needle new']]);
  await f.archived(7, ['needle archived']);
  await f.sessions.refresh();
  const ids = async (input: object) => (await f.search().run({ query: 'needle', ...input })).sessions.map(item => item.id);
  assert.deepEqual(await ids({ days: 3 }), [`claude:${id(8)}`, `codex:${id(7)}`]);
  assert.deepEqual(await ids({ provider: 'claude' }), [`claude:${id(8)}`, `claude:${id(1)}`]);
  assert.deepEqual(await ids({ cwd: '/work/other' }), [`codex:${id(7)}`]);
  const broken = await new PageSearch({ sessions: () => f.sessions.list(), search: (session, query) => session === `claude:${id(8)}` ? Promise.reject(new Error('EACCES')) : f.sessions.search(session, query) }).run({ query: 'needle' });
  assert.deepEqual([broken.sessions.length, broken.searched, broken.unreadable], [2, 3, 1]);
});

test('closed and master conversations are found and say so', async t => {
  const f = await fixture(t);
  await f.claude(1, [['user', 'needle closed']]);
  await f.claude(2, [['user', 'needle master']]);
  await f.sessions.refresh();
  const search = new PageSearch({ search: (session, query) => f.sessions.search(session, query),
    sessions: () => f.sessions.list().map(session => ({ ...session, customTitle: 'Named', ...(session.id === `claude:${id(1)}` ? { closed: true } : { master: true as const }) })) });
  assert.deepEqual((await search.run({ query: 'needle' })).sessions.map(item => [item.title, item.closed, item.master]), [['Named', undefined, true], ['Named', true, undefined]]);
});

test('a request that makes no sense is refused', async () => {
  const search = new PageSearch({ sessions: () => [], search: async () => undefined });
  for (const input of [undefined, {}, { query: ' ' }, { query: 'x'.repeat(201) }, { query: 'x', days: 0 }, { query: 'x', days: Number.NaN }, { query: 'x', provider: 'other' }, { query: 'x', cursor: 'nonsense' }, { query: 'x', screen: 'a b' }, { query: 'x', tools: true }]) {
    await assert.rejects(search.run(input), { kind: 'invalid' }, JSON.stringify(input));
  }
});

test('a conversation opened in its middle reads on to its end, plain or archived', async t => {
  const f = await fixture(t);
  await f.claude(1, Array.from({ length: 7 }, (_, n): Said => [n % 2 ? 'assistant' : 'user', `message ${n}`]));
  await f.archived(2, Array.from({ length: 7 }, (_, n) => `message ${n}`));
  await f.sessions.refresh();
  for (const session of [`claude:${id(1)}`, `codex:${id(2)}`]) {
    const whole = (await f.sessions.detail(session))!.messages;
    const found = (await f.sessions.search(session, { terms: ['message', '2'], keep: 1 }))!.matches[0]!;
    const before = (await f.sessions.detail(session, found.cursor, 2))!;
    const messages = [...before.messages];
    let next: number | undefined = found.cursor;
    while (next !== undefined) {
      const page: { messages: typeof messages; nextAfter?: number } = (await f.sessions.following(session, next, 2))!;
      assert.ok(page.messages.length <= 2);
      messages.push(...page.messages);
      next = page.nextAfter;
    }
    assert.deepEqual(messages, whole.slice(1), session);
  }
  assert.equal(await f.sessions.following('claude:unknown', 0), undefined);
});
