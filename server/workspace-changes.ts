import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import type { Snapshot } from '../shared/types.js';
import { TowerError } from '../shared/errors.js';
import { EMPTY_BASE, MAX_CHANGE_DIFF_BYTES, MAX_CHANGED_FILES, type ChangesBase, type ConversationEdits, type WorkspaceChange, type WorkspaceChanges, type WorkspaceFileChange } from '../shared/workspace-changes.js';
import { GitReadError, openReadOnlyGit, type ReadOnlyGit } from './repositories/git-reader.js';
import type { EditedFile } from './sessions/edited-files.js';
import { assertChangedPath, assertWorkspace, inside, readWorkspaceBytes, subpath } from './workspace-files.js';

/**
 * What changed in a workspace folder since its branch left the base: the commits since, what is staged or not, and files
 * git does not track yet, as one comparison of the base with the files on disk. Git is only ever asked to look
 * (git-reader.ts), and each path passes the checks of a file being read (workspace-files.ts).
 */

/**
 * `include` leaves out paths a controller may not see; a rename is shown by the side that it may. `comparedBytes` is how
 * much of changed binary files is read to tell whether they are still the same.
 */
export interface ChangesOptions { include?: (path: string) => boolean | Promise<boolean>; signal?: AbortSignal; env?: NodeJS.ProcessEnv; timeoutMs?: number; comparedBytes?: number }

/** The two sides of a comparison are read with the repository's own programs off, and submodules by their commit only. */
const COMPARE = ['diff-index', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short', '--relative'];
const LIST_LIMIT = 8 * 1024 * 1024;
/** Untracked files are counted by reading them: this much each, and in all. */
const COUNTED_BYTES = 512 * 1024, COUNTED_TOTAL = 16 * 1024 * 1024;
/** A binary file whose time changed is read whole to see whether it is still the same: this much each, and in all. */
const SAME_BYTES = 32 * 1024 * 1024, SAME_TOTAL = 128 * 1024 * 1024;
const SUBMODULE = '160000', SYMLINK = '120000';

const UNREADABLE = 'Git이 이 폴더의 변경 내용을 읽지 못했습니다. 잠시 후 다시 시도하세요.';
const TOO_SLOW = '저장소가 커서 정해진 시간 안에 변경 내용을 읽지 못했습니다. 잠시 후 다시 시도하세요.';
const NOT_OWNED = '이 폴더의 소유자가 Tower를 실행한 사용자와 달라 Git이 저장소를 열지 않습니다.';
const NO_REPOSITORY = 'Git 저장소가 아닌 폴더라 변경 내용을 볼 수 없습니다.';
const BASE_GONE = '비교 기준이던 커밋이 더는 없습니다. 목록을 새로고침하세요.';
const BAD_BASE = '비교 기준 커밋이 올바르지 않습니다.';

/** Git's own words can name other folders, so a page gets Tower's instead. */
function gitFailure(error: unknown): never {
  if (!(error instanceof GitReadError)) throw error;
  if (/dubious ownership/i.test(error.message)) throw new TowerError('conflict', NOT_OWNED, { cause: error });
  throw new TowerError('unavailable', error.reason === 'timeout' ? TOO_SLOW : UNREADABLE, { cause: error });
}
/** Undefined where git answers "no" with its exit status; a git that ran out of time or was called off still fails. */
const answer = (reading: Promise<{ output: Buffer }>) => reading.then(read => read.output.toString('utf8').trim() || undefined, (error: GitReadError) => {
  if (error.reason !== 'failed') throw error;
  return undefined;
});

/** The folder's git when it is inside a working tree that holds it, or undefined. */
async function openRepository(root: string, options: ChangesOptions): Promise<ReadOnlyGit | undefined> {
  const git = await openReadOnlyGit(root, options);
  let top: string;
  try { top = (await git(['rev-parse', '--show-toplevel'])).output.toString('utf8').replace(/\n$/, ''); }
  catch (error) {
    if (error instanceof GitReadError && error.reason === 'failed' && /not a git repository|must be run in a work tree/i.test(error.message)) return undefined;
    throw error;
  }
  // `core.worktree` can point a repository at another folder; this one is then not what git would compare.
  return inside(await realpath(top), root) ? git : undefined;
}

const shortRef = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, '');

/** By the name this repository's hash gives it. */
const emptyTree = async (git: ReadOnlyGit) => (await git(['hash-object', '-t', 'tree', '--stdin'])).output.toString('utf8').trim();

/**
 * The commit to compare with. A branch's work starts where it left its upstream; an upstream that is only the branch's
 * own published copy (`feat` and `origin/feat`) says nothing about that, so the default branch decides there.
 */
async function findBase(git: ReadOnlyGit): Promise<{ branch?: string; base: ChangesBase; tree: string }> {
  const [head, current] = await Promise.all([answer(git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])), answer(git(['symbolic-ref', '--quiet', 'HEAD']))]);
  const branch = current?.startsWith('refs/heads/') ? shortRef(current) : undefined;
  const named = branch ? { branch } : {};
  if (!head) return { ...named, base: { kind: 'empty' }, tree: await emptyTree(git) };
  const listed = (await git(['for-each-ref', '--format=%(refname)%00%(symref)%00%(upstream)', ...(current ? [current] : []),
    ...['HEAD', 'main', 'master'].map(name => `refs/remotes/*/${name}`), 'refs/heads/main', 'refs/heads/master'])).output.toString('utf8');
  const refs = new Map(listed.split('\n').filter(Boolean).map(line => { const [name, symref, upstream] = line.split('\0'); return [name!, { symref, upstream }] as const; }));
  const upstream = (current && refs.get(current)?.upstream) || undefined;
  const remotes = [...new Set([upstream?.match(/^refs\/remotes\/([^/]+)\//)?.[1], 'origin', ...[...refs.keys()].flatMap(ref => ref.match(/^refs\/remotes\/([^/]+)\//)?.[1] ?? [])])].filter(Boolean);
  const defaults = [...remotes.flatMap(remote => [refs.get(`refs/remotes/${remote}/HEAD`)?.symref, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`]), 'refs/heads/main', 'refs/heads/master']
    .filter((ref): ref is string => Boolean(ref) && ref !== current);
  const published = upstream?.replace(/^refs\/remotes\/[^/]+\//, '') === branch;
  // A remote's HEAD is only listed while the branch it names is there.
  const heads = new Set([...refs.values()].map(ref => ref.symref));
  const known = defaults.filter(ref => refs.has(ref) || heads.has(ref));
  const candidates = !upstream ? known : published && !known.includes(upstream) ? [...known, upstream] : [upstream, ...known];
  for (const ref of new Set(candidates)) {
    const commit = await answer(git(['merge-base', 'HEAD', ref]));
    if (commit) return { ...named, base: { kind: 'branch', name: shortRef(ref), commit }, tree: commit };
  }
  return { ...named, base: { kind: 'commit', commit: head }, tree: head };
}

/** What a list was compared with, by the name its page sends back: undefined when that commit is not there any more. */
async function listedBase(git: ReadOnlyGit, base: unknown): Promise<string | undefined> {
  if (base === undefined || base === null) return (await findBase(git)).tree;
  if (base === EMPTY_BASE) return emptyTree(git);
  if (typeof base !== 'string' || !/^[0-9a-f]{40,64}$/.test(base)) throw new TowerError('invalid', BAD_BASE);
  return answer(git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]));
}

interface Compared { oldMode: string; newMode: string; oldId: string; onDisk: boolean; letter: string; from?: Name; path: Name; lines?: [added: number, removed: number] | 'binary' }
/** A file name as git holds it: bytes. One that is not UTF-8 is shown with its unreadable characters replaced. */
interface Name { text: string; exact: boolean }
function nameOf(bytes: Buffer): Name {
  const text = bytes.toString('utf8');
  return { text, exact: Buffer.from(text, 'utf8').equals(bytes) };
}
/** Whether a path can be asked for again, under the rules of a file being read. */
const askable = (name: Name) => { try { return name.exact && Boolean(subpath(name.text)); } catch (error) { if (error instanceof TowerError) return false; throw error; } };

/** Reads `--raw -z`, and the `--numstat` or patch after it. An unfinished end (a cut output) is left out. */
function parseCompared(output: Buffer): { files: Compared[]; rest: Buffer } {
  let at = 0;
  const next = (): Buffer | undefined => {
    const end = output.indexOf(0, at);
    if (end < 0) return undefined;
    const token = output.subarray(at, end);
    at = end + 1;
    return token;
  };
  const files: Compared[] = [];
  while (output[at] === 0x3a /* ":" */) {
    const [oldMode, newMode, oldId, newId, letter] = (next()?.toString('latin1') ?? '').slice(1).split(' ');
    const first = next(), second = /^[RC]/.test(letter ?? '') ? next() : undefined;
    if (!first || (/^[RC]/.test(letter ?? '') && !second)) break;
    files.push({ oldMode: oldMode!, newMode: newMode!, oldId: oldId!, onDisk: /^0+$/.test(newId!), letter: letter![0]!, path: nameOf(second ?? first), ...(second ? { from: nameOf(first) } : {}) });
  }
  const rest = output.subarray(at);
  const byPath = new Map(files.map(file => [file.path.text, file]));
  while (/^(?:\d+|-)\t/.test(output.subarray(at, at + 24).toString('latin1'))) {
    const token = next();
    if (!token) break;
    const [added, removed] = token.subarray(0, 48).toString('latin1').split('\t');
    let path = token.subarray(added!.length + removed!.length + 2);
    // A rename is written with an empty name, then its two names.
    if (!path.length) { next(); const to = next(); if (!to) break; path = to; }
    const file = byPath.get(nameOf(path).text);
    if (file) file.lines = added === '-' ? 'binary' : [Number(added), Number(removed)];
  }
  return { files, rest };
}

async function filtered(git: ReadOnlyGit, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const told = (await git(['check-attr', '-z', '--stdin', 'filter'], { input: Buffer.from(`${paths.join('\0')}\0`) })).output.toString('utf8').split('\0');
  const found = new Set<string>();
  for (let index = 0; index + 2 < told.length; index += 3) if (!['unspecified', 'unset', 'set'].includes(told[index + 2]!)) found.add(told[index]!);
  return found;
}

/** Git's own rule: a NUL near the start. */
const binary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);
function lineCount(bytes: Buffer): number {
  let lines = 0;
  for (const byte of bytes) if (byte === 10) lines++;
  return lines + (bytes.length && bytes.at(-1) !== 10 ? 1 : 0);
}

/**
 * Only its time changed: what git stored for a binary file is exactly what is on disk. A file that cannot be read for
 * this, or is more than `spare` leaves, stays listed as git had it.
 */
async function sameOnDisk(root: string, file: Compared, spare: { bytes: number }): Promise<boolean> {
  if (spare.bytes <= 0) return false;
  try {
    const { bytes, size } = await readWorkspaceBytes(root, file.path.text, Math.min(SAME_BYTES, spare.bytes));
    spare.bytes -= bytes.length;
    return size === bytes.length && createHash(file.oldId.length === 64 ? 'sha256' : 'sha1').update(`blob ${size}\0`).update(bytes).digest('hex') === file.oldId;
  } catch (error) {
    if (error instanceof TowerError) return false;
    throw error;
  }
}

function describe(file: Compared, isFiltered: boolean): WorkspaceChange {
  const status = file.letter === 'A' ? 'added' : file.letter === 'D' ? 'deleted' : file.from ? 'renamed' : 'modified';
  const modes = [file.oldMode, file.newMode];
  const note = !askable(file.path) || (file.from && !askable(file.from)) ? 'name' : modes.includes(SUBMODULE) ? 'repository' : modes.includes(SYMLINK) ? 'symlink'
    : isFiltered ? 'filtered' : file.lines === 'binary' ? 'binary'
    : status === 'modified' && Array.isArray(file.lines) && !file.lines[0] && !file.lines[1] ? 'mode' : undefined;
  return { path: file.path.text, ...(file.from ? { from: file.from.text } : {}), status, ...(note ? { note } : {}),
    ...(Array.isArray(file.lines) && (!note || note === 'name') ? { added: file.lines[0], removed: file.lines[1] } : {}) };
}

/** Files git does not track, and folders that are repositories of their own (git names those with a slash). */
async function untracked(git: ReadOnlyGit, paths: string[] = []): Promise<{ names: Name[]; cut: boolean }> {
  const read = await git(['ls-files', '--others', '--exclude-standard', '-z', ...(paths.length ? ['--', ...paths.map(literal)] : [])], { limit: 1024 * 1024 });
  const names: Name[] = [];
  for (let at = 0, end = read.output.indexOf(0); end >= 0; at = end + 1, end = read.output.indexOf(0, at)) names.push(nameOf(read.output.subarray(at, end)));
  return { names, cut: read.cut };
}
const literal = (path: string) => `:(literal)${path}`;
/** Everything in a folder of this name, but not a file or submodule that has the name itself. */
const notBelow = (path: string) => `:(exclude,glob)${path.replace(/[*?[\]]/g, '\\$&')}/**`;

/** Describes an untracked file by reading its start; `spare` is what may still be read for counting. */
async function describeUntracked(root: string, name: Name, spare: { bytes: number }): Promise<WorkspaceChange> {
  const change: WorkspaceChange = { path: name.text.replace(/\/$/, ''), status: 'untracked' };
  if (name.text.endsWith('/')) return { ...change, note: 'repository' };
  if (!askable(name)) return { ...change, note: 'name' };
  try {
    if ((await lstat(join(root, name.text))).isSymbolicLink()) return { ...change, note: 'symlink' };
    if (spare.bytes <= 0) return change;
    const { bytes, size } = await readWorkspaceBytes(root, name.text, COUNTED_BYTES);
    spare.bytes -= bytes.length;
    return binary(bytes) ? { ...change, note: 'binary' } : size > bytes.length ? change : { ...change, added: lineCount(bytes), removed: 0 };
  } catch (error) {
    // Gone, replaced or not readable since git listed it: opening it says why.
    if (error instanceof TowerError || (error as NodeJS.ErrnoException).code) return change;
    throw error;
  }
}

/** The changes a reader may see: a rename across that line is the file that appeared, or the one that went away. */
async function visibleChanges(files: WorkspaceChange[], include: NonNullable<ChangesOptions['include']>): Promise<WorkspaceChange[]> {
  const shown: WorkspaceChange[] = [];
  for (const file of files) {
    const [to, from] = [await include(file.path), !file.from || await include(file.from)];
    if (to && from) shown.push(file);
    else if (file.from && (to || from)) shown.push(to ? { path: file.path, status: 'added' } : { path: file.from, status: 'deleted' });
  }
  return inOrder(shown);
}
/** By path, so where a file is listed never tells of a name that is left out. */
function inOrder<T extends { path: string }>(items: T[]): T[] { return items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0); }

export async function workspaceChanges(cwd: unknown, snapshot: Snapshot, options: ChangesOptions = {}): Promise<WorkspaceChanges> {
  const root = await assertWorkspace(cwd, snapshot);
  try {
    const git = await openRepository(root, options);
    if (!git) return { repository: false, files: [] };
    const { branch, base, tree } = await findBase(git);
    const [compared, others] = await Promise.all([
      git([...COMPARE, '-M', '--raw', '--numstat', '-z', tree], { limit: LIST_LIMIT }).then(read => ({ ...read, counted: !read.cut }), (error: GitReadError) => {
        if (error.reason === 'cancelled') throw error;
        // Counting lines and finding renames reads every changed file, and content can be missing (a partial clone).
        return git([...COMPARE, '--no-renames', '--raw', '-z', tree], { limit: LIST_LIMIT }).then(read => ({ ...read, counted: false }));
      }),
      untracked(git),
    ]);
    // Git also names files of which only the time changed; those have no lines to count.
    const changed = parseCompared(compared.output).files.filter(file => !compared.counted || file.letter !== 'M' || file.oldMode !== file.newMode || file.lines === 'binary' || file.lines?.some(Boolean));
    const loose = new Set(others.names.map(name => name.text));
    // Taken out of the index but still there: one file, which git no longer tracks.
    const tracked = changed.filter(file => file.letter !== 'D' || !loose.has(file.path.text));
    const include = options.include;
    // A cheap first look decides which files are listed; only those are read or asked about.
    const candidates = inOrder<{ path: string; file: Compared } | { path: string; name: Name }>([...tracked.map(file => ({ path: file.path.text, file })), ...others.names.map(name => ({ path: name.text, name }))]);
    const chosen: typeof candidates = [];
    for (const item of candidates) {
      if (chosen.length > MAX_CHANGED_FILES) break;
      if (!include || await include(item.path) || ('file' in item && item.file.from && await include(item.file.from.text))) chosen.push(item);
    }
    const cut = compared.cut || others.cut || chosen.length > MAX_CHANGED_FILES;
    const listed = chosen.slice(0, MAX_CHANGED_FILES);
    const filters = await filtered(git, listed.flatMap(item => 'file' in item && askable(item.file.path) ? [item.path] : []));
    const uncounted = { bytes: COUNTED_TOTAL }, uncompared = { bytes: options.comparedBytes ?? SAME_TOTAL };
    const files: WorkspaceChange[] = [];
    // One at a time: a file is held whole, and nobody may be waiting for the rest any more.
    for (const item of listed) {
      if (options.signal?.aborted) throw new GitReadError('git cancelled', 'cancelled');
      if (!('file' in item)) { files.push(await describeUntracked(root, item.name, uncounted)); continue; }
      const change = describe(item.file, filters.has(item.path));
      const touched = change.note === 'binary' && change.status === 'modified' && item.file.onDisk && item.file.oldMode === item.file.newMode;
      if (!touched || !await sameOnDisk(root, item.file, uncompared)) files.push(change);
    }
    return { repository: true, ...(branch ? { branch } : {}), base, files: include ? await visibleChanges(files, include) : files,
      ...(cut ? { cut: true } : {}), ...(compared.counted ? {} : { uncounted: true }) };
  } catch (error) { return gitFailure(error); }
}

/** The start of `bytes` that fits, ending at a line when it can; the lines worth ending at start at `body`. */
function firstLines(bytes: Buffer, most: number, body = 0): { text: string; cut: boolean } {
  if (bytes.length <= most) return { text: bytes.toString('utf8'), cut: false };
  let end = bytes.lastIndexOf(10, most - 1) + 1;
  // Not even one line fits: end between characters instead.
  if (end <= body) for (end = most; end > 0 && (bytes[end]! & 0xc0) === 0x80;) end--;
  return { text: bytes.subarray(0, end).toString('utf8'), cut: true };
}
/** Where the first changed lines of a patch start, after git's headers. */
function patchBody(patch: Buffer): number {
  const hunk = patch.indexOf('\n@@ ');
  return hunk < 0 ? 0 : patch.indexOf(10, hunk + 1) + 1;
}

/** An untracked file as the diff git would give it once added. */
function newFileDiff(text: string, whole: boolean): string {
  if (!text) return '';
  const lines = text.split('\n');
  const ended = lines.at(-1) === '';
  if (ended) lines.pop();
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join('')}${ended || !whole ? '' : '\\ No newline at end of file\n'}`;
}

/**
 * One file's change. `from` is the path the list gave a renamed file; both paths are checked. `base` is the commit the
 * list was compared with, so the diff is of the same change even when the branch it left has moved on since.
 */
export async function workspaceFileChange(cwd: unknown, asked: { path: unknown; from?: unknown; base?: unknown }, snapshot: Snapshot, options: ChangesOptions = {}): Promise<WorkspaceFileChange> {
  const root = await assertWorkspace(cwd, snapshot);
  const local = subpath(asked.path);
  const old = asked.from === undefined || asked.from === null || asked.from === '' ? undefined : subpath(asked.from);
  const check = async () => { for (const each of old === undefined ? [local] : [local, old]) await assertChangedPath(root, each); };
  await check();
  try {
    const git = await openRepository(root, options);
    if (!git) throw new TowerError('not-found', NO_REPOSITORY);
    const [tree, loose, filters] = await Promise.all([listedBase(git, asked.base), untracked(git, [local]), filtered(git, [local])]);
    if (!tree) throw new TowerError('gone', BASE_GONE);
    const result = async (): Promise<WorkspaceFileChange> => {
      const other = loose.names.find(name => name.text === local || name.text === `${local}/`);
      if (other?.text.endsWith('/')) return { path: local, status: 'untracked', note: 'repository', diff: '' };
      if (other) {
        const { bytes } = await readWorkspaceBytes(root, local, MAX_CHANGE_DIFF_BYTES + 1);
        if (binary(bytes)) return { path: local, status: 'untracked', note: 'binary', diff: '' };
        const { text, cut } = firstLines(bytes, MAX_CHANGE_DIFF_BYTES);
        return { path: local, status: 'untracked', diff: newFileDiff(text, !cut), ...(cut ? { cut: true } : {}) };
      }
      const compare = async (paths: string[]) => {
        // To git, a path is also everything below a folder of that name: files nobody asked about, and nothing checked.
        const read = await git([...COMPARE, '-M', '--raw', '--patch', '-z', tree, '--', ...paths.map(literal), ...paths.map(notBelow)], { limit: MAX_CHANGE_DIFF_BYTES + 16 * 1024 });
        const { files, rest } = parseCompared(read.output);
        // An empty field separates the list from the patch.
        return { files, patch: rest.subarray(rest[0] === 0 ? 1 : 0), cut: read.cut };
      };
      let read = await compare(old === undefined ? [local] : [old, local]);
      // No longer that rename: the file on its own.
      if (old !== undefined && (read.files.length !== 1 || read.files[0]!.from?.text !== old)) read = await compare([local]);
      const [file, ...others] = read.files;
      // The patch is one text, given only when all of it is this file's.
      if (file && (others.length || file.path.text !== local)) throw new GitReadError('git compared other files', 'failed');
      if (!file || (!read.patch.length && file.letter === 'M')) return { path: local, status: 'unchanged', diff: '' };
      const change = describe(file, filters.has(local));
      const shown = { path: local, ...(change.from ? { from: change.from } : {}), status: change.status };
      if (change.note === 'filtered' || change.note === 'symlink') return { ...shown, note: change.note, diff: '' };
      const { text, cut } = firstLines(read.patch, MAX_CHANGE_DIFF_BYTES, patchBody(read.patch));
      const lines = /^@@ /m.test(text);
      const note = change.note ?? (lines ? undefined : /^Binary files .* differ$/m.test(text) ? 'binary' : /^old mode /m.test(text) ? 'mode' : undefined);
      return { ...shown, ...(note ? { note } : {}), diff: note === 'binary' ? '' : text, ...(cut || read.cut ? { cut: true } : {}) };
    };
    const change = await result();
    await check();
    return change;
  } catch (error) { return gitFailure(error); }
}

/** Which of a conversation's edited files are in this folder, by their paths in it. */
export async function editsInWorkspace(cwd: unknown, edits: { files: EditedFile[]; cut: boolean }, snapshot: Snapshot): Promise<ConversationEdits> {
  const root = await assertWorkspace(cwd, snapshot);
  const roots = [...new Set([cwd as string, root])];
  const paths = new Set<string>(), outside = new Set<string>();
  const local = (path: string) => { for (const each of roots) { const rel = relative(each, path); if (rel && !isAbsolute(rel) && inside(each, path)) return rel; } return undefined; };
  for (const file of edits.files) {
    const path = isAbsolute(file.path) ? file.path : join(file.cwd, file.path);
    // The agent may have written the folder through a link (`/tmp` and `/private/tmp`); a folder that is gone keeps its name.
    const found = local(path) ?? local(join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path)));
    if (found) paths.add(found); else outside.add(path);
  }
  return { paths: [...paths], outside: outside.size, ...(edits.cut ? { cut: true } : {}) };
}
