import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createMonitorServer } from '../../../server/http/server.js';
import { CALLER_CAPABILITY_HEADER } from '../../../server/runs/session-mcp.js';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity.js';
import { OWNER_PAGE_CHECKED } from '../../../shared/link.js';
import type { Run } from '../../../shared/types.js';

const NODE = 'a'.repeat(32);
const run: Run = { id: 'run-1', sessionId: 'codex:x', prompt: 'p', status: 'running', createdAt: '2026-12-25T00:00:00.000Z', output: '' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tower-denied-retry-'));
  const approved: string[][] = [], crossed: Record<string, unknown>[] = [];
  // A joined computer that is offline: what would have crossed its link is kept.
  const session = { closed: false, destroyed: false, request: (headers: Record<string, unknown>) => { crossed.push(headers); throw new Error('offline'); } };
  const nodes = { known: (id: string) => id === NODE, session: () => session, setView: async () => {}, on: () => {}, off: () => {} } as unknown as Parameters<typeof createMonitorServer>[0]['nodes'];
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: dir, nodes, master: { callerSecret: 'fixture-master-secret', handle: async () => false },
    backend: { snapshot: () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'fixture', version: 'fixture', updatedAt: run.createdAt }),
      detail: async () => undefined, enqueue: async () => { throw new Error('No intake allowed.'); }, cancel: async () => {}, subscribe: () => () => {},
      approveDenied: async (runId, denialId) => { approved.push([runId, denialId]); return run; } } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { token } = await (await fetch(`${base}/api/bootstrap`)).json() as { token: string };
  const page = { 'content-type': 'application/json', [REQUEST_TOKEN_HEADER]: token, origin: base };
  const post = (path: string, headers: Record<string, string>, body: unknown = {}) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const notOwner: Record<string, string>[] = [{ ...page, 'x-tower-agent': 'local' }, { ...page, 'x-tower-master': 'fixture-master-secret' }, { ...page, [CALLER_CAPABILITY_HEADER]: 'a'.repeat(64) },
    { 'content-type': 'application/json', [REQUEST_TOKEN_HEADER]: token }];
  return { page, post, notOwner, approved, crossed };
}

test('only the owner’s page approves a retry of a refused action: not the master, an agent or a request no page made', async t => {
  const f = await fixture(t);
  const path = `/api/runs/run-1/denials/${encodeURIComponent('review/1')}/approve`;
  for (const headers of f.notOwner) assert.equal((await f.post(path, headers)).status, 403);
  assert.equal((await f.post(path, f.page, { action: 'something else' })).status, 400);
  assert.deepEqual(f.approved, []);
  const answer = await f.post(path, f.page);
  assert.equal(answer.status, 200); assert.equal((await answer.json() as { run: Run }).run.id, 'run-1');
  assert.deepEqual(f.approved, [['run-1', 'review/1']]);
});

test('for a joined computer the owner check is made here, and only it marks the request that crosses the link', async t => {
  const f = await fixture(t);
  const path = `/api/nodes/${NODE}/runs/run-1/denials/r1/approve`;
  for (const headers of f.notOwner) assert.equal((await f.post(path, { ...headers, [OWNER_PAGE_CHECKED]: '1' })).status, 403);
  assert.equal(f.crossed.length, 0);
  assert.equal((await f.post(path, f.page)).status, 503);
  assert.equal(f.crossed.at(-1)![OWNER_PAGE_CHECKED], '1');
  // A mark sent from outside is dropped from every other request.
  assert.equal((await f.post(`/api/nodes/${NODE}/runs/run-1/cancel`, { ...f.page, [OWNER_PAGE_CHECKED]: '1' })).status, 503);
  assert.equal(f.crossed.at(-1)![OWNER_PAGE_CHECKED], undefined);
});
