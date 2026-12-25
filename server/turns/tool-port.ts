import { connect, createServer, type AddressInfo } from 'node:net';

/** Claude Code and Codex wait a minute for the head of an answer; a held call is told before that. */
const HOLD_MS = 50_000;
/** How soon a held call tries again a worker that did not take the connection: most often it has ended. */
const RETRY_MS = 200;
const UNAVAILABLE = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

/**
 * The address turns reach Tower's tools at, which stays the same while workers come and go: the bytes of a connection
 * go to the port of the worker that serves, unread. The worker closes a connection with each answer, so one
 * connection is one call. While no worker serves, or the one that did has ended, new calls are held.
 */
export interface ToolPort {
  readonly port: number;
  /** Where new calls, and those held, go from now on; null holds them. A call under way stays where it is. */
  serve(port: number | null): void;
  /** Calls being held. */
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
      if (served === null || !held.has(forward)) return;
      const worker = connect({ port: served, host: '127.0.0.1', allowHalfOpen: true });
      // Nothing was sent, so it is safe to try again.
      const retry = () => { setTimeout(forward, RETRY_MS); };
      worker.once('error', retry);
      worker.once('connect', () => {
        // Another attempt was faster, or the caller has left.
        if (!held.has(forward)) { worker.destroy(); return; }
        release();
        worker.off('error', retry).on('error', () => caller.destroy());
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
