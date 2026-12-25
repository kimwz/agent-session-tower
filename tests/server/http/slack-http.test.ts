import test from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { fastScrypt } from '../../helpers/fast-scrypt.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRemoteAuthFixture } from '../../helpers/auth.js';
import { createMonitorServer } from '../../../server/http/server.js';
import { tagged } from '../../../server/slack/reads.js';
import { TowerError } from '../../../shared/errors.js';
import { summarizeSlackStatus, type SlackPublicStatus } from '../../../shared/slack.js';

fastScrypt();

const status: SlackPublicStatus = { connected: false, enabled: false, status: 'disconnected', rules: [], events: [] };
const event = (index: number): SlackPublicStatus['events'][number] => ({ id: `mention-${index}`, mode: 'conversation', status: 'completed', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', rules: [], prompt: 'BODY'.repeat(500),
  mention: { id: `Ev${index}`, teamId: 'T', channel: 'C', user: 'U', ts: `${index}`, threadTs: `${index}`, text: 'review please' } });

/** A server with fixture Slack state, signed in; `change` replaces what it holds. */
async function follower(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tower-slack-reads-'));
  const { auth, origins, cookie, fetch } = await createRemoteAuthFixture(dir);
  let held: SlackPublicStatus = { ...status, events: Array.from({ length: 5 }, (_, index) => event(index)) };
  const calls: unknown[][] = [];
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: dir, auth, remote: { origins }, backend: {
    snapshot: () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'test', version: 'test', updatedAt: new Date().toISOString() }),
    detail: async () => undefined, enqueue: async () => { throw new Error('Native execution forbidden'); }, cancel: async () => {}, subscribe: () => () => {},
    slackOverview: async () => held,
    slackSummary: async etag => tagged(summarizeSlackStatus(held), etag),
    slackWorkflow: async (id, etag) => { const found = held.events.find(item => item.id === id); if (!found) throw new TowerError('not-found', '이 멘션 기록을 찾을 수 없습니다.'); return tagged(found, etag); },
    slackMutate: async (action, body) => { calls.push(['mutate', action, body]); return held; },
    slackChange: async (action, body) => { calls.push(['change', action, body]); },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const { token } = await (await fetch(`${base}/api/bootstrap`, { headers: { cookie } })).json();
  return { calls, change: (next: Partial<SlackPublicStatus>) => { held = { ...held, ...next }; }, held: () => held, cookie, fetch, base,
    get: (path: string, etag?: string) => fetch(`${base}${path}`, { headers: { cookie, ...(etag ? { 'If-None-Match': etag } : {}) } }),
    post: (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json', 'X-Agent-Monitor-Token': token }, body: JSON.stringify(body) }) };
}

test('a page that already holds the Slack list or an open conversation is answered without a body until it changes', async t => {
  const f = await follower(t);
  for (const [path, value, change] of [
    ['/api/slack?view=summary', () => JSON.parse(JSON.stringify(summarizeSlackStatus(f.held()))), () => f.change({ enabled: true })],
    ['/api/slack/event?id=mention-1', () => f.held().events[1], () => f.change({ events: f.held().events.map(item => ({ ...item, prompt: 'changed' })) })],
  ] as const) {
    const first = await f.get(path), etag = first.headers.get('etag')!;
    assert.equal(first.status, 200); assert.match(etag, /^"[0-9a-f]{64}"$/);
    assert.deepEqual(await first.json(), value());
    // Compressed on the way, a proxy hands the tag on as a weak one.
    for (const held of [etag, `W/${etag}`]) {
      const same = await f.get(path, held);
      assert.equal(same.status, 304); assert.equal(same.headers.get('etag'), etag); assert.equal(await same.text(), '');
    }
    change();
    const next = await f.get(path, etag);
    assert.equal(next.status, 200); assert.notEqual(next.headers.get('etag'), etag);
    assert.deepEqual(await next.json(), value());
    assert.equal((await f.fetch(`${f.base}${path}`)).status, 401);
  }
  assert.equal((await f.get('/api/slack/event?id=missing')).status, 404);
  for (const query of ['', '?id=', `?id=${'a'.repeat(201)}`]) assert.equal((await f.get(`/api/slack/event${query}`)).status, 400);
});

test('a page from before the update keeps its whole answers; a new one can leave out the answer to a change', async t => {
  const f = await follower(t);
  const whole = await f.get('/api/slack', '"anything"');
  assert.equal(whole.status, 200); assert.equal(whole.headers.get('etag'), null);
  assert.deepEqual(await whole.json(), f.held());
  assert.deepEqual(await (await f.post('/api/slack/settings', { enabled: true })).json(), f.held());
  assert.deepEqual(await (await f.post('/api/slack/settings?view=none', { language: 'ko' })).json(), { ok: true });
  assert.deepEqual(f.calls, [['mutate', 'settings', { enabled: true }], ['change', 'settings', { language: 'ko' }]]);
});

test('Slack settings and credentials require existing authentication, origin, CSRF and JSON protections', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tower-slack-http-'));
  const { auth, origins, cookie, fetch } = await createRemoteAuthFixture(dir);
  const mutations: { action: string; body: Record<string, unknown> }[] = [];
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: dir, auth, remote: { origins }, backend: {
    snapshot: () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'test', version: 'test', updatedAt: new Date().toISOString() }),
    detail: async () => undefined, enqueue: async () => { throw new Error('Native execution forbidden'); }, cancel: async () => {}, subscribe: () => () => {},
    slackOverview: async () => status,
    slackMutate: async (action, body) => { mutations.push({ action, body }); return status; },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const { token } = await (await fetch(`${base}/api/bootstrap`, { headers: { cookie } })).json();
  const headers = { cookie, 'Content-Type': 'application/json', 'X-Agent-Monitor-Token': token };
  const post = (action: string, body: unknown, extra = {}) => fetch(`${base}/api/slack/${action}`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await fetch(`${base}/api/slack`)).status, 401);
  assert.equal((await fetch(`${base}/api/slack`, {headers:{cookie,Origin:'https://untrusted.example'}})).status,403);
  assert.equal((await post('connect', {}, { cookie: '' })).status, 401);
  assert.equal((await post('connect', {}, { 'X-Agent-Monitor-Token': '' })).status, 403);
  assert.equal((await post('settings', {}, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post('disconnect', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post('rules', {}, { 'Content-Type': 'text/plain' })).status, 415);
  for (const body of [null, [], 'invalid']) assert.equal((await post('settings', body)).status,400);
  assert.equal((await post('settings', {payload:'a'.repeat(1_000_001)})).status,413);
  const approval = { workflowId: 'workflow', requestKey: 'proposal', text: 'Exact preview' };
  assert.equal((await post('replies/approve', approval, { cookie: '' })).status, 401);
  assert.equal((await post('replies/approve', approval, { 'X-Agent-Monitor-Token': '' })).status, 403);
  assert.equal((await post('replies/approve', approval, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal(mutations.length, 0);
  for (const [action, body] of [['connect',{appToken:'fixture-app',userToken:'fixture-user'}], ['settings',{enabled:true}], ['rules',{rules:[]}], ['disconnect',{}], ['replies/approve', approval]] as const) {
    assert.equal((await post(action, body)).status,200);
    assert.deepEqual(mutations.at(-1),{action,body});
  }
  assert.deepEqual(await (await fetch(`${base}/api/slack`, { headers: { cookie } })).json(), status);
});
