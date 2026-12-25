import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { StorageClient } from '../../../server/storage/client.js';
import { RECEIPT_RETENTION_MS, ReceiptCleanup, type ReceiptCleanupOptions } from '../../../server/storage/receipt-cleanup.js';
import { databasePath, openFixture, rejectsWith, stateDir } from './helpers.js';
import { settle } from '../../helpers/until.js';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

/** A second connection to the open database (WAL): what the storage thread committed, and receipts of other days. */
function beside<T>(dir: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(databasePath(dir));
  try { db.exec('PRAGMA busy_timeout = 5000'); return work(db); } finally { db.close(); }
}
const receipts = (dir: string) => beside(dir, db => (db.prepare('SELECT command_id AS id FROM operation_receipts ORDER BY rowid').all() as { id: string }[]).map(row => row.id));
/** Receipts as commands of `days` ago left them. */
function addReceipts(dir: string, prefix: string, count: number, days: number): string[] {
  const ids = Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
  beside(dir, db => {
    const insert = db.prepare("INSERT INTO operation_receipts (command_id, scope, command, payload_sha256, owner_epoch, committed_at, result) VALUES (?, 'fixture', 'put', ?, 1, ?, '{}')");
    db.exec('BEGIN');
    for (const id of ids) insert.run(id, '0'.repeat(64), daysAgo(days));
    db.exec('COMMIT');
  });
  return ids;
}
/** An open storage whose own first receipts (the prepare) are removed, so a test counts only its own. */
async function prepared(t: TestContext): Promise<{ dir: string; client: StorageClient }> {
  const dir = await stateDir(t);
  const client = await openFixture(t, dir);
  await client.prepare({ allowMigration: true });
  beside(dir, db => db.exec('DELETE FROM operation_receipts'));
  return { dir, client };
}
const weekAgo = { before: new Date(NOW - 7 * DAY), budgetMs: 60_000 };

test('a batch removes only receipts older than the given time, the oldest first and at most as many as asked', async t => {
  const { dir, client } = await prepared(t);
  const old = addReceipts(dir, 'old', 5, 8);
  const exact = addReceipts(dir, 'exact', 1, 7);
  const young = addReceipts(dir, 'young', 3, 6);
  await client.write('fixture', 'put', { key: 'kept', value: '1' }, 'put-now');
  assert.deepEqual(await client.pruneReceipts({ ...weekAgo, limit: 2 }), { deleted: 2, more: true });
  assert.deepEqual(receipts(dir), [...old.slice(2), ...exact, ...young, 'put-now']);
  assert.deepEqual(await client.pruneReceipts({ ...weekAgo, limit: 4 }), { deleted: 3, more: true }, 'a full window that held old ones may be followed by more');
  assert.deepEqual(await client.pruneReceipts({ ...weekAgo, limit: 4 }), { deleted: 0, more: false });
  assert.deepEqual(receipts(dir), [...exact, ...young, 'put-now']);
  // Only receipts go: the row the command wrote stays, and its young receipt still answers and replays.
  assert.deepEqual(await client.read('fixture', 'get', { key: 'kept' }), { key: 'kept', value: '1' });
  assert.equal((await client.receipt('put-now')).found, true);
  assert.equal((await client.write('fixture', 'put', { key: 'kept', value: '1' }, 'put-now')).replayed, true);
  assert.deepEqual(await client.receipt('old-0'), { found: false });
});

test('receipts dated by a clock that ran ahead never hide the old ones behind them, however many they are', async t => {
  const { dir, client } = await prepared(t);
  // The thread tells the future by the real clock.
  addReceipts(dir, 'ahead', 3, (NOW - Date.now()) / DAY - 400);
  addReceipts(dir, 'old', 3, 30);
  const young = addReceipts(dir, 'young', 1, 6);
  assert.deepEqual(await client.pruneReceipts({ ...weekAgo, limit: 3 }), { deleted: 3, more: true });
  assert.deepEqual(await client.pruneReceipts({ ...weekAgo, limit: 3 }), { deleted: 3, more: true });
  assert.deepEqual(receipts(dir), young);
});

test('a batch whose time is over stops there and says there is more', async t => {
  const { dir, client } = await prepared(t);
  addReceipts(dir, 'old', 3, 8);
  assert.deepEqual(await client.pruneReceipts({ before: weekAgo.before, limit: 10, budgetMs: 0 }), { deleted: 1, more: true });
  assert.deepEqual(receipts(dir), ['old-1', 'old-2']);
});

test('only the worker that holds the storage removes receipts', async t => {
  const dir = await stateDir(t);
  const client = await openFixture(t, dir);
  await rejectsWith(client.pruneReceipts({ ...weekAgo, limit: 10 }), { code: 'not-prepared', disposition: 'not-committed' });
  await client.prepare({ allowMigration: true });
  const old = addReceipts(dir, 'old', 2, 8);
  beside(dir, db => db.exec("UPDATE storage_meta SET value = '7' WHERE key = 'owner_epoch'"));
  await rejectsWith(client.pruneReceipts({ ...weekAgo, limit: 10 }), { code: 'stale-owner', disposition: 'not-committed' });
  assert.deepEqual(receipts(dir).filter(id => id.startsWith('old')), old);
});

test('a write whose outcome was lost is remembered until the worker ends; a refused one is not', async t => {
  const { client } = await prepared(t);
  assert.equal(client.unsettledWrite, false);
  await rejectsWith(client.write('fixture', 'fail', null, 'refused'), { disposition: 'not-committed' });
  assert.equal(client.unsettledWrite, false, 'the transaction was rolled back: nobody asks for its receipt');
  await rejectsWith(client.write('fixture', 'putThenDie', { key: 'ghost' }, 'lost'), { disposition: 'unknown' });
  assert.equal(client.unsettledWrite, true);
  await client.reopen();
  await client.prepare({ allowMigration: false });
  assert.equal(client.unsettledWrite, true, 'reopening settles nothing by itself');
});

/** The cleaner over a fixture storage, at a fixed time and with every gate open unless the test says otherwise. */
function cleaner(client: ReceiptCleanupOptions['storage'], options: Partial<ReceiptCleanupOptions> = {}): ReceiptCleanup {
  return new ReceiptCleanup({ storage: client, ready: async () => true, now: () => NOW, onError: error => { throw error; }, ...options });
}

test('receipts older than seven days go batch by batch with pauses; then the cleaner rests', async t => {
  assert.equal(RECEIPT_RETENTION_MS, 7 * DAY);
  const { dir, client } = await prepared(t);
  addReceipts(dir, 'old', 4500, 7.01);
  const young = addReceipts(dir, 'young', 3, 6.99);
  const cleanup = cleaner(client);
  const left: number[] = [];
  let pause = await cleanup.step();
  // However many a batch reaches in its time on this machine, a pause follows every one.
  for (; pause < 600_000; pause = await cleanup.step()) { assert.ok(pause >= 1000, `${pause}`); left.push(receipts(dir).length); }
  assert.deepEqual(receipts(dir), young);
  assert.ok(left.length >= 2 && left.every((count, index) => index === 0 || count < left[index - 1]), left.join(', '));
});

test('nothing is removed while the worker hands over or holds its storage, a write is unresolved, or commands wait', async t => {
  const { dir, client } = await prepared(t);
  const old = addReceipts(dir, 'old', 3, 30);
  assert.ok(await cleaner(client, { ready: async () => false }).step() > 0);
  assert.ok(await cleaner(client, { ready: async () => { throw new Error('Storage is held.'); } }).step() > 0, 'a held gate is a postponement, not an error');
  assert.deepEqual(receipts(dir), old);

  // A command of a domain goes first: the batch waits for a moment with none.
  const slow = client.write('fixture', 'spinWrite', { key: 'slow', ms: 50 }, 'slow');
  const waited = await cleaner(client).step();
  await slow;
  assert.ok(waited > 0 && waited <= 5000);
  assert.deepEqual(receipts(dir), [...old, 'slow']);

  // Stopped while it still asked whether it may: nothing is sent any more.
  let answer!: (ready: boolean) => void;
  const stopping = cleaner(client, { ready: () => new Promise(resolve => { answer = resolve; }) });
  const step = stopping.step();
  stopping.stop();
  answer(true);
  await step;
  assert.deepEqual(receipts(dir), [...old, 'slow']);

  await rejectsWith(client.write('fixture', 'putThenDie', { key: 'ghost' }, 'lost'), { disposition: 'unknown' });
  await client.reopen();
  await client.prepare({ allowMigration: false });
  // However long nobody settled it: its receipt is the only proof that it committed.
  beside(dir, db => db.prepare('UPDATE operation_receipts SET committed_at = ?').run(daysAgo(30)));
  await cleaner(client).step();
  assert.equal((await client.receipt('lost')).found, true);
  assert.deepEqual(receipts(dir).slice(0, 5), [...old, 'slow', 'lost']);
});

test('once the worker prepares its handoff no batch is sent, and the one underway has ended', async () => {
  let end!: () => void, batches = 0;
  const cleanup = cleaner({ unsettledWrite: false, status: () => ({ state: 'ready', pending: 0 }), pruneReceipts: () => { batches++; return new Promise(resolve => { end = () => resolve({ deleted: 1, more: true }); }); } });
  const step = cleanup.step();
  await settle(() => batches === 1);
  let held = false;
  const hold = cleanup.hold().then(() => { held = true; });
  await settle();
  assert.equal(held, false, 'the batch is still in the storage thread');
  end();
  await Promise.all([hold, step]);
  await cleanup.step();
  assert.equal(batches, 1);
  cleanup.release();
  const next = cleanup.step();
  await settle(() => batches === 2);
  end();
  await next;
});

test('a batch that fails is reported and left to the next pass', async () => {
  const errors: unknown[] = [];
  const failed = new Error('disk');
  const cleanup = cleaner({ unsettledWrite: false, status: () => ({ state: 'ready', pending: 0 }), pruneReceipts: async () => { throw failed; } }, { onError: error => errors.push(error) });
  assert.ok(await cleanup.step() >= 600_000);
  assert.deepEqual(errors, [failed]);
});

test('the cleaner starts some time after the worker, keeps its pauses, and stops for good', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let batches = 0;
  const cleanup = cleaner({ unsettledWrite: false, status: () => ({ state: 'ready', pending: 0 }), pruneReceipts: async () => ({ deleted: 1, more: ++batches < 3 }) });
  cleanup.start(60_000);
  t.mock.timers.tick(59_999);
  await settle();
  assert.equal(batches, 0);
  t.mock.timers.tick(1);
  await settle(() => batches === 1);
  t.mock.timers.tick(999);
  await settle();
  assert.equal(batches, 1, 'other commands have the storage between two batches');
  t.mock.timers.tick(60_000);
  await settle(() => batches === 2);
  t.mock.timers.tick(60_000);
  await settle(() => batches === 3);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(batches, 3, 'the pass is over');
  t.mock.timers.tick(3_600_000);
  await settle(() => batches === 4);
  cleanup.stop();
  t.mock.timers.tick(10 * 3_600_000);
  await settle();
  assert.equal(batches, 4);
});
