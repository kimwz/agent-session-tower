import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { errorMessage } from '../runs/run-records.js';
import type { ProcessSpec, StepRequest } from './host.js';
import type { JournalEntry, JournalItem } from './journal.js';

/** What a turn is told of its process, in the order it happened. After the end nothing more comes. */
export interface PipeReader {
  /** A line it wrote, a line that did not reach it, or its end. */
  take(entry: JournalEntry): void;
  /** It has ended, and something it started still holds its output open. */
  left(code: number | null, signal: NodeJS.Signals | null): void;
  /** It could not be started or told to end, or its input broke by itself. */
  broke(message: string): void;
}

/** The only way a turn uses its process, whoever holds that. */
export interface TurnPipe {
  /** Asks for the process; steps follow once it is there. Answers its PID, or nothing when it did not start: `broke` and an end say so. */
  start(spec: ProcessSpec): Promise<number | undefined>;
  /**
   * Carries out one step as a whole, after those before it: writes its lines, ends the input, or stops the process, which
   * has three seconds to end by itself. Settles once its lines have left, are sure to be written in this order by whoever
   * holds the process, or are lost (`failed`); it never rejects.
   */
  step(step: StepRequest): Promise<void>;
}
export type OpenPipe = (reader: PipeReader) => TurnPipe;
export type SpawnProcess = (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

/** The longest line a Claude turn reads, in characters. */
export const MAX_LINE = 2_000_000;

/** The pipe of a process that this one starts itself, and that ends with it. */
export const directPipe = (spawnProcess: SpawnProcess = spawn, maxLine = MAX_LINE): OpenPipe => reader => {
  let child: ChildProcessWithoutNullStreams | undefined;
  let entries = 0, over = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  /** Lines the process has not taken yet; those left when it ends did not reach it. */
  const writing = new Set<{ key: string; line: number }>();
  const tell = (item: JournalItem): void => { if (!over) reader.take({ n: ++entries, at: Date.now(), ...item }); };
  const broke = (error: Error): void => { if (!over) reader.broke(errorMessage(error)); };
  const lost = (failed: { key: string; line: number }): void => { if (writing.delete(failed)) tell({ failed }); };
  const end = (code: number | null, signal: NodeJS.Signals | null, stderr: string): void => { writing.forEach(lost); tell({ exit: { code, signal, stderr } }); over = true; clearTimeout(killTimer); };

  const listen = (child: ChildProcessWithoutNullStreams): void => {
    let rest = '', cut = false, stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      // Only the new chunk is searched, so a large message (Codex sends images) that comes in many chunks stays linear.
      let start = 0;
      for (let newline; (newline = chunk.indexOf('\n', start)) >= 0; start = newline + 1) {
        const out = rest + chunk.slice(start, newline);
        rest = '';
        if (!cut) tell({ out });
        cut = false;
      }
      rest += chunk.slice(start);
      if (rest.length > maxLine) { if (!cut) tell({ out: rest.slice(0, 1000), cut: true }); cut = true; rest = ''; }
    });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    // An input the process closed is told by the line that did not reach it.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') broke(error); });
    child.on('error', broke);
    child.on('exit', (code, signal) => { if (!over) reader.left(code, signal); });
    child.on('close', (code, signal) => { if (rest && !cut) tell({ out: rest }); end(code, signal, stderr); });
  };
  const signal = (name: NodeJS.Signals): void => {
    if (over || !child) return;
    // To its group, so that what it started goes with it.
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, name);
      else if (child.exitCode === null) child.kill(name);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH' && child.exitCode === null) child.kill(name); }
  };

  return {
    async start({ command, args, env, cwd }) {
      try { child = spawnProcess(command, args, { cwd, env, detached: true, stdio: 'pipe', shell: false }); }
      catch (error) {
        // Later, as a program that is not there is told.
        await Promise.resolve();
        broke(error as Error);
        end(null, null, '');
        return undefined;
      }
      listen(child);
      return child.pid;
    },
    async step({ key, step }) {
      if (!child || over) return;
      const { stdin } = child, written: Promise<void>[] = [];
      for (const [line, part] of step.entries()) {
        if ('in' in part) {
          const at = { key, line };
          writing.add(at);
          written.push(new Promise(resolve => { stdin.write(`${part.in}\n`, error => { if (error) lost(at); else writing.delete(at); resolve(); }); }));
        }
        else if ('end' in part) { if (!stdin.writableEnded) stdin.end(); }
        else if ('stop' in part) { signal('SIGTERM'); killTimer ??= setTimeout(() => signal('SIGKILL'), 3000).unref(); }
      }
      await Promise.all(written);
    },
  };
};
