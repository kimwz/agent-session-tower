import { createRemoteAuthFixture } from '../../helpers/auth.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../helpers/skip-fsync.js';
import { fastScrypt } from '../../helpers/fast-scrypt.js';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMonitorServer } from '../../../server/http/server.js';
import type { ChatMessage, Session, Snapshot } from '../../../shared/types.js';

fastScrypt();

test('the page reads a folder’s changes, one file’s diff and what a conversation edited, only when signed in', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'tower-changes-http-'));
  const at = new Date().toISOString();
  const session: Session = { id: 'claude:one', nativeId: 'one', provider: 'claude', title: 'one', cwd, project: 'p', status: 'idle', statusReason: '', createdAt: at, updatedAt: at, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const messages: ChatMessage[] = [{ id: 'm', role: 'tool', toolName: 'Write', text: JSON.stringify({ file_path: join(cwd, 'a b.txt') }), timestamp: at }];
  const snapshot: Snapshot = { sessions: [session], runs: [], providers: [], scanning: false, hostname: 'fixture', version: 'test', updatedAt: at, groups: [] };
  const authDir = await mkdtemp(join(tmpdir(), 'tower-changes-auth-'));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const { auth, origins, cookie, fetch } = await createRemoteAuthFixture(authDir);
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: cwd, auth, remote: { origins },
    backend: { snapshot: () => snapshot, detail: async id => id === session.id ? { session, messages, hasMore: false } : undefined, enqueue: async () => { throw new Error('unused'); }, cancel: async () => {}, subscribe: () => () => {} } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(cwd, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const read = async (route: string, query: Record<string, string> = {}, signedIn = true) => {
    const response = await fetch(`${base}/api/workspace/${route}?${new URLSearchParams({ cwd, ...query })}`, { headers: signedIn ? { cookie } : {} });
    return { status: response.status, body: await response.json() };
  };
  assert.deepEqual((await read('changes')).body, { repository: false, files: [] });
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  await writeFile(join(cwd, 'a b.txt'), 'one\n');
  assert.deepEqual((await read('changes')).body, { repository: true, branch: 'main', base: { kind: 'empty' }, files: [{ path: 'a b.txt', status: 'untracked', added: 1, removed: 0 }] });
  assert.deepEqual((await read('changes/file', { path: 'a b.txt' })).body, { path: 'a b.txt', status: 'untracked', diff: '@@ -0,0 +1,1 @@\n+one\n' });
  assert.deepEqual((await read('changes/edited', { session: session.id })).body, { paths: ['a b.txt'], outside: 0 });
  assert.equal((await read('changes/edited', { session: 'claude:two' })).status, 404);
  for (const route of ['changes', 'changes/file', 'changes/edited']) {
    assert.equal((await read(route, { path: 'a b.txt', session: session.id }, false)).status, 401, route);
    assert.equal((await read(route, { cwd: tmpdir(), path: 'a b.txt', session: session.id })).status, 403, route);
  }
  assert.equal((await read('changes/file', { path: '../a' })).status, 400);
});
