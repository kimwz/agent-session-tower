import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cloneAction, cloneRepository, workspaceAction, workspaceClones } from '../../../server/repositories/clone.js';
import { GitError, type GitRunner } from '../../../server/repositories/git.js';
import { localRemotes } from '../../helpers/git-remotes.js';

test('a repository is cloned into a new Workspace folder, registered, and named by its repository', async t => {
  const { workspace, git } = await localRemotes(t, ['app', 'other']);
  const registered: string[] = [];
  const clone = cloneAction({ register: async cwd => { registered.push(cwd); }, workspace, git });
  await mkdir(workspace, { recursive: true });
  const answer = await clone({ url: 'https://github.com/kimwz/app.git' });
  assert.deepEqual(answer, { cwd: join(workspace, 'app'), remoteUrl: 'github.com/kimwz/app' });
  assert.deepEqual(registered, [join(workspace, 'app')]);
  assert.equal(await readFile(join(workspace, 'app', 'README.md'), 'utf8'), '# app\n');

  // The same repository again (any spelling of it) is the clone already there.
  const again = await cloneRepository('https://github.com/kimwz/app', { workspace, git });
  assert.deepEqual(again, { cwd: join(workspace, 'app'), remoteUrl: 'github.com/kimwz/app', cloned: false });

  // A name taken by something else moves on to the next free one.
  await mkdir(join(workspace, 'other'));
  const other = await clone({ url: 'https://github.com/kimwz/other' });
  assert.equal(other.cwd, join(workspace, 'other-2'));
  assert.equal(await readFile(join(workspace, 'other-2', 'README.md'), 'utf8'), '# other\n');
});

test('only https and ssh repository addresses are cloned: no local path, option or helper transport', async t => {
  const { workspace, git } = await localRemotes(t, []);
  const clone = cloneAction({ register: async () => { throw new Error('never registered'); }, workspace, git });
  for (const url of ['file:///etc', '/tmp/app', '../app', 'ext::sh -c touch% /tmp/x', '--upload-pack=touch /tmp/x', 'https://github.com', 'github.com/kimwz/app', '', 7,
    // Nothing that can carry a credential.
    'https://user:secret-token@github.com/kimwz/app', 'https://secret-token@github.com/kimwz/app', 'https://github.com/kimwz/app?access_token=secret', 'https://github.com/kimwz/app#secret',
    'https://github.com:8443/kimwz/app', 'ssh://git:secret@github.com/kimwz/app', 'https://github.com/kimwz/%73ecret', 'git@github.com:kimwz/app?x=1']) {
    await assert.rejects(clone({ url }), /저장소 주소가 올바르지 않습니다/, String(url));
  }
  await assert.rejects(clone({ url: 'https://github.com/kimwz/app', folder: '/etc' }), /저장소 주소가 올바르지 않습니다/);
  assert.equal(await lstat(workspace).catch(() => undefined), undefined, 'nothing was made');
});

test('a clone that needs a sign-in says what to do here and leaves no folder behind', async t => {
  const { workspace } = await localRemotes(t, []);
  const git = async (_cwd: string, args: string[]) => {
    await mkdir(args.at(-1)!, { recursive: true });
    throw new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
  };
  await assert.rejects(cloneRepository('https://github.com/kimwz/private', { workspace, git }), /gh auth login/);
  assert.equal(await lstat(join(workspace, 'private')).catch(() => undefined), undefined);
  const slow = async () => { throw new Error('git clone timed out'); };
  await assert.rejects(cloneRepository('git@github.com:kimwz/big.git', { workspace, git: slow }), /10분/);
});

test('the Workspace folder is made and registered for a terminal there', async t => {
  const { root } = await localRemotes(t, []);
  const registered: string[] = [];
  const action = workspaceAction({ register: async cwd => { registered.push(cwd); }, home: root });
  assert.deepEqual(await action({}), { cwd: join(root, 'Workspace') });
  assert.deepEqual(registered, [join(root, 'Workspace')]);
  await assert.rejects(action({ cwd: '/etc' }), /비워 두세요/);
});

test('a failed clone removes only the folder it made, and never sends git\'s own words back', async t => {
  const { workspace } = await localRemotes(t, []);
  await mkdir(join(workspace, 'app'), { recursive: true });
  await writeFile(join(workspace, 'app', 'notes.md'), 'mine');
  const made: string[] = [];
  const git = async (_cwd: string, args: string[]) => {
    made.push(args.at(-1)!);
    await mkdir(args.at(-1)!);
    await writeFile(join(args.at(-1)!, 'partial'), 'x');
    throw new Error("fatal: unable to access 'https://github.com/kimwz/app/': error setting certificate verify locations");
  };
  await assert.rejects(cloneRepository('https://github.com/kimwz/app', { workspace, git }), (error: Error) => error.message === '저장소 서버에 연결하지 못했습니다. 이 컴퓨터의 네트워크를 확인한 뒤 다시 시도하세요.');
  assert.equal(made.length, 1); assert.notEqual(made[0], join(workspace, 'app'), 'a folder there already is never cloned into');
  assert.equal(await readFile(join(workspace, 'app', 'notes.md'), 'utf8'), 'mine');
  assert.deepEqual(await readdir(workspace), ['app'], 'nothing half-made stays');
  const odd = async () => { throw new Error('fatal: something new at https://github.com/kimwz/odd'); };
  await assert.rejects(cloneRepository('https://github.com/kimwz/odd', { workspace, git: odd }), (error: Error) => !error.message.includes('github.com') && /저장소를 받지 못했습니다/.test(error.message));
});

test('a clone has its name only once it is whole, and one another process finished first is used', async t => {
  const { workspace, git } = await localRemotes(t, ['app']);
  let during: string[] = [];
  const raced: GitRunner = async (cwd, args, timeout) => {
    if (args[0] !== 'clone') return git(cwd, args, timeout);
    const output = await git(cwd, args, timeout);
    during = (await readdir(workspace)).filter(name => !name.startsWith('.'));
    // Another process finishes the same clone at this moment.
    await git(workspace, ['clone', '--', 'https://github.com/kimwz/app', join(workspace, 'app')], timeout);
    return output;
  };
  const folder = await cloneRepository('https://github.com/Kimwz/App'.toLowerCase(), { workspace, git: raced });
  assert.deepEqual(during, [], 'the unfinished clone is not there under a name a project could have');
  assert.deepEqual(folder, { cwd: join(workspace, 'app'), remoteUrl: 'github.com/kimwz/app', cloned: false });
  assert.deepEqual(await readdir(workspace), ['app']);
  const both = await Promise.all([cloneRepository('https://github.com/kimwz/app', { workspace, git }), cloneRepository('https://github.com/KIMWZ/app', { workspace, git })]);
  assert.deepEqual(both.map(item => [item.cwd, item.cloned]), [[join(workspace, 'app'), false], [join(workspace, 'app'), false]]);
});

test('two processes that finish the same clone at one moment leave one folder, made once', async t => {
  const { workspace, git } = await localRemotes(t, ['app']);
  // Another copy of the module has a queue of its own, as the web and the worker do.
  const other = await import(`${new URL('../../../server/repositories/clone.js', import.meta.url).href}?another-process`) as typeof import('../../../server/repositories/clone.js');
  for (let round = 0; round < 5; round++) {
    let arrive!: () => void, waiting = 2;
    const both = new Promise<void>(resolve => { arrive = () => { if (--waiting === 0) resolve(); }; });
    const together: GitRunner = async (cwd, args, timeout, signal) => {
      const output = await git(cwd, args, timeout, signal);
      if (args[0] === 'clone') { arrive(); await both; }
      return output;
    };
    const folders = await Promise.all([cloneRepository, other.cloneRepository].map(clone => clone('https://github.com/kimwz/app', { workspace, git: together })));
    assert.deepEqual(folders.map(folder => folder.cwd), [join(workspace, 'app'), join(workspace, 'app')]);
    assert.deepEqual(folders.map(folder => folder.cloned).sort(), [false, true]);
    assert.deepEqual(await readdir(workspace), ['app']);
    await rm(join(workspace, 'app'), { recursive: true });
  }
});

test('a folder someone makes while cloning is left as it is', async t => {
  const { workspace, git } = await localRemotes(t, ['app']);
  const raced: GitRunner = async (cwd, args, timeout) => {
    const output = await git(cwd, args, timeout);
    if (args[0] === 'clone') await mkdir(join(workspace, 'app'));
    return output;
  };
  assert.equal((await cloneRepository('https://github.com/kimwz/app', { workspace, git: raced })).cwd, join(workspace, 'app-2'));
  assert.deepEqual(await readdir(join(workspace, 'app')), []);
});

test('a stopped clone ends at once and leaves nothing; leftovers of a killed one are swept a day later', async t => {
  const { workspace, git } = await localRemotes(t, ['app']);
  const controller = new AbortController();
  const stopping: GitRunner = (cwd, args, timeout, signal) => { if (args[0] === 'clone') controller.abort(); return git(cwd, args, timeout, signal); };
  await assert.rejects(cloneRepository('https://github.com/kimwz/app', { workspace, git: stopping, signal: controller.signal }), /취소/);
  assert.deepEqual(await readdir(workspace), []);

  const old = join(workspace, '.tower-clone-staging-old'), recent = join(workspace, '.tower-clone-staging-new'), other = join(workspace, '.tower-clone-mine');
  for (const folder of [old, recent, other]) await mkdir(folder);
  const past = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  await utimes(old, past, past); await utimes(other, past, past);
  await cloneRepository('https://github.com/kimwz/app', { workspace, git });
  assert.deepEqual((await readdir(workspace)).sort(), ['.tower-clone-mine', '.tower-clone-staging-new', 'app']);
});

test('over ssh the reason is read from all git printed, not its last line of advice', async t => {
  const { workspace } = await localRemotes(t, []);
  const advice = 'fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
  const failing = (first: string): GitRunner => async () => { throw new GitError('and the repository exists.', `Cloning into 'x'...\n${first}\n${advice}`); };
  for (const [first, message] of [['Host key verification failed.', /호스트 키/], ['git@github.com: Permission denied (publickey).', /접근하지 못했습니다/], ['ssh: Could not resolve hostname github.com: nodename nor servname provided', /서버에 연결하지 못했습니다/],
    ['ssh: connect to host github.com port 22: Operation timed out', /서버에 연결하지 못했습니다/], ['git-lfs filter-process: git-lfs: command not found', /^저장소를 받지 못했습니다/],
    ["Cloning into 'tls-proxy'...\nfatal: write error: No space left on device", /^저장소를 받지 못했습니다/]] as const) {
    await assert.rejects(cloneRepository('git@github.com:kimwz/app.git', { workspace, git: failing(first) }), (error: Error) => { assert.match(error.message, message); return true; });
  }
});

test('the Workspace folder\'s own repositories are listed: no worktree, hidden, linked or plain folder, and none is made', async t => {
  const { root, git, workspace } = await localRemotes(t, ['app']);
  assert.deepEqual(await workspaceClones(root), []);
  assert.equal(await lstat(workspace).catch(() => undefined), undefined);
  const { cwd } = await cloneRepository('https://github.com/kimwz/app', { workspace, git });
  execFileSync('git', ['-C', cwd, 'worktree', 'add', '-q', join(workspace, 'app-task'), '-b', 'task']);
  await mkdir(join(workspace, 'notes')); await mkdir(join(workspace, '.hidden', '.git'), { recursive: true });
  await symlink(cwd, join(workspace, 'link'));
  assert.deepEqual(await workspaceClones(root), [join(await realpath(workspace), 'app')]);
});
