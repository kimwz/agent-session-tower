import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Writable } from 'node:stream';
import { fromStatus, TowerError } from '../../shared/errors.js';
import { lockHeld } from '../instance/state-lock.js';

/** Where a host listens, the credential that opens it, and the folder of the lock it holds for as long as it runs. */
export interface HostFiles { socket: string; token: string; runtime: string }

/** How a host is named in what its callers are told; `away` is said of one that runs but cannot be reached at the moment. */
export interface HostWords { label: string; host: string; absent: string; away: string; timedOut: string }

/** What a failed request says beside its message; a refusal the host itself answered with 200 is the caller's to read. */
export interface HostFailure extends Error {
  hostAbsent?: true;
  /** The host may have taken the request, so its outcome is unknown. */
  sent?: boolean;
}

/** No host runs: whatever it would own is gone with it. One that runs but cannot be reached at the moment is not absent. */
export const hostAbsent = (error: unknown): boolean => (error as HostFailure | undefined)?.hostAbsent === true;

const nobodyListens = (error: unknown) => ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Whether a process listens on `socket`: one that ended without cleaning up leaves its file behind. A bare connection
 * reaches no request handler, so asking is not use. What cannot be told counts as listening.
 */
export function listening(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = connect(socket);
    const answer = (value: boolean) => { probe.destroy(); resolve(value); };
    probe.setTimeout(2000, () => answer(true));
    probe.once('connect', () => answer(true));
    probe.once('error', error => answer(!nobodyListens(error) && (error as NodeJS.ErrnoException).code !== 'ENOTSOCK'));
  });
}

/**
 * This process's side of one local host: its credential, requests with their time limit, and the streams it relays.
 * Letting go of it ends only these connections, never the host or its work.
 */
export class HostConnection<Files extends HostFiles = HostFiles> {
  private readonly streams = new Set<ClientRequest>();
  private found?: Files;
  closed = false;
  constructor(private readonly words: HostWords, private readonly find: () => Promise<Files>, private readonly maxReplyBytes: number) {}

  async files(): Promise<Files> { return this.found ??= await this.find(); }

  /** Whether a host runs, also while it cannot be reached: it is starting, or opens deleted files again within seconds. */
  async running(): Promise<boolean> { return lockHeld((await this.files()).runtime); }

  private ended() { return new TowerError('unavailable', `${this.words.label} connection is closed.`); }

  /** Says what it means when a request met nobody. Nothing was sent then, so it may be sent again. */
  private async reached<T>(work: Promise<T>): Promise<T> {
    try { return await work; }
    catch (cause) {
      if (!nobodyListens(cause)) throw cause;
      const { absent, away } = this.words, disposition = 'not-admitted';
      if (await this.running()) throw new TowerError('unavailable', away, { cause, disposition });
      // A socket's own error is kept: its code tells a log more than that no host runs.
      throw Object.assign((cause as NodeJS.ErrnoException).syscall === 'connect' ? cause as Error : new TowerError('unavailable', absent, { cause }), { hostAbsent: true, disposition });
    }
  }

  /** Read for every request: each host makes its own, and a new one may have taken over. */
  async credential(): Promise<string> {
    if (this.closed) throw this.ended();
    const { token } = await this.files();
    const file = await this.reached(open(token, constants.O_RDONLY | constants.O_NOFOLLOW));
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()) || info.size !== 64) throw new Error(`Invalid ${this.words.host} credentials.`);
      return await file.readFile('utf8');
    } finally { await file.close(); }
  }

  /** Sends one request and gives the host's reply; it is never sent twice. A failure is a `HostFailure`. */
  async post<Reply>(token: string, body: unknown, timeoutMs = 60_000): Promise<Reply> {
    const { socket } = await this.files();
    const { label, host, timedOut } = this.words;
    const text = JSON.stringify(body);
    return this.reached(new Promise<Reply>((resolve, reject) => {
      const req = request({ socketPath: socket, method: 'POST', path: '/rpc', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, res => {
        const chunks: Buffer[] = []; let size = 0;
        const lost = (error: Error) => reject(Object.assign(error, { sent: true }));
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > this.maxReplyBytes) res.destroy(new Error(`${label} reply is too large.`)); else chunks.push(chunk); });
        res.on('error', lost);
        res.on('end', () => {
          const refused = `The ${host} refused the request.`;
          // The host answers what it took with 200, its failures too.
          if (res.statusCode !== 200) { reject(res.statusCode === 403 ? new TowerError('unavailable', refused) : fromStatus(res.statusCode || 502, refused)); return; }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Reply); } catch { lost(new Error(`Invalid ${host} response.`)); }
        });
      });
      let sent = false;
      req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(timedOut), { sent: true })));
      req.on('finish', () => { sent = true; });
      req.on('error', (error: HostFailure) => reject(Object.assign(error, { statusCode: 503, sent: error.sent ?? sent })));
      req.end(text);
    }));
  }

  /**
   * Relays one of the host's streams into `response`. `answered` puts its head on the response and pipes it, or throws
   * to refuse it; a failure once the head is out (`begun`) cuts the response off instead.
   */
  async relay(path: string, headers: Record<string, string>, response: Writable, begun: () => boolean, answered: (upstream: IncomingMessage) => void): Promise<void> {
    const token = await this.credential();
    const { socket } = await this.files();
    const left = () => response.destroyed || response.writableEnded;
    if (left()) return;
    await this.reached(new Promise<void>((resolve, reject) => {
      const req = request({ socketPath: socket, path, headers: { authorization: `Bearer ${token}`, ...headers } }, upstream => {
        if (left()) { upstream.destroy(); resolve(); return; }
        upstream.on('error', () => response.destroy());
        try { answered(upstream); resolve(); } catch (error) { upstream.resume(); reject(error); }
      });
      this.streams.add(req);
      req.once('close', () => this.streams.delete(req));
      response.once('close', () => req.destroy());
      req.once('error', error => { if (begun()) response.destroy(); else reject(error); });
      req.end();
    }));
  }

  dispose(): void {
    this.closed = true;
    for (const stream of this.streams) stream.destroy(this.ended());
    this.streams.clear();
  }
}
