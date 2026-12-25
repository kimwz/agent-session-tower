import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { STATE_DIR_NAME } from '../shared/app-identity.js';

/** Where Tower keeps its own state when --state-dir is not given. */
export function defaultStateDir(): string {
  return join(homedir(), STATE_DIR_NAME);
}

/**
 * Whether `stateDir` is this account's own state folder: also under another name (a link, another letter case), as when
 * the home folder moved and keeps a link to it. Only that Tower manages what the whole account shares (the CLIs, skills,
 * global instructions).
 */
export function isDefaultStateDir(stateDir: string): boolean {
  const own = defaultStateDir();
  if (resolve(stateDir) === own) return true;
  try {
    const [given, kept] = [statSync(stateDir, { bigint: true }), statSync(own, { bigint: true })];
    return given.dev === kept.dev && given.ino === kept.ino;
  } catch { return false; } // best-effort: a folder that is not there is not this account's own
}
