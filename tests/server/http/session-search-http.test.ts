import test from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { fastScrypt } from '../../helpers/fast-scrypt.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRemoteAuthFixture } from '../../helpers/auth.js';
import { createMonitorServer, type Backend } from '../../../server/http/server.js';
import type { SessionSearchPage } from '../../../shared/session-search.js';
import type { Session, Snapshot } from '../../../shared/types.js';
import { TowerError } from '../../../shared/errors.js';

fastScrypt();

const found: SessionSearchPage = { searched: 1, sessions: [{ id: 'claude:s', title: 'S', provider: 'claude', cwd: '/s', project: 's', updatedAt: '', matchCount: 1,
  matches: [{ messageId: 'm', role: 'user', timestamp: '', excerpt: 'the word', cursor: 42 }] }], nextCursor: 'next' };

async function fixture(t: test.TestContext, backend: Partial<Backend>) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-session-search-http-'));
  const { auth, origins, cookie, fetch } = await createRemoteAuthFixture(directory);
  const snapshot: Snapshot = { sessions: [], groups: [], runs: [], providers: [], scanning: false, hostname: 'fixture', version: 'test', updatedAt: '' };
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: directory, auth, remote: { origins },
    backend: { snapshot: () => snapshot, detail: async () => undefined, enqueue: async () => { throw new Error('unused'); }, cancel: async () => {}, subscribe: () => () => {}, ...backend } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  return { cookie, get: (path: string, headers: Record<string, string> = { cookie }) => fetch(`${base}${path}`, { headers }) };
}

test('the owner’s page searches what conversations say; an agent and a visitor without a login do not', async t => {
  const calls: unknown[] = [];
  const f = await fixture(t, { sessionSearch: async input => { calls.push(input); return found; } });
  const reply = await f.get('/api/session-search?q=%EC%9B%B9%ED%9B%85%20retry&days=7&cursor=c&screen=tab');
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), found);
  assert.deepEqual(calls.splice(0), [{ query: '웹훅 retry', days: 7, cursor: 'c', screen: 'tab' }]);
  await f.get('/api/session-search?q=x&provider=codex&cwd=%2Fwork%2Fapp');
  assert.deepEqual(calls.splice(0), [{ query: 'x', provider: 'codex', cwd: '/work/app' }]);

  assert.equal((await f.get('/api/session-search?q=x', {})).status, 401);
  // A turn of Tower's own carries its calling credential, whatever else it was given.
  const refused = await f.get('/api/session-search?q=x', { cookie: f.cookie, 'X-Tower-Run-Capability': 'a'.repeat(64) });
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /sessions\.search/);
  assert.deepEqual(calls, []);
});

test('a search that cannot run says why', async t => {
  const older = await fixture(t, { sessionSearch: async () => { throw new TowerError('unavailable', '실행 워커가 아직 새 버전으로 바뀌지 않아 대화 본문을 검색할 수 없습니다.'); } });
  const waiting = await older.get('/api/session-search?q=x');
  assert.equal(waiting.status, 503);
  assert.match((await waiting.json()).error, /실행 워커/);
  assert.equal((await (await fixture(t, {})).get('/api/session-search?q=x')).status, 503);
  const storing = await fixture(t, { sessionSearch: async () => found, storageStatus: () => ({ state: 'starting', code: 'starting', reason: 'Storage is starting.', admissionOpen: false, sessionsAvailable: false, healthStatus: 200 }) as ReturnType<NonNullable<Backend['storageStatus']>> });
  assert.equal((await storing.get('/api/session-search?q=x')).status, 503);
});

test('a conversation is read before or after a place, never both', async t => {
  const calls: unknown[][] = [];
  const session = { id: 'claude:s', nativeId: 's', provider: 'claude' } as Session;
  const f = await fixture(t, { detail: async (...args) => { calls.push(args); return { session, messages: [], hasMore: true, nextBefore: 42, nextAfter: 90 }; } });
  const page = await (await f.get('/api/sessions/claude:s?after=42&limit=30')).json();
  assert.equal(page.nextAfter, 90);
  await f.get('/api/sessions/claude:s?before=42');
  assert.deepEqual(calls, [['claude:s', undefined, 30, 42], ['claude:s', 42, 100, undefined]]);
  for (const query of ['after=-1', 'after=x', 'before=1&after=2']) assert.equal((await f.get(`/api/sessions/claude:s?${query}`)).status, 400, query);
});
