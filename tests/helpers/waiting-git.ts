import type { TestContext } from 'node:test';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { until } from './until.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Puts a git that never answers first on this process's PATH and stops the clock that would end it, so only whoever
 * asked for it can. `started` waits for the next one to run; `ended` until that one is gone.
 */
export async function waitingGit(t: TestContext) {
  const bin = await mkdtemp(join(tmpdir(), 'tower-waiting-git-')), path = process.env.PATH;
  const seen = new Set<number>();
  const running = async () => (await readdir(bin)).filter(name => name.endsWith('.pid')).map(name => Number(name.slice(0, -4)));
  await writeFile(join(bin, 'git'), `#!/bin/sh\n: > '${bin}/'$$.pid\nexec '${process.execPath}' -e 'setInterval(() => {}, 1000)'\n`);
  await chmod(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(async () => {
    process.env.PATH = path;
    for (const pid of await running()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await rm(bin, { recursive: true, force: true });
  });
  return {
    started: async () => {
      const pid = await until(async () => (await running()).find(each => !seen.has(each)));
      seen.add(pid);
      return pid;
    },
    ended: (pid: number) => until(() => !alive(pid)),
  };
}
