import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { turnHostPaths } from '../../server/turns/host.js';
import { until } from './until.js';

/** Which process it is now, by its command line; empty once it is gone. */
const command = (pid: number) => { try { return execFileSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; } };

/**
 * Ends the turn host that a test's worker started, which outlives that worker by design. It is the one process its lock
 * in the test's own folder names, and nothing is ended that is not this folder's host: never search processes by name.
 */
export async function endTurnHost(state: string): Promise<void> {
  const { runtime, stateDir } = await turnHostPaths(state), lock = join(runtime, '.instance-lock');
  const [owner] = (await readdir(lock).catch(() => [])).filter(name => name.startsWith('owner-'));
  if (!owner) return;
  const { pid } = JSON.parse(await readFile(join(lock, owner), 'utf8')) as { pid: number }, its = () => command(pid).includes(` --turn-host ${stateDir} `);
  if (!its()) return;
  process.kill(pid, 'SIGKILL');
  await until(() => !its());
}
