import type { TestContext } from 'node:test';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { until } from './until.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Puts a git that never answers first on this process's PATH and moves the deadline that would end it far past every wait
 * of a test, so only whoever asked for it can. The timers stay real ones: a faked clock could not clear those that a
 * request started before it. `started` waits for the next one to run; `ended` until that one is gone.
 */
export async function waitingGit(t: TestContext) {
  const bin = await mkdtemp(join(tmpdir(), 'tower-waiting-git-')), path = process.env.PATH;
  const seen = new Set<number>();
  const running = async () => (await readdir(bin)).filter(name => name.endsWith('.pid')).map(name => Number(name.slice(0, -4)));
  await writeFile(join(bin, 'git'), `#!/bin/sh\n: > '${bin}/'$$.pid\nexec '${process.execPath}' -e 'setInterval(() => {}, 1000)'\n`);
  await chmod(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}${delimiter}${path}`;
  const setRealTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run: (...given: unknown[]) => void, ms = 0, ...given: unknown[]) => setRealTimeout(run, ms < 10_000 ? ms : ms * 10, ...given));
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
