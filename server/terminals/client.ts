import { HostConnection, hostAbsent, listening } from '../ipc/client.js';
import { hostCommand, launchHost } from '../ipc/launch.js';
import { MAX_RPC_BYTES, RUNNER_PROTOCOL } from '../runs/runner-protocol.js';
import type { TerminalOwner, TerminalSummary, WorkspaceTerminalBackend } from '../workspace-terminals.js';
import { TERMINAL_HOST_REVISION, terminalHostPaths, type TerminalHostReply } from './host.js';
import { TowerError, fromStatus, statusOf } from '../../shared/errors.js';
import type { StreamSink } from '../streams/sink.js';

interface Options {
  stateDir: string;
  hostEntry?: string;
  startupTimeoutMs?: number;
}
const gone = () => new TowerError('not-found', '터미널을 찾을 수 없습니다. 새 터미널을 여세요.');

/** The web side of the terminal host. */
export class TerminalHostClient implements WorkspaceTerminalBackend {
  private readonly host: HostConnection<Awaited<ReturnType<typeof terminalHostPaths>>>;
  private starting?: Promise<void>;
  constructor(private readonly options: Options) {
    this.host = new HostConnection({ label: 'Terminal', host: 'terminal host', absent: 'The terminal host is not running.', away: '터미널에 잠시 연결할 수 없습니다. 열린 터미널은 그대로 있습니다. 몇 초 뒤 다시 시도하세요.', timedOut: 'Terminal host response timed out.' },
      () => terminalHostPaths(options.stateDir), MAX_RPC_BYTES);
  }

  async create(cwd: string, cols: unknown, rows: unknown, owner?: TerminalOwner): Promise<{ id: string }> {
    await this.ensureHost();
    return await this.call('create', [cwd, cols, rows, ...(owner ? [owner] : [])]) as { id: string };
  }
  /** Shells of the terminal host; none when no host runs, and undefined for a host too old to list them. */
  async list(): Promise<TerminalSummary[] | undefined> {
    try { return await this.call('list') as TerminalSummary[]; }
    catch (error) {
      if (hostAbsent(error)) return [];
      if (statusOf(error) === 400) return undefined;
      throw error;
    }
  }
  async input(id: string, data: unknown): Promise<void> { await this.shell('input', [id, data]); }
  async resize(id: string, cols: unknown, rows: unknown): Promise<void> { await this.shell('resize', [id, cols, rows]); }
  async close(id: string): Promise<void> { await this.shell('close', [id]); }
  dispose(): void { this.host.dispose(); }

  /** A host that does not run took its shells with it: such a shell is gone, as one the host does not know is. */
  private async shell(method: string, args: unknown[]): Promise<void> {
    try { await this.call(method, args); }
    catch (error) { throw hostAbsent(error) ? gone() : error; }
  }

  /** A host that exited while idle is started again only when a new shell is requested. */
  private ensureHost(): Promise<void> {
    return this.starting ??= this.startHost().finally(() => { this.starting = undefined; });
  }
  private async startHost(): Promise<void> {
    // Says a shell is about to be opened, so a host about to leave for being idle stays for it.
    const ask = () => this.call('ping', ['opening']);
    const wait = (error: unknown) => statusOf(error) === 503;
    try { await ask(); return; }
    catch (error) { if (!wait(error)) throw error; }
    await launchHost(hostCommand('--terminal-host', (await this.host.files()).stateDir, this.options.hostEntry), { ask, wait, timeoutMs: this.options.startupTimeoutMs ?? 30_000 });
  }

  /** The version and revision of the host each credential belongs to, as its replies said. */
  private seen?: { token: string; version: string; revision?: number };

  /**
   * Whether the host last asked runs what this web expects of it, whatever release it came with: then it need not
   * restart for an update. Undefined until a host has answered.
   */
  hostCurrent(): boolean | undefined {
    return this.seen ? (this.seen.revision ?? 0) >= TERMINAL_HOST_REVISION : undefined;
  }

  /**
   * The running host's version for display, without keeping it alive: its credential file says whether one runs, and
   * a host is asked at most once (its replies are remembered), since every request it answers resets its idle time.
   */
  async displayVersion(): Promise<string | null> {
    let token: string;
    try { token = await this.host.credential(); }
    catch (error) { if (hostAbsent(error)) { this.seen = undefined; return null; } throw error; }
    // A host that crashed leaves its credential and its socket file behind; one whose socket was deleted still runs.
    if (this.seen?.token === token) {
      if (await listening((await this.host.files()).socket) || await this.host.running()) return this.seen.version;
      this.seen = undefined;
      return null;
    }
    return this.hostVersion();
  }

  /** The running host's version, without starting one: null when none runs; a failure to ask is an error. */
  async hostVersion(): Promise<string | null> {
    try { return (await this.exchange('ping')).version; }
    catch (error) { if (hostAbsent(error)) return null; throw error; }
  }

  private async call(method: string, args: unknown[] = []): Promise<unknown> { return (await this.exchange(method, args)).result; }

  private async exchange(method: string, args: unknown[] = []): Promise<TerminalHostReply> {
    const token = await this.host.credential();
    const reply = await this.host.post<TerminalHostReply>(token, { protocol: RUNNER_PROTOCOL, method, args })
      .catch(error => { if (hostAbsent(error)) this.seen = undefined; throw error; });
    // Remembered before anything else is judged, so even a host this web cannot use is asked only once.
    if (typeof reply.version === 'string') this.seen = { token, version: reply.version, ...(Number.isInteger(reply.revision) ? { revision: reply.revision } : {}) };
    if (reply.protocol !== RUNNER_PROTOCOL || reply.stateDir !== (await this.host.files()).stateDir) throw new TowerError('unavailable', 'The terminal host is incompatible.');
    if (reply.error) throw fromStatus(reply.error.statusCode, reply.error.message);
    return reply;
  }

  async attach(id: string, sink: StreamSink, cursor?: string): Promise<void> {
    await this.host.relay(`/terminals/${encodeURIComponent(id)}/events`, cursor ? { 'last-event-id': cursor } : {}, sink.body, () => sink.opened, upstream => {
      if (upstream.statusCode !== 200) throw fromStatus(upstream.statusCode || 502, '터미널에 연결하지 못했습니다.');
      sink.open();
      upstream.pipe(sink.body);
    }).catch(error => { throw hostAbsent(error) ? gone() : error; });
  }
}
