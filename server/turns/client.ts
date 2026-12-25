import { PassThrough } from 'node:stream';
import { APP_VERSION } from '../../shared/app-identity.js';
import { fromStatus, statusOf, TowerError } from '../../shared/errors.js';
import { HostConnection, hostAbsent, type HostFailure } from '../ipc/client.js';
import { hostCommand, launchHost } from '../ipc/launch.js';
import { MAX_RPC_BYTES, RUNNER_PROTOCOL } from '../runs/runner-protocol.js';
import { TURN_HOST_REVISION, turnHostPaths, turnHostRevisions, type HeldProcess, type ProcessSpec, type StepRequest, type TurnHostReply, type TurnHostStatus } from './host.js';
import { journalEntries, type JournalEntry } from './journal.js';

interface Options {
  stateDir: string;
  /** This worker, for as long as it runs. The host serves the last one that attached and never one before it again. */
  instance: string;
  /** Of a host an earlier release left with its processes; this build cannot start it. */
  revision?: number;
  hostEntry?: string;
  startupTimeoutMs?: number;
  /** How long a call goes on trying from the first time that the host runs and does not answer; six times as long for a step. */
  patienceMs?: number;
}

/** `toolPort`: where the processes reach Tower's tools on 127.0.0.1, the same for as long as this host runs. */
export interface Attached { toolPort: number }

/**
 * The worker's side of the turn host. Every call may be sent again, and is, until the host answers, has ended or did
 * not answer for `patienceMs`: the host starts a process and takes a step only once. What fails then says whether the host may
 * have taken it all the same (`uncertain`) or surely has not (`not-admitted`). `hostAbsent` tells that no host runs:
 * its journals are lost, and its processes lost their pipes. Most end by that, but one may go on for a while, in a
 * group of its own. A `gone` failure means that another worker has the turns now.
 */
export class TurnHostClient {
  private readonly host: HostConnection<Awaited<ReturnType<typeof turnHostPaths>>>;
  private served?: number | null;
  private opening?: Promise<Attached>;
  /** The host that answered the last `attach`. */
  private holder?: string;
  /** The last step of each process that is still being sent. */
  private readonly steps = new Map<string, Promise<void>>();
  constructor(private readonly options: Options) {
    this.host = new HostConnection({ label: 'Turn', host: 'turn host', absent: 'The turn host is not running.', away: 'The turn host cannot be reached at the moment; its turns go on.', timedOut: 'Turn host response timed out.' },
      () => turnHostPaths(options.stateDir, options.revision), MAX_RPC_BYTES);
  }

  /** Takes over the processes the running host holds; undefined when none runs, so nobody holds any. */
  async attach(): Promise<Attached | undefined> {
    try { return await this.take(); }
    catch (error) { if (hostAbsent(error)) return undefined; throw error; }
  }
  private async take(): Promise<Attached> {
    const { instance, result } = await this.ask('attach');
    this.holder = instance;
    return result as Attached;
  }

  /** As `attach`, but starts a host when none runs. For right before a `start`: one that holds nothing ends after a while. */
  open(): Promise<Attached> {
    return this.opening ??= this.attachOrLaunch().finally(() => { this.opening = undefined; });
  }
  private async attachOrLaunch(): Promise<Attached> {
    let attached = await this.attach();
    if (!attached) {
      await launchHost(hostCommand('--turn-host', (await this.host.files()).stateDir, this.options.hostEntry, String(this.options.revision ?? TURN_HOST_REVISION)), {
        unable: 'This build of Tower cannot start the turn host.', ask: async () => { attached = await this.take(); }, wait: error => statusOf(error) === 503, timeoutMs: this.options.startupTimeoutMs ?? 30_000 });
    }
    // One started since then does not know where the tools are.
    if (this.served !== undefined) await this.call('serve', [this.served]);
    return attached!;
  }

  /**
   * Starts a process under the ID of its turn. Refused as `not-admitted`, there is none. Only the host that was attached
   * when this was called starts it: sent again, it would find nothing of a first process in a host started since then.
   */
  start(id: string, spec: ProcessSpec): Promise<{ pid: number; already?: true }> { return this.call('start', [id, spec, APP_VERSION, this.holder]); }

  /**
   * One step of a turn: noted as a whole, then carried out in order, once. That it was taken does not say its lines
   * were read: one that could not be written comes back as `failed` in the journal.
   */
  record(id: string, step: StepRequest): Promise<void> {
    // One after the other: over connections of their own, two steps of a process could arrive the other way round.
    const taken = (this.steps.get(id) ?? Promise.resolve()).then(() => this.call<void>('record', [id, step]));
    const over = taken.catch(() => { /* best-effort: told to its own caller; the next step has its own outcome */ })
      .then(() => { if (this.steps.get(id) === over) this.steps.delete(id); });
    this.steps.set(id, over);
    return taken;
  }

  list(): Promise<HeldProcess[]> { return this.call('list'); }

  /** Lets go of a process that has ended, and of its journal: for when its result is saved. */
  forget(id: string): Promise<void> { return this.call('forget', [id]); }

  /** Where tool calls go from now on; null holds them for the next worker. Also told to a host started later. */
  async serve(port: number | null): Promise<void> {
    this.served = port;
    try { await this.call('serve', [port]); } catch (error) { if (!hostAbsent(error)) throw error; }
  }

  /**
   * The journal after entry `from`, and what comes until the process is forgotten; leaving the loop ends it. A
   * connection that breaks is made again where it stopped. For what was there before this worker, see `asHandled`.
   */
  async *read(id: string, from = 0): AsyncGenerator<JournalEntry> {
    let last = from, until: number | undefined;
    for (;;) {
      const body = new PassThrough();
      let begun = false, refused = false;
      try {
        await this.host.relay(`/journals/${id}?${new URLSearchParams({ from: String(last), worker: this.options.instance })}`, {}, body, () => begun, upstream => {
          begun = upstream.statusCode === 200;
          // At its door (403) a host refuses while it ends; another word is about this journal.
          refused = !begun && upstream.statusCode !== 403;
          if (!begun) throw fromStatus(upstream.statusCode, 'The turn host does not give this journal.');
          until = undefined;
          upstream.pipe(body);
        });
        for await (const entry of journalEntries(body)) { last = entry.n; yield entry; }
        return;
      } catch (error) {
        until ??= this.deadline();
        if (refused || !this.mayAskAgain(error, until)) throw error;
      } finally { body.destroy(); }
      await pause();
    }
  }

  /** What runs, for display and for keeping its files; null when nothing does. Asking does not keep a host that holds nothing. */
  async status(): Promise<TurnHostStatus | null> {
    try { return (await this.exchange('ping')).result as TurnHostStatus; }
    catch (error) { if (hostAbsent(error)) return null; throw error; }
  }

  /** Lets go of the host, which goes on with everything it holds. */
  dispose(): void { this.host.dispose(); }

  /** From a failure, not from when it was asked: the computer may have slept since then. */
  private deadline(times = 1) { return performance.now() + times * (this.options.patienceMs ?? 20_000); }
  private mayAskAgain(error: unknown, until: number) { return !this.host.closed && !hostAbsent(error) && performance.now() < until; }

  private async call<T>(method: string, args?: unknown[]): Promise<T> { return (await this.ask(method, args)).result as T; }
  private async ask(method: string, args: unknown[] = []): Promise<TurnHostReply> {
    for (let sent = false, until: number | undefined; ; await pause()) {
      const outcome = () => ({ disposition: sent ? 'uncertain' : 'not-admitted' } as const);
      let reply: TurnHostReply;
      try { reply = await this.exchange(method, args); }
      catch (error) {
        sent ||= (error as HostFailure).sent === true;
        // A step given up ends its turn, and asking again does it no second time.
        until ??= this.deadline(method === 'record' ? 6 : 1);
        if (this.mayAskAgain(error, until)) continue;
        throw Object.assign(error as Error, outcome());
      }
      if (reply.error) throw fromStatus(reply.error.statusCode, reply.error.message, outcome());
      return reply;
    }
  }

  private async exchange(method: string, args: unknown[] = []): Promise<TurnHostReply> {
    const reply = await this.host.post<TurnHostReply>(await this.host.credential(), { protocol: RUNNER_PROTOCOL, method, args, instance: this.options.instance }, 10_000);
    if (reply.protocol !== RUNNER_PROTOCOL || reply.stateDir !== (await this.host.files()).stateDir) throw new TowerError('unavailable', 'The turn host is incompatible.');
    return reply;
  }
}

const pause = () => new Promise<void>(resolve => { setTimeout(resolve, 50); });

/**
 * The releases that the turn hosts here, whatever their revision, and the processes they hold were started from: their
 * files must stay. A host that cannot be asked is an error.
 */
export async function turnHostVersions(stateDir: string): Promise<string[]> {
  const found = await Promise.all((await turnHostRevisions(stateDir)).map(async revision => {
    const client = new TurnHostClient({ stateDir, instance: '', revision });
    try { return (await client.status())?.versions ?? []; } finally { client.dispose(); }
  }));
  return found.flat();
}
