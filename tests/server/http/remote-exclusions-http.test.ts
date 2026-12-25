import test from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { fastScrypt } from '../../helpers/fast-scrypt.js';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMonitorServer } from '../../../server/http/server.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { createRemoteAuthFixture } from '../../helpers/auth.js';
import { workerUpdatePending } from '../../helpers/secrets.js';
import type { Snapshot } from '../../../shared/types.js';

fastScrypt();

test('this Tower’s own pages manage the remote-sharing exclusion list', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tower-exclusions-http-')));
  await mkdir(join(dir, 'secret'));
  const exclusions = new RemoteExclusionStore(dir);
  await exclusions.start();
  const { auth, origins, cookie, fetch } = await createRemoteAuthFixture(dir);
  const snapshot: Snapshot = { sessions: [], runs: [], providers: [], scanning: false, hostname: 'test', version: 'test', updatedAt: new Date().toISOString() };
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: dir, auth, remote: { origins }, exclusions, backend: {
    snapshot: () => snapshot, detail: async () => undefined, cancel: async () => {}, subscribe: () => () => {}, enqueue: async () => { throw new Error('unused'); },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const { token } = await (await fetch(`${base}/api/bootstrap`, { headers: { cookie } })).json();
  const headers = { cookie, 'Content-Type': 'application/json', 'X-Agent-Monitor-Token': token };
  const post = (body: unknown, extra: Record<string, string> = {}) => fetch(`${base}/api/remote/exclusions`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });

  assert.deepEqual(await (await fetch(`${base}/api/remote/exclusions`, { headers: { cookie } })).json(), { folders: [], revision: 0 });
  assert.equal((await post({ add: join(dir, 'secret') }, { 'X-Agent-Monitor-Token': '' })).status, 403, 'a change needs the page token');
  assert.equal((await fetch(`${base}/api/remote/exclusions`)).status, 401, 'a signed-out browser sees nothing');
  for (const body of [{}, { add: 'relative' }, { add: join(dir, 'secret'), remove: join(dir, 'secret') }, { clear: true }]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  const added = await post({ add: join(dir, 'secret') });
  assert.equal(added.status, 200);
  const listed = await added.json();
  assert.deepEqual(listed.folders, [join(dir, 'secret')]);
  assert.ok(listed.revision > 0);
  const removed = await (await post({ remove: join(dir, 'secret') })).json();
  assert.deepEqual(removed.folders, []);
  assert.ok(removed.revision > 1);
});

test('a message refused while the worker is being replaced tells the page it is safe to send again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tower-disposition-http-'));
  const snapshot: Snapshot = { sessions: [], runs: [], providers: [], scanning: false, hostname: 'test', version: 'test', updatedAt: new Date().toISOString() };
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: dir, backend: {
    snapshot: () => snapshot, detail: async () => undefined, cancel: async () => {}, subscribe: () => () => {},
    enqueue: async (_id, prompt) => { throw prompt === 'to an older worker' ? workerUpdatePending() : Object.assign(new Error('Tower is replacing its execution worker right now.'), { statusCode: 503, disposition: 'handoff' }); },
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  const { token } = await (await fetch(`${base}/api/bootstrap`)).json();
  const send = (prompt: string) => fetch(`${base}/api/sessions/codex:x/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Monitor-Token': token }, body: JSON.stringify({ prompt }) });
  const refused = await send('hi');
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'Tower is replacing its execution worker right now.', disposition: 'not-admitted' });
  const waiting = await send('to an older worker');
  assert.equal(waiting.status, 503);
  assert.deepEqual(await waiting.json(), { error: workerUpdatePending().message, disposition: 'not-admitted', code: 'worker-update-pending' });
});
