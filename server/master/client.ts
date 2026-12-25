import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { APP_VERSION } from '../../shared/app-identity.js';
import { HostConnection, hostAbsent } from '../ipc/client.js';
import { hostCommand, launchHost } from '../ipc/launch.js';
import { readPrivateJson } from '../stores/private-json.js';
import { MASTER_PROTOCOL, type MasterHostReply } from './host.js';
import type { VoiceTransportStage } from './voice-timings.js';
import { masterPaths, type MasterPaths } from './paths.js';
import { issueFilesExpired, issueMastersPending } from './issue-files.js';
import type { WebCredentials } from '../tower-tools/tower-client.js';
import { TowerError, fromStatus, statusOf } from '../../shared/errors.js';
import { audioSink } from '../http/sinks.js';

const MAX_REPLY = 16 * 1024 * 1024;

export interface MasterClientOptions {
  stateDir: string;
  /** This web's own address and page credentials, handed to the host so it can call Tower like a page. */
  credentials: () => WebCredentials | undefined;
  hostEntry?: string;
  startupTimeoutMs?: number;
  /** How often the web says hello to the host, and brings back one that is gone (15 s). */
  helloMs?: number;
  /** Only talk to a running host, never start or replace one (the worker, for the master session's tools). */
  attachOnly?: boolean;
  /** Whether the web knows an open issue master, which needs the host even before the host has seen it. */
  issueMastersOpen?: () => boolean | Promise<boolean>;
}

/** How often the web looks for closed issue masters' data due to be cleared away, which the host does. */
const EXPIRED_MS = 24 * 60 * 60_000;

/**
 * The web side of the master host: starts it on first use, hands it this web's credentials, and relays its answers
 * and live stream. The web never stops the host; it only lets go of it.
 */
export class MasterClient {
  private readonly host: HostConnection<MasterPaths>;
  private starting?: Promise<void>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private expiring?: ReturnType<typeof setInterval>;
  private resuming = false;
  private resumeFailed = false;

  constructor(private readonly options: MasterClientOptions) {
    this.host = new HostConnection({ label: 'Master', host: 'master host', absent: 'The master host is not running.', away: 'The master host cannot be reached at the moment. Try again in a few seconds.', timedOut: 'Master host response timed out.' },
      () => masterPaths(options.stateDir), MAX_REPLY);
  }

  /**
   * Keeps a running host told who this web is, so what it follows after a web restart can reach Tower. When no host runs
   * but a master session exists (the host or the computer stopped), it starts one, so work the master handed out is
   * still reported without waiting for someone to open a page.
   */
  start(): void {
    // A host that is gone (it could not start while an older one still held its lock, or it stopped) or of another build
    // is brought back on the next hello: the heartbeat and reports live in the host, so a bound master must not wait for
    // someone to open a page.
    const tell = () => {
      void this.exchange('hello').then(reply => { if (reply.version !== APP_VERSION) this.resume(); else this.resumeFailed = false; }, (error: unknown) => {
        // Only a host that is not there: another refusal (an incompatible or stuck host) is not answered by starting one.
        if (hostAbsent(error)) this.resume();
      });
    };
    tell();
    this.resume();
    this.heartbeat = setInterval(tell, this.options.helloMs ?? 15_000);
    this.heartbeat.unref();
    // Only the host, which owns the issue masters, removes their data: one due to go brings it, and it idles out after.
    this.expiring = setInterval(() => {
      void this.host.files().then(paths => issueFilesExpired(paths.data)).then(expired => expired && !this.host.closed ? this.ensureHost() : undefined).catch(error => {
        console.error(`Master could not clear away closed issue masters: ${(error as NodeJS.ErrnoException)?.code ?? (error === null || error === undefined ? undefined : statusOf(error)) ?? 'error'}`);
      });
    }, EXPIRED_MS);
    this.expiring.unref();
  }

  /** Starts or replaces the host when the master has work; a failure is logged once until the host answers again. */
  private resume(): void {
    if (this.host.closed || this.resuming) return;
    this.resuming = true;
    void this.pendingWork().then(pending => pending && !this.host.closed ? this.ensureHost() : undefined).then(() => { this.resumeFailed = false; }, error => {
      // A web letting go has nothing to report.
      if (this.resumeFailed || this.host.closed) return;
      this.resumeFailed = true;
      console.error(`Master could not resume waiting work: ${(error as NodeJS.ErrnoException)?.code ?? (error === null || error === undefined ? undefined : statusOf(error)) ?? 'error'}`);
    }).finally(() => { this.resuming = false; });
  }

  /**
   * Whether the host should run: a master session exists to follow (the main master's, an issue master the web knows
   * open, or one whose session was open when the host last looked), or a closed issue master's data is due to be
   * cleared away, which the host does.
   */
  private async pendingWork(): Promise<boolean> {
    const { data } = await this.host.files();
    const saved = await readPrivateJson(join(data, 'settings.json')).catch(() => undefined) as { session?: { sessionId?: unknown } } | undefined;
    return typeof saved?.session?.sessionId === 'string' || Boolean(await this.options.issueMastersOpen?.()) || await issueMastersPending(data)
      || await issueFilesExpired(data);
  }

  async call(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.options.attachOnly) await this.ensureHost();
    return (await this.exchange(method, args)).result;
  }

  /** The running host's version, without starting one: null when none runs; a failure to ask is an error. */
  async hostVersion(): Promise<string | null> {
    try { return (await this.exchange('ping')).version; }
    catch (error) { if (hostAbsent(error)) return null; throw error; }
  }

  /** Relays the host's live stream for one page. */
  async pipe(response: ServerResponse, epoch: string, after: number): Promise<void> {
    await this.ensureHost();
    await this.host.relay(`/events?${new URLSearchParams({ epoch, after: String(after) })}`, {}, response, () => response.headersSent, upstream => {
      if (upstream.statusCode !== 200) throw new TowerError('upstream', '마스터에 연결하지 못했습니다.');
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      response.flushHeaders();
      upstream.pipe(response);
    });
  }

  /**
   * Relays audio the master is reading aloud, as it is made. Audio whose making failed is cut off here too, so the
   * page never takes part of it for the whole.
   */
  async pipeAudio(response: ServerResponse, id: string, at = 0): Promise<void> {
    await this.ensureHost();
    const requestId = randomUUID();
    const stage: VoiceTransportStage = { request: Date.now(), bytes: 0 };
    const sink = audioSink(response);
    const report = () => { void this.exchange('voiceTransport', { live: id, requestId, web: { ...stage } }).catch(() => { /* Diagnostics never delay or retry audio. */ }); };
    response.once('finish', () => { stage.end = Date.now(); stage.normal = true; report(); });
    response.once('close', () => { stage.close = Date.now(); stage.normal ??= false; report(); });
    await this.host.relay(`/audio/${encodeURIComponent(id)}${at > 0 ? `?at=${at}` : ''}`, { 'x-tower-audio-request-id': requestId }, response, () => response.headersSent, upstream => {
      if (upstream.statusCode !== 200) { upstream.resume(); sink.refuse(upstream.statusCode === 404 ? 'not-found' : 'upstream'); return; }
      sink.open(upstream.headers['content-length'] ? { length: upstream.headers['content-length'] } : {});
      upstream.on('aborted', () => response.destroy());
      upstream.on('close', () => { if (!upstream.complete) response.destroy(); });
      upstream.pipe(response);
      // Pipe's data handler writes first; this observes that write, not browser receipt.
      upstream.on('data', (chunk: Buffer) => { const first = stage.firstWrite === undefined; stage.firstWrite ??= Date.now(); stage.bytes += chunk.length; if (first) report(); });
    });
  }

  dispose(): void {
    this.host.dispose();
    clearInterval(this.heartbeat);
    clearInterval(this.expiring);
  }

  /** Starts the host if none runs; replaces one of another version unless it is sending a report or answering a tool. */
  private ensureHost(): Promise<void> {
    return this.starting ??= this.startHost().finally(() => { this.starting = undefined; });
  }
  private async startHost(): Promise<void> {
    try {
      const reply = await this.exchange('ping');
      const state = reply.result as { busy?: boolean } | undefined;
      if (reply.version === APP_VERSION || state?.busy) return;
      // An idle host of another build steps aside so this build's master answers.
      if (!(await this.exchange('shutdown')).result) return;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try { await this.exchange('ping'); await new Promise(resolve => setTimeout(resolve, 100)); }
        catch (error) { if (statusOf(error) === 503) break; throw error; }
      }
    } catch (error) { if (statusOf(error) !== 503) throw error; }
    // A web that let go of the host never starts one.
    if (this.host.closed) throw new TowerError('unavailable', 'Master connection is closed.');
    await launchHost(hostCommand('--master-host', (await this.host.files()).stateDir, this.options.hostEntry),
      { ask: () => this.exchange('ping'), wait: error => statusOf(error) === 503, timeoutMs: this.options.startupTimeoutMs ?? 30_000 });
  }

  private async exchange(method: string, args: Record<string, unknown> = {}): Promise<MasterHostReply> {
    const web = this.options.credentials();
    // A tool may wait for a web that is restarting and pace its calls to a joined computer; it is not cut off before that.
    const reply = await this.host.post<MasterHostReply>(await this.host.credential(), { protocol: MASTER_PROTOCOL, method, args, ...(web ? { web } : {}) }, method === 'tool' ? 5 * 60_000 : 60_000);
    if (reply.stateDir !== (await this.host.files()).stateDir) throw new TowerError('unavailable', 'The master host is incompatible.');
    if (reply.protocol !== MASTER_PROTOCOL) throw new TowerError('unavailable', '마스터가 업데이트를 기다리는 중입니다. 진행 중인 일이 끝나면 새 버전으로 바뀝니다.');
    if (reply.error) throw fromStatus(reply.error.statusCode, reply.error.message);
    return reply;
  }
}

