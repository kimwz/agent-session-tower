import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HttpMcpServer } from '../runs/session-mcp.js';
import { answerRpc, MAX_MCP_INPUT, MAX_MCP_READ, tooLarge, type ToolBridge } from './stdio.js';

/**
 * How often a call still being answered sends something, so no HTTP client takes a long call for a lost connection. How
 * long a call may take is the turn's own setting (see TOWER_TOOL_TIMEOUT_SECONDS), which neither CLI counts this for.
 */
const KEEP_ALIVE_MS = 15_000;

/** Tower's own tool servers for the turns this worker runs. */
export interface ToolEndpoint {
  /** Where a turn host sends the calls of its turns on to (see TurnHostClient.serve). */
  readonly port: number;
  /**
   * How a turn reaches the server `name`: `credential` is what opens it, and must never reach a process argument.
   * `toolPort` is that of the turn host its process will run in, which outlives this worker; without one, the turn ends
   * with this worker and calls it directly.
   */
  server(name: string, credential: string, toolPort?: number): HttpMcpServer;
  /** Also takes calls made at this port of a turn host: of turns an earlier worker gave it to. */
  through(toolPort: number): void;
  /**
   * Whether every call made until now is over, waiting for that up to `ms` in all: carried out, its whole answer sent and
   * its connection closed, whoever answers it. What cannot be told is not over. For a worker about to leave, once new
   * calls are held (`serve(null)`).
   */
  settled(ms: number): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Serves Tower's tools to the turns of this process: MCP over HTTP at `/mcp/<server>` on a loopback port the system
 * chooses, one POST per message and no sessions, so a turn needs no process of its own for them. A turn host passes the
 * calls of its turns on unread, so they name its port as `Host`. `open` gives the tools `credential` opens on that server,
 * or nothing. Any program here can reach the port, so everything without such a credential is refused, and so is a page:
 * one sends `Origin`, or a name of its own as `Host`. Refusals are 403, never 401, which would make a CLI start a sign-in.
 * Headers are never logged.
 */
export async function openToolEndpoint(open: (server: string, credential: string) => ToolBridge | undefined, options: { keepAliveMs?: number } = {}): Promise<ToolEndpoint> {
  /** The addresses calls are made at: this one's own, and those of turn hosts. */
  const hosts = new Set<string>();
  /** What still needs this worker: each connection until it closes, and each call until it is carried out, also when its caller has left. */
  let underWay = 0;
  const waiting = new Set<() => void>();
  const over = () => { underWay--; for (const look of waiting) look(); };
  const refuse = (res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}) => {
    // The rest of a body that is not read must not be taken for the next request.
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close', ...headers }).end(JSON.stringify({ error }));
  };
  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    if (!hosts.has(req.headers.host ?? '') || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return refuse(res, 403, 'Only a turn Tower started here may use its tools.');
    const name = /^\/mcp\/([a-z_]+)$/.exec(req.url ?? '')?.[1];
    if (!name) return refuse(res, 404, 'Not found.');
    const credential = /^Bearer ([a-f\d]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    const ended = 'This tool credential is not valid here, or its turn has ended.';
    if (!credential || !open(name, credential)) return refuse(res, 403, ended);
    // No stream of its own and no session to end: the server never speaks first.
    if (req.method !== 'POST') return refuse(res, 405, 'Only POST is served.', { allow: 'POST' });
    if (!req.headers['content-type']?.startsWith('application/json')) return refuse(res, 415, 'A JSON request is required.');
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_MCP_READ) return refuse(res, 413, 'The request is too large.');
      chunks.push(chunk);
    }
    // The turn may have ended while its request came in.
    const bridge = open(name, credential);
    if (!bridge) return refuse(res, 403, ended);
    let frame: unknown;
    try { frame = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return refuse(res, 400, 'Invalid JSON.'); }
    const send = (reply: unknown) => { res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(reply)); };
    if (size > MAX_MCP_INPUT) return send(tooLarge(frame));
    if ((frame as { method?: unknown } | null)?.method !== 'tools/call') {
      const reply = await answerRpc(bridge, frame);
      if (reply) send(reply); else res.writeHead(202, { connection: 'close' }).end();
      return;
    }
    // A call may take long, so its answer is a stream whose head goes out at once: Claude Code waits a minute for one. A
    // client that goes away meanwhile only loses the answer: what it asked for goes on, as over stdio. A change that
    // still waits to be sent is stopped by the end of the turn itself (see OwnerTools.call).
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'close' }).flushHeaders();
    const beat = setInterval(() => { res.write(': working\n\n'); }, options.keepAliveMs ?? KEEP_ALIVE_MS).unref();
    res.once('close', () => clearInterval(beat));
    const reply = await answerRpc(bridge, frame);
    clearInterval(beat);
    res.end(reply && `event: message\ndata: ${JSON.stringify(reply)}\n\n`);
  };
  const server = createServer((req, res) => {
    underWay++;
    void answer(req, res).catch(error => {
      // The caller went away while sending, or a fault here; the words carry no header.
      if (!res.headersSent && !res.destroyed) refuse(res, 500, 'The tool server failed.');
      else res.destroy();
      if (!req.destroyed) console.error('A tool request could not be answered:', error);
    }).finally(over);
  });
  server.on('connection', connection => { underWay++; connection.once('close', over); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.on('error', error => console.error('The tool endpoint reported an error:', error));
  const { port } = server.address() as AddressInfo;
  const address = (at: number) => { const host = `127.0.0.1:${at}`; hosts.add(host); return host; };
  address(port);
  return {
    port,
    server: (name, credential, toolPort = port) => ({ url: `http://${address(toolPort)}/mcp/${name}`, headers: { Authorization: `Bearer ${credential}` } }),
    through: toolPort => { address(toolPort); },
    settled: ms => new Promise<boolean>(resolve => {
      const end = (all: boolean) => { clearTimeout(limit); waiting.delete(look); probe.destroy(); resolve(all); };
      const limit = setTimeout(() => end(false), ms);
      // A connection may be made and not taken yet. They are taken in order: once one of our own is, all before it were.
      let taken = false;
      const look = () => { if (taken && underWay === 0) end(true); };
      const probe = request({ host: '127.0.0.1', port, agent: false }, res => { res.resume().once('close', () => { taken = true; look(); }); });
      waiting.add(look);
      probe.on('error', () => end(false)).end();
    }),
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
