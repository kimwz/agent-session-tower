import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TranscriptFolders } from '../../../server/sessions/transcript-folders.js';

const NOW = Date.parse('2026-05-01T09:00:00Z');

/** Two project folders last changed an hour ago, on a clock the test moves, with every folder that is listed recorded. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tower-transcript-folders-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a, b] = [join(root, 'a'), join(root, 'b')];
  await mkdir(a); await mkdir(b);
  await writeFile(join(a, 'one.jsonl'), ''); await writeFile(join(b, 'two.jsonl'), ''); await writeFile(join(b, 'notes.txt'), '');
  /** Says when a folder changed last, as the file system would have at that time. */
  const changed = (folder: string, at = Date.now()) => utimes(folder, new Date(at), new Date(at));
  for (const folder of [a, b, root]) await changed(folder, NOW - 3_600_000);
  const listed: string[] = [];
  const original = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', ((path: string, options: { withFileTypes: true }) => { listed.push(relative(root, path) || '.'); return original(path, options); }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const folders = new TranscriptFolders(root);
  const look = async () => { listed.length = 0; const files = await folders.find(); return { files: files.map(file => relative(root, file)).sort(), listed: [...listed].sort() }; };
  return { root, a, b, changed, look, folders };
}

test('a folder is listed again only after it changed, and then at the next look', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.look(), { files: ['a/one.jsonl', 'b/two.jsonl'], listed: ['.', 'a', 'b'] });
  t.mock.timers.setTime(NOW + 1_500);
  assert.deepEqual(await f.look(), { files: ['a/one.jsonl', 'b/two.jsonl'], listed: [] }, 'nothing changed');
  await writeFile(join(f.a, 'new.jsonl'), ''); await f.changed(f.a);
  assert.deepEqual(await f.look(), { files: ['a/new.jsonl', 'a/one.jsonl', 'b/two.jsonl'], listed: ['a'] }, 'a new conversation');
  await mkdir(join(f.root, 'c')); await writeFile(join(f.root, 'c', 'three.jsonl'), ''); await f.changed(join(f.root, 'c')); await f.changed(f.root);
  const added = await f.look();
  assert.ok(added.files.includes('c/three.jsonl'), 'a new project folder');
  assert.ok(!added.listed.includes('b'));
  await rename(join(f.b, 'two.jsonl'), join(f.b, 'renamed.jsonl')); await f.changed(f.b);
  assert.deepEqual((await f.look()).files.filter(file => file.startsWith('b/')), ['b/renamed.jsonl']);
  await rm(f.b, { recursive: true }); await f.changed(f.root);
  assert.deepEqual((await f.look()).files.filter(file => file.startsWith('b/')), [], 'a removed folder');
});

test('a folder that just changed is listed until its time tells one change from the next', async t => {
  const f = await fixture(t);
  await f.changed(f.a, NOW - 500);
  await f.look();
  // Another file within the same tick of the file system's clock leaves the folder's time as it is.
  await writeFile(join(f.a, 'same-tick.jsonl'), ''); await f.changed(f.a, NOW - 500);
  const second = await f.look();
  assert.ok(second.files.includes('a/same-tick.jsonl'));
  assert.deepEqual(second.listed, ['a']);
  t.mock.timers.setTime(NOW + 2_000);
  assert.deepEqual((await f.look()).listed, ['a'], 'once more after it settled');
  t.mock.timers.setTime(NOW + 3_500);
  assert.deepEqual((await f.look()).listed, []);
});

test('a folder whose time never changes is still listed again within a minute', async t => {
  const f = await fixture(t);
  await f.look();
  await writeFile(join(f.a, 'silent.jsonl'), ''); await f.changed(f.a, NOW - 3_600_000);
  t.mock.timers.setTime(NOW + 59_000);
  assert.deepEqual((await f.look()).listed, []);
  t.mock.timers.setTime(NOW + 60_000);
  assert.ok((await f.look()).files.includes('a/silent.jsonl'));
});

test('a folder that cannot be listed is reported at every look, and found once it is there', async t => {
  const f = await fixture(t);
  const later = new TranscriptFolders(join(f.root, 'later'));
  for (let look = 0; look < 2; look++) {
    const unreadable: string[] = [];
    assert.deepEqual(await later.find(path => { unreadable.push(path); }), []);
    assert.deepEqual(unreadable, [join(f.root, 'later')]);
  }
  await mkdir(join(f.root, 'later')); await writeFile(join(f.root, 'later', 'x.jsonl'), '');
  assert.deepEqual(await later.find(() => assert.fail('readable')), [join(f.root, 'later', 'x.jsonl')]);
});
