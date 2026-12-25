/** What a folder's git repository says changed, as the workspace shows it (server/workspace-changes.ts). */

/** A list or a diff longer than this is cut, and says so. */
export const MAX_CHANGED_FILES = 1000;
export const MAX_CHANGE_DIFF_BYTES = 400 * 1024;
/** What a page asks a file's diff against when the list had no commit to compare with (`ChangesBase` `empty`). */
export const EMPTY_BASE = 'empty';

/**
 * Where the comparison starts: the commit the branch left `name` at (its upstream, or the repository's default branch),
 * the last commit when there is neither, or nothing at all in a repository without commits.
 */
export interface ChangesBase { kind: 'branch' | 'commit' | 'empty'; name?: string; commit?: string }

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';

/**
 * Why a file has no lines to compare: `filtered` files pass through a git filter (Git LFS), which Tower never runs;
 * `repository` is a submodule or another repository inside this one; `name` cannot be asked for (not UTF-8, a backslash).
 */
export type ChangeNote = 'binary' | 'filtered' | 'repository' | 'symlink' | 'mode' | 'name';

export interface WorkspaceChange {
  /** Relative to the workspace folder. */
  path: string;
  /** The path a renamed file had at the base. */
  from?: string;
  status: ChangeStatus;
  /** Lines added and removed; absent when they were not counted. */
  added?: number;
  removed?: number;
  note?: ChangeNote;
}

export interface WorkspaceChanges {
  /** False: the folder is not in a git repository, and nothing else is given. */
  repository: boolean;
  /** Absent on a detached HEAD. */
  branch?: string;
  base?: ChangesBase;
  files: WorkspaceChange[];
  /** More files changed than are listed. */
  cut?: true;
  /** The repository was too large to count lines and find renames in time. */
  uncounted?: true;
}

export interface WorkspaceFileChange extends Omit<WorkspaceChange, 'status' | 'added' | 'removed'> {
  /** `unchanged`: it is the same as at the base by now. */
  status: ChangeStatus | 'unchanged';
  /** A unified diff; empty when there are no lines to compare. */
  diff: string;
  /** Only the start of the diff is given. */
  cut?: true;
}

/** The files a conversation and its subagents changed with their edit tools. */
export interface ConversationEdits {
  /** Relative to the workspace folder. */
  paths: string[];
  /** How many of the files it edited are outside this folder (in a worktree of its own, for example). */
  outside: number;
  /** The conversation is long: only its latest part was looked at. */
  cut?: true;
}
