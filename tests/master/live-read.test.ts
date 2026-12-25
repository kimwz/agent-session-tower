import test from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { LiveState } from '../../server/tower-tools/live-state.js';
import { lookupsSupported, ReadDatabase, tablesFrom } from '../../server/tower-tools/read-db.js';
import { TowerClient } from '../../server/tower-tools/tower-client.js';
import { diffSnapshots, indexSnapshot } from '../../shared/snapshot-patch.js';
import type { Session, Snapshot } from '../../shared/types.js';
import { tickUntil, until } from '../helpers/until.js';

/** Lookups need SQLite's authorizer, which Node.js 22 lacks; there the master simply does not offer them. */
const noLookups = !lookupsSupported() && 'this Node.js has no SQLite authorizer';
/**
 * The lookup process without the whole server loaded first, so a first query (which has its own 10 s deadline) waits
 * only for a small module even on a busy machine. The server's own entry is started in the host-killed test below.
 */
const QUERY_ENTRY = new URL('./fixtures/query-entry.ts', import.meta.url).pathname;

const session = (id: string, status: Session['status'], extra: Partial<Session> = {}): Session => ({ id, nativeId: id, provider: 'claude', title: `title ${id}`, cwd: `/work/${id}`, project: `project-${id}`,
  status, statusReason: '', createdAt: '2026-09-27T00:00:00Z', updatedAt: '2026-09-27T00:00:00Z', lastMessage: `last ${id}`, messageCount: 3, isSubagent: false, resumable: true, ...extra });
const snapshot = (sessions: Session[], extra: Partial<Snapshot> = {}): Snapshot => ({ sessions, runs: [], providers: [], scanning: false, hostname: 'here', version: '1.46.0', updatedAt: '', ...extra });
const NODE = 'b'.repeat(32);

/** A page's event stream: frames written by the test. */
async function eventServer(t: test.TestContext) {
  const clients: ServerResponse[] = [];
  let connections = 0;
  const server = createServer((req, res) => {
    connections++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    clients.push(res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const client = new TowerClient();
  client.setCredentials({ port: (server.address() as { port: number }).port, token: 'a'.repeat(64), callerSecret: 'c'.repeat(64) });
  const send = (frame: string) => clients.at(-1)!.write(frame);
  return { client, send, connections: () => connections, clients };
}

test('the master follows the page\'s event stream: snapshots, patches and joined computers, the same way the page applies them', async t => {
  const events = await eventServer(t);
  const live = new LiveState((path, signal) => events.client.stream(path, signal));
  t.after(() => live.close());
  const first = snapshot([session('a', 'working')]);
  const pending = live.fresh(2000);
  await until(() => events.clients.length === 1);
  events.send(`id: 1\nevent: snapshot\ndata: ${JSON.stringify(first)}\n\n`);
  assert.equal((await pending)?.sessions[0].status, 'working');
  const second = snapshot([session('a', 'idle'), session('b', 'working')]);
  events.send(`id: 2\nevent: patch\ndata: ${JSON.stringify({ base: 1, ...diffSnapshots(indexSnapshot(first), second) })}\n\n`);
  await until(() => live.snapshot()?.sessions.length === 2);
  assert.deepEqual(live.snapshot()!.sessions.map(item => item.status), ['idle', 'working']);
  events.send(`event: node\ndata: ${JSON.stringify({ node: NODE, sequence: 1, snapshot: snapshot([session('n', 'working')]) })}\n\n`);
  await until(() => live.node(NODE));
  events.send(`event: node\ndata: ${JSON.stringify({ node: NODE, removed: true })}\n\n`);
  await until(() => !live.node(NODE));
  // A patch that does not follow what was received cannot be applied: the stream starts over, nothing stale is served.
  // The reconnect waits a second, on a fake clock here.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  events.send(`id: 9\nevent: patch\ndata: ${JSON.stringify({ base: 7, sessions: { upsert: [] } })}\n\n`);
  await tickUntil(t, () => events.connections() === 2, 1000);
  t.mock.timers.reset();
  assert.equal(live.snapshot(), undefined);
  events.send(`id: 1\nevent: snapshot\ndata: ${JSON.stringify(first)}\n\n`);
  await until(() => live.snapshot()?.sessions.length === 1);
});

test('the quick-lookup database answers reads only: no writes, PRAGMA, ATTACH, recursion or second statements', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY });
  t.after(() => db.close());
  const tables = () => tablesFrom(snapshot([session('a', 'working'), session('b', 'idle', { customTitle: 'key sk-proj-ABCDEFGHIJKLMNOPQRSTUV' })]), new Map([[NODE, snapshot([session('n', 'working')])]]),
    text => text.replace(/sk-[A-Za-z0-9-]+/g, '{{secret}}'));
  const working = await db.query(`SELECT computer, id, status FROM sessions WHERE status = 'working' ORDER BY id`, 'v1', tables);
  assert.deepEqual(working.rows.map(row => row.id), ['a', 'n']);
  assert.deepEqual(working.columns, ['computer', 'id', 'status']);
  const hidden = await db.query(`SELECT title FROM sessions WHERE id = 'b'`, 'v1', tables);
  assert.equal(hidden.rows[0].title, 'key {{secret}}');
  assert.equal((await db.query('WITH w AS (SELECT id FROM sessions) SELECT count(*) AS n FROM w', 'v1', tables)).rows[0].n, 3);
  for (const sql of ["INSERT INTO sessions (id) VALUES ('x')", 'DELETE FROM sessions', 'PRAGMA table_info(sessions)', "SELECT * FROM pragma_table_info('sessions')",
    "ATTACH ':memory:' AS other", 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c', 'SELECT 1; SELECT 2', 'SELECT 1; DELETE FROM sessions']) {
    await assert.rejects(db.query(sql, 'v1', tables), { kind: 'invalid' }, sql);
  }
  assert.equal((await db.query('SELECT count(*) AS n FROM sessions', 'v1', tables)).rows[0].n, 3, 'nothing was changed');
});

test('a query is cut at 500 rows, and one that runs too long is stopped without breaking the next', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY });
  t.after(() => db.close());
  const many = () => tablesFrom(snapshot(Array.from({ length: 600 }, (_, index) => session(`s${index}`, 'idle'))), new Map(), text => text);
  const capped = await db.query('SELECT id FROM sessions', 'many', many);
  assert.equal(capped.rows.length, 500);
  assert.equal(capped.truncated, true);
  // The two seconds a query may take run on a fake clock: the runaway query is stopped when they pass.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runaway = db.query('SELECT count(*) FROM sessions a, sessions b, sessions c, sessions d', 'many', many);
  t.mock.timers.tick(2000);
  t.mock.timers.reset();
  await assert.rejects(runaway, /longer than 2 seconds/);
  assert.equal((await db.query('SELECT count(*) AS n FROM sessions', 'many', many)).rows[0].n, 600, 'a fresh thread rebuilds and answers');
});

test('a lookup process kept for occasional lookups ends once unused, and the next lookup starts it again', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY, idleMs: 60_000 });
  t.after(() => db.close());
  const child = () => (db as unknown as { child?: { killed: boolean } }).child;
  const count = async () => (await db.query('SELECT count(*) AS n FROM sessions', 'v', () => tablesFrom(snapshot([session('a', 'idle')]), new Map(), text => text))).rows[0].n;
  // Only the idle time runs on a fake clock: a lookup's own deadline is set and cleared within each answer.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(await count(), 1);
  const first = child()!;
  t.mock.timers.tick(59_000);
  assert.equal(await count(), 1);
  t.mock.timers.tick(59_000);
  assert.equal(child(), first, 'each lookup starts the time anew');
  t.mock.timers.tick(1_000);
  assert.deepEqual([child(), first.killed], [undefined, true]);
  assert.equal(await count(), 1);
  t.mock.timers.reset();
});

test('a first look waits a moment for joined computers, and says which ones have not arrived', async t => {
  const events = await eventServer(t);
  const live = new LiveState((path, signal) => events.client.stream(path, signal));
  t.after(() => live.close());
  const other = 'c'.repeat(32);
  const local = snapshot([session('a', 'idle')], { nodes: [{ id: NODE, name: 'Server', status: 'connected', features: [], streaming: true }, { id: other, name: 'Laptop', status: 'offline', features: [], streaming: false }] });
  // The moment given to joined computers runs on a fake clock; the stream itself is real.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = live.fresh(3000);
  let answered = false;
  void pending.then(() => { answered = true; });
  await until(() => events.clients.length === 1);
  events.send(`id: 1\nevent: snapshot\ndata: ${JSON.stringify(local)}\n\n`);
  await until(() => live.snapshot());
  events.send(`event: node\ndata: ${JSON.stringify({ node: NODE, sequence: 1, snapshot: snapshot([session('n', 'working')]) })}\n\n`);
  await until(() => live.node(NODE));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, false, 'the computer still missing is waited for');
  const started = Date.now();
  t.mock.timers.tick(1500);
  await until(() => answered);
  assert.ok(live.node(NODE), 'the computer that answered is included');
  assert.deepEqual(live.missing(), [other]);
  assert.ok(Date.now() - started < 2500);
});

test('every text in the lookup database is hidden before it is stored, names and paths included, and sizes count bytes', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY });
  t.after(() => db.close());
  const key = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUV';
  const hide = (text: string) => text.replaceAll(key, '{{secret}}');
  const tables = () => tablesFrom(snapshot([session('a', 'idle', { cwd: `/work/${key}`, project: key })], { hostname: `host-${key}` }), new Map(), hide);
  const rows = await db.query(`SELECT substr(cwd, 7) AS tail, project, (SELECT name FROM computers WHERE node = '') AS host FROM sessions`, 'hidden', tables);
  assert.doesNotMatch(JSON.stringify(rows), /ABCDEFGHIJ/);
  const korean = () => tablesFrom(snapshot(Array.from({ length: 400 }, (_, index) => session(`k${index}`, 'idle', { lastMessage: '가'.repeat(290) }))), new Map(), text => text);
  const result = await db.query('SELECT last_message FROM sessions', 'korean', korean);
  assert.equal(result.truncated, true, 'about 870 bytes a row: fewer than 400 rows fit in 256 KB');
  assert.ok(Buffer.byteLength(JSON.stringify(result.rows)) <= 256 * 1024 + 1000);
});

test('a lookup process whose host was killed exits by itself', { skip: noLookups, timeout: 120_000 }, async t => {
  // The helper starts the lookup process and waits for its first answer without the query's own deadline: a cold start
  // on a busy machine can take longer than that, and only what the process does once its host is gone is tested here.
  const helper = spawn(process.execPath, ['--import', 'tsx', '-e', `
    const { ReadDatabase } = await import(${JSON.stringify(new URL('../../server/tower-tools/read-db.ts', import.meta.url).href)});
    const { createInterface } = await import('node:readline');
    // The lookup process and its pipes never keep a host alive (they are unref'd): this helper keeps itself alive.
    setInterval(() => {}, 1000);
    const db = new ReadDatabase();
    const child = db.process();
    // A lookup process that fails to start ends the helper, so the test fails instead of waiting.
    const failed = reason => { console.error('lookup process failed: ' + reason); process.exit(1); };
    child.on('error', error => failed(error.message));
    child.on('exit', code => failed('exited ' + code));
    const ready = new Promise(resolve => createInterface({ input: child.stdout }).on('line', line => { if (JSON.parse(line).id === 1) resolve(); }).on('close', () => failed('output closed')));
    child.stdin.write(JSON.stringify({ type: 'rebuild', tables: [], id: 1 }) + String.fromCharCode(10));
    await ready;
    console.log('child ' + child.pid);
  `], { stdio: ['ignore', 'pipe', 'inherit'], cwd: new URL('../..', import.meta.url).pathname });
  const helperClosed = new Promise<void>(resolve => helper.once('close', () => resolve()));
  let pid = 0;
  // Whatever happens, the helper and its lookup process do not outlive the test.
  t.after(async () => {
    if (helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
    await helperClosed;
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  });
  pid = await new Promise<number>((resolve, reject) => {
    helper.stdout.on('data', chunk => { const match = /child (\d+)/.exec(String(chunk)); if (match) resolve(Number(match[1])); });
    helper.on('exit', () => reject(new Error('helper exited early')));
  });
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(), true);
  helper.kill('SIGKILL');
  // It ends as soon as it sees its input close; a busy machine may be slow to run it.
  await until(() => !alive(), 30_000);
});

test('a key at the edge of a shortened text is hidden whole first in the lookup database', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY });
  t.after(() => db.close());
  const key = 'AKIAABCDEFGHIJKLMNOP';
  const hide = (text: string) => text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '{{secret}}');
  // The key straddles the 200-character cut of a title and the 80-character cut of the digest.
  const title = `${'x'.repeat(190)} ${key}`;
  const local = snapshot([session('a', 'working', { customTitle: `${'y'.repeat(70)} ${key}` }), session('b', 'idle', { customTitle: title })]);
  const rows = await db.query(`SELECT title FROM sessions`, 'edge', () => tablesFrom(local, new Map(), hide));
  assert.doesNotMatch(JSON.stringify(rows), /AKIAABCDEF/);
});

test('quick lookups see the task each session works on now and every task it worked on', { skip: noLookups }, async t => {
  const db = new ReadDatabase({ entry: QUERY_ENTRY });
  t.after(() => db.close());
  const tasks = [{ id: 't1', title: 'Voice playback fix', stage: '배포됨', startedAt: '2026-09-27T01:00:00Z', updatedAt: '2026-09-27T02:00:00Z' },
    { id: 't2', title: 'Snapshot compression', stage: 'PR 리뷰중', startedAt: '2026-09-27T03:00:00Z', updatedAt: '2026-09-27T04:00:00Z' }];
  const tables = () => tablesFrom(snapshot([session('a', 'idle', { tasks }), session('b', 'idle')]), new Map(), text => text);
  const current = await db.query(`SELECT id, task_title, task_stage FROM sessions ORDER BY id`, 'v1', tables);
  assert.deepEqual(current.rows, [{ id: 'a', task_title: 'Snapshot compression', task_stage: 'PR 리뷰중' }, { id: 'b', task_title: null, task_stage: null }]);
  const all = await db.query(`SELECT title, stage, current FROM session_tasks WHERE session_id = 'a' ORDER BY started_at`, 'v1', tables);
  assert.deepEqual(all.rows, [{ title: 'Voice playback fix', stage: '배포됨', current: 0 }, { title: 'Snapshot compression', stage: 'PR 리뷰중', current: 1 }]);
});
