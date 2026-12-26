import { workspaceMedia, type WorkspaceMedia } from '../../../shared/workspace-media';
import { api, ApiError, apiFailure } from '../common/lib';
import { translate as t } from '../i18n/i18n';
import { nodeOf, workspacePath } from '../remote/scope';

/** What an older Tower answers for a route it does not have (server/remote/router.ts). */
export const NO_ROUTE = '찾을 수 없습니다.';

/** What the editor shows: a text being edited, an image, video or song, or a file it cannot show, with the `reason`. */
export type WorkspaceDocument = { kind: 'text'; path: string; content: string; revision: string | null; saved: string }
  | { kind: 'media'; path: string; media: WorkspaceMedia }
  | { kind: 'other'; path: string; reason: string };

/** A folder too full to list is a folder too. */
const isFolder = (cwd: string, path: string) => api(workspacePath(cwd, '/api/workspace/tree', { path }))
  .then(() => true, error => error instanceof ApiError && error.status === 413);

/**
 * Reads a path to show it. An agent names folders the way it names files, so a path that is no file is looked up as a
 * folder. Throws why when it is neither.
 */
export async function readWorkspacePath(cwd: string, path: string): Promise<WorkspaceDocument | { kind: 'folder' }> {
  // Media is shown straight from its own address, which also says why it cannot be.
  const media = workspaceMedia(path);
  if (media) return { kind: 'media', path, media };
  try {
    const { content, revision } = await api<{ content: string; revision: string }>(workspacePath(cwd, '/api/workspace/file', { path }));
    return { kind: 'text', path, content, revision, saved: content };
  } catch (error) {
    const status = error instanceof ApiError ? error.status : undefined;
    // Too large, or not text: it can still be downloaded.
    if (status === 413 || status === 415) return { kind: 'other', path, reason: (error as ApiError).message };
    if (status === 400 && await isFolder(cwd, path)) return { kind: 'folder' };
    throw error;
  }
}

/** Why the server will not send a file, asked with its first byte; undefined when it will. */
export async function fileRefusal(url: string, signal?: AbortSignal): Promise<ApiError | undefined> {
  const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, signal });
  if (!response.ok) return apiFailure(url, response);
  void response.body?.cancel();
  return undefined;
}

/**
 * Has the browser download a file as it is on disk. A refusal is thrown to be shown: once the browser has the address,
 * the page no longer hears of it. The browser writes to disk as it receives, so the size does not matter.
 */
export async function downloadWorkspaceFile(cwd: string, path: string): Promise<void> {
  const url = workspacePath(cwd, '/api/workspace/download', { path });
  const refusal = await fileRefusal(url);
  if (refusal) throw refusal.message === NO_ROUTE && nodeOf(cwd) ? new Error(t('그 컴퓨터의 Tower를 업데이트하면 파일을 내려받을 수 있습니다.')) : refusal;
  const link = document.createElement('a');
  link.href = url; link.download = path.slice(path.lastIndexOf('/') + 1); link.click();
}
