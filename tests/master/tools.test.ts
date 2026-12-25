import { temporaryFixture, removeTemporaryFixture } from '../helpers/temporary.js';
import { initialModelSettings } from '../../shared/models.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMasterHost } from '../../server/master/host.js';
import { MasterClient } from '../../server/master/client.js';
import { masterBridge } from '../../server/master/mcp.js';
import { MasterTools } from '../../server/master/tools.js';
import { TowerClient } from '../../server/tower-tools/tower-client.js';
import type { MasterStreamEvent } from '../../shared/master.js';

const TOKEN = 'a'.repeat(64);
const SECRET = 'b'.repeat(64);

/** A web that answers like Tower's and notes what it was asked. */
async function fakeWeb(t: test.TestContext, remoteSettings?: unknown) {
  const seen: Array<{ method: string; path: string; headers: Record<string, string | string[] | undefined>; token?: string; caller?: string; body?: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    seen.push({ method: req.method!, path: req.url!, headers: req.headers, token: req.headers['x-agent-monitor-token'] as string, caller: req.headers['x-tower-master'] as string, ...(chunks.length ? { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) } : {}) });
    if (req.url?.endsWith('/v1/models.settings') && remoteSettings) { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result: { settings: remoteSettings } })); return; }
    if (req.method === 'POST' && req.url === '/api/sessions') { res.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify({ session: { id: 'claude:new' }, run: { id: 'run-new', sessionId: 'claude:new' } })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { port: (server.address() as { port: number }).port, seen };
}

test('the master\'s tools call Tower like a page, follow the work they start, and reach the owner\'s screen only where the master is shown', async t => {
  const web = await fakeWeb(t);
  const tower = new TowerClient(1_000);
  tower.setCredentials({ port: web.port, token: TOKEN, callerSecret: SECRET });
  const events: MasterStreamEvent[] = [];
  const started: string[] = [];
  let tools!: MasterTools;
  tools = new MasterTools({ tower, ackMs: 300, delegated: () => ({ name: 'delegated', columns: [], rows: [] }), started: async target => { started.push(target.local); },
    broadcast: event => { events.push(event); if (event.type === 'directive') setTimeout(() => tools.ack(event.directive.id, 'done'), 5); } });

  const read = await tools.call('tower_api', { method: 'GET', path: '/api/snapshot' }) as { state: string; body: unknown };
  assert.equal(read.state, 'succeeded');
  const created = await tools.call('tower_api', { method: 'POST', path: '/api/sessions', body: { provider: 'codex', cwd: '/work', prompt: 'fix it' } }) as { state: string };
  assert.equal(created.state, 'succeeded');
  assert.deepEqual(started, ['/api/sessions'], 'work a call started is followed');
  const post = web.seen.find(item => item.method === 'POST')!;
  assert.equal(post.token, TOKEN, 'a change carries the page token, like the owner\'s page');
  assert.equal((post.body as { modelRole?: string }).modelRole, 'master.worker');
  assert.equal(post.caller, SECRET, 'and the master\'s own budget marker');
  assert.match(String((await tools.call('tower_api', { method: 'GET', path: '/api/master' }) as { error: string }).error), /부를 수 없습니다/);
  assert.match(String((await tools.call('tower_api', { method: 'GET', path: '/api/../x' }) as { error: string }).error), /올바르지 않습니다/);

  // No page shows the master: nothing is shown anywhere.
  assert.equal((await tools.call('ui', { action: 'openSession', sessionId: 'claude:new' }) as { result: string }).result, 'no-page');
  tools.present('tab-0001');
  assert.deepEqual(await tools.call('ui', { action: 'openSession', sessionId: 'claude:new' }), { result: 'done' });
  const directive = events.find(event => event.type === 'directive');
  assert.equal(directive?.type === 'directive' && directive.directive.tabId, 'tab-0001');
  assert.match(String((await tools.call('ui', { action: 'openPanel', panel: 'nowhere' }) as { error: string }).error), /panel/);
  assert.match(String((await tools.call('nothing', {}) as { error: string }).error), /알 수 없는 도구/);
});

test('the master session\'s tools are its own, and each call is relayed to the running master host, never starting one', async t => {
  const stateDir = await temporaryFixture('tower-master-mcp-');
  const cleanup: Array<() => unknown> = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); await removeTemporaryFixture(stateDir); });
  const web = await fakeWeb(t);
  const client = new MasterClient({ stateDir, credentials: () => undefined, attachOnly: true });
  cleanup.push(() => client.dispose());
  const bridge = masterBridge(client);
  assert.deepEqual((await bridge.listTools() as Array<{ name: string }>).map(tool => tool.name), ['tower_api', 'tower_query', 'session_read', 'session_start', 'session_message', 'ui', 'master_reply', 'terminal_read']);
  // No host runs: the call says so, and none is started.
  await assert.rejects(bridge.callTool('tower_api', { method: 'GET', path: '/api/snapshot' }), /not running/);
  const host = await startMasterHost({ stateDir, idleMs: 60_000 });
  cleanup.push(() => host.close());
  const page = new MasterClient({ stateDir, credentials: () => ({ port: web.port, token: TOKEN, callerSecret: SECRET }) });
  cleanup.push(() => page.dispose());
  await page.call('hello');
  const answered = await bridge.callTool('tower_api', { method: 'GET', path: '/api/snapshot' }) as { body: { path: string } };
  assert.equal(answered.body.path, '/api/snapshot');
});

test('a failed report subscription preserves the accepted work and exposes a warning without replay', async t => {
  const web = await fakeWeb(t);
  const tower = new TowerClient(1_000);
  tower.setCredentials({ port: web.port, token: TOKEN, callerSecret: SECRET });
  const tools = new MasterTools({ tower, delegated: () => ({ name: 'delegated', columns: [], rows: [] }),
    started: async () => { throw new Error('Fixture persistence failure'); }, broadcast: () => {} });
  const answer = await tools.call('tower_api', { method: 'POST', path: '/api/sessions', body: { provider: 'codex', cwd: '/work', prompt: 'fix it' } }) as { state: string; trackingWarning?: string; body: { run: { id: string } } };
  assert.equal(answer.state, 'succeeded');
  assert.equal(answer.body.run.id, 'run-new');
  assert.match(answer.trackingWarning ?? '', /Do not resubmit/);
  assert.equal(web.seen.filter(request => request.method === 'POST').length, 1);
});


test('remote direct creation resolves the receiving role before sending, and an older remote gets no work', async t => {
  const settings = initialModelSettings();
  settings.roles['master.worker'] = { provider: 'claude', claude: { model: 'sonnet', effort: 'high' }, codex: { model: 'gpt-6.1-sol', effort: 'low' } };
  for (const supported of [true, false]) {
    const remote = structuredClone(settings);
    if (!supported) delete (remote.roles as Record<string, unknown>)['master.worker'];
    const web = await fakeWeb(t, remote);
    const tower = new TowerClient(1_000); tower.setCredentials({ port: web.port, token: TOKEN, callerSecret: SECRET });
    const tools = new MasterTools({ tower, delegated: () => ({ name: 'delegated', columns: [], rows: [] }), started: async () => {}, broadcast: () => {} });
    const result = await tools.call('tower_api', { method: 'POST', path: '/api/sessions', node: 'c'.repeat(32), body: { provider: 'codex', prompt: 'new', cwd: '/project' } }) as { error?: string };
    const sent = web.seen.filter(item => item.path.endsWith('/sessions'));
    if (!supported) { assert.match(result.error!, /지원하지/); assert.equal(sent.length, 0); }
    else {
      assert.equal(sent.length, 1);
      const invalid = await tools.call('tower_api', { method: 'POST', path: '/api/sessions', node: 'c'.repeat(32), body: { provider: null, prompt: 'new', cwd: '/project' } }) as { error?: string };
      assert.match(invalid.error!, /Invalid worker provider/);
      assert.equal(web.seen.filter(item => item.path.endsWith('/sessions')).length, 1);
      assert.deepEqual(sent[0].body, { provider: 'codex', prompt: 'new', cwd: '/project', model: 'gpt-6.1-sol', effort: 'low' });
    }
  }
});

test('master Auto Prompt variants get the selector but existing messages get no defaults', async t => {
  const web = await fakeWeb(t);
  const tower = new TowerClient(1_000); tower.setCredentials({ port: web.port, token: TOKEN, callerSecret: SECRET });
  const tools = new MasterTools({ tower, delegated: () => ({ name: 'delegated', columns: [], rows: [] }), started: async () => {}, broadcast: () => {} });
  for (const path of ['/api/auto-prompts', '/api/v1/autoPrompt.submit']) {
    await tools.call('tower_api', { method: 'POST', path, body: { prompt: 'work', model: 'explicit' } });
    assert.equal((web.seen.at(-1)!.body as any).modelRole, 'master.worker');
    assert.equal((web.seen.at(-1)!.body as any).model, 'explicit');
  }
  await tools.call('tower_api', { method: 'POST', path: '/api/sessions/codex:existing/messages', body: { prompt: 'continue' } });
  assert.deepEqual(web.seen.at(-1)!.body, { prompt: 'continue' });
});

test('the delegation tools are exactly their tower_api calls: followed and given master.worker like it', async t => {
  const web = await fakeWeb(t);
  const tower = new TowerClient(1_000); tower.setCredentials({ port: web.port, token: TOKEN, callerSecret: SECRET });
  const started: Array<{ local: string; body: unknown }> = [];
  const tools = new MasterTools({ tower, delegated: () => ({ name: 'delegated', columns: [], rows: [] }), started: async (target, body) => { started.push({ local: target.local, body }); }, broadcast: () => {} });
  const created = await tools.call('session_start', { cwd: '/work', prompt: 'fix it', title: '고치기', stray: 'dropped' }) as { state: string; body: { run: { id: string } } };
  assert.equal(created.state, 'succeeded');
  assert.equal(created.body.run.id, 'run-new');
  assert.deepEqual(web.seen.at(-1)!.body, { cwd: '/work', prompt: 'fix it', title: '고치기', modelRole: 'master.worker' });
  const sent = await tools.call('session_message', { sessionId: 'claude:abc', prompt: 'prod에 배포해 주세요' }) as { state: string };
  assert.equal(sent.state, 'succeeded');
  assert.deepEqual([web.seen.at(-1)!.method, web.seen.at(-1)!.path, web.seen.at(-1)!.body], ['POST', '/api/sessions/claude%3Aabc/messages', { prompt: 'prod에 배포해 주세요' }]);
  assert.deepEqual(started.map(item => item.local), ['/api/sessions', '/api/sessions/claude:abc/messages'], 'both are followed for their reports');
  assert.match(String((await tools.call('session_message', { sessionId: 'claude:abc' }) as { error: string }).error), /prompt/);
  assert.match(String((await tools.call('session_start', { prompt: 'x' }) as { error: string }).error), /cwd/);
  assert.match(String((await tools.call('session_message', { sessionId: '../x', prompt: 'x' }) as { error: string }).error), /올바르지|인코딩/);
  assert.equal(web.seen.filter(item => item.method === 'POST').length, 2, 'refused calls send nothing');
  // An issue master's reporting header goes with its local call; a joined computer gets the node's path and only the todo
  // that master works on, which this Tower's web hands over with the work.
  await tools.call('session_message', { sessionId: 'codex:x', prompt: 'go' }, { 'X-Tower-Caller-Run': 'issue-run' });
  assert.equal(web.seen.at(-1)!.headers['x-tower-caller-run'], 'issue-run');
  await tools.call('session_message', { sessionId: 'codex:x', prompt: 'go', node: 'c'.repeat(32) }, { 'X-Tower-Caller-Run': 'issue-run', 'X-Tower-Issue': 'task-a' });
  assert.equal(web.seen.at(-1)!.path, `/api/nodes/${'c'.repeat(32)}/sessions/codex%3Ax/messages`);
  assert.deepEqual([web.seen.at(-1)!.headers['x-tower-caller-run'], web.seen.at(-1)!.headers['x-tower-issue']], [undefined, 'task-a']);
  assert.match(String(web.seen.at(-1)!.headers['x-tower-request-id']), /^[a-f\d-]{36}$/, 'the work it hands over is known by this');
  assert.deepEqual(started.slice(-2).map(item => item.local), ['/api/sessions/codex:x/messages', '/api/sessions/codex:x/messages']);
});
