import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StorageClient } from '../../../server/storage/client.js';
import { StorageCommandError } from '../../../server/storage/contract.js';
import type { RowRepository } from '../../../server/storage/row-repository.js';
import { canonical, ROW_CHUNK_BYTES } from '../../../server/storage/rows.js';
import { remoteRows } from '../../../server/remote/storage-codec.js';
import { RemoteRepository } from '../../../server/remote/storage-repository.js';
import { RunsRepository } from '../../../server/runs/storage-repository.js';
import type { RunRow } from '../../../server/runs/storage-codec.js';
import { RetentionRepository } from '../../../server/sessions/retention/storage-repository.js';
import type { RetentionRow } from '../../../server/sessions/retention/storage-codec.js';
import { empty } from '../../../server/triggers/state.js';
import { changesOf, rowsOf } from '../../../server/triggers/storage-codec.js';
import { TriggersRepository } from '../../../server/triggers/storage-repository.js';
import { currentStorage } from '../../helpers/current-storage.js';

/** What the shared row store promises, for each kind of domain that uses it: one row whose text goes from one value to another. */
interface Subject {
  /** Also the prefix of its stage tables. */
  scope: string; rows: string;
  open(client: StorageClient): { repository: RowRepository<any, any>; save(from: string | null, to: string, id?: string): Promise<unknown>; create(id: string, check: () => Promise<void>): Promise<unknown> };
}
const RUN = '10000000-0000-4000-8000-000000000001', MANIFEST = 'a'.repeat(64);
const subjects: Subject[] = [
  { scope: 'runs', rows: 'runs_rows', open(client) {
    const repository = new RunsRepository(client);
    const row = (text: string): RunRow => ({ kind: 'run', id: RUN, json: canonical({ id: RUN, sessionId: 'claude:one', prompt: 'fixture', status: 'completed', createdAt: '2026-10-01T00:00:00Z', output: text }) });
    return { repository, save: (from, to, id) => repository.update([{ ...row(to), previous: from === null ? null : row(from).json }], id),
      create: (id, check) => repository.importPrepared({ runs: [], created: [], instructions: {} }, MANIFEST, id, check) };
  } },
  { scope: 'triggers', rows: 'triggers_rows', open(client) {
    const repository = new TriggersRepository(client), rows = (text: string | null) => rowsOf({ ...empty(), fired: text === null ? {} : { slot: text } });
    return { repository, save: (from, to, id) => repository.update(changesOf(rows(from), rows(to)), 'grow', id), create: (id, check) => repository.importPrepared(empty(), MANIFEST, id, check) };
  } },
  { scope: 'retention', rows: 'retention_metadata', open(client) {
    const repository = new RetentionRepository(client);
    const row = (text: string): RetentionRow => ({ kind: 'policy', id: 'one', json: JSON.stringify({ id: 'one', archiveRevision: 1, text }) });
    return { repository, save: (from, to, id) => repository.update([{ ...row(to), previous: from === null ? null : row(from).json }], id),
      create: (id, check) => repository.importPrepared({ journal: { version: 1, migratedAt: 1, entries: [] }, observations: { version: 1, entries: [] } }, MANIFEST, id, check) };
  } },
  { scope: 'remote', rows: 'remote_rows', open(client) {
    const repository = new RemoteRepository(client);
    const row = (text: string) => remoteRows([{ key: 'owner\nenqueue\n01999999-9999-7999-8999-999999999999', fingerprint: MANIFEST, at: 1, issued: 1, text }])[0];
    return { repository, save: (from, to, id) => repository.update([{ ...row(to), previous: from === null ? null : row(from).json }], id), create: (id, check) => repository.importPrepared([], MANIFEST, id, check) };
  } },
];

async function opened(t: TestContext, subject: Subject, initialize: boolean) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tower-row-store-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = await currentStorage(dir, { initialize }); t.after(() => client.close());
  const write = client.write.bind(client), sent: string[] = [];
  /** Stands for the storage thread's answer to the next final command, committed or not. */
  let lose: 'committed' | 'not-committed' | undefined;
  client.write = (async (...args: Parameters<typeof client.write>) => {
    sent.push(args[1]);
    if (args[1] !== 'apply' || !lose) return write(...args);
    const result = lose; lose = undefined;
    if (result === 'committed') await write(...args);
    throw new StorageCommandError({ phase: 'command', code: 'deadline-exceeded', message: 'The answer was lost.', disposition: 'unknown', retryable: false });
  }) as typeof client.write;
  const all = (sql: string, ...values: string[]) => { const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true }); try { return db.prepare(sql).all(...values) as Record<string, unknown>[]; } finally { db.close(); } };
  return {
    ...subject.open(client), client, loseNext: (result: 'committed' | 'not-committed') => { lose = result; },
    sent: () => sent.splice(0),
    receipts: () => Number(all('SELECT count(*) AS n FROM operation_receipts WHERE scope = ?', subject.scope)[0].n),
    staged: () => Number(all(`SELECT (SELECT count(*) FROM ${subject.scope}_stages) + (SELECT count(*) FROM ${subject.scope}_stage_chunks) AS n`)[0].n),
    holds: (text: string) => all(`SELECT json FROM ${subject.rows}`).some(row => String(row.json).includes(text)),
  };
}

for (const subject of subjects) {
  test(`${subject.scope}: a change that fits one chunk is one command and one receipt; a larger one is staged and leaves no stage`, async t => {
    const f = await opened(t, subject, true);
    await f.save(null, 'first'); f.sent();
    const before = f.receipts();
    await f.save('first', 'second', 'small');
    assert.deepEqual(f.sent(), ['apply']); assert.equal(f.receipts(), before + 1); assert.equal(f.staged(), 0);
    assert.ok(f.holds('second'));
    const large = 'x'.repeat(ROW_CHUNK_BYTES);
    await f.save('second', large, 'large');
    assert.deepEqual(f.sent(), ['begin', 'stage', 'stage', 'commit']); assert.equal(f.staged(), 0);
    assert.ok(f.holds(large));
    // Either receipt answers a repeat of its ID, without another command; a release that only knew `commit` reads the same fields.
    await f.save('first', 'second', 'small'); await f.save('second', large, 'large');
    assert.deepEqual(f.sent(), []);
    const fields = await Promise.all(['small-commit', 'large-commit'].map(async id => { const found = await f.client.receipt(id); return found.found && found.receipt.result.state === 'included' ? Object.keys(found.receipt.result.value as object) : []; }));
    assert.deepEqual(fields[0], fields[1]); assert.ok(fields[0].includes('intentSha256'));
    await assert.rejects(async () => { await f.save('first', 'another', 'small'); }, /command ID conflicts with another canonical payload/);
  });

  for (const outcome of ['committed', 'not-committed'] as const) test(`${subject.scope}: one command whose answer was lost holds the domain until its receipt says ${outcome}, and is applied once`, async t => {
    const f = await opened(t, subject, true);
    await f.save(null, 'first');
    const { revision } = await f.repository.head() as { revision: number };
    f.loseNext(outcome); f.sent();
    const lost = await Promise.resolve(f.save('first', 'second', 'lost')).then(() => undefined, (error: unknown) => error);
    assert.ok(lost instanceof Error);
    const pending = f.repository.pending()!;
    assert.deepEqual([pending.commandId, pending.attemptedCommandId, pending.finalSent, pending.staged], ['lost-commit', 'lost-commit', true, false]);
    assert.deepEqual(f.sent(), ['apply']);
    await assert.rejects(async () => { await f.save('first', 'third', 'later'); }, (error: unknown) => error === lost, 'nothing else is written or read meanwhile');
    await assert.rejects(f.repository.head(), (error: unknown) => error === lost);
    assert.deepEqual(f.sent(), []);
    assert.equal(await f.repository.resolvePending(), outcome);
    assert.equal(f.repository.pending(), undefined);
    assert.equal(await f.repository.resolvePending(), outcome, 'the answer stays available');
    assert.equal(f.holds('second'), outcome === 'committed');
    await f.save('first', 'second', 'lost');
    assert.deepEqual(f.sent(), outcome === 'committed' ? [] : ['apply'], 'the same ID is applied only if it was not');
    assert.ok(f.holds('second'));
    assert.equal((await f.repository.head() as { revision: number }).revision, revision + 1);
  });

  test(`${subject.scope}: the first import looks at its source once more right before the one command that makes the authority`, async t => {
    const f = await opened(t, subject, false);
    await assert.rejects(f.create('refused', async () => { throw new Error('source changed'); }), /source changed/);
    assert.deepEqual(f.sent(), []); assert.equal(await f.repository.databaseAuthority(), false);
    const order: string[] = [];
    await f.create('created', async () => { order.push(...f.sent(), 'check'); });
    assert.deepEqual([...order, ...f.sent()], ['check', 'apply']);
    assert.equal(await f.repository.databaseAuthority(), true);
  });
}
