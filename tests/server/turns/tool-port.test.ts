import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { CapabilityRegistry } from '../../../server/api/mcp.js';
import { openToolEndpoint } from '../../../server/mcp/endpoint.js';
import { openToolPort } from '../../../server/turns/tool-port.js';
import { callTool, post } from '../../helpers/tool-endpoint.js';
import { until } from '../../helpers/until.ts';

/** A worker's tool server: every call waits there until the test answers it. */
async function worker(t: TestContext, name: string) {
  const calls: Array<{ body: string; res: ServerResponse; left: boolean }> = [];
  const server: Server = createServer((req, res) => {
    const call = { body: '', res, left: false };
    res.once('close', () => { call.left = !res.writableFinished; });
    req.setEncoding('utf8').on('data', chunk => { call.body += chunk; }).on('end', () => { calls.push(call); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  t.after(close);
  return { port: (server.address() as AddressInfo).port, calls, close, answer: (at: number) => calls[at]!.res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ by: name })) };
}
async function opened(t: TestContext, holdMs?: number) {
  const tools = await openToolPort(holdMs);
  t.after(() => tools.close());
  return { tools, call: (id: number) => post({ url: `http://127.0.0.1:${tools.port}/mcp/tower`, headers: {} }, { id }) };
}

test('a call under way ends on the worker that took it; new ones wait and reach the next worker', async t => {
  const { tools, call } = await opened(t);
  const first = await worker(t, 'first'), second = await worker(t, 'second');
  tools.serve(first.port);
  const under = call(1);
  await until(() => first.calls.length === 1);
  tools.serve(null);
  const next = [call(2), call(3)];
  await until(() => tools.waiting() === 2);
  first.answer(0);
  assert.deepEqual((await under).body, { by: 'first' });
  assert.equal(tools.waiting(), 2);
  tools.serve(second.port);
  await until(() => second.calls.length === 2);
  second.answer(0); second.answer(1);
  assert.deepEqual((await Promise.all(next)).map(reply => reply.body), [{ by: 'second' }, { by: 'second' }]);
  assert.deepEqual(second.calls.map(item => JSON.parse(item.body).id).sort(), [2, 3]);
  assert.equal(first.calls.length, 1);
});

test('a worker that ended without a word: new calls wait, the one it had is cut off', async t => {
  const { tools, call } = await opened(t);
  const crashed = await worker(t, 'crashed'), next = await worker(t, 'next');
  tools.serve(crashed.port);
  const lost = call(1);
  await until(() => crashed.calls.length === 1);
  const failed = assert.rejects(lost);
  await crashed.close();
  await failed;
  const waits = call(2);
  await until(() => tools.waiting() === 1);
  tools.serve(next.port);
  await until(() => next.calls.length === 1);
  next.answer(0);
  assert.deepEqual((await waits).body, { by: 'next' });
});

test('a connection still being made to a worker that does not serve any more is dropped, and nothing was sent over it', async t => {
  const { tools, call } = await opened(t);
  const before = await worker(t, 'before'), after = await worker(t, 'after');
  const held = call(1);
  await until(() => tools.waiting() === 1);
  tools.serve(before.port);
  tools.serve(after.port);
  await until(() => before.calls.length + after.calls.length === 1);
  after.answer(0);
  assert.deepEqual((await held).body, { by: 'after' });
  assert.equal(before.calls.length, 0);
});

test('past the limit a call is answered 503, and one whose caller left is never done', async t => {
  const short = await opened(t, 1);
  assert.equal((await short.call(1)).status, 503);
  const { tools } = await opened(t), next = await worker(t, 'next');
  const caller = connect(tools.port, '127.0.0.1');
  caller.write('POST /mcp/tower HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}');
  await until(() => tools.waiting() === 1);
  caller.destroy();
  await until(() => tools.waiting() === 0);
  tools.serve(next.port);
  const other = post({ url: `http://127.0.0.1:${tools.port}/mcp/tower`, headers: {} }, { id: 'other' });
  await until(() => next.calls.length === 1);
  next.answer(0);
  await other;
  assert.deepEqual(next.calls.map(item => JSON.parse(item.body)), [{ id: 'other' }]);
});

test("the worker's own tool endpoint is served through it, also a call that outlives the worker's turn at the port", async t => {
  const credential = 'c'.repeat(64), { tools } = await opened(t);
  let finish = () => {};
  const asked: string[] = [];
  const bridge = { name: 'tower', listTools: async () => [], callTool: async (name: string) => { asked.push(name); await new Promise<void>(resolve => { finish = resolve; }); return { done: true }; } };
  const endpoint = await openToolEndpoint((_server, given) => given === credential ? bridge : undefined, { keepAliveMs: 1 });
  t.after(() => endpoint.close());
  tools.serve(endpoint.port);
  const answer = callTool(endpoint.server('tower', credential, tools.port), 'slow');
  await until(() => asked.length === 1);
  // How a worker hands over: new calls are held at the port, and it waits for those it took.
  tools.serve(null);
  assert.equal(await endpoint.settled(1), false);
  const settled = endpoint.settled(60_000);
  finish();
  assert.deepEqual((await answer).value, { done: true });
  assert.equal(await settled, true);
});

test('a turn keeps its address and its credential across workers, and a call made between them is carried out once', async t => {
  const { tools } = await opened(t), asked: string[] = [];
  const next = async (name: string) => {
    const registry = new CapabilityRegistry();
    const endpoint = await openToolEndpoint((_server, credential) => registry.usable(credential) && { name: 'tower', listTools: async () => [], callTool: async tool => { asked.push(`${name} ${tool}`); return { by: name }; } });
    t.after(() => endpoint.close());
    return { registry, endpoint };
  };
  const first = await next('first'), second = await next('second');
  const capability = { kind: 'owner-run', runId: 'one', sessionId: 'claude:one' } as const;
  const server = first.endpoint.server('tower', first.registry.issue(capability), tools.port);
  tools.serve(first.endpoint.port);
  assert.deepEqual((await callTool(server, 'before')).value, { by: 'first' });
  tools.serve(null);
  assert.equal(await first.endpoint.settled(60_000), true);
  const between = callTool(server, 'between');
  await until(() => tools.waiting() === 1);
  second.registry.restore(JSON.parse(JSON.stringify(first.registry.ofRun('one'))));
  second.endpoint.through(tools.port);
  tools.serve(second.endpoint.port);
  assert.deepEqual((await between).value, { by: 'second' });
  assert.deepEqual(asked, ['first before', 'second between']);
});

test('a worker learns that the caller of a call under way has left', async t => {
  const { tools } = await opened(t), only = await worker(t, 'only');
  tools.serve(only.port);
  const caller = connect(tools.port, '127.0.0.1');
  caller.write('POST /mcp/tower HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}');
  await until(() => only.calls.length === 1);
  caller.resetAndDestroy();
  await until(() => only.calls[0]!.left);
});
