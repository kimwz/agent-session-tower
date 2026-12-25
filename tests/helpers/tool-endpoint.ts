import { request } from 'node:http';
import type { HttpMcpServer, SessionMcpServer } from '../../server/runs/session-mcp.js';

/** An endpoint for tests that only look at which servers a turn gets: nothing listens there. */
export const NO_ENDPOINT = {
  server: (name: string, credential: string, toolPort = 1): HttpMcpServer => ({ url: `http://127.0.0.1:${toolPort}/mcp/${name}`, headers: { Authorization: `Bearer ${credential}` } }),
};

/** The credential a turn reaches one of Tower's own servers with. */
export function credentialOf(server: SessionMcpServer | undefined): string {
  if (!server || !('url' in server)) throw new Error('Not one of the worker\'s own servers.');
  return server.headers.Authorization!.slice('Bearer '.length);
}

export interface EndpointReply { status: number; headers: Record<string, string | string[] | undefined>; body: any }
/**
 * One HTTP request to a tool server, its JSON or event-stream answer read. `headers` replace the usual ones; undefined
 * leaves one out. `silentMs` gives up on a server that says nothing for so long; `taken` is told when the answer begins,
 * which for a call is before it is carried out.
 */
export function post(server: HttpMcpServer, body: unknown, { headers = {}, method = 'POST', silentMs = 0, taken }: { headers?: Record<string, string | undefined>; method?: string; silentMs?: number; taken?: () => void } = {}): Promise<EndpointReply> {
  const sent = Object.fromEntries(Object.entries({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...server.headers, ...headers }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new Promise((resolve, reject) => {
    const req = request(server.url, { method, agent: false, headers: sent }, res => {
      let text = '';
      taken?.();
      res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', reject).on('end', () => {
        const data = res.headers['content-type'] === 'text/event-stream' ? text.split('\n').find(line => line.startsWith('data: '))?.slice(6) : text;
        try { resolve({ status: res.statusCode!, headers: res.headers, body: data ? JSON.parse(data) : undefined }); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject).setTimeout(silentMs, () => req.destroy(new Error('No answer.')));
    req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
}

export const listTools = async (server: HttpMcpServer) => (await post(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools as Array<{ name: string }>;
/**
 * Whether this server still answers its credential. Once it has closed, its port may be another program's, which refuses,
 * answers something else or says nothing.
 */
export const stillServed = (server: HttpMcpServer) => post(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { silentMs: 2000 }).then(reply => Array.isArray(reply.body?.result?.tools), () => false);
/** A tool's own answer, or its error's words. */
export async function callTool(server: HttpMcpServer, name: string, args: Record<string, unknown> = {}, taken?: () => void): Promise<{ value?: any; error?: string }> {
  const { result } = (await post(server, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { taken })).body;
  return result.isError ? { error: result.content[0].text } : { value: JSON.parse(result.content[0].text) };
}
