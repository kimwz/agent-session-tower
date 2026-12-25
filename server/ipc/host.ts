import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createListener, type Server as Listener } from 'node:net';
import { dirname } from 'node:path';
import { statusOf, TowerError } from '../../shared/errors.js';
import { listening, type HostFiles } from './client.js';

/** Older than this, a socket or credential is touched so age-based /tmp cleaners never take it for stale. */
const FRESH_MS = 60 * 60 * 1000;

/** The hosts' shared folder: only this user may enter it, which is what protects the sockets and credentials in it. */
export async function privateFolder(directory: string): Promise<void> {
  await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077)) {
    throw new Error('Runner socket directory must be owned by this user with mode 0700.');
  }
}

const ifMissing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return undefined; };

/**
 * A host's socket and credential, kept usable for as long as it runs. They live in /tmp, where cleaners delete old files
 * and people whole folders: a host whose files vanished still holds its lock, so no replacement can start and its
 * clients are locked out. So a check every few seconds puts back what is missing, under the same names and with the same
 * credential; connections already open are not touched. Both files are made under a private name and linked into place,
 * so a client never meets half a credential.
 *
 * Every host opens these paths only while it holds the lock they belong to, and removes its files before it lets go of
 * the lock. So while this one runs no other host is at them, and what it finds there and did not make was left by
 * something that ended: it is replaced. A process that listens there all the same keeps the socket and its credential.
 */
export class Endpoint {
  /** The socket file this host put in place: another file at its path is another process's. */
  private own?: { dev: number; ino: number };
  /** Takes new connections for `server` since the socket file `server` itself listens on was lost. */
  private reopened?: Listener;
  private timer?: ReturnType<typeof setInterval>;
  private checking?: Promise<void>;
  private failing = false;

  constructor(private readonly server: Server, private readonly files: HostFiles, private readonly credential: string) {}

  /** Listens, in place of whatever a host that ended left there. The caller holds the host's lock. */
  async open(intervalMs = 5000): Promise<void> {
    await this.clear();
    await this.publish(this.server);
    await this.publishCredential();
    this.timer = setInterval(() => { void this.look(); }, intervalMs);
    this.timer.unref();
  }

  /** Removes this host's files, so it comes before the lock is released, and ends every connection. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    // So no late write lands after the files are removed.
    await this.checking;
    try {
      if (await this.owned()) await fs.unlink(this.files.socket);
      if (await fs.readFile(this.files.token, 'utf8') === this.credential) await fs.unlink(this.files.token);
    } catch { /* best-effort: what is left of a host that ended is replaced by the next one */ }
    this.server.closeAllConnections();
    await Promise.all([this.server, this.reopened].map(listener => listener && new Promise<void>(resolve => listener.close(() => resolve()))));
  }

  /** Whether the file at the socket's path is this host's; undefined when there is none. */
  private async owned(): Promise<boolean | undefined> {
    const found = await fs.lstat(this.files.socket).catch(ifMissing);
    return found && found.ino === this.own?.ino && found.dev === this.own.dev;
  }

  /** One check at a time; what fails is tried again on the next one and said once. */
  private look(): Promise<void> {
    return this.checking ??= this.check().then(() => { this.failing = false; }, error => {
      if (!this.failing) console.error(`${this.files.socket} could not be kept in place; it is tried again:`, error);
      this.failing = true;
    }).finally(() => { this.checking = undefined; });
  }

  private async check(): Promise<void> {
    const owned = await this.owned();
    if (!owned) {
      if (owned === false) {
        if (await listening(this.files.socket)) return;
        // No host can have taken the path since that look: it would need this host's lock.
        await this.clear();
      }
      const listener = createListener({ allowHalfOpen: true }, connection => { this.server.emit('connection', connection); });
      try { await this.publish(listener); } catch (error) { listener.close(); throw error; }
      // The one it replaces takes no new connections any more; those it took go on.
      this.reopened?.close();
      this.reopened = listener;
      console.error(`${this.files.socket} was gone; it is open again.`);
    }
    await this.refresh(this.files.socket);
    await this.publishCredential();
    await this.refresh(this.files.token);
  }

  private async refresh(path: string): Promise<void> {
    const info = await fs.lstat(path);
    if (Date.now() - Math.min(info.atimeMs, info.mtimeMs) < FRESH_MS) return;
    const now = new Date();
    await fs.utimes(path, now, now);
  }

  /** Removes what a process that ended left: its credential too, before a client could try it on this host. */
  private async clear(): Promise<void> {
    await fs.unlink(this.files.socket).catch(ifMissing);
    await fs.unlink(this.files.token).catch(ifMissing);
  }

  /** Puts `listener` at the socket's path; fails when a file is there. */
  private async publish(listener: Listener): Promise<void> {
    const { socket } = this.files;
    await privateFolder(dirname(socket));
    // Node removes the name it listened on when it closes: a private one, so never a file another process has by then.
    const draft = `${socket}.${process.pid}.draft`;
    await fs.unlink(draft).catch(ifMissing);
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(draft, () => { listener.off('error', reject); resolve(); }); });
    listener.on('error', error => { console.error(`${socket} reported an error:`, error); });
    await fs.chmod(draft, 0o600);
    const own = await fs.lstat(draft);
    await fs.link(draft, socket);
    this.own = own;
    await fs.unlink(draft).catch(() => {}); // best-effort: it also goes when the listener closes
  }

  /**
   * Puts the credential beside this host's own socket, in place of one that is not its own. It comes last: a web that
   * can read it can already talk to this host.
   */
  private async publishCredential(): Promise<void> {
    const { token } = this.files, draft = `${token}.${process.pid}.draft`;
    if (await fs.readFile(token, 'utf8').catch(ifMissing) === this.credential) return;
    try {
      await fs.writeFile(draft, this.credential, { mode: 0o600 });
      await fs.unlink(token).catch(ifMissing);
      await fs.link(draft, token);
    } finally { await fs.unlink(draft).catch(ifMissing); }
  }
}

/** A request's JSON, or a refusal of one too large. */
export async function readJson(req: IncomingMessage, maxBytes: number, tooLarge: string): Promise<unknown> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new TowerError('too-large', tooLarge);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** A failed operation is told in the reply as well: another status only means that the request was not taken. */
export function sendReply(res: ServerResponse, reply: unknown): void {
  if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
}

/** One RPC as the web sends it. `args` is the host's to check. */
export interface HostRequest { protocol?: unknown; method: string; args?: unknown; instance?: unknown; revision?: unknown; web?: unknown }
export interface HostReply { protocol: number; stateDir: string; result?: unknown; error?: { message: string; statusCode: number } }

export interface LocalHostOptions<Reply extends HostReply> {
  /** How refusals name this host. */
  label: string;
  files: HostFiles;
  /** What every reply says of this host. */
  identity: Reply;
  maxBytes: number;
  /** While true, every request but a guest's is refused as one without the credential is: not ready yet, or ending. */
  refusing: () => boolean;
  /** Asked first: answers, or refuses, a request with a credential of its own kind; false for every other. */
  guest?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  /** Answers the web's requests for a stream; false for every other. */
  stream?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** Whether a request of this protocol is meant for this host. */
  accepts?: (request: HostRequest) => boolean;
  run: (request: HostRequest) => Promise<unknown>;
  /** What this host adds to a finished reply. */
  complete?: (reply: Reply, request: HostRequest, failure?: unknown) => void;
  /** How long a request may take to arrive; without it, as long as it needs. */
  requestTimeoutMs?: number;
  /** How often the socket and credential are checked (tests only). */
  keepIntervalMs?: number;
}

/** A host's listener: only this user reaches the socket, and only a process that can read the credential, or a `guest`, is answered. */
export function localHost<Reply extends HostReply>(options: LocalHostOptions<Reply>) {
  const { label, identity } = options;
  const credential = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${credential}`);
  let pending = 0;
  const rpc = async (req: IncomingMessage): Promise<Reply> => {
    const reply = { ...identity };
    let request = {} as HostRequest, failure: unknown;
    pending++;
    try {
      request = await readJson(req, options.maxBytes, `${label} request too large.`) as HostRequest;
      if (request.protocol !== identity.protocol || typeof request.method !== 'string' || options.accepts?.(request) === false) throw new TowerError('conflict', `Incompatible ${label.toLowerCase()} request.`);
      reply.result = await options.run(request);
    } catch (error) {
      failure = error;
      reply.error = { message: (error as { message?: string }).message ?? `${label} operation failed.`, statusCode: statusOf(error) ?? 500 };
    } finally { pending--; }
    options.complete?.(reply, request, failure);
    return reply;
  };
  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    if (await options.guest?.(req, res)) return;
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (options.refusing() || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.writeHead(403).end(); return; }
    if (options.stream?.(req, res)) return;
    if (req.method !== 'POST' || req.url !== '/rpc') { res.writeHead(404).end(); return; }
    sendReply(res, await rpc(req));
  };
  const server = createServer((req, res) => { void answer(req, res).catch(error => { console.error(`${label} request failed:`, error); res.destroy(); }); });
  server.requestTimeout = options.requestTimeoutMs ?? 0;
  const endpoint = new Endpoint(server, options.files, credential);
  return { open: () => endpoint.open(options.keepIntervalMs), close: () => endpoint.close(), /** RPCs being answered. */ pending: () => pending };
}
