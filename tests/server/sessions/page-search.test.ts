import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { SessionService } from '../../../server/sessions/service.js';
import { asListed, PageSearch } from '../../../server/sessions/page-search.js';
import type { SessionSearchPage } from '../../../shared/session-search.js';
import type { Session } from '../../../shared/types.js';

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
/** Never spent, however slow the computer is; tests of the budget give their own. */
const UNLIMITED = { ms: 3_600_000, bytes: Number.MAX_SAFE_INTEGER };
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

async function fixture(t: TestContext, options: { compressedSearchBytes?: number } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-page-search-')));
  const claudeHome = join(root, 'claude'), codexHome = join(root, 'codex');
  await Promise.all([mkdir(join(claudeHome, 'projects', 'app'), { recursive: true }), mkdir(join(codexHome, 'sessions'), { recursive: true })]);
  const sessions = new SessionService({ claudeHome, codexHome, ...options, inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  t.after(async () => { sessions.stop(); await rm(root, { recursive: true, force: true }); });
  return { sessions,
    /** `later`: what is said in it on the last day. */
    claude: (n: number, said: Said[], later: Said[] = []) => writeFile(join(claudeHome, 'projects', 'app', `${id(n)}.jsonl`), claude(n, said) + (later.length ? claude(n, later).replaceAll(day(n).slice(0, 10), day(9).slice(0, 10)).replaceAll('"uuid":"m', '"uuid":"later') : '')),
    /** A Codex rollout, and the same one as Codex's compression worker leaves it. */
    codex: (n: number, texts: string[]) => writeFile(join(codexHome, 'sessions', `rollout-2026-09-0${n}T10-00-00-${id(n)}.jsonl`), codex(n, texts)),
    archived: async (n: number, texts: string[]) => {
      const path = join(codexHome, 'sessions', `rollout-2026-09-0${n}T10-00-00-${id(n)}.jsonl`);
      await writeFile(`${path}.zst`, zstdCompressSync(Buffer.from(codex(n, texts))));
      await utimes(`${path}.zst`, new Date(day(n)), new Date(day(n)));
      await rm(path, { force: true });
    },
    search: (budget = UNLIMITED) => new PageSearch({ sessions: () => sessions.list(), search: (session, query) => sessions.search(session, query), budget }) };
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

/** Every page of a search, joined as the page shows them. */
async function everything(search: PageSearch, query: string, between: (page: SessionSearchPage) => Promise<void> = async () => {}) {
  const counts = new Map<string, number>(), pages: SessionSearchPage[] = [];
  let cursor: string | undefined;
  do {
    const page: SessionSearchPage = await search.run({ query, ...(cursor ? { cursor } : {}) });
    assert.notEqual(page.nextCursor, cursor ?? '', 'every page moves forward');
    pages.push(page);
    if (page.restarted) counts.clear();
    if (page.reread) counts.delete(page.reread);
    for (const hit of page.sessions) counts.set(hit.id, (counts.get(hit.id) ?? 0) + hit.matchCount);
    cursor = page.nextCursor;
    if (cursor) await between(page);
  } while (cursor);
  return { counts: [...counts], pages, searched: pages.reduce((sum, page) => page.restarted ? page.searched : sum + page.searched, 0) };
}
// Larger than one read, so a budget of one byte stops inside a conversation.
const long = 'x'.repeat(40_000);
const needles = (count: number) => Array.from({ length: count }, (_, n) => `needle ${n} ${long}`);
const said = (texts: string[]) => texts.map((text): Said => ['assistant', text]);
const SPENT = [{ ms: 3_600_000, bytes: 1 }, { ms: 0, bytes: Number.MAX_SAFE_INTEGER }];

test('a search that spends its budget goes on from the cursor, inside a long conversation too, and finds everything once', async t => {
  const f = await fixture(t);
  await f.claude(1, said(needles(12)));
  await f.archived(2, needles(12));
  await f.claude(3, [['user', 'nothing here']]);
  await f.claude(4, [['user', 'needle once']]);
  await f.sessions.refresh();
  assert.deepEqual((await f.search().run({ query: 'needle' })).sessions.map(item => item.matchCount), [1, 12, 12]);
  for (const budget of SPENT) {
    const { counts, pages, searched } = await everything(f.search(budget), 'needle');
    assert.deepEqual(counts, [[`claude:${id(4)}`, 1], [`codex:${id(2)}`, 12], [`claude:${id(1)}`, 12]]);
    assert.equal(searched, 4, 'a conversation read in parts counts once');
    // Resuming inside an archived one would decompress what was read already, again for every page: it is read whole.
    assert.deepEqual(pages.slice(0, 3).map(page => page.sessions.map(hit => hit.matchCount)), [[1], [], [12]]);
    assert.ok(pages.length > 5, `one budget covers less than the long conversation: ${pages.length} pages`);
  }
});

test('an archived conversation beyond the limit is searched up to it, once, and the page says so', async t => {
  const f = await fixture(t, { compressedSearchBytes: 200_000 });
  await f.archived(2, needles(12));
  await f.claude(1, [['user', 'needle after it']]);
  await f.sessions.refresh();
  const { counts, pages } = await everything(f.search(SPENT[0]), 'needle');
  assert.deepEqual(pages.map(page => page.partial), [1, undefined]);
  assert.equal(counts.length, 2);
  assert.ok(counts[0]![1] > 2 && counts[0]![1] < 12, `the part up to the limit: ${counts[0]![1]}`);
});

test('a conversation that goes on while a search is paused is still found, in the place it had', async t => {
  const f = await fixture(t);
  for (const n of [1, 2, 3]) await f.claude(n, [['user', `needle ${n}`]]);
  await f.sessions.refresh();
  let paused = 0;
  const { counts, searched } = await everything(f.search(SPENT[0]), 'needle', async () => {
    if (paused++) return;
    // Now the most recently active, ahead of everything read so far.
    await f.claude(1, [['user', 'needle 1']], [['user', 'go on']]);
    await f.claude(8, [['user', 'needle in a new conversation']]);
    await f.sessions.refresh();
    assert.deepEqual(f.sessions.list().map(session => session.id).slice(0, 2).sort(), [`claude:${id(1)}`, `claude:${id(8)}`]);
  });
  assert.deepEqual(counts, [[`claude:${id(3)}`, 1], [`claude:${id(2)}`, 1], [`claude:${id(1)}`, 1]]);
  assert.equal(searched, 3);
});

test('a conversation whose record was replaced meanwhile is read again, and what it had shown is named to be dropped', async t => {
  const f = await fixture(t);
  await f.codex(2, needles(12));
  await f.sessions.refresh();
  let paused = 0;
  const { counts, pages } = await everything(f.search(SPENT[0]), 'needle', async page => {
    if (paused++) return;
    assert.ok(page.sessions[0]!.matchCount < 12);
    await f.archived(2, needles(12));
    await f.sessions.refresh(true);
  });
  assert.deepEqual(pages.map(page => page.reread), [undefined, `codex:${id(2)}`]);
  assert.deepEqual(counts, [[`codex:${id(2)}`, 12]]);
});

test('a search a new worker does not know starts over and says so', async t => {
  const f = await fixture(t);
  await f.claude(1, said(needles(12)));
  await f.claude(2, [['user', 'needle once']]);
  await f.sessions.refresh();
  const first = await f.search(SPENT[0]).run({ query: 'needle' });
  assert.equal(first.restarted, undefined);
  const next = await f.search(SPENT[0]).run({ query: 'needle', cursor: first.nextCursor });
  assert.deepEqual([next.restarted, next.searched, next.sessions.map(hit => hit.id)], [true, 1, [`claude:${id(2)}`]]);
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
  const broken = await new PageSearch({ sessions: () => f.sessions.list(), budget: UNLIMITED, search: (session, query) => session === `claude:${id(8)}` ? Promise.reject(new Error('EACCES')) : f.sessions.search(session, query) }).run({ query: 'needle' });
  assert.deepEqual([broken.sessions.length, broken.searched, broken.unreadable], [2, 3, 1]);
});

test('closed and master conversations are found and say so', async t => {
  const f = await fixture(t);
  await f.claude(1, [['user', 'needle closed']]);
  await f.claude(2, [['user', 'needle master']]);
  await f.sessions.refresh();
  const search = new PageSearch({ budget: UNLIMITED, search: (session, query) => f.sessions.search(session, query),
    sessions: () => f.sessions.list().map(session => ({ ...session, customTitle: 'Named', ...(session.id === `claude:${id(1)}` ? { closed: true } : { master: true as const }) })) });
  assert.deepEqual((await search.run({ query: 'needle' })).sessions.map(item => [item.title, item.closed, item.master]), [['Named', undefined, true], ['Named', true, undefined]]);
});

test('a result is titled and closed as the sidebar has it now', () => {
  const found = (session: string, more = {}) => ({ id: session, title: 'Before', provider: 'claude' as const, cwd: '/a', project: 'a', updatedAt: day(1), matchCount: 1, matches: [], ...more });
  const page = { searched: 3, nextCursor: 'c', sessions: [found('claude:a'), found('claude:b', { closed: true }), found('claude:gone', { closed: true })] };
  const now: Record<string, Partial<Session>> = { 'claude:a': { title: 'First words', customTitle: 'Payment errors', closed: true }, 'claude:b': { title: 'First words', closed: false } };
  const shown = asListed(page, session => now[session] as Session | undefined);
  assert.deepEqual(shown.sessions.map(item => [item.id, item.title, item.closed]), [['claude:a', 'Payment errors', true], ['claude:b', 'First words', undefined], ['claude:gone', 'Before', true]]);
  assert.deepEqual([shown.searched, shown.nextCursor], [3, 'c']);
});

test('a request that makes no sense is refused', async () => {
  const search = new PageSearch({ sessions: () => [], search: async () => undefined });
  for (const input of [undefined, {}, { query: ' ' }, { query: 'x'.repeat(201) }, { query: 'x', days: 0 }, { query: 'x', days: Number.NaN }, { query: 'x', provider: 'other' }, { query: 'x', cursor: 'nonsense' }, { query: 'x', tools: true }]) {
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
