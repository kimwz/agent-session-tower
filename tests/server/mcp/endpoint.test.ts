import assert from 'node:assert/strict';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { openToolEndpoint } from '../../../server/mcp/endpoint.js';
import { MAX_MCP_INPUT, type ToolBridge } from '../../../server/mcp/stdio.js';
import type { HttpMcpServer } from '../../../server/runs/session-mcp.js';
import { callTool, listTools, post, stillServed } from '../../helpers/tool-endpoint.js';
import { until } from '../../helpers/until.js';

const CREDENTIAL = 'a'.repeat(64);
const CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } };

/** An endpoint with one server, `tower`, that echoes what a call sends unless the test answers it otherwise. */
async function fixture(t: TestContext, answer: ToolBridge['callTool'] = async (name, args) => ({ name, args }), keepAliveMs?: number) {
  const calls: string[] = [];
  const endpoint = await openToolEndpoint((server, credential) => server === 'tower' && credential === CREDENTIAL ? { name: 'tower', listTools: async () => [{ name: 'echo' }],
    callTool: (name, args) => { calls.push(name); return answer(name, args); } } : undefined, { keepAliveMs });
  t.after(() => endpoint.close());
  return { endpoint, server: endpoint.server('tower', CREDENTIAL), calls };
}

/** Sends one request and gives the answer as it comes in, before it is complete. */
function open(server: HttpMcpServer, body: unknown) {
  const seen = { status: 0, type: '', text: '', ended: false, req: undefined as unknown as ReturnType<typeof request> };
  seen.req = request(server.url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...server.headers } }, res => {
    seen.status = res.statusCode!; seen.type = String(res.headers['content-type']);
    res.setEncoding('utf8').on('data', chunk => { seen.text += chunk; }).on('end', () => { seen.ended = true; }).on('error', () => {});
  });
  seen.req.on('error', () => {}).end(JSON.stringify(body));
  return seen;
}

test('a turn’s server is a loopback address of its own, and speaks MCP one request at a time', async t => {
  const { server } = await fixture(t);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/tower$/);
  assert.deepEqual(server.headers, { Authorization: `Bearer ${CREDENTIAL}` });
  const hello = await post(server, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.deepEqual([hello.status, hello.body.result.serverInfo.name, hello.headers['mcp-session-id']], [200, 'tower', undefined]);
  assert.equal((await post(server, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual(await listTools(server), [{ name: 'echo' }]);
  assert.deepEqual(await callTool(server, 'echo', { text: 'hi' }), { value: { name: 'echo', args: { text: 'hi' } } });
});

test('nothing without the credential of that very server is answered, and no refusal starts a sign-in', async t => {
  const { endpoint, server, calls } = await fixture(t);
  const refused = async (label: string, target: HttpMcpServer, status: number, options?: Parameters<typeof post>[2], body: unknown = CALL) => {
    const reply = await post(target, body, options);
    assert.equal(reply.status, status, label);
    assert.equal(reply.headers['www-authenticate'], undefined, label);
    assert.equal(JSON.stringify([reply.body, reply.headers]).includes(CREDENTIAL), false, label);
  };
  await refused('no credential', server, 403, { headers: { Authorization: undefined } });
  await refused('a wrong one', endpoint.server('tower', 'b'.repeat(64)), 403);
  await refused('another scheme', server, 403, { headers: { Authorization: `Capability ${CREDENTIAL}` } });
  await refused('another server', endpoint.server('tower_secrets', CREDENTIAL), 403);
  await refused('no server', { ...server, url: server.url.replace('/mcp/tower', '/') }, 404);
  await refused('a page', server, 403, { headers: { Origin: 'http://127.0.0.1:8000' } });
  await refused('a page that hides its origin', server, 403, { headers: { Origin: 'null' } });
  await refused('a page’s own fetch', server, 403, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  await refused('a name that was pointed here', server, 403, { headers: { Host: `rebound.example:${new URL(server.url).port}` } });
  await refused('localhost by name', server, 403, { headers: { Host: `localhost:${new URL(server.url).port}` } });
  await refused('another port', server, 403, { headers: { Host: '127.0.0.1:1' } });
  await refused('a stream', server, 405, { method: 'GET' }, '');
  await refused('the end of a session', server, 405, { method: 'DELETE' }, '');
  await refused('a form', server, 415, { headers: { 'content-type': 'text/plain' } });
  await refused('broken JSON', server, 400, {}, '{');
  assert.deepEqual(calls, []);
});

test('a request whose turn ends while it comes in is refused, not carried out', async t => {
  let live = true, asked = 0;
  const calls: string[] = [];
  const endpoint = await openToolEndpoint(() => { asked++; return live ? { name: 'tower', listTools: async () => [], callTool: async name => { calls.push(name); return {}; } } : undefined; });
  t.after(() => endpoint.close());
  const { url, headers } = endpoint.server('tower', CREDENTIAL), body = JSON.stringify(CALL);
  let status: number | undefined;
  const req = request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, res => { status = res.statusCode; res.resume(); });
  req.write(body.slice(0, 10));
  await until(() => asked === 1);
  live = false;
  req.end(body.slice(10));
  await until(() => status !== undefined);
  assert.deepEqual([status, calls], [403, []]);
});

test('a request past the size limit is told so, as over stdio, and the next one is served', async t => {
  const { server, calls } = await fixture(t);
  const reply = await post(server, { ...CALL, params: { name: 'echo', arguments: { text: 'x'.repeat(MAX_MCP_INPUT) } } });
  assert.deepEqual([reply.status, reply.body], [200, { jsonrpc: '2.0', id: 7, error: { code: -32600, message: 'The request is too large; send fewer or shorter changes at a time.' } }]);
  assert.deepEqual([(await callTool(server, 'echo')).error, calls], [undefined, ['echo']]);
});

test('a long call shows at once that it was taken, keeps its connection awake and answers when it is done', async t => {
  let answer!: (value: unknown) => void;
  const { server, calls } = await fixture(t, () => new Promise(resolve => { answer = resolve; }), 5);
  const seen = open(server, CALL);
  await until(() => seen.text.split(': working\n\n').length > 3);
  assert.deepEqual([seen.status, seen.type, seen.ended, calls], [200, 'text/event-stream', false, ['echo']]);
  // Another request is served meanwhile.
  assert.deepEqual(await listTools(server), [{ name: 'echo' }]);
  answer({ done: true });
  await until(() => seen.ended);
  assert.deepEqual(JSON.parse(seen.text.split('data: ')[1]!), { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: '{"done":true}' }] } });
});

test('a client that goes away during a call loses only the answer', async t => {
  let answer!: (value: unknown) => void;
  let finished = false;
  const { server } = await fixture(t, async name => { if (name !== 'echo') return 'next'; await new Promise(resolve => { answer = resolve; }); finished = true; return {}; }, 5);
  const seen = open(server, CALL);
  await until(() => seen.text.includes('working'));
  seen.req.destroy();
  answer({});
  await until(() => finished);
  assert.deepEqual(await callTool(server, 'other'), { value: 'next' });
});

test('closing the endpoint ends the calls under way and serves nothing after', async t => {
  const { endpoint, server } = await fixture(t, () => new Promise(() => {}), 5);
  const seen = open(server, CALL);
  let closed = false;
  seen.req.once('close', () => { closed = true; });
  await until(() => seen.text.includes('working'));
  await endpoint.close();
  await until(() => closed);
  assert.equal(seen.ended, false);
  assert.equal(await stillServed(server), false);
});
