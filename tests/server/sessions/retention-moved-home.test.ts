import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session } from '../../../shared/types.js';
import { TowerError } from '../../../shared/errors.js';
import { RetentionArchive } from '../../../server/sessions/retention/archive.js';
import { RetentionStore } from '../../../server/sessions/retention/store.js';
import { RetentionService } from '../../../server/sessions/retention/service.js';
import type { RetentionObservation, RetentionRecord } from '../../../server/sessions/retention/policy.js';
import type { RetentionMember } from '../../../server/sessions/retention/types.js';
import { createNativeRetentionAdapter } from '../../../server/sessions/retention/provider.js';
import { actualStorage, closeActualStorage, prepareActualStorage } from './retention-actual-storage.js';

const now = Date.UTC(2026, 11, 17), day = 86_400_000;
/** Written at a fraction of a second, which the copy of the home below does not keep. */
const WRITTEN = Math.floor((now - 30 * day) / 1000) + 0.343;

function record(home: string, provider: Session['provider'], nativeId: string, file: string): RetentionRecord {
  const at = new Date(now - 30 * day).toISOString();
  return { kind: 'parent', projectKey: 'project', lastActivityAt: at, latestTaskEndedAt: at, archiveWhenIdle: true, archiveRequestedAt: at,
    session: { id: `${provider}:${nativeId}`, nativeId, provider, title: nativeId, cwd: '/work/app', project: 'app', status: 'completed', statusReason: '', createdAt: at, updatedAt: at, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, filePath: join(home, file) } };
}

/** A home with one conversation of each provider, and what Tower and Codex keep of them in it. */
async function movableHome(t: TestContext, interrupted = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tower-retention-moved-')));
  await prepareActualStorage(root);
  t.after(async () => { await closeActualStorage(root); await rm(root, { recursive: true, force: true }); });
  const old = join(root, 'old'), moved = join(root, 'moved');
  const claude = '.claude/projects/-work-app/master.jsonl', codex = '.codex/sessions/2026/12/01/rollout-thread.jsonl';
  for (const folder of [dirname(claude), dirname(codex), '.codex/archived_sessions']) await mkdir(join(old, folder), { recursive: true });
  for (const [file, text] of [[claude, 'claude words'], [claude.replace('.jsonl', '.meta.json'), 'claude metadata'], [codex, 'codex words']] as const) {
    await writeFile(join(old, file), text); await utimes(join(old, file), WRITTEN, WRITTEN);
  }
  const threads = <T,>(home: string, use: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(home, '.codex/state_5.sqlite')); try { return use(db); } finally { db.close(); } };
  threads(old, db => { db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,?,0)').run('thread', join(old, codex)); });
  /** Codex took a conversation out of its archive itself. */
  const unarchived = (home: string, path: string) => threads(home, db => { db.prepare('UPDATE threads SET rollout_path = ?, archived = 0').run(path); });
  const store = new RetentionStore(join(root, 'store'), { storage: actualStorage(root) });
  /** Whether the running processes cannot be read: once an interrupted move has begun. */
  const processes = { unread: () => interrupted && members().length > 0 };
  /** What else the sessions show. */
  const seen: Partial<RetentionObservation> = {};
  /** The Tower of `home`, over the one journal. Codex moves its files and names their new places, as its app-server does. */
  const tower = async (home: string, records: RetentionRecord[]) => {
    const codexHome = join(home, '.codex'), archived = join(codexHome, 'archived_sessions'), native = [join(home, '.claude/projects')], coldRoot = join(home, 'retention-originals');
    const relocate = (to: string, flag: number) => async (id: string) => {
      const from = threads(home, db => String(db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id)!.rollout_path));
      await mkdir(to, { recursive: true }); await rename(from, join(to, basename(from)));
      threads(home, db => db.prepare('UPDATE threads SET rollout_path = ?, archived = ? WHERE id = ?').run(join(to, basename(from)), flag, id));
    };
    const adapter = createNativeRetentionAdapter({ claude: native, codex: [join(codexHome, 'sessions'), archived] }, { coldRoot, codexHome, claudeHome: join(home, '.claude'),
      inspect: async () => ({ complete: !processes.unread(), activeIds: new Set(), issues: [] }),
      codexClient: () => ({ metadata: async id => ({ id, path: null }), archive: relocate(archived, 1), unarchive: relocate(join(codexHome, 'sessions/2026/12/01'), 0), close: async () => {} }) });
    const service: RetentionService = new RetentionService({ store, archive: new RetentionArchive(join(home, 'bundles'), [...native, join(codexHome, 'sessions'), archived], [coldRoot]), adapter, now: () => now,
      // Incomplete while an archived original cannot be accounted for, as the worker's session list is.
      observe: async () => ({ now, migratedAt: now - 60 * day, complete: !service.coldInspectionIssues().length, issues: service.coldInspectionIssues(), records: (await Promise.all(records.map(async item => await lstat(item.session.filePath!).then(() => [item], () => [])))).flat(), protectedIds: new Set(), ...seen }) });
    t.after(() => service.quiesce());
    await service.start();
    return { service, adapter };
  };
  const records = (home: string) => [record(home, 'claude', 'master', claude), record(home, 'codex', 'thread', codex)];
  /** Copies the home to another disk: new files, times to the whole second. The old path becomes a link to it. */
  const move = async () => {
    await cp(old, moved, { recursive: true });
    for (const entry of await readdir(old, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
      const from = join(entry.parentPath, entry.name), time = Math.floor((await lstat(from)).mtimeMs / 1000);
      await utimes(join(moved, from.slice(old.length)), time, time);
    }
    await rm(old, { recursive: true }); await symlink(moved, old);
  };
  const members = () => store.list().flatMap(entry => entry.members || []).sort((a, b) => a.provider.localeCompare(b.provider));
  /** What a build that knew files by their numbers alone made of the moved ones. */
  const markConflict = async () => { for (const entry of store.list()) await store.put({ ...entry, phase: 'conflict', error: 'Some members could not be moved to cold storage.', members: entry.members?.map(member => ({ ...member, state: 'conflict' as const, error: 'New hot source or changed cold original preserved.' })) }); };
  for (const id of ['claude:master', 'codex:thread']) { await store.start(); await store.setPolicy({ id, archiveRevision: 0, archiveWhenIdle: true, archiveRequestedAt: new Date(now - 30 * day).toISOString() }); }
  const before = await tower(old, records(old));
  await before.service.cycle();
  assert.deepEqual(members().map(member => member.state), interrupted ? ['conflict'] : ['cold', 'cold']);
  processes.unread = () => false;
  if (interrupted) { await before.service.reconcileCold(true); assert.deepEqual(members().map(member => member.state), ['restored']); }
  before.service.stop();
  return { root, old, moved, claude, codex, store, tower, records, move, members, markConflict, processes, seen, unarchived };
}

for (const marked of [false, true]) test(`archived conversations stay in storage after their home moved to another disk${marked ? ', also when an earlier build marked them in conflict' : ''}`, async t => {
  const f = await movableHome(t); await f.move(); if (marked) await f.markConflict();
  const { service, adapter } = await f.tower(f.moved, []);
  const found = await adapter.inspectCold(f.members());
  assert.deepEqual(found.issues, []); assert.equal(found.complete, true);
  await service.reconcileCold(true);
  assert.deepEqual(service.coldInspectionIssues(), []);
  for (const member of f.members()) {
    assert.equal(member.state, 'cold'); assert.equal(member.error, undefined);
    assert.ok([member, ...member.sidecars || []].every(file => file.originalPath.startsWith(f.moved) && file.coldPath!.startsWith(f.moved)), 'listing leaves out the files by the paths this home has');
    const info = await lstat(member.coldPath!); assert.deepEqual([member.identity.ino, member.identity.mtimeMs], [info.ino, info.mtimeMs]);
  }
  assert.deepEqual((await adapter.inspectCold(f.members())).members, f.members(), 'nothing is written again');
  assert.deepEqual(f.store.list().map(entry => [entry.phase, entry.error]), [['archived', undefined], ['archived', undefined]], 'the settings list no failure');
});

for (const marked of [false, true]) test(`an archived conversation opens again after its home moved${marked ? ', before the move was noticed in the journal' : ''}`, async t => {
  const f = await movableHome(t); await f.move(); if (marked) await f.markConflict();
  // Claude Code removes a project's folder once it holds no conversation.
  await rm(dirname(join(f.moved, f.claude)), { recursive: true });
  const { service } = await f.tower(f.moved, []);
  if (!marked) await service.reconcileCold(true);
  await service.restoreSession('claude:master'); await service.restoreSession('codex:thread');
  assert.equal(await readFile(join(f.moved, f.claude), 'utf8'), 'claude words');
  assert.equal(await readFile(join(f.moved, f.claude.replace('.jsonl', '.meta.json')), 'utf8'), 'claude metadata');
  assert.equal(await readFile(join(f.moved, f.codex), 'utf8'), 'codex words');
  assert.deepEqual(f.members().map(member => member.state), ['restored', 'restored']);
  assert.deepEqual(service.restoreProblems(), {});
});

test('a rollout Codex compressed before the move stays in storage by its time', async t => {
  const f = await movableHome(t);
  const codex = f.members().find(member => member.provider === 'codex')!;
  await writeFile(`${codex.coldPath}.zst`, 'compressed'); await utimes(`${codex.coldPath}.zst`, WRITTEN, WRITTEN); await unlink(codex.coldPath!);
  await f.move();
  const { adapter } = await f.tower(f.moved, []);
  const { members: [found], issues } = await adapter.inspectCold([codex]);
  assert.deepEqual(issues, []); assert.equal(found!.state, 'cold'); assert.equal(found!.identity.size, codex.identity.size, 'the size stays that of the record before compression');
  await utimes(`${join(f.moved, '.codex/archived_sessions', basename(codex.coldPath!))}.zst`, WRITTEN + 60, WRITTEN + 60);
  assert.equal((await adapter.inspectCold([codex])).members[0]!.state, 'conflict');
});

test('a conversation brought back after the move is archived again', async t => {
  const f = await movableHome(t); await f.move();
  const { service } = await f.tower(f.moved, []);
  // Neither was looked at since the move, so the journal's restored records keep the old paths.
  await service.restoreSession('claude:master'); await service.restoreSession('codex:thread'); service.stop();
  assert.ok(f.members().every(member => member.originalPath.startsWith(f.old + '/')));
  const records = f.records(f.moved); for (const item of records) item.session.readRevision = 'later';
  const later = new Date(now + 1000).toISOString();
  for (const item of records) { item.latestTaskEndedAt = later; await f.store.setPolicy({ ...f.store.policy(item.session.id)!, restoredAt: new Date(now).toISOString(), archiveWhenIdle: true }); }
  const again = await f.tower(f.moved, records);
  await again.service.cycle();
  const cold = f.members().filter(member => member.state === 'cold');
  assert.deepEqual(cold.map(member => member.sessionId), ['claude:master', 'codex:thread']);
  assert.ok(cold.every(member => member.coldPath!.startsWith(f.moved)));
});

test('opening an archived conversation reads the running processes again when one came or went meanwhile', async t => {
  const f = await movableHome(t);
  const { service } = await f.tower(f.old, []);
  let reads = 0; f.processes.unread = () => reads++ % 3 !== 2;
  await service.restoreSession('claude:master');
  assert.equal(await readFile(join(f.old, f.claude), 'utf8'), 'claude words');
  // It never opens one while they stay unknown.
  f.processes.unread = () => true;
  await assert.rejects(service.restoreSession('codex:thread'), { kind: 'conflict', message: /not fully read yet/ });
  assert.equal(f.members().find(member => member.provider === 'codex')!.state, 'conflict');
});

test('a conversation that may be opened is brought back however busy the computer gets meanwhile', async t => {
  const f = await movableHome(t);
  const { service } = await f.tower(f.old, []);
  for (const id of ['claude:master', 'codex:thread']) {
    let reads = 0; f.processes.unread = () => reads++ > 0;
    await service.restoreSession(id);
  }
  assert.deepEqual(f.members().map(member => [member.state, member.error]), [['restored', undefined], ['restored', undefined]]);
  assert.deepEqual(service.restoreProblems(), {});
});

test('the inspection every session list waits for reads the running processes once', async t => {
  const f = await movableHome(t);
  const { adapter } = await f.tower(f.old, []);
  let reads = 0; f.processes.unread = () => { reads++; return true; };
  assert.equal((await adapter.inspectCold(f.members())).complete, false); assert.equal(reads, 1);
});

test('the reason a conversation stayed away goes once it is back in any way', async t => {
  const f = await movableHome(t);
  const { service } = await f.tower(f.old, []);
  const [claude] = f.members() as [RetentionMember];
  const refuse = async (id: string) => { f.processes.unread = () => true; await assert.rejects(service.restoreSession(id), /not fully read yet/); f.processes.unread = () => false; assert.deepEqual(Object.keys(service.restoreProblems()), [id]); };
  await refuse('claude:master'); await service.restore(claude.operationId);
  assert.deepEqual(service.restoreProblems(), {}, 'brought back from the settings');
  await refuse('codex:thread');
  const codex = f.members().find(member => member.provider === 'codex')!;
  await rename(codex.coldPath!, codex.originalPath); f.unarchived(f.old, codex.originalPath);
  await service.reconcileCold(true);
  assert.deepEqual(service.restoreProblems(), {}, 'brought back by Codex itself');
});

test('two requests at once for one conversation bring it back once, and both succeed', async t => {
  const f = await movableHome(t);
  const { service } = await f.tower(f.old, []);
  await Promise.all([service.restoreSession('claude:master'), service.restoreSession('claude:master')]);
  assert.equal(await readFile(join(f.old, f.claude), 'utf8'), 'claude words'); assert.deepEqual(service.restoreProblems(), {});
});

test('a conversation whose records disagree on its place is not said to be at work', async t => {
  const f = await movableHome(t);
  const { service } = await f.tower(f.old, []);
  f.seen.blockedIds = new Set(['claude:master']);
  await assert.rejects(service.restoreSession('claude:master'), { kind: 'conflict', message: /The records disagree on which conversation it belongs to\.$/ });
  delete f.seen.blockedIds;
  const up = { id: 'claude:up', provider: 'claude' as const, nativeId: 'up', isSubagent: true, parentId: 'claude:up' };
  f.seen.ancestry = [up];
  const entry = f.store.list().find(item => item.members?.some(member => member.provider === 'claude'))!;
  await f.store.put({ ...entry, members: entry.members!.map(member => ({ ...member, parentId: up.id })) });
  await assert.rejects(service.restoreSession('claude:master'), /The records disagree/, 'above it a conversation is its own parent');
  delete f.seen.ancestry; f.seen.protectedIds = new Set([up.id]);
  await assert.rejects(service.restoreSession('claude:master'), { kind: 'conflict', message: /still at work/ });
});

test('archiving that was interrupted before the move is finished after it', async t => {
  const f = await movableHome(t, true); await f.move();
  const { service } = await f.tower(f.moved, f.records(f.moved));
  await service.cycle();
  assert.deepEqual(f.members().map(member => [member.sessionId, member.state, member.error]), [['claude:master', 'cold', undefined], ['codex:thread', 'cold', undefined]]);
  assert.ok(f.members().every(member => member.originalPath.startsWith(f.moved)));
});

test('a record with other content is never taken for the archived one, nor replaced by it', async t => {
  const f = await movableHome(t); await f.move();
  const { service, adapter } = await f.tower(f.moved, []);
  const [claude] = f.members() as [RetentionMember], cold = join(f.moved, claude.coldPath!.slice(f.old.length));
  // As long as the original, and written within the same second.
  await writeFile(cold, 'other  words'); await utimes(cold, WRITTEN + 0.2, WRITTEN + 0.2); assert.equal((await lstat(cold)).size, claude.identity.size);
  assert.equal((await adapter.inspectCold([claude])).members[0]!.state, 'conflict');
  await writeFile(join(f.moved, f.claude), 'newer words');
  await assert.rejects(service.restoreSession('claude:master'), (error: unknown) => {
    assert.ok(error instanceof TowerError); assert.equal(error.kind, 'gone', 'no waiting changes it');
    assert.equal(error.message, 'The archived conversation could not be brought back. Another record with other content is in its place; both were kept.');
    assert.deepEqual(service.restoreProblems(), { 'claude:master': error.message }); return true;
  });
  assert.equal(await readFile(join(f.moved, f.claude), 'utf8'), 'newer words'); assert.equal(await readFile(cold, 'utf8'), 'other  words');
  await assert.rejects(service.restore(claude.operationId), /both were kept/, 'the settings page hears of it too');
  // Once its place is free the conversation comes back as it was last written, and the reason goes.
  await rm(join(f.moved, f.claude)); await service.restoreSession('claude:master');
  assert.equal(await readFile(join(f.moved, f.claude), 'utf8'), 'other  words'); assert.deepEqual(service.restoreProblems(), {});
});

for (const lost of ['claude', 'codex'] as const) test(`a missing ${lost} original is said, and the others still come back`, async t => {
  const f = await movableHome(t); await f.move();
  const { service } = await f.tower(f.moved, []);
  const ids = { claude: 'claude:master', codex: 'codex:thread' }, other = lost === 'claude' ? 'codex' : 'claude';
  await rm(lost === 'claude' ? join(f.moved, f.members()[0]!.coldPath!.slice(f.old.length)) : join(f.moved, '.codex/archived_sessions', basename(f.codex)));
  await service.restoreSession('claude:unknown');
  await service.reconcileCold(true);
  assert.deepEqual(service.coldInspectionIssues(), [], 'the records are read in full without it');
  assert.equal(f.members().find(member => member.sessionId === ids[lost])!.state, 'conflict');
  await service.restoreSession(ids[other]);
  assert.equal(f.members().find(member => member.sessionId === ids[other])!.state, 'restored');
  // Said even while the records cannot be read in full: waiting for that would not bring it back.
  f.seen.complete = false;
  await assert.rejects(service.restoreSession(ids[lost]), { kind: 'gone', message: 'The archived conversation could not be brought back. Its stored original is missing.' });
});

test('an archived path that leads outside the home stays refused', async t => {
  const f = await movableHome(t); await f.move();
  const { adapter } = await f.tower(f.moved, []);
  const [claude] = f.members() as [RetentionMember];
  const outside = join(f.root, 'outside'); await mkdir(outside); await writeFile(join(outside, 'master.jsonl'), 'outside'); await symlink(outside, join(f.root, 'link'));
  const forged = await adapter.inspectCold([{ ...claude, coldPath: join(f.root, 'link/master.jsonl') }]);
  assert.equal(forged.complete, false); assert.match(forged.issues.join(), /Invalid managed cold path/);
  assert.equal(await readFile(join(outside, 'master.jsonl'), 'utf8'), 'outside');
});
