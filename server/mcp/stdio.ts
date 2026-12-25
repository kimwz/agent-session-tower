import { request } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { lockHeld, lockOwners } from '../instance/state-lock.js';
import { readHandoff } from '../runs/handoff.js';
import { MAX_RPC_BYTES, runnerPaths } from '../runs/runner-protocol.js';

export interface ToolBridge {
  name: string;
  listTools(): Promise<unknown[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

type RpcReply = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

/**
 * One JSON-RPC message to a tool server, answered the same over stdio and HTTP. Notifications and responses (no id)
 * get no answer.
 */
export async function answerRpc(bridge: ToolBridge, frame: any): Promise<RpcReply | undefined> {
  // A response to something the server asked (it asks nothing) is taken without an answer, like a notification.
  if (frame && typeof frame === 'object' && frame.jsonrpc === '2.0' && frame.method === undefined && ('result' in frame || 'error' in frame)) return undefined;
  if (!frame || typeof frame !== 'object' || frame.jsonrpc !== '2.0' || typeof frame.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  if (frame.id === undefined) return undefined;
  if (typeof frame.id !== 'string' && typeof frame.id !== 'number') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request ID' } };
  const answer = (result: unknown): RpcReply => ({ jsonrpc: '2.0', id: frame.id, result });
  if (frame.method === 'initialize') return answer({ protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18'].includes(frame.params?.protocolVersion) ? frame.params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: bridge.name, version: '1.0.0' } });
  if (frame.method === 'ping') return answer({});
  if (frame.method === 'tools/list') {
    try { return answer({ tools: await bridge.listTools() }); }
    catch (error) { return { jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: error instanceof Error ? error.message : 'Tools are unavailable.' } }; }
  }
  if (frame.method === 'tools/call') {
    try {
      const name = frame.params?.name;
      if (typeof name !== 'string') throw new Error('A tool name is required.');
      const args = frame.params?.arguments ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be an object.');
      const value = await bridge.callTool(name, args);
      return answer({ content: [{ type: 'text', text: JSON.stringify(value) ?? 'null' }] });
    } catch (error) { return answer({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool failed.' }] }); }
  }
  return { jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not found' } };
}

/** One message's size limit, the web's for a todo tools request: a message the bridge takes, the web takes too. */
export const MAX_MCP_INPUT = 4 * 1024 * 1024;
/** Past this a message is not read at all; up to it, one too large is answered as such and the server goes on. */
export const MAX_MCP_READ = 4 * MAX_MCP_INPUT;
export function tooLarge(frame: unknown): RpcReply {
  const id = (frame as { id?: unknown } | null)?.id;
  return { jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code: -32600, message: 'The request is too large; send fewer or shorter changes at a time.' } };
}

/** Newline-delimited JSON-RPC over stdio, as Claude Code and Codex speak to local MCP servers. */
export async function serveToolBridge(bridge: ToolBridge, input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  const respond = (value: unknown) => output.write(JSON.stringify(value) + '\n');
  let buffer = '';
  for await (const chunk of input) {
    buffer += chunk.toString();
    if (Buffer.byteLength(buffer) > MAX_MCP_READ) throw new Error('MCP input is too large.');
    let end: number;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      let frame: unknown;
      try { frame = JSON.parse(line); } catch { respond({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); continue; }
      const reply = Buffer.byteLength(line) > MAX_MCP_INPUT ? tooLarge(frame) : await answerRpc(bridge, frame);
      if (reply) respond(reply);
    }
  }
}

/**
 * How long after a call was first made it may still be made to the next worker: more than replacing one takes, and less
 * than any provider's own limit for a call.
 */
const REPLACED_WITHIN_MS = 50_000;
const PACE = { wait: () => new Promise<void>(resolve => { setTimeout(resolve, 200); }), now: () => Date.now() };

/** Nobody listens at the worker's socket, though one runs that is starting or leaving, or has just named the next one. */
async function workerExpected(runtime: string, now: number): Promise<boolean> {
  // best-effort: a lock that cannot be read names no worker, and the call fails as it does without Tower
  if (await lockHeld(runtime).catch(() => false)) return true;
  const handoff = await readHandoff(runtime);
  return handoff !== undefined && now - Date.parse(handoff.at) < REPLACED_WITHIN_MS;
}

/**
 * Sends one tool request to the execution worker with this server's capability. The capability comes
 * from the environment the worker gave this process; the worker's own RPC credential is never read.
 * While the worker is being replaced the request is sent again, but only one no worker has taken: its connection was
 * never made, or the worker said it takes nothing more (503). `pace` is a test's own time.
 */
export async function callWorkerTools(stateDir: string, capability: string | undefined, body: Record<string, unknown>, pace = PACE): Promise<unknown> {
  if (!capability || !/^[a-f\d]{64}$/.test(capability)) throw new Error('This tool server was started without a Tower capability. Tower tools are available only in turns Tower starts.');
  const paths = await runnerPaths(stateDir);
  const payload = JSON.stringify(body);
  /** The worker's answer; undefined when it is leaving, `absent` when there was none to ask. */
  const send = () => new Promise<{ result?: unknown; error?: { message: string } } | undefined>((resolve, reject) => {
    // A connection of its own each time: one to a worker that has left is never reused for the next call.
    const req = request({ socketPath: paths.socket, method: 'POST', path: '/mcp', agent: false, headers: { authorization: `Capability ${capability}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
      if (res.statusCode === 503) { res.resume(); resolve(undefined); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_RPC_BYTES) res.destroy(new Error('Tool response too large.')); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('Invalid Tower tool response.')); } });
    });
    req.setTimeout(60_000, () => req.destroy(new Error('Tool delivery is uncertain. No automatic retry was made; check the same requestKey before sending again.')));
    req.on('error', error => reject(Object.assign(new Error('Tower connection failed. The operation was not retried; check before trying again.'), { absent: ['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '') })));
    req.end(payload);
  });
  const notBack = () => new Error('Tower is being replaced and did not come back in time. Nothing was carried out; try again.');
  const started = pace.now();
  for (let again = false; ; again = true) {
    if (again) {
      await pace.wait();
      if (pace.now() - started >= REPLACED_WITHIN_MS) throw notBack();
    }
    const reply = await send().catch(async (error: Error & { absent?: boolean }) => {
      if (!error.absent) throw error;
      if (!await workerExpected(paths.runtime, pace.now())) throw again ? notBack() : error;
      return undefined;
    });
    if (reply?.error) throw new Error(reply.error.message);
    if (reply) return reply.result;
  }
}

/**
 * Sends one tool request to this computer's Tower web with a standing key (`TodoKey`), for tools whose data the web
 * keeps (the todos). The web is looked for through the state directory's lock on every request, so a restart that
 * moved it is followed. A request is never sent twice: only a refused connection tries the next candidate, and an
 * answer lost after sending is reported as uncertain. `live` is asked right before sending: a turn stopped while the web
 * was looked for sends nothing.
 */
export async function callWebTools(stateDir: string, path: string, key: string, body: Record<string, unknown>,
  ports: () => Promise<number[]> = async () => (await lockOwners(stateDir)).map(owner => owner.port), live: () => boolean = () => true): Promise<unknown> {
  const payload = JSON.stringify(body);
  const uncertain = () => new Error('Tower did not finish answering. The change may or may not have been made; read the todos before trying again.');
  const send = (port: number) => new Promise<{ status: number; reply: { result?: unknown; error?: { message?: string } } }>((resolve, reject) => {
    // A connection of its own each time: one the web stopped reading is never reused for the next call.
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, agent: false, headers: { authorization: `TodoKey ${key}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_RPC_BYTES) res.destroy(new Error('Tool response too large.')); else chunks.push(chunk); });
      res.on('error', () => reject(uncertain()));
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, reply: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { resolve({ status: res.statusCode ?? 0, reply: {} }); }
      });
    });
    // Shorter than any provider's own limit for a call, so the agent hears that the change is uncertain.
    const deadline = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 50_000);
    req.on('close', () => clearTimeout(deadline));
    // Only a connection that was never made is safe to try elsewhere; anything after sending may have been applied.
    req.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? Object.assign(new Error('refused'), { unreached: true }) : uncertain()));
    req.end(payload);
  });
  let refused = false;
  for (const port of [...new Set(await ports().catch(() => [] as number[]))]) {
    if (!live()) throw new Error('The turn that asked was stopped. Nothing was sent.');
    let answer: Awaited<ReturnType<typeof send>>;
    try { answer = await send(port); }
    catch (error) { if ((error as { unreached?: boolean }).unreached) continue; throw error; }
    // Another program, or another Tower whose key this is not: try the next one.
    if (answer.status === 403) { refused = true; continue; }
    if (answer.status === 404 || (!('result' in answer.reply) && !answer.reply.error)) continue;
    if (answer.reply.error) throw new Error(answer.reply.error.message ?? 'Tower refused the request.');
    return answer.reply.result;
  }
  throw new Error(refused ? 'Tower on this computer did not accept the todo tools key; it was changed after Tower started, and restarting Tower takes the new one.'
    : 'Agent Session Tower is not running on this computer, so the todos cannot be reached now.');
}
