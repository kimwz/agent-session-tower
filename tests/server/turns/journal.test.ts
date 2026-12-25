import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { asHandled, Journal, journalEntries, lineSplitter, type JournalEntry } from '../../../server/turns/journal.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { settle, until } from '../../helpers/until.ts';

async function folder(t: TestContext): Promise<string> {
  const directory = await temporaryFixture('tower-journal-');
  t.after(async () => { fs.chmodSync(directory, 0o700); await removeTemporaryFixture(directory); });
  return directory;
}
async function collect<T>(values: AsyncIterable<T>): Promise<T[]> { const all: T[] = []; for await (const value of values) all.push(value); return all; }
/** What a reader has been given so far, as names of entries. */
function follow(journal: Journal, from = 0) {
  const stream = journal.read(from), outs: string[] = [];
  const done = (async () => { for await (const entry of journalEntries(stream)) outs.push('out' in entry ? entry.out : `#${entry.n}`); })();
  return { stream, outs, done };
}

test('a journal is put back in the order its worker handled it, however far behind the worker was', async () => {
  const out = (n: number): JournalEntry => ({ n, at: 0, out: `line ${n}` });
  const step = (n: number, seen: number): JournalEntry => ({ n, at: 0, seen, key: `step ${n}`, step: [{ note: n }] });
  // Decided after line 2, and taken after line 4; the next two after line 4 and 5, taken together at the end.
  const journal = [out(1), out(2), out(3), out(4), step(5, 2), out(6), out(7), step(8, 5), step(9, 6), out(10), { n: 11, at: 0, exit: { code: 0, signal: null, stderr: '' } }];
  const seen = journal.flatMap(entry => 'seen' in entry ? [entry.seen] : []);
  assert.deepEqual((await collect(asHandled(journal, seen))).map(entry => entry.n), [1, 2, 5, 3, 4, 8, 6, 9, 7, 10, 11]);
  // Lines that no step overtook go on at once: what comes after the last step known never waits for another one.
  const live = asHandled((async function* () { yield out(1); yield out(2); await new Promise(() => {}); })(), []);
  assert.deepEqual([(await live.next()).value.n, (await live.next()).value.n], [1, 2]);
});

test('entries of a kind this build does not know are kept in their place', async () => {
  const text = ['{"n":1,"at":0,"out":"a"}', '{"n":2,"at":0,"later":{"x":1}}', '{"n":3,"at":0,"seen":1,"key":"k","step":[{"newer":true}]}', '{"n":4,"at":0,"out":"b"}'].join('\n');
  // However the bytes are cut, also inside a character.
  const bytes = Buffer.from(`${text.replace('"a"', '"가"')}\n`);
  const read = await collect(journalEntries(Readable.from([...bytes].map(byte => Buffer.from([byte])))));
  assert.deepEqual(read[0], { n: 1, at: 0, out: '가' });
  assert.deepEqual((await collect(asHandled(read, [1]))).map(entry => entry.n), [1, 3, 2, 4]);
  assert.deepEqual(read[1], { n: 2, at: 0, later: { x: 1 } });
});

test('a reader goes on from its position while more is written, and ends with the journal', async t => {
  const journal = new Journal(join(await folder(t), 'a.jsonl'));
  t.after(() => journal.remove());
  for (const out of ['1', '2', '3']) journal.add({ out });
  const all = follow(journal), rest = follow(journal, 2);
  await until(() => all.outs.length === 3 && rest.outs.length === 1);
  journal.add({ out: '4' });
  const late = follow(journal, 4);
  await until(() => all.outs.length === 4 && rest.outs.length === 2);
  journal.add({ out: '5' });
  await until(() => late.outs.length === 1);
  journal.remove();
  await Promise.all([all.done, rest.done, late.done]);
  assert.deepEqual([all.outs, rest.outs, late.outs], [['1', '2', '3', '4', '5'], ['3', '4', '5'], ['5']]);
});

test('a reader that takes nothing costs nothing, and gets everything once it reads', async t => {
  const journal = new Journal(join(await folder(t), 'a.jsonl'));
  t.after(() => journal.remove());
  const slow = journal.read(0);
  slow.read(0);
  const text = 'x'.repeat(10_000);
  for (let i = 0; i < 2000; i++) journal.add({ out: text });
  await settle();
  assert.ok(journal.bytes > 20_000_000);
  assert.ok(slow.readableLength < 1_000_000, `${slow.readableLength} bytes wait for the reader`);
  let entries = 0;
  for await (const entry of journalEntries(slow)) if (++entries === 2000) { assert.equal(entry.n, 2000); break; }
});

test('what the disk refuses waits in memory, reaches the readers all the same, and is written later', async t => {
  const directory = await folder(t), path = join(directory, 'a.jsonl');
  const told = t.mock.method(console, 'error', () => {});
  const real = fs.writeSync;
  // Full at first, then in the middle of an entry, then in order.
  let room = 0;
  const disk = t.mock.method(fs, 'writeSync', ((file: number, bytes: Buffer, from: number, length: number, at: number) => {
    if (!room) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    const took = Math.min(room, length); room -= took;
    return real(file, bytes, from, took, at);
  }) as typeof fs.writeSync);
  syncBuiltinESMExports();
  t.after(() => { disk.mock.restore(); syncBuiltinESMExports(); });
  const journal = new Journal(path);
  t.after(() => journal.remove());
  journal.add({ out: '1' }); room = 5; journal.add({ out: '2' });
  assert.equal(fs.statSync(path).size, 5);
  const early = follow(journal);
  await until(() => early.outs.length === 2);
  room = Infinity; journal.add({ out: '3' });
  await until(() => early.outs.length === 3);
  assert.deepEqual(early.outs, ['1', '2', '3']);
  assert.deepEqual(fs.readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line).out), ['1', '2', '3']);
  assert.equal(fs.statSync(path).size, journal.bytes);
  assert.equal(told.mock.callCount(), 1, 'said once');
});

test('a journal is a file of this user alone, gone once it is removed', async t => {
  const path = join(await folder(t), 'a.jsonl'), journal = new Journal(path);
  journal.add({ out: '1' });
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  const unread = journal.read(0);
  journal.remove();
  assert.equal(fs.existsSync(path), false);
  await assert.rejects(collect(unread), 'a reader that was not done is cut off, never told that this was all');
});

test('a line without an end is given up at its limit, and the next one is whole again', () => {
  const lines: Array<[string, boolean]> = [], split = lineSplitter((line, cut) => lines.push([line.slice(0, 4), cut === true]), 10);
  for (const chunk of ['abc\nlong', 'longlong', 'longlong', 'long\nnext\nla', 'st']) split.push(Buffer.from(chunk));
  split.end();
  assert.deepEqual(lines, [['abc', false], ['long', true], ['next', false], ['last', false]]);
});
