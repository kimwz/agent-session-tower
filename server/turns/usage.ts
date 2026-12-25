import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ComponentVersions } from '../../shared/types.js';
import { TurnHostClient } from './client.js';
import { turnHostPaths, turnHostRevisions } from './host.js';

/** Whole megabytes: a page is sent the state again whenever it changed, and a few bytes more are no change. */
const MB = 1024 * 1024;
const megabytes = (bytes: number) => Math.round(bytes / MB) * MB;

async function folderSize(folder: string): Promise<number> {
  // best-effort: a host that just ended took its folder along.
  const files = await readdir(folder).catch(() => []);
  // best-effort: a journal goes with its turn, also between listing and measuring it.
  const sizes = await Promise.all(files.map(file => stat(join(folder, file)).then(info => info.size, () => 0)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** What the turn hosts here hold and take, all revisions together, for display; null when none runs. */
export async function turnHostUsage(stateDir: string): Promise<ComponentVersions['turnHost']> {
  const hosts = await Promise.all((await turnHostRevisions(stateDir)).map(async revision => {
    const client = new TurnHostClient({ stateDir, instance: '', revision });
    try {
      const status = await client.status();
      return status && { revision, version: status.versions[0]!, turns: status.processes, memory: status.memory, journals: await folderSize((await turnHostPaths(stateDir, revision)).journals) };
    } finally { client.dispose(); }
  }));
  const running = hosts.filter(host => host !== null).sort((a, b) => b.revision - a.revision);
  if (!running.length) return null;
  const sum = (key: 'turns' | 'memory' | 'journals') => running.reduce((total, host) => total + host[key], 0);
  return { version: running[0]!.version, turns: sum('turns'), memory: megabytes(sum('memory')), journals: megabytes(sum('journals')) };
}
