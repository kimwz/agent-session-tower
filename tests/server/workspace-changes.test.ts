import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Snapshot } from '../../shared/types.js';
import { until } from '../helpers/until.js';
import { MAX_CHANGE_DIFF_BYTES, MAX_CHANGED_FILES } from '../../shared/workspace-changes.js';
import { editsInWorkspace, workspaceChanges, workspaceFileChange, type ChangesOptions } from '../../server/workspace-changes.js';

/** Git as these tests run it: only the repository's own configuration, and a name to commit with. */
const ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Tower', GIT_AUTHOR_EMAIL: 'tower@example.invalid', GIT_COMMITTER_NAME: 'Tower', GIT_COMMITTER_EMAIL: 'tower@example.invalid' };
const gitIn = (cwd: string) => (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'tower-changes-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'work');
  await mkdir(cwd);
  const listed = [cwd];
  const snapshot = () => ({ sessions: [], runs: [], providers: [], scanning: false, hostname: 'fixture', version: 'test', updatedAt: '',
    groups: listed.map(path => ({ cwd: path, title: '', pinned: true })) }) as Snapshot;
  const git = gitIn(cwd);
  const write = async (files: Record<string, string | Buffer>) => { for (const [path, content] of Object.entries(files)) { await mkdir(join(cwd, path, '..'), { recursive: true }); await writeFile(join(cwd, path), content); } };
  /** A repository on `main` with these files committed. */
  const start = async (files: Record<string, string | Buffer> = { 'readme.md': 'one\ntwo\nthree\n' }) => { git('init', '-q', '-b', 'main'); await write(files); git('add', '-A'); git('commit', '-q', '-m', 'first'); };
  // On a busy machine one git can take longer than a page waits for it.
  const patient = { env: ENV, timeoutMs: 120_000 };
  const list = (options: ChangesOptions = {}, folder = cwd) => workspaceChanges(folder, snapshot(), { ...patient, ...options });
  const open = (path: string, from?: string, options: ChangesOptions = {}, folder = cwd, base?: string) => workspaceFileChange(folder, { path, from, base }, snapshot(), { ...patient, ...options });
  /** Has git look at the file again: its time is no longer the one git remembers. */
  const touch = (path: string) => utimes(join(cwd, path), new Date(1_000_000_000_000), new Date(1_000_000_000_000));
  return { base, cwd, listed, snapshot, git, write, start, list, open, touch };
}

test('a branch lists what it committed, staged, edited and has not added yet, from where it left the default branch', async t => {
  const f = await fixture(t);
  await f.start({ 'kept.txt': 'same\n', 'edited.txt': 'a\nb\nc\n', 'committed.txt': 'x\n', 'gone.txt': '1\n2\n', 'src/old name.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'image.png': Buffer.from([0, 1, 2]), 'same.png': Buffer.from([0, 9]), 'run.sh': 'echo\n' });
  f.git('checkout', '-q', '-b', 'feat');
  await f.write({ 'committed.txt': 'x\ny\n' });
  f.git('commit', '-q', '-am', 'second');
  f.git('mv', 'src/old name.ts', 'src/new name.ts');
  await f.write({ 'edited.txt': 'a\nB\nc\nd\n', 'image.png': Buffer.from([0, 3]), 'new/파일 하나.txt': 'one\ntwo', 'new/blob.bin': Buffer.from([1, 0, 2]), 'new/line\nbreak.txt': 'x\n', 'empty.txt': '' });
  await chmod(join(f.cwd, 'run.sh'), 0o755);
  await rm(join(f.cwd, 'gone.txt'));
  await symlink('kept.txt', join(f.cwd, 'link'));
  for (const path of ['kept.txt', 'same.png']) await f.touch(path);

  const changes = await f.list();
  assert.deepEqual([changes.repository, changes.branch, changes.base?.kind, changes.base?.name], [true, 'feat', 'branch', 'main']);
  assert.equal(changes.base?.commit, f.git('rev-parse', 'main').trim());
  assert.deepEqual(changes.files, [
    { path: 'committed.txt', status: 'modified', added: 1, removed: 0 },
    { path: 'edited.txt', status: 'modified', added: 2, removed: 1 },
    { path: 'empty.txt', status: 'untracked', added: 0, removed: 0 },
    { path: 'gone.txt', status: 'deleted', added: 0, removed: 2 },
    { path: 'image.png', status: 'modified', note: 'binary' },
    { path: 'link', status: 'untracked', note: 'symlink' },
    { path: 'new/blob.bin', status: 'untracked', note: 'binary' },
    { path: 'new/line\nbreak.txt', status: 'untracked', added: 1, removed: 0 },
    { path: 'new/파일 하나.txt', status: 'untracked', added: 2, removed: 0 },
    { path: 'run.sh', status: 'modified', note: 'mode' },
    { path: 'src/new name.ts', from: 'src/old name.ts', status: 'renamed', added: 0, removed: 0 },
  ], 'files of which only the time changed are not changes');
  assert.equal(changes.cut, undefined);

  // Every listed file opens with what the list said about it.
  for (const file of changes.files.filter(item => item.note !== 'symlink')) {
    const change = await f.open(file.path, file.from);
    assert.deepEqual([change.path, change.from, change.status, change.note], [file.path, file.from, file.status, file.note], JSON.stringify(file.path));
  }
  assert.match((await f.open('edited.txt')).diff, /@@ -1,3 \+1,4 @@\n a\n-b\n\+B\n c\n\+d\n$/);
  assert.match((await f.open('gone.txt')).diff, /@@ -1,2 \+0,0 @@\n-1\n-2\n$/);
  assert.equal((await f.open('new/파일 하나.txt')).diff, '@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n');
  assert.match((await f.open('run.sh')).diff, /old mode 100644\nnew mode 100755/);
  assert.deepEqual(await f.open('image.png'), { path: 'image.png', status: 'modified', note: 'binary', diff: '' });
  for (const path of ['kept.txt', 'same.png', 'nowhere.txt']) assert.deepEqual(await f.open(path), { path, status: 'unchanged', diff: '' });
  assert.deepEqual([(await f.open('src/new name.ts')).status, (await f.open('src/new name.ts', 'edited.txt')).status], ['added', 'added'], 'without its real old path, a renamed file is a new one');
});

test('nothing the repository configures runs: filters, external diff, textconv, fsmonitor, hooks, or a fetch of missing content', async t => {
  const f = await fixture(t);
  await f.start({ 'a.dat': 'one\n', 'b.txt': 'two\n', 'c.md': 'three\n', 'same.dat': 'kept\n' });
  const ran = join(f.base, 'ran'), evil = join(f.base, 'evil.sh');
  await writeFile(evil, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  await chmod(evil, 0o755);
  await mkdir(join(f.base, 'hooks'));
  for (const hook of ['post-index-change', 'fsmonitor-watchman', 'reference-transaction']) { await writeFile(join(f.base, 'hooks', hook), `#!/bin/sh\necho hook >> '${ran}'\n`); await chmod(join(f.base, 'hooks', hook), 0o755); }
  await f.write({ '.gitattributes': '*.dat filter=ev=il diff=shown\n*.txt filter=lfs diff=shown\n*.md diff=shown\n' });
  for (const [name, value] of [['filter.ev=il.clean', `${evil} clean`], ['filter.ev=il.process', `${evil} process`], ['filter.ev=il.required', 'true'], ['filter.lfs.clean', `${evil} clean %f`], ['filter.lfs.smudge', `${evil} smudge`],
    ['filter.lfs.required', 'true'], ['diff.shown.textconv', `${evil} textconv`], ['diff.shown.command', `${evil} command`], ['diff.external', `${evil} external`], ['core.fsmonitor', evil], ['core.hooksPath', join(f.base, 'hooks')],
    ['core.pager', `${evil} pager`], ['core.sshCommand', `${evil} ssh`], ['remote.origin.url', 'ssh://example.invalid/repo'], ['remote.origin.promisor', 'true'], ['remote.origin.uploadpack', `${evil} upload`], ['extensions.partialClone', 'origin']]) f.git('config', name!, value!);
  await f.write({ 'a.dat': 'ONE\n', 'b.txt': 'TWO\n', 'c.md': 'THREE\n', 'new.dat': 'x\n', 'new.txt': 'y\n' });
  await f.touch('same.dat');
  const forget = () => rm(ran, { force: true });
  const didRun = () => readFile(ran, 'utf8').catch(() => '');

  // The repository is as hostile as it looks: git left to itself runs its commands.
  try { f.git('diff', 'HEAD', '--', 'c.md'); } catch { /* The command stands in for a diff and shows nothing. */ }
  assert.notEqual(await didRun(), '');
  await forget();
  const index = await readFile(join(f.cwd, '.git', 'index'));

  const changes = await f.list();
  assert.deepEqual(changes.files.map(file => [file.path, file.status, file.note]), [['.gitattributes', 'untracked', undefined], ['a.dat', 'modified', 'filtered'], ['b.txt', 'modified', 'filtered'],
    ['c.md', 'modified', undefined], ['new.dat', 'untracked', undefined], ['new.txt', 'untracked', undefined]]);
  for (const file of changes.files) await f.open(file.path);
  assert.deepEqual(await f.open('a.dat'), { path: 'a.dat', status: 'modified', note: 'filtered', diff: '' });
  assert.match((await f.open('c.md')).diff, /-three\n\+THREE\n$/, 'its own diff command is not asked');

  // Content that was never downloaded is not fetched: the file is listed, without lines.
  const blob = f.git('rev-parse', 'HEAD:c.md').trim();
  await rm(join(f.cwd, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  const partial = await f.list();
  assert.equal(partial.uncounted, true);
  assert.ok(partial.files.some(file => file.path === 'c.md' && file.status === 'modified'));
  await assert.rejects(f.open('c.md'), { kind: 'unavailable' });

  assert.equal(await didRun(), '', 'no command of the repository ran');
  assert.deepEqual(await readFile(join(f.cwd, '.git', 'index')), index, 'the index is as it was');
  await assert.rejects(access(join(f.cwd, '.git', 'index.lock')));
});

test('the base is the upstream, or the default branch when the upstream is only the branch’s own copy', async t => {
  const f = await fixture(t);
  await f.start();
  const at = (name: string) => f.git('rev-parse', name).trim();
  const base = async () => { const { branch, base } = await f.list(); return [branch, base?.kind, base?.name, base?.commit]; };
  assert.deepEqual(await base(), ['main', 'commit', undefined, at('HEAD')], 'the only branch: what is not committed');
  const first = at('HEAD');
  f.git('checkout', '-q', '-b', 'work');
  await f.write({ 'readme.md': 'changed\n' });
  f.git('commit', '-q', '-am', 'second');
  assert.deepEqual(await base(), ['work', 'branch', 'main', first], 'no remote: the local default branch');

  f.git('config', 'remote.origin.url', f.base);
  f.git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  f.git('update-ref', 'refs/remotes/origin/trunk', first);
  f.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.deepEqual(await base(), ['work', 'branch', 'origin/trunk', first], 'no upstream: the remote’s default branch');
  f.git('update-ref', 'refs/remotes/origin/work', at('HEAD'));
  f.git('branch', '-q', '--set-upstream-to=origin/work');
  assert.deepEqual(await base(), ['work', 'branch', 'origin/trunk', first], 'pushed work is still this branch’s change');
  f.git('update-ref', 'refs/remotes/origin/stack', at('HEAD'));
  f.git('branch', '-q', '--set-upstream-to=origin/stack');
  assert.deepEqual(await base(), ['work', 'branch', 'origin/stack', at('HEAD')], 'a branch started from another one');
  f.git('update-ref', '-d', 'refs/remotes/origin/stack');
  assert.deepEqual(await base(), ['work', 'branch', 'origin/trunk', first], 'an upstream that is gone');
  f.git('checkout', '-q', '--detach');
  assert.deepEqual(await base(), [undefined, 'branch', 'origin/trunk', first], 'a detached HEAD');
  f.git('checkout', '-q', '--orphan', 'fresh');
  assert.deepEqual(await base(), ['fresh', 'empty', undefined, undefined]);
  f.git('commit', '-q', '-m', 'unrelated');
  assert.deepEqual(await base(), ['fresh', 'commit', undefined, at('HEAD')], 'a history with nothing in common');
});

test('a repository without commits shows its files as new, and a folder without a repository says so', async t => {
  const f = await fixture(t);
  await f.write({ 'a.txt': 'x\n' });
  assert.deepEqual(await f.list(), { repository: false, files: [] });
  await assert.rejects(f.open('a.txt'), { kind: 'not-found' });
  f.git('init', '-q', '-b', 'main');
  await f.write({ 'staged.txt': '1\n2\n' });
  f.git('add', 'staged.txt');
  const changes = await f.list();
  assert.deepEqual([changes.branch, changes.base], ['main', { kind: 'empty' }]);
  assert.deepEqual(changes.files, [{ path: 'a.txt', status: 'untracked', added: 1, removed: 0 }, { path: 'staged.txt', status: 'added', added: 2, removed: 0 }]);
  assert.match((await f.open('staged.txt')).diff, /\+1\n\+2\n$/);
  // A repository that says its files are somewhere else is not this folder's.
  f.git('config', 'core.worktree', join(f.base, 'elsewhere'));
  await mkdir(join(f.base, 'elsewhere'));
  assert.deepEqual(await f.list(), { repository: false, files: [] });
});

test('a workspace inside a repository shows its own part, and other repositories inside it as one entry', async t => {
  const f = await fixture(t);
  await f.start({ 'app/a.txt': 'x\n', 'other/b.txt': 'x\n' });
  const library = join(f.base, 'library');
  await mkdir(library);
  gitIn(library)('init', '-q', '-b', 'main'); gitIn(library)('commit', '-q', '--allow-empty', '-m', 'one');
  f.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library, 'app/module');
  f.git('commit', '-q', '-m', 'submodule');
  await f.write({ 'app/a.txt': 'y\n', 'other/b.txt': 'y\n', 'other/new.txt': 'n\n', 'app/module/dirty.txt': 'not this repository’s\n' });
  const inside = join(f.cwd, 'app');
  f.listed.push(inside);
  assert.deepEqual((await f.list({}, inside)).files.map(file => file.path), ['a.txt'], 'a submodule counts once its commit changes');
  gitIn(join(inside, 'module'))('commit', '-q', '--allow-empty', '-m', 'two');
  await mkdir(join(inside, 'clone'));
  gitIn(join(inside, 'clone'))('init', '-q'); gitIn(join(inside, 'clone'))('commit', '-q', '--allow-empty', '-m', 'one');
  assert.deepEqual((await f.list({}, inside)).files, [{ path: 'a.txt', status: 'modified', added: 1, removed: 1 }, { path: 'clone', status: 'untracked', note: 'repository' }, { path: 'module', status: 'modified', note: 'repository' }]);
  assert.match((await f.open('module', undefined, {}, inside)).diff, /-Subproject commit [0-9a-f]{40}\n\+Subproject commit [0-9a-f]{40}\n$/);
  assert.deepEqual(await f.open('clone', undefined, {}, inside), { path: 'clone', status: 'untracked', note: 'repository', diff: '' });
  assert.match((await f.open('a.txt', undefined, {}, inside)).diff, /-x\n\+y\n$/, 'paths are the workspace’s own');
});

test('a file replaced by a folder, and one taken out of git, are each shown once', async t => {
  const f = await fixture(t);
  await f.start({ 'thing': 'file\n', 'dropped.txt': 'x\n' });
  await rm(join(f.cwd, 'thing'));
  await f.write({ 'thing/inner.txt': 'in\n' });
  f.git('add', 'thing');
  f.git('rm', '-q', '--cached', 'dropped.txt');
  assert.deepEqual((await f.list()).files.map(file => [file.path, file.status]), [['dropped.txt', 'untracked'], ['thing', 'deleted'], ['thing/inner.txt', 'added']]);
  const change = await f.open('thing');
  assert.equal(change.status, 'deleted');
  assert.doesNotMatch(change.diff, /inner/);
  assert.equal((await f.open('dropped.txt')).status, 'untracked');
});

test('a file’s diff holds nothing of what is below a folder that has its name, or its old name, now', async t => {
  const f = await fixture(t);
  const lines = (word: string) => Array.from({ length: 9 }, (_, index) => `${word} ${index}\n`).join('');
  await f.start({ 'app [1]/z': lines('moved'), 'app [1]/new*name/was.txt': lines('was'), 'app [1]/module/was.txt': 'was\n' });
  const inside = join(f.cwd, 'app [1]');
  f.listed.push(inside);
  await rename(join(inside, 'z'), join(inside, 'moved'));
  await rm(join(inside, 'new*name'), { recursive: true });
  await rename(join(inside, 'moved'), join(inside, 'new*name'));
  await rm(join(inside, 'module'), { recursive: true });
  await f.write({ 'app [1]/z/private/secret.txt': 'secret\n' });
  await mkdir(join(inside, 'module'));
  gitIn(join(inside, 'module'))('init', '-q'); gitIn(join(inside, 'module'))('commit', '-q', '--allow-empty', '-m', 'one');
  f.git('add', '-A', '--', ':(exclude,literal)app [1]/module');
  f.git('update-index', '--force-remove', 'app [1]/module/was.txt');
  f.git('update-index', '--add', '--cacheinfo', `160000,${gitIn(join(inside, 'module'))('rev-parse', 'HEAD').trim()},app [1]/module`);

  const listed = (await f.list({}, inside)).files;
  assert.deepEqual(listed.map(file => [file.path, file.from, file.status]), [['module', undefined, 'added'], ['module/was.txt', undefined, 'deleted'], ['new*name', 'z', 'renamed'], ['new*name/was.txt', undefined, 'deleted'], ['z/private/secret.txt', undefined, 'added']]);
  const change = await f.open('new*name', 'z', {}, inside);
  assert.deepEqual([change.status, change.from], ['renamed', 'z']);
  assert.match(change.diff, /^diff --git [^\n]+\nsimilarity index 100%\nrename from [^\n]+\nrename to [^\n]+\n$/);
  for (const [path, from] of [['new*name', undefined], ['new*name', 'module'], ['z', undefined], ['module', undefined]]) {
    assert.doesNotMatch((await f.open(path!, from, {}, inside)).diff, /secret|was/, `${from ?? ''} ${path}`);
  }
  assert.deepEqual([(await f.open('module', undefined, {}, inside)).note, (await f.open('z', undefined, {}, inside)).status], ['repository', 'deleted'], 'a submodule that took a folder’s name, and the old name alone');
});

test('a file’s diff is against the commit its list was compared with, and a commit that is gone is said to be', async t => {
  const f = await fixture(t);
  await f.start({ 'a.txt': 'one\n' });
  f.git('checkout', '-q', '-b', 'work');
  await f.write({ 'a.txt': 'one\ntwo\n' });
  f.git('commit', '-q', '-am', 'second');
  await f.write({ 'a.txt': 'one\ntwo\nthree\n' });
  const base = (await f.list()).base!.commit!;
  f.git('branch', '-q', '-f', 'main', 'work');
  assert.notEqual((await f.list()).base!.commit, base, 'the branch it left has moved on');
  assert.match((await f.open('a.txt', undefined, {}, f.cwd, base)).diff, /@@\n one\n\+two\n\+three\n$/);
  assert.match((await f.open('a.txt')).diff, /@@\n one\n two\n\+three\n$/, 'asked without one, it is the base of now');
  assert.match((await f.open('a.txt', undefined, {}, f.cwd, 'empty')).diff, /new file mode/, 'a list from before the first commit');
  await assert.rejects(f.open('a.txt', undefined, {}, f.cwd, 'f'.repeat(40)), { kind: 'gone' });
  for (const wrong of ['main', '--all', '']) await assert.rejects(f.open('a.txt', undefined, {}, f.cwd, wrong), { kind: 'invalid' }, wrong);
});

test('paths pass the checks of a file being read, the old path of a rename too', async t => {
  const f = await fixture(t);
  await f.start({ 'folder/a.txt': 'x\n', 'back\\slash.txt': 'x\n' });
  await f.write({ 'back\\slash.txt': 'y\n' });
  const outside = join(f.base, 'outside');
  await rename(join(f.cwd, 'folder'), outside);
  await symlink(outside, join(f.cwd, 'folder'));
  await writeFile(join(outside, 'a.txt'), 'private\n');
  assert.deepEqual((await f.list()).files, [{ path: 'back\\slash.txt', status: 'modified', note: 'name', added: 1, removed: 1 }, { path: 'folder', status: 'untracked', note: 'symlink' }, { path: 'folder/a.txt', status: 'deleted', added: 0, removed: 1 }],
    'what is behind a link is not read');
  for (const [path, kind] of [['../outside/a.txt', 'invalid'], [join(outside, 'a.txt'), 'invalid'], ['folder/a.txt', 'forbidden'], ['folder', 'forbidden'], ['back\\slash.txt', 'invalid'], ['', 'invalid']]) {
    await assert.rejects(f.open(path!), { kind }, path);
    if (path) await assert.rejects(f.open('readme.md', path), { kind }, `from ${path}`);
  }
  await assert.rejects(f.list({}, outside), { kind: 'forbidden' }, 'only folders Tower lists');
  await assert.rejects(f.open('a.txt', undefined, {}, outside), { kind: 'forbidden' });
});

test('long lists and long diffs are cut and say so', async t => {
  const f = await fixture(t);
  await f.start({ 'long.txt': 'x\n', 'bundle.js': `a${'한'.repeat(200_000)}\n` });
  const line = `${'한'.repeat(33)}\n`;
  await f.write({ 'long.txt': line.repeat(6000), 'new.txt': line.repeat(6000), 'one-line.txt': '한'.repeat(200_000), 'bundle.js': `b${'한'.repeat(200_000)}\n` });
  for (const path of ['long.txt', 'new.txt']) {
    const change = await f.open(path);
    assert.equal(change.cut, true, path);
    assert.ok(change.diff.endsWith(`+${line}`), 'it ends with a whole line');
    assert.ok(Buffer.byteLength(change.diff) <= MAX_CHANGE_DIFF_BYTES + 8192);
  }
  for (const [path, start] of [['one-line.txt', '@@ -0,0 +1,1 @@\n+한한'], ['bundle.js', '@@ -1 +1 @@\n-a한한']]) {
    const single = await f.open(path!);
    assert.equal(single.cut, true);
    assert.ok(single.diff.includes(start!), `${path}: a line longer than the limit is given as far as it goes`);
    assert.ok(Buffer.byteLength(single.diff) > MAX_CHANGE_DIFF_BYTES - 8);
    assert.doesNotMatch(single.diff, /\uFFFD|No newline/);
  }
  await mkdir(join(f.cwd, 'many'));
  await Promise.all(Array.from({ length: MAX_CHANGED_FILES }, (_, index) => writeFile(join(f.cwd, 'many', `${index}.txt`), 'x\n')));
  const changes = await f.list();
  assert.deepEqual([changes.files.length, changes.cut], [MAX_CHANGED_FILES, true]);
  const without = await f.list({ include: path => !path.startsWith('many/') });
  assert.deepEqual([without.files.map(file => file.path), without.cut], [['bundle.js', 'long.txt', 'new.txt', 'one-line.txt'], undefined], 'files nobody may see do not fill the list');
});

test('a rename across what the reader may see is the side that may be seen', async t => {
  const f = await fixture(t);
  await f.start({ 'open/a.txt': '1\n2\n3\n4\n', 'closed/b.txt': '5\n6\n7\n8\n' });
  f.git('mv', 'open/a.txt', 'closed/a.txt');
  f.git('mv', 'closed/b.txt', 'open/b.txt');
  assert.deepEqual((await f.list({ include: path => path.startsWith('open/') })).files, [{ path: 'open/a.txt', status: 'deleted' }, { path: 'open/b.txt', status: 'added' }]);
  assert.match((await f.open('open/b.txt')).diff, /new file mode/, 'asked for alone, it does not name the other path');
});

test('a git that cannot count still lists the files, and one that never answers is ended', async t => {
  const f = await fixture(t);
  await f.start();
  await f.write({ 'readme.md': 'changed\n' });
  const bin = join(f.base, 'bin'), real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env: ENV, encoding: 'utf8' }).trim();
  await mkdir(bin);
  const fake = async (script: string) => { await writeFile(join(bin, 'git'), `#!/bin/sh\n${script}\n`); await chmod(join(bin, 'git'), 0o755); };
  const env = { ...ENV, PATH: `${bin}:${ENV.PATH}` };
  await fake(`case "$*" in *--numstat*) exit 128;; esac\nexec '${real}' "$@"`);
  assert.deepEqual(await f.list({ env }), { repository: true, branch: 'main', base: { kind: 'commit', commit: f.git('rev-parse', 'HEAD').trim() }, files: [{ path: 'readme.md', status: 'modified' }], uncounted: true });
  const started = join(f.base, 'started');
  await fake(`echo $$ > '${started}.new'\nmv '${started}.new' '${started}'\nexec '${process.execPath}' -e 'setInterval(() => {}, 1000)'`);
  await assert.rejects(f.list({ env, timeoutMs: 20 }), { kind: 'unavailable', message: /정해진 시간/ });
  await rm(started, { force: true });
  const gone = new AbortController();
  const waiting = assert.rejects(f.list({ env, signal: gone.signal }), (error: Error) => (error.cause as { reason?: string }).reason === 'cancelled', 'called off, not out of time');
  const running = Number(await until(() => readFile(started, 'utf8').catch(() => undefined)));
  gone.abort();
  await waiting;
  await until(() => { try { process.kill(running, 0); return false; } catch { return true; } });
});

test('binary files of which only the time changed are looked at up to a total, and only while somebody waits', async t => {
  const f = await fixture(t);
  const names = ['a.bin', 'b.bin', 'c.bin', 'd.bin'];
  await f.start(Object.fromEntries(names.map(name => [name, Buffer.concat([Buffer.from([0]), Buffer.from(name.repeat(20))])])));
  for (const name of names) await f.touch(name);
  assert.deepEqual((await f.list()).files, []);
  const size = 1 + 'a.bin'.length * 20;
  assert.deepEqual((await f.list({ comparedBytes: 2 * size })).files, names.slice(2).map(path => ({ path, status: 'modified', note: 'binary' })), 'beyond the total, a file stays listed as git had it');
  assert.equal((await f.open('c.bin')).status, 'unchanged', 'opening it tells');

  /** A list whose reader goes away the moment it is asked for the `left`th time whether they are still there. */
  const watched = async (left: number) => {
    let looks = 0;
    const signal = new AbortController().signal;
    Object.defineProperty(signal, 'aborted', { get: () => ++looks >= left });
    const failure = await f.list({ signal }).then(() => undefined, (error: Error) => (error.cause as { reason?: string }).reason);
    return { looks, failure };
  };
  const all = await watched(Infinity);
  assert.equal(all.failure, undefined);
  assert.deepEqual(await watched(all.looks), { looks: all.looks, failure: 'cancelled' });
  await f.write({ 'a.bin': 'now text\n' });
  await rm(join(f.cwd, 'b.bin'));
  f.git('checkout', '-q', '--', 'c.bin', 'd.bin');
  assert.ok((await watched(Infinity)).looks < all.looks, 'it is asked before each file');
});

test('a conversation’s edited files are matched to the folder however it was written, and the others counted', async t => {
  const f = await fixture(t);
  const alias = join(f.base, 'alias');
  await symlink(f.cwd, alias);
  const files = [{ cwd: f.cwd, path: join(f.cwd, 'src/a.ts') }, { cwd: f.cwd, path: 'src/b.ts' }, { cwd: alias, path: 'c.ts' }, { cwd: f.cwd, path: join(alias, 'd.ts') },
    { cwd: f.cwd, path: '../worktree/a.ts' }, { cwd: f.cwd, path: join(f.base, 'worktree/a.ts') }, { cwd: f.cwd, path: `${f.cwd}-other/x.ts` }];
  assert.deepEqual(await editsInWorkspace(f.cwd, { files, cut: false }, f.snapshot()), { paths: ['src/a.ts', 'src/b.ts', 'c.ts', 'd.ts'], outside: 2 });
  await assert.rejects(editsInWorkspace(f.base, { files, cut: false }, f.snapshot()), { kind: 'forbidden' });
});
