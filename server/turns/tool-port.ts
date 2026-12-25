import { connect, createServer, type AddressInfo } from 'node:net';

/** Claude Code and Codex wait a minute for the head of an answer; a held call is told before that. */
const HOLD_MS = 50_000;
const UNAVAILABLE = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/**
 * The address turns reach Tower's tools at, which stays the same while workers come and go: the bytes of a connection
 * go to the port of the worker that serves, unread. The worker closes a connection with each answer, so one
 * connection is one call. While no worker serves, or the one that did has ended, new calls are held for the next.
 */
export interface ToolPort {
  readonly port: number;
  /** Where new calls, and those held, go from now on; null holds them. A call under way stays where it is. */
  serve(port: number | null): void;
  /** Calls being held (tests only). */
  waiting(): number;
  close(): Promise<void>;
}

export async function openToolPort(holdMs = HOLD_MS): Promise<ToolPort> {
  let served: number | null = null;
  const held = new Set<() => void>(), ends = new Set<() => void>();
  const server = createServer({ allowHalfOpen: true }, caller => {
    // Read while it is held: a caller that goes away meanwhile is noticed, and what it asked for is not done later.
    const early: Buffer[] = [];
    const keep = (chunk: Buffer) => { early.push(chunk); };
    const release = () => { held.delete(forward); clearTimeout(limit); };
    const leave = () => { release(); caller.destroy(); };
    const limit = setTimeout(() => { release(); caller.end(UNAVAILABLE); }, holdMs);
    const forward = () => {
      const port = served;
      if (port === null) return;
      const worker = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      // One that does not take the connection has ended: the call waits for the next to serve.
      worker.on('error', () => {});
      worker.once('connect', () => {
        // Nothing was sent yet. Another worker serves by now, another attempt was faster, or the caller has left.
        if (port !== served || !held.has(forward)) { worker.destroy(); return; }
        release();
        worker.on('error', () => caller.destroy());
        caller.once('close', () => worker.destroy()).off('data', keep).off('end', leave);
        for (const chunk of early) worker.write(chunk);
        caller.pipe(worker).pipe(caller);
      });
    };
    ends.add(leave);
    caller.on('error', leave).once('close', () => { release(); ends.delete(leave); }).on('data', keep).once('end', leave);
    held.add(forward);
    forward();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.on('error', error => console.error('The tool port reported an error:', error));
  return {
    port: (server.address() as AddressInfo).port,
    serve(port) { served = port; for (const forward of [...held]) forward(); },
    waiting: () => held.size,
    close: () => new Promise(resolve => { server.close(() => resolve()); for (const end of [...ends]) end(); }),
  };
}
