import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http2 from 'node:http2';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import '../../helpers/skip-fsync.js';
import { createMonitorServer, type Backend } from '../../../server/http/server.js';
import type { RequestContext } from '../../../server/http/request-context.js';
import { linkRequest } from '../../../server/link/transport.js';
import { RemoteAudit } from '../../../server/remote/audit.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { createRemoteRouter } from '../../../server/remote/router.js';
import { CALLER_CAPABILITY_HEADER } from '../../../server/runs/session-mcp.js';
import { ACTIONS, actionAt, actionPath, actionsText, type ActionName } from '../../../shared/api/actions.js';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity.js';
import { TowerError } from '../../../shared/errors.js';
import { OWNER_PAGE_CHECKED } from '../../../shared/link.js';
import type { Run, Session, SessionCompaction, Snapshot } from '../../../shared/types.js';

/**
 * What the page asks of one conversation or run, on this computer and through a link on a joined one: who may, what is
 * answered in each case, what reaches this computer's code and what a joined computer records. It is the promise a change
 * of their shared definition must keep: what the routes did before they shared one, except for three intended changes.
 * Cancelling a compaction on a joined computer is answered 404, not 200, when sharing ends meanwhile; stopping a run
 * where that is not possible is answered 503; and an ID is decoded once everywhere, where this computer decoded it twice
 * for an insert and a resume.
 */
const NODE = 'a'.repeat(32), CONTROLLER = 'controllera1b2c3d4e5f6', MASTER = 'fixture-master-secret', at = '2026-12-25T00:00:00.000Z';
const run = (id: string, sessionId: string): Run => ({ id, sessionId, prompt: 'p', status: 'running', createdAt: at, output: '' });
const LOG = { output: 'ready\n', truncated: false };
type Did = unknown[];

/** One computer's code behind the routes: what was asked of it, in order. `absent` cannot do any of it. */
function computer(folders: { open: string; secret: string }, absent: boolean) {
  const session = (id: string, cwd: string): Session => ({ id, nativeId: id.split(':')[1], provider: 'codex', title: id, cwd, project: 'p', status: 'idle', statusReason: '', createdAt: at, updatedAt: at,
    lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, filePath: '/private/log.jsonl' });
  const sessions = [session('codex:open', folders.open), session('codex:gone', folders.open), session('codex:secret', folders.secret)];
  const runs = [run('run-open', 'codex:open'), run('run-busy', 'codex:open'), run('run-secret', 'codex:secret')];
  const f = { did: [] as Did[], during: async () => {} };
  const act = async (...what: Did) => { f.did.push(what.filter(item => item !== undefined)); await f.during(); if (what[1] === 'run-busy') throw new TowerError('conflict', 'It changed meanwhile.'); };
  /** A conversation that ended up missing while it was changed. */
  const changed = (id: string) => id === 'codex:gone' ? undefined : sessions[0];
  const compaction = async (action: string, id: string, context?: RequestContext): Promise<SessionCompaction | null> => {
    await act('compaction', id, action, context);
    return action === 'get' ? null : { id: 'job', sessionId: id, state: action === 'cancel' ? 'cancelled' : 'reading', createdAt: at, updatedAt: at };
  };
  const snapshot = (): Snapshot => ({ sessions, runs, providers: [], scanning: false, hostname: 'b', version: 'test', updatedAt: at });
  const backend: Backend = { snapshot, subscribe: () => () => {}, detail: async () => undefined, session: id => sessions.find(item => item.id === id), coordinators: () => new Set(),
    enqueue: async () => { throw new Error('No message is sent here.'); },
    ...(absent ? {} : { compaction: id => compaction('get', id), actions: {
      'sessions.setTitle': async ([id], title) => { await act('title', id, title); return changed(id); },
      'sessions.close': async ([id]) => { await act('close', id); return changed(id); },
      'sessions.reopen': async ([id]) => { await act('reopen', id); return changed(id); },
      'sessions.acknowledge': async ([id]) => { await act('acknowledge', id); return changed(id); },
      'sessions.compact': ([id], _, context) => compaction('start', id, context),
      'sessions.cancelCompaction': ([id], _, context) => compaction('cancel', id, context),
      'runs.answerApproval': async ([id, approval], response) => { await act('approve', id, approval, response); return runs[0]; },
      'runs.retryDenied': async ([id, denial]) => { await act('retry', id, denial); return runs[0]; },
      'runs.stopTask': async ([id, task]) => act('stop task', id, task),
      'runs.taskOutput': async ([id, task]) => { await act('read task', id, task); return LOG; },
      'runs.steer': async ([id], target) => { await act('steer', id, target); return runs[0]; },
      'runs.takeBack': async ([id]) => { await act('take back', id); return runs[0]; },
      'runs.resume': async ([id]) => { await act('resume', id); return runs[0]; },
      'runs.cancel': async ([id]) => act('cancel', id),
      'runs.dismiss': async ([id]) => act('dismiss', id),
    } }) };
  return Object.assign(f, { backend });
}

/** The owner's page on one computer, which has another joined to it over a real link. */
async function towers(t: TestContext, { absent = false, linked = true, mutationsPerMinute = 1000 } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'tower-actions-'))), folders = { open: join(directory, 'open'), secret: join(directory, 'secret') };
  for (const folder of [...Object.values(folders), join(directory, 'state')]) await mkdir(folder);
  const here = computer(folders, absent), there = computer(folders, absent);
  const exclusions = new RemoteExclusionStore(join(directory, 'state'));
  await exclusions.start(); await exclusions.add(folders.secret);
  const audit = new RemoteAudit(join(directory, 'audit'));
  await audit.start();
  const router = createRemoteRouter({ backend: there.backend, exclusions, audit, mutationsPerMinute });
  const joined = http2.createServer((req, res) => { void router.handle(req, res, { controllerId: CONTROLLER }); });
  await new Promise<void>(resolve => joined.listen(0, '127.0.0.1', resolve));
  const link = http2.connect(`http://127.0.0.1:${(joined.address() as { port: number }).port}`);
  const nodes = { known: (id: string) => id === NODE, session: () => link, setView: async () => {}, on: () => {}, off: () => {} } as unknown as Parameters<typeof createMonitorServer>[0]['nodes'];
  const { server, dispose } = createMonitorServer({ port: 0, clientDir: directory, ...(linked ? { nodes } : {}), master: { callerSecret: MASTER, handle: async () => false }, backend: here.backend });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    dispose(); server.closeAllConnections(); router.dispose(); link.destroy();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => joined.close(() => resolve()))]);
    await audit.flush(); await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const { token } = await (await fetch(`${base}/api/bootstrap`)).json() as { token: string };
  const page = { 'content-type': 'application/json', [REQUEST_TOKEN_HEADER]: token, origin: base };
  type Answer = { status: number; json: Record<string, any> };
  /** `path` as it goes over the wire, after `/api/`; `headers` with nothing take one away. */
  const send = async (path: string, body: unknown = {}, headers: Record<string, string | undefined> = {}, method = 'POST'): Promise<Answer> => {
    const sent = Object.fromEntries(Object.entries({ ...page, ...headers }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const answer = await fetch(`${base}/api/${path}`, { method, headers: sent, ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    return { status: answer.status, json: await answer.json() as Record<string, any> };
  };
  return {
    folders, exclusions, send,
    here: { send, take: () => here.did.splice(0) },
    /** `work` happens while the joined computer does what it was asked. */
    during: (work: () => Promise<void>) => { there.during = work; },
    there: { take: () => there.did.splice(0),
      send: (path: string, body?: unknown, headers: Record<string, string | undefined> = {}, method?: string) => send(`nodes/${NODE}/${path}`, body, { 'x-tower-request-id': randomUUID(), ...headers }, method),
      /** As a controller that this Tower's own checks do not stand in front of. */
      direct: async (path: string, headers: Record<string, string>) => await linkRequest(link, 'POST', `/api/${path}`, {}, 10_000, { headers }) as Answer },
    /** What the joined computer wrote down, oldest first. */
    records: () => audit.list().reverse().map(({ at: _, controllerId, ...change }) => { assert.equal(controllerId, CONTROLLER); return change; }),
  };
}

const OWNER = { kind: 'owner', controllerId: CONTROLLER }, NO_API = 'API 경로를 찾을 수 없습니다.', NOTHING = '찾을 수 없습니다.', NO_SESSION = '세션을 찾을 수 없습니다. 원본 기록이 이동되었을 수 있습니다.', NOT_JSON = '올바른 JSON 형식이 아닙니다.';
const STEER = '끼워넣기 요청의 내용은 변경할 수 없습니다.', COMPACT = '압축 요청의 본문은 비워 두세요.', APPROVAL = '승인 응답 형식이 올바르지 않습니다. 실행 내용은 변경할 수 없습니다.', TITLE = '제목은 120자 이하의 문자열이어야 합니다.', RETRY = '재시도 승인 요청의 본문은 비워 두세요.';
const COMPACT_OWNER = '세션 압축은 소유자만 할 수 있습니다.', RETRY_OWNER = '거부된 동작의 재시도는 소유자의 화면에서만 승인할 수 있습니다.', TASK_OWNER = '백그라운드 작업은 소유자의 화면에서만 다룰 수 있습니다.', NO_TASKS = '이 실행기는 백그라운드 작업을 하나씩 다룰 수 없습니다.';
const ignored = [[{ extra: 1 }, undefined]] as const;
interface Pinned {
  about: 'sessions' | 'runs';
  /** After the conversation's or run's id. */
  path: string;
  body?: unknown;
  /** What this computer's code hears besides the id; `there`, where a joined computer's hears more. */
  did: Did; there?: Did;
  answer: 'session' | 'run' | 'compaction' | 'log' | 'ok'; status?: number;
  /** Other bodies: refused with these words, or taken like the good one. `bodiesThere` where a joined computer differs. */
  bodies: readonly (readonly [unknown, string | undefined])[]; bodiesThere?: Pinned['bodies'];
  /** Words of the 503 while this computer cannot do it. */
  absent?: string;
  /** Who is refused, with which words: every agent, or whatever is not the owner's own page. */
  owner?: ['agents' | 'all but the page', string];
  /** Its record on a joined computer; none for what changes nothing there. */
  note?: { action: string; detail?: string };
  /** What is answered when sharing ends while it runs. */
  unshared: 404 | 200;
  /** Refused without a request ID on a joined computer. */
  named?: true;
}
const PINNED: Record<string, Pinned> = {
  title: { about: 'sessions', path: 'title', body: { title: ' 이름 ' }, did: ['title', '이름'], answer: 'session', bodies: [[{}, TITLE], [{ title: 5 }, TITLE], [{ title: 'x'.repeat(121) }, TITLE], [{ title: ' 이름 ', extra: 1 }, undefined]],
    absent: '제목을 저장할 수 없습니다.', note: { action: 'title' }, unshared: 404 },
  close: { about: 'sessions', path: 'close', did: ['close'], answer: 'session', bodies: ignored, absent: '세션 표시 상태를 저장할 수 없습니다.', note: { action: 'close' }, unshared: 404 },
  reopen: { about: 'sessions', path: 'reopen', did: ['reopen'], answer: 'session', bodies: ignored, absent: '세션 표시 상태를 저장할 수 없습니다.', note: { action: 'reopen' }, unshared: 404 },
  acknowledge: { about: 'sessions', path: 'acknowledge', did: ['acknowledge'], answer: 'session', bodies: ignored, absent: '세션 상태를 저장할 수 없습니다.', note: { action: 'acknowledge' }, unshared: 404 },
  compaction: { about: 'sessions', path: 'compaction', did: ['compaction', 'start'], there: ['compaction', 'start', { origin: OWNER, requestId: 'given' }], answer: 'compaction', status: 202, bodies: [[{ extra: 1 }, COMPACT]],
    absent: '세션을 압축할 수 없습니다.', owner: ['agents', COMPACT_OWNER], note: { action: 'compact' }, unshared: 404, named: true },
  'compaction cancel': { about: 'sessions', path: 'compaction/cancel', did: ['compaction', 'cancel'], there: ['compaction', 'cancel', { origin: OWNER }], answer: 'compaction', bodies: [[{ extra: 1 }, COMPACT]],
    absent: '세션을 압축할 수 없습니다.', owner: ['agents', COMPACT_OWNER], note: { action: 'compact-cancel' }, unshared: 404 },
  approval: { about: 'runs', path: 'approvals/item%2F1', body: { decision: 'allow' }, did: ['approve', 'item/1', 'allow'], answer: 'run',
    bodies: [[{}, APPROVAL], [{ decision: 'always' }, APPROVAL], [{ decision: 'allow', input: {} }, APPROVAL], [{ action: 'accept', content: [] }, APPROVAL], [{ action: 'cancel', content: {} }, APPROVAL], [{ answers: { q: { answers: 'one' } } }, APPROVAL]],
    absent: '이 실행기의 승인 요청을 처리할 수 없습니다.', note: { action: 'approval', detail: 'allow' }, unshared: 404 },
  retry: { about: 'runs', path: 'denials/item%2F1/approve', did: ['retry', 'item/1'], answer: 'run', bodies: [[{ extra: 1 }, RETRY]],
    absent: '이 실행기의 승인 요청을 처리할 수 없습니다.', owner: ['all but the page', RETRY_OWNER], note: { action: 'approval', detail: 'retry' }, unshared: 404 },
  'stop task': { about: 'runs', path: 'tasks/item%2F1/stop', did: ['stop task', 'item/1'], answer: 'ok', bodies: ignored, absent: NO_TASKS, owner: ['all but the page', TASK_OWNER], note: { action: 'task-stop' }, unshared: 200 },
  'read task': { about: 'runs', path: 'tasks/item%2F1/output', did: ['read task', 'item/1'], answer: 'log', bodies: ignored, absent: NO_TASKS, owner: ['all but the page', TASK_OWNER], unshared: 404 },
  steer: { about: 'runs', path: 'steer', did: ['steer'], answer: 'run', bodies: [[{ extra: 1 }, STEER], [{ targetRunId: 'turn' }, STEER]], bodiesThere: [[{ extra: 1 }, STEER], [{ targetRunId: 5 }, STEER], [{ targetRunId: '' }, STEER], [{ targetRunId: 'turn', extra: 1 }, STEER]],
    absent: '이 실행기는 요청 끼워넣기를 지원하지 않습니다.', note: { action: 'steer' }, unshared: 404 },
  'take back': { about: 'runs', path: 'take-back', did: ['take back'], answer: 'run', bodies: ignored, absent: '이 실행기는 대기 메시지 수정을 지원하지 않습니다.',
    owner: ['agents', '대기 메시지는 소유자만 고칠 수 있습니다.'], note: { action: 'take-back' }, unshared: 404 },
  resume: { about: 'runs', path: 'resume', did: ['resume'], answer: 'run', bodies: ignored, absent: '이 실행기는 한도 대기 작업을 지원하지 않습니다.', note: { action: 'resume' }, unshared: 404 },
  cancel: { about: 'runs', path: 'cancel', did: ['cancel'], answer: 'ok', bodies: ignored, absent: '작업을 중지할 수 없습니다.', note: { action: 'cancel' }, unshared: 200 },
  dismiss: { about: 'runs', path: 'dismiss', did: ['dismiss'], answer: 'ok', bodies: ignored, absent: '실패 기록을 지울 수 없습니다.', note: { action: 'dismiss' }, unshared: 200 },
};
const [OPEN, SHARED_GONE, SECRET] = [{ sessions: 'codex:open', runs: 'run-open' }, { sessions: 'codex:gone', runs: 'run-busy' }, { sessions: 'codex:secret', runs: 'run-secret' }];
/** The call with its id, as `computer` writes it down. */
const heard = ([name, ...rest]: Did, id: string) => [name, id, ...rest];

for (const [name, action] of Object.entries(PINNED)) {
  const path = (id: string) => `${action.about}/${id}/${action.path}`, id = OPEN[action.about], status = action.status ?? 200;
  /** Its answer: the conversation without this computer's own paths, the run, the compaction or a plain yes. */
  const answered = (answer: { status: number; json: Record<string, any> }) => {
    assert.equal(answer.status, status, JSON.stringify(answer.json));
    assert.deepEqual(Object.keys(answer.json), [action.answer]);
    if (action.answer === 'ok') assert.equal(answer.json.ok, true);
    if (action.answer === 'session') assert.deepEqual([answer.json.session.id, answer.json.session.filePath], ['codex:open', undefined]);
    if (action.answer === 'run') assert.equal(answer.json.run.id, 'run-open');
    if (action.answer === 'compaction') assert.equal(answer.json.compaction.id, 'job');
    if (action.answer === 'log') assert.deepEqual(answer.json.log, LOG);
  };

  test(`${name}: what is asked, answered and recorded, here and on a joined computer`, async t => {
    const f = await towers(t), requestId = randomUUID();
    answered(await f.here.send(path(id), action.body));
    assert.deepEqual(f.here.take(), [heard(action.did, id)]);
    answered(await f.there.send(path(id), action.body, { 'x-tower-request-id': requestId }));
    assert.deepEqual(f.there.take(), [heard(JSON.parse(JSON.stringify(action.there ?? action.did).replace('"given"', JSON.stringify(requestId))) as Did, id)]);
    const records = action.note ? [{ action: action.note.action, session: 'codex:open', target: f.folders.open, ...(action.note.detail ? { detail: action.note.detail } : {}) }] : [];
    assert.deepEqual(f.records(), records);
    const [gone, missing] = await Promise.all([f.here.send(path(SHARED_GONE[action.about]), action.body), f.there.send(path(SHARED_GONE[action.about]), action.body)]);
    if (action.about === 'runs') assert.deepEqual([gone, missing].map(item => [item.status, item.json.error]), [[409, 'It changed meanwhile.'], [409, 'It changed meanwhile.']]);
    else if (action.answer === 'session') assert.deepEqual([gone, missing].map(item => [item.status, item.json.error]), [[404, NO_SESSION], [404, NOTHING]]);
    f.here.take(); f.there.take();
    const failed = action.answer === 'compaction' ? 1 : 0;
    assert.equal(f.records().length, records.length + failed, 'what did not happen is not recorded');
    // Whether it exists there is never said of what is not shared.
    for (const other of [SECRET[action.about], 'nothing']) assert.deepEqual(await f.there.send(path(other), action.body), { status: 404, json: { error: NOTHING } });
    assert.deepEqual(f.there.take(), []);
    // Reading is another matter: only a compaction can be read under its action's path.
    for (const side of [f.here, f.there]) {
      const read = await side.send(path(id), undefined, {}, 'GET');
      if (name === 'compaction') assert.deepEqual([read, side.take()], [{ status: 200, json: { compaction: null } }, [['compaction', id, 'get']]]);
      else assert.deepEqual([read.status, side.take()], [404, []]);
    }
  });

  test(`${name}: which bodies are taken`, async t => {
    const f = await towers(t);
    for (const [side, bodies] of [[f.here, action.bodies], [f.there, action.bodiesThere ?? action.bodies]] as const) for (const [body, refusal] of [...bodies, [[], NOT_JSON], ['{broken', NOT_JSON]] as const) {
      const answer = await side.send(path(id), body), did = side.take();
      if (refusal === undefined) { answered(answer); assert.equal(did.length, 1); }
      else assert.deepEqual([answer.status, answer.json.error, did], [400, refusal, []], JSON.stringify(body));
    }
  });

  test(`${name}: who may`, async t => {
    const f = await towers(t);
    const agents = { 'an agent here': { 'x-tower-agent': 'local' }, 'a calling turn': { [CALLER_CAPABILITY_HEADER]: 'b'.repeat(64) }, 'the master': { 'x-tower-master': MASTER } }, noPage = { origin: undefined };
    for (const side of [f.here, f.there]) for (const [who, headers] of Object.entries<Record<string, string | undefined>>({ ...agents, 'no page': noPage })) {
      const answer = await side.send(path(id), action.body, headers), did = side.take();
      if (action.owner && (who !== 'no page' || action.owner[0] === 'all but the page')) assert.deepEqual([answer.status, answer.json.error, did], [403, action.owner[1], []], who); else answered(answer);
    }
    for (const side of [f.here, f.there]) {
      assert.equal((await side.send(path(id), action.body, { [REQUEST_TOKEN_HEADER]: undefined })).status, 403, 'without the page’s token');
      assert.deepEqual(side.take(), []);
    }
    // The mark that says an owner's page asked is this Tower's to give: sent from outside it is nothing.
    const forged = await f.there.send(path(id), action.body, { ...agents['an agent here'], [OWNER_PAGE_CHECKED]: '1' });
    if (action.owner) assert.deepEqual([forged.status, forged.json.error], [403, action.owner[1]]); else answered(forged);
    f.there.take();
    if (action.owner?.[0] === 'all but the page') {
      assert.deepEqual(await f.there.direct(path(id), { 'x-tower-request-id': randomUUID() }), { status: 403, json: { error: action.owner[1] } }, 'a controller from before the check');
      assert.deepEqual(f.there.take(), []);
    }
    const unnamed = await f.there.send(path(id), action.body, { 'x-tower-request-id': undefined });
    if (action.named) assert.deepEqual([unnamed, f.there.take()], [{ status: 400, json: { error: '원격 요청에는 요청 ID가 필요합니다.' } }, []]); else answered(unnamed);
  });

  test(`${name}: while it cannot be done, and when sharing ends meanwhile`, async t => {
    if (action.absent) {
      const bare = await towers(t, { absent: true });
      for (const side of [bare.here, bare.there]) {
        const answer = await side.send(path(id), action.body);
        assert.deepEqual([answer.status, answer.json.error], [503, action.absent]);
      }
      assert.deepEqual(bare.records(), []);
    }
    const f = await towers(t);
    f.during(async () => { await f.exclusions.add(f.folders.open); });
    const answer = await f.there.send(path(id), action.body);
    if (action.unshared === 404) assert.deepEqual(answer, { status: 404, json: { error: NOTHING } }); else answered(answer);
    assert.equal(f.records().length, action.note ? 1 : 0, 'it was done, so it is recorded');
  });
}

test('a joined computer takes the one turn a queued message was judged against', async t => {
  const f = await towers(t);
  assert.equal((await f.there.send('runs/run-open/steer', { targetRunId: 'turn' })).status, 200);
  assert.deepEqual(f.there.take(), [['steer', 'run-open', { targetRunId: 'turn' }]]);
});

test('an approval is recorded by how it was answered, never by what', async t => {
  const f = await towers(t);
  for (const body of [{ decision: 'deny' }, { answers: { q: { answers: ['secret words'] } } }, { action: 'accept', content: { secret: 'words' } }]) assert.equal((await f.there.send('runs/run-open/approvals/a', body)).status, 200);
  assert.deepEqual(f.records().map(item => item.detail), ['deny', 'answers', 'accept']);
});

test('a path means the same however it is written, except that only an approval’s, a refusal’s and a background task’s own ids may hold a slash', async t => {
  const f = await towers(t), body = { title: 'x' };
  const same = { 'sessions/codex%3Aopen/title': ['title', 'codex:open', 'x'], 'sessions/codex:open/t%69tle': ['title', 'codex:open', 'x'], 's%65ssions/codex:open/%72eopen': ['reopen', 'codex:open'], 'runs/run%2Dopen/%63ancel': ['cancel', 'run-open'],
    'runs/run-open/d%69smiss': ['dismiss', 'run-open'], 'runs/run-open/%73teer': ['steer', 'run-open'], 'runs/run-open/r%65sume': ['resume', 'run-open'], 'sessions/codex:open/compaction/c%61ncel': ['compaction', 'codex:open', 'cancel'] };
  for (const side of [f.here, f.there]) for (const [path, did] of Object.entries(same)) {
    assert.equal((await side.send(path, path.endsWith('tle') ? body : {})).status, 200, path);
    assert.deepEqual(side.take().map(call => call.filter(item => !(item as RequestContext).origin)), [did], path);
  }
  const f2 = await towers(t);
  for (const side of [f2.here, f2.there]) for (const path of ['sessions/codex%2Fopen/title', 'sessions/codex:open%2Ftitle/close', 'runs/run%2Fopen/cancel', 'runs/run-open/%61pprovals/a', 'runs/run-open/denials/a/%61pprove', 'runs/run-open/%64enials/a/approve', 'runs/run-open/%74asks/a/stop',
    'runs/run-open/approvals/a/b', 'sessions/codex:open/title/', 'sessions/codex:open/Title', 'sessions/codex:open/archive']) {
    const answer = await side.send(path, path.includes('approvals') ? { decision: 'allow' } : body);
    assert.deepEqual([answer.status, answer.json.error, side.take()], [404, side === f2.here ? NO_API : NOTHING, []], path);
  }
});

test('an agent is refused the owner’s actions however their path is written', async t => {
  const f = await towers(t), agent = { 'x-tower-agent': 'local' };
  for (const side of [f.here, f.there]) {
    for (const path of ['sessions/codex:open/%63ompaction', 'sessions/codex%3Aopen/compaction', 'sessions/codex:open/compaction/%63ancel']) assert.deepEqual(await side.send(path, {}, agent), { status: 403, json: { error: COMPACT_OWNER } }, path);
    for (const path of ['runs/run-open/denials/a%2Fb/approve', 'runs/run%2Dopen/denials/a/approve']) assert.deepEqual(await side.send(path, {}, agent), { status: 403, json: { error: RETRY_OWNER } }, path);
    for (const path of ['runs/run-open/tasks/a%2Fb/stop', 'runs/run%2Dopen/tasks/a/stop', 'runs/run-open/tasks/a/output']) assert.deepEqual(await side.send(path, {}, agent), { status: 403, json: { error: TASK_OWNER } }, path);
    // Written so, it is no path at all: nothing is done, whoever asks.
    for (const headers of [agent, {}]) assert.equal((await side.send('runs/run-open/denials/a/%61pprove', {}, headers)).status, 404);
    assert.deepEqual(side.take(), []);
  }
});

test('reading a log is no change: it leaves the changes of a minute alone, here and on a joined computer', async t => {
  const f = await towers(t, { mutationsPerMinute: 2 });
  const statuses = async (side: { send: (path: string) => Promise<{ status: number }> }, action: string, times: number) => { const all: number[] = []; while (all.length < times) all.push((await side.send(`runs/run-open/tasks/a/${action}`)).status); return all; };
  for (const side of [f.here, f.there]) assert.deepEqual(new Set(await statuses(side, 'output', 35)), new Set([200]));
  assert.deepEqual(await statuses(f.there, 'stop', 3), [200, 200, 429], 'a joined computer still counts the changes');
  assert.deepEqual((await statuses(f.here, 'stop', 28)).slice(-2), [200, 429], 'and so does this one: 30 a minute, those sent on included');
});

test('an action named for a joined computer never runs here', async t => {
  const alone = await towers(t, { linked: false }), f = await towers(t);
  assert.equal((await alone.here.send(`nodes/${NODE}/runs/run-open/cancel`)).status, 404);
  assert.deepEqual(alone.here.take(), []);
  assert.deepEqual(await f.here.send(`nodes/${'c'.repeat(32)}/runs/run-open/cancel`), { status: 404, json: { error: '연결된 컴퓨터가 아닙니다.' } });
  assert.equal((await f.there.send('runs/run-open/cancel')).status, 200);
  assert.deepEqual([f.here.take(), f.there.take()], [[], [['cancel', 'run-open']]]);
});

test('an id is decoded once, on this computer and on a joined one', async t => {
  const f = await towers(t);
  for (const action of ['steer', 'resume', 'cancel', 'dismiss']) {
    assert.equal((await f.here.send(`runs/run%252Dopen/${action}`)).status, 200);
    assert.deepEqual(f.here.take(), [[action, 'run%2Dopen']]);
    assert.equal((await f.there.send(`runs/run%252Dopen/${action}`)).status, 404);
  }
  assert.deepEqual(f.there.take(), []);
});

test('what an action’s path names is read back from it, and nothing from a path that cannot be read', () => {
  for (const name of Object.keys(ACTIONS) as ActionName[]) {
    const raw = 'raw' in ACTIONS[name] && ACTIONS[name].raw, ids = [raw ? 'a/b%2F한' : 'a:b%2F한', 'c/d'].slice(0, ACTIONS[name].path.split(':').length - 1);
    assert.deepEqual(actionAt(actionPath(name, ...ids)), { name, ids });
    assert.equal(actionAt(actionPath(name, ...ids).replace('/api/', '/api/%')), undefined);
  }
  assert.equal(actionAt(actionPath('sessions.close', 'a/b')), undefined);
});

test('agents are told of every action but the owner’s own', () => {
  const told = actionsText();
  for (const [name, { path, who }] of Object.entries(ACTIONS)) assert.equal(told.includes(`/api/${path.replace(/:(\w+)/g, '{$1}')} `), !who, name);
});
