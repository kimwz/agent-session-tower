import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * When a process started, as the system tells it. A pid taken by another process later, as happens after a restart,
 * starts at another time, and one that has ended never answers with its own; undefined when the system cannot say.
 */
export async function processStart(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    // Clock ticks since boot, after the command name (which may hold spaces or parentheses), within this boot.
    const [stat, boot] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''), readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')]);
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '), ticks = fields[19];
    // Ended, but nobody has collected it yet (a container whose first process does not): it keeps its pid and start time.
    if (fields[0] === 'Z') return 'ended';
    // Both parts or nothing: a value missing one would not match the same process read again.
    return ticks && boot.trim() ? `${boot.trim()}:${ticks}` : undefined;
  }
  // Read the same way whatever language and time zone the reader runs with.
  try { return (await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })).stdout.trim() || undefined; } catch { return undefined; }
}

/** One process as another one can recognise it later: a pid alone may belong to someone else by then. */
export interface ProcessIdentity { pid: number; started?: string }
export async function processIdentity(pid: number): Promise<ProcessIdentity> {
  const started = await processStart(pid);
  return { pid, ...(started ? { started } : {}) };
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
/** Whether that very process still runs. False only when it is proven gone: a start time that cannot be told proves nothing. */
export async function stillRuns(owner: ProcessIdentity, readStart = processStart): Promise<boolean> {
  if (!isAlive(owner.pid)) return false;
  if (!owner.started) return true;
  const now = await readStart(owner.pid);
  return now === undefined || now === owner.started;
}
