import { spawn } from 'node:child_process';
import { isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { TowerError } from '../../shared/errors.js';
import { acquireStateLock, MonitorAlreadyRunning } from '../instance/state-lock.js';

/** How to start this build's own entry. After an update replaced its files, a process still in service starts the new ones. */
export function thisBuild(entry = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../index.ts' : '../index.js', import.meta.url))): { command: string; args: string[] } {
  return { command: process.execPath, args: isSea() ? [] : [...process.execArgv.filter(arg => !/^--inspect(?:-brk|-port|-publish-uid)?(?:=|$)/.test(arg)), entry] };
}

export interface HostCommand { execPath: string; args: string[] }

export function hostCommand(flag: '--runner-worker' | '--terminal-host' | '--master-host' | '--turn-host', stateDir: string, entry?: string, ...more: string[]): HostCommand {
  const { command, args } = thisBuild(entry);
  return { execPath: command, args: [...args, flag, stateDir, ...more] };
}

/**
 * Starts a host as a process of its own, which this one's end does not touch, and waits until `ask` is answered.
 * Several webs may start one at the same time: the host's lock lets one of them stay, the others leave at once, and
 * every web finds the one that stayed. `wait` says whether a failed ask only means that no host answers yet. With
 * `unable`, a process that ends with a failure is not waited for: this is said at once.
 */
export async function launchHost(command: HostCommand, options: { ask: () => Promise<unknown>; wait: (error: unknown) => boolean; timeoutMs: number; unable?: string; spawn?: (command: HostCommand) => void }): Promise<void> {
  let failed: Error | undefined;
  if (options.spawn) options.spawn(command);
  else {
    const child = spawn(command.execPath, command.args, { detached: true, stdio: 'ignore', env: process.env });
    child.on('error', error => { failed = error; });
    const { unable } = options;
    if (unable) child.on('exit', code => { if (code !== 0) failed = new TowerError('unavailable', unable, { disposition: 'not-admitted' }); });
    child.unref();
  }
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    if (failed) throw failed;
    try { await options.ask(); return; }
    catch (error) {
      if (!options.wait(error) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/** The lock that makes this process the host; undefined when another process has it and is the host already. */
export async function hostLock(runtime: string): Promise<(() => Promise<void>) | undefined> {
  try { return await acquireStateLock(runtime, 0); }
  catch (error) { if (error instanceof MonitorAlreadyRunning) return undefined; throw error; }
}

/** A host's work belongs to the owner's explicit stop, never to a parent terminal or a web shutdown. */
export function outliveWeb(): void {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
}
