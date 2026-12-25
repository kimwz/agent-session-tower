import { constants } from 'node:fs';
import { link, lstat, mkdir, open, opendir, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { Snapshot } from '../shared/types.js';
import { TowerError, isTyped, type ErrorKind } from '../shared/errors.js';
import { workspaceMedia } from '../shared/workspace-media.js';

export const MAX_WORKSPACE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 2000;
const writes = new Map<string, Promise<void>>();

function failure(message: string, kind: ErrorKind = 'invalid'): Error {
  return new TowerError(kind, message);
}
function fsFailure(error: unknown): never {
  if (isTyped(error)) throw error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') throw failure('File or directory no longer exists.', 'not-found');
  if (code === 'EEXIST') throw failure('A file or directory already exists at this path.', 'conflict');
  if (code === 'EACCES' || code === 'EPERM') throw failure('Cannot access this file or directory.', 'forbidden');
  if (code === 'EISDIR' || code === 'ENOTDIR') throw failure('Expected a regular file or directory at this path.');
  if (code === 'ELOOP') throw failure('Symbolic links are not supported.', 'forbidden');
  throw failure('Could not access the workspace file.', 'internal');
}

/** Returns the canonical directory so filesystem and terminal callers share one boundary. */
export async function assertWorkspace(cwd: unknown, snapshot: Snapshot): Promise<string> {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.length > 4096 || cwd.includes('\0')) {
    throw failure('An absolute workspace directory is required.');
  }
  if (!snapshot.sessions.some(session => session.cwd === cwd) && !snapshot.groups?.some(group => group.cwd === cwd)) {
    throw failure('Only workspace directories listed in Tower can be opened.', 'forbidden');
  }
  try {
    const root = await realpath(cwd);
    if (!(await stat(root)).isDirectory()) throw failure('Workspace is not a directory.', 'invalid');
    return root;
  } catch (error) { return fsFailure(error); }
}

export function subpath(value: unknown, allowRoot = false): string {
  if (allowRoot && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || isAbsolute(value)
    || value.includes('\\') || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw failure('A relative workspace path without traversal is required.');
  }
  return value;
}
export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Disallow symlinks at every component, including parent directories on writes. */
async function checkedPath(root: string, path: string, missingLeaf = false): Promise<string> {
  let current = root;
  const parts = path ? path.split('/') : [];
  for (let index = 0; index < parts.length; index++) {
    current = resolve(current, parts[index]);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw failure('Symbolic links are not supported in the workspace editor.', 'forbidden');
      if (index < parts.length - 1 && !info.isDirectory()) throw failure('Parent path is not a directory.');
    } catch (error) {
      if (missingLeaf && index === parts.length - 1 && (error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  const parent = path ? dirname(current) : current;
  if (!inside(root, await realpath(parent))) throw failure('Path leaves the workspace directory.', 'forbidden');
  if (!missingLeaf && !inside(root, await realpath(current))) throw failure('Path leaves the workspace directory.', 'forbidden');
  return current;
}

/** Cold bundle directories share the editor's traversal and symlink boundary. No directory is created here. */
export async function retentionWorkspacePath(root: string, path: unknown, missingLeaf: boolean): Promise<string> {
  return checkedPath(root, subpath(path), missingLeaf);
}

/**
 * The checks of a file being read, for the path of a changed one: no symbolic link on the way and nothing outside the
 * workspace. The file, and even its folders, may be gone.
 */
export async function assertChangedPath(root: string, path: string): Promise<void> {
  try {
    let current = root;
    for (const part of path.split('/')) {
      const next = resolve(current, part);
      const info = await lstat(next).catch(error => {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
        throw error;
      });
      if (!info) break;
      if (info.isSymbolicLink()) throw failure('Symbolic links are not supported in the workspace editor.', 'forbidden');
      current = next;
    }
    if (!inside(root, await realpath(current))) throw failure('Path leaves the workspace directory.', 'forbidden');
  } catch (error) { fsFailure(error); }
}

async function checkHandle(handle: FileHandle, root: string, path: string): Promise<void> {
  const target = await checkedPath(root, path);
  const [opened, current] = await Promise.all([handle.stat(), lstat(target)]);
  if (!opened.isFile() && current.isDirectory()) throw failure('Only regular text files can be opened.');
  if (!opened.isFile() || opened.dev !== current.dev || opened.ino !== current.ino) {
    throw failure('File changed while opening it. Reload and try again.', 'conflict');
  }
}
function revision(content: Buffer): string { return createHash('sha256').update(content).digest('hex'); }
function decode(content: Buffer): string {
  if (content.length > MAX_WORKSPACE_FILE_BYTES) throw failure('Text files must be 2 MiB or smaller.', 'too-large');
  if (content.some(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) throw failure('Binary files cannot be opened in the text editor.', 'unsupported');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content); }
  catch { throw failure('Only UTF-8 text files can be opened in the editor.', 'unsupported'); }
}
/** Bounds allocation and reads even if another process grows the file meanwhile. */
async function readStart(handle: FileHandle, most: number): Promise<Buffer> {
  const buffer = Buffer.alloc(most);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}
async function readText(handle: FileHandle): Promise<Buffer> {
  const info = await handle.stat();
  if (!info.isFile()) throw failure('Only regular text files can be opened.');
  if (info.size > MAX_WORKSPACE_FILE_BYTES) throw failure('Text files must be 2 MiB or smaller.', 'too-large');
  const bytes = await readStart(handle, MAX_WORKSPACE_FILE_BYTES + 1);
  decode(bytes);
  return bytes;
}

/** Up to `most` bytes from the start of a file, whatever they are, and its size, under the same checks as an opened one. */
export async function readWorkspaceBytes(root: string, path: unknown, most: number): Promise<{ bytes: Buffer; size: number }> {
  let handle: FileHandle | undefined;
  try {
    const local = subpath(path);
    handle = await open(await checkedPath(root, local), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    await checkHandle(handle, root, local);
    const { size } = await handle.stat();
    const bytes = await readStart(handle, Math.min(most, size));
    await checkHandle(handle, root, local);
    return { bytes, size };
  } catch (error) { return fsFailure(error); }
  finally { await handle?.close(); }
}

/** `include` leaves entries out before they are counted, so entries nobody may see never fill the listing. */
export async function listWorkspaceTree(cwd: unknown, path: unknown, snapshot: Snapshot, include?: (path: string) => boolean | Promise<boolean>) {
  try {
    const root = await assertWorkspace(cwd, snapshot);
    const local = subpath(path, true);
    const target = await checkedPath(root, local);
    if (!(await stat(target)).isDirectory()) throw failure('Path is not a directory.');
    const entries: Array<{ name: string; path: string; type: 'file' | 'directory' }> = [];
    const directory = await opendir(target);
    let count = 0;
    let scanned = 0;
    for await (const entry of directory) {
      const entryPath = local ? `${local}/${entry.name}` : entry.name;
      if (++scanned > MAX_TREE_ENTRIES * 10 || (include && !await include(entryPath))) {
        if (scanned > MAX_TREE_ENTRIES * 10) throw failure('Directory contains too many entries to display (maximum 2000).', 'too-large');
        continue;
      }
      if (++count > MAX_TREE_ENTRIES) throw failure('Directory contains too many entries to display (maximum 2000).', 'too-large');
      if (entry.isFile() || entry.isDirectory()) {
        entries.push({ name: entry.name, path: entryPath, type: entry.isDirectory() ? 'directory' : 'file' });
      }
    }
    await checkedPath(root, local);
    entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
    return { entries };
  } catch (error) { return fsFailure(error); }
}

export async function readWorkspaceFile(cwd: unknown, path: unknown, snapshot: Snapshot) {
  let handle: FileHandle | undefined;
  try {
    const root = await assertWorkspace(cwd, snapshot);
    const local = subpath(path);
    const target = await checkedPath(root, local);
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    await checkHandle(handle, root, local);
    const bytes = await readText(handle);
    await checkHandle(handle, root, local);
    return { path: local, content: decode(bytes), revision: revision(bytes) };
  } catch (error) { return fsFailure(error); }
  finally { await handle?.close(); }
}

export interface WorkspaceMediaFile { path: string; type: string; size: number; handle: FileHandle }

/** Opens an image, video or audio file for streaming; the caller closes `handle`. Media has no size limit. */
export async function openWorkspaceMedia(cwd: unknown, path: unknown, snapshot: Snapshot): Promise<WorkspaceMediaFile> {
  let handle: FileHandle | undefined;
  try {
    const root = await assertWorkspace(cwd, snapshot);
    const local = subpath(path);
    const media = workspaceMedia(local);
    if (!media) throw failure('Only image, video and audio files can be played in the workspace.', 'unsupported');
    const target = await checkedPath(root, local);
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    await checkHandle(handle, root, local);
    const { size } = await handle.stat();
    const opened = { path: local, type: media.type, size, handle };
    handle = undefined;
    return opened;
  } catch (error) { return fsFailure(error); }
  finally { await handle?.close(); }
}

async function serialized<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = writes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  writes.set(key, current);
  await previous;
  try { return await action(); }
  finally { release(); if (writes.get(key) === current) writes.delete(key); }
}

/** Saves answered without writing, because the file already held exactly that content (a save sent again). */
const unwritten = new WeakSet<object>();
export const wroteNothing = (saved: object): boolean => unwritten.has(saved);

export async function saveWorkspaceFile(body: Record<string, unknown>, snapshot: Snapshot) {
  try {
    if (Object.keys(body).some(key => !['cwd', 'path', 'content', 'revision'].includes(key))) throw failure('Unexpected file request fields.');
    const root = await assertWorkspace(body.cwd, snapshot);
    const local = subpath(body.path);
    if (typeof body.content !== 'string') throw failure('Text content is required.');
    if (body.revision !== null && (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision))) throw failure('A file revision is required.');
    const bytes = Buffer.from(body.content, 'utf8');
    if (decode(bytes) !== body.content) throw failure('Content must be valid UTF-8 text.', 'unsupported');
    return await serialized(resolve(root, local), async () => {
      let handle: FileHandle | undefined;
      let temporaryHandle: FileHandle | undefined;
      let temporary: string | undefined;
      try {
        const creating = body.revision === null;
        const target = await checkedPath(root, local, creating);
        let mode = 0o666 & ~process.umask();
        // A save sent again after its answer was lost finds its own content already there: that is success.
        const unchanged = { path: local, content: body.content as string, revision: revision(bytes) };
        unwritten.add(unchanged);
        if (creating) {
          const present = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
          if (present) {
            // Only the very content this save would write counts as done; a folder, another file, or one that
            // cannot be read as text means the name is taken.
            const same = await checkHandle(present, root, local).then(() => readText(present)).then(existing => existing.equals(bytes), () => false).finally(() => present.close());
            if (same) return unchanged;
            throw failure('A file or directory already exists at this path.', 'conflict');
          }
        } else {
          handle = await open(target, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          await checkHandle(handle, root, local);
          const existing = await readText(handle);
          if (revision(existing) !== body.revision) {
            if (existing.equals(bytes)) return unchanged;
            throw failure('File changed on disk. Reload before saving to avoid overwriting changes.', 'conflict');
          }
          mode = (await handle.stat()).mode & 0o7777;
        }
        const temporaryLocal = [local.split('/').slice(0, -1).join('/'), `.tower-save-${randomUUID()}`].filter(Boolean).join('/');
        const temporaryPath = await checkedPath(root, temporaryLocal, true);
        temporaryHandle = await open(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        temporary = temporaryPath;
        await checkHandle(temporaryHandle, root, temporaryLocal);
        // Stage the complete replacement beside the target. Failed writes or syncs
        // never touch the original, and rename publishes all bytes atomically.
        await temporaryHandle.writeFile(bytes);
        await temporaryHandle.chmod(mode);
        await temporaryHandle.sync();
        await checkHandle(temporaryHandle, root, temporaryLocal);
        await checkedPath(root, local, creating);
        if (handle) {
          await checkHandle(handle, root, local);
          if (revision(await readText(handle)) !== body.revision) throw failure('File changed on disk. Reload before saving to avoid overwriting changes.', 'conflict');
          await checkHandle(handle, root, local);
          await rename(temporary, target);
          temporary = undefined;
        } else {
          // link is an atomic exclusive publish: never replace a file that
          // appeared while its new contents were being written.
          await link(temporary, target);
        }
        return { path: local, content: body.content as string, revision: revision(bytes) };
      } finally {
        try { await Promise.all([temporaryHandle?.close(), handle?.close()]); }
        finally { if (temporary) await unlink(temporary).catch(() => {}); }
      }
    });
  } catch (error) { return fsFailure(error); }
}

export async function createWorkspaceDirectory(body: Record<string, unknown>, snapshot: Snapshot) {
  try {
    if (Object.keys(body).some(key => key !== 'cwd' && key !== 'path')) throw failure('Unexpected directory request fields.');
    const root = await assertWorkspace(body.cwd, snapshot);
    const local = subpath(body.path);
    const target = await checkedPath(root, local, true);
    await mkdir(target);
    await checkedPath(root, local);
    return { path: local };
  } catch (error) { return fsFailure(error); }
}
