import type { ChildProcessWithoutNullStreams } from 'node:child_process';

export type RequestId = string | number;
/** Something Codex says by itself: a notification, or with an `id` a request that waits for `respond`. */
export interface ServerFrame { id?: RequestId; method: string; params?: any }
/** Why the connection, or one request on it, came to nothing. `invalid` can quote what the server printed. */
export interface Fault { kind: 'timeout' | 'exited' | 'lost' | 'invalid'; message: string; method?: string }
/** Codex answered the request with an error; any other rejection leaves open whether it was carried out. */
export class RequestRefused extends Error {}

/** Who waits for an answer. It is told in the very step that brings the answer, before the next message is read. */
export interface Waiter<T = any> { resolve(value: T): void; reject(error: Error): void }

interface ClientOptions {
  /** A fault in the caller's words, for whoever reads its errors. */
  explain?(fault: Fault): string;
  timeoutMs?: number;
  /** Does `act` after `ms`, unless what it answers is called first: how a caller that keeps its own time keeps that of its requests. */
  later?(name: string, ms: number, act: () => void): () => void;
}
const byTimer: NonNullable<ClientOptions['later']> = (_name, ms, act) => { const timer = setTimeout(act, ms); timer.unref(); return () => clearTimeout(timer); };

/** The client side of Codex's app server protocol, one JSON message at a time; the transport and its end are the caller's. */
export class AppServerClient {
  /** Sees notifications and server requests in the order they came. Without it, both are passed over. */
  onMethod?: (frame: ServerFrame) => void;
  /** The connection failed: right after this, everything that waits is rejected with the error. Not called after `close`. */
  onLost?: (error: Error) => void;
  /** Why it ended. */
  ended?: Error;
  private sequence = 0;
  private readonly pending = new Map<string, Waiter & { inTime(): void }>();

  constructor(private readonly send: (message: string) => void, private readonly options: ClientOptions = {}) {}

  initialize(clientInfo: { name: string; title?: string; version: string }): Promise<void> {
    return new Promise((resolve, reject) => { this.greet(clientInfo, { resolve, reject }); });
  }
  /** As `initialize`, for a waiter. */
  greet(clientInfo: { name: string; title?: string; version: string }, waiter: Waiter<void>): void {
    this.ask('initialize', { clientInfo, capabilities: { experimentalApi: true, requestAttestation: false } },
      { resolve: () => { this.send(JSON.stringify({ method: 'initialized' })); waiter.resolve(); }, reject: error => waiter.reject(error) });
  }

  /** `fatal`: no answer in time gives up the whole connection, not only this request. */
  request<T = any>(method: string, params: object, fatal = true): Promise<T> {
    return new Promise<T>((resolve, reject) => { this.ask(method, params, { resolve, reject }, { fatal }); });
  }
  /** As `request`, for a waiter. */
  ask(method: string, params: object, { resolve, reject }: Waiter, { fatal = true, withinMs = this.options.timeoutMs ?? 15_000 } = {}): void {
    if (this.ended) { reject(this.ended); return; }
    // Text, as Codex numbers its own requests.
    const id = `tower-${++this.sequence}`;
    const inTime = (this.options.later ?? byTimer)(id, withinMs, () => {
      const fault: Fault = { kind: 'timeout', method, message: `Codex did not acknowledge ${method} within ${withinMs / 1000} seconds.` };
      if (fatal) this.fail(fault);
      else { this.pending.delete(id); reject(this.error(fault)); }
    });
    this.pending.set(id, { resolve, reject, inTime });
    this.send(JSON.stringify({ id, method, params }));
  }

  respond(id: RequestId, answer: { result: unknown } | { error: { code: number; message: string } }): void {
    if (!this.ended) this.send(JSON.stringify({ id, ...answer }));
  }

  /** One message from the server. What `onMethod` throws about it ends the connection too. */
  receive(text: string): void {
    if (this.ended) return;
    try {
      const frame = JSON.parse(text);
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid protocol frame.');
      if (typeof frame.method === 'string') { this.onMethod?.(frame); return; }
      const request = this.pending.get(frame.id);
      if (!request) return;
      this.pending.delete(frame.id); request.inTime();
      if (frame.error) request.reject(new RequestRefused(String(frame.error.message || 'Codex request failed.')));
      else if (Object.hasOwn(frame, 'result')) request.resolve(frame.result);
      else request.reject(this.error({ kind: 'invalid', message: 'Codex sent a response without a result.' }));
    } catch (error) { this.fail({ kind: 'invalid', message: `Could not read the Codex protocol: ${error instanceof Error ? error.message : String(error)}` }); }
  }

  fail(fault: Fault): void {
    if (this.ended) return;
    const error = this.error(fault);
    this.close(error, () => this.onLost?.(error));
  }

  /** Rejects what waits, and every later request, with `error`, once `first` was told. */
  close(error: Error, first?: () => void): void {
    if (this.ended) return;
    this.ended = error;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const { inTime } of waiting) inTime();
    first?.();
    for (const { reject } of waiting) reject(error);
  }

  private error(fault: Fault): Error { return new Error(this.options.explain?.(fault) ?? fault.message); }
}

/** Speaks to `codex app-server --stdio`, one message a line. Starting and stopping the process, and its stderr, stay with the caller. */
export function stdioClient(child: ChildProcessWithoutNullStreams, options: ClientOptions & { maxLine: number }): AppServerClient {
  // A write that fails says so on stdin's `error`, or finds the process gone, which its exit reports.
  const client = new AppServerClient(message => { child.stdin.write(message + '\n'); }, options);
  const lost = (error: Error) => client.fail({ kind: 'lost', message: error.message });
  child.stdin.on('error', lost);
  child.on('error', lost);
  const take = (line: string) => {
    if (line.length > options.maxLine) client.fail({ kind: 'invalid', message: 'Codex emitted an oversized protocol message.' });
    else if (line.trim()) client.receive(line);
  };
  let rest = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (client.ended) return;
    // Only the new chunk is searched, so a large message arriving in many chunks stays linear.
    let start = 0;
    for (let end; (end = chunk.indexOf('\n', start)) >= 0; start = end + 1) { take(rest + chunk.slice(start, end)); rest = ''; }
    rest += chunk.slice(start);
    if (rest.length > options.maxLine) take(rest);
  });
  const exited = (code: number | null, signal: NodeJS.Signals | null) =>
    client.fail({ kind: 'exited', message: `Codex exited ${signal ? `with signal ${signal}` : `with code ${code ?? 'unknown'}`}.` });
  // A descendant may keep stdout open after the server exits: its last messages get a moment, not forever.
  child.once('exit', (code, signal) => { setTimeout(exited, 100, code, signal).unref(); });
  child.once('close', (code, signal) => { take(rest); exited(code, signal); });
  return client;
}
