import '../../helpers/skip-fsync.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Server as NetServer } from 'node:net';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { HEALTH_APPLICATION_ID } from '../../../shared/app-identity.js';
import type { Run, Session } from '../../../shared/types.js';
import { CapabilityRegistry, callerDelegation } from '../../../server/api/mcp.js';
import { sessionToolsKey, startSessionsMcp } from '../../../server/api/session-tools.js';
import type { TowerApi } from '../../../server/api/tower-api.js';
import { heldByTurn } from '../../../server/api/turn-tools.js';
import { acquireStateLock } from '../../../server/instance/state-lock.js';
import { HEARTBEAT_TOOLS } from '../../../server/master/heartbeat-tools.js';
import { MASTER_TOOLS } from '../../../server/master/tools.js';
import { startOwnerMcp } from '../../../server/owner-mcp/tools.js';
import type { HttpMcpServer, RunTools } from '../../../server/runs/session-mcp.js';
import { RemoteExclusionStore } from '../../../server/remote/exclusions.js';
import { DurableRunManager } from '../../../server/runs/durable-runner.js';
import { startRunnerHost, type RunnerHostOptions } from '../../../server/runs/worker-host.js';
import { SECRET_TOOLS } from '../../../server/secrets/runtime.js';
import type { SessionService } from '../../../server/sessions/service.js';
import { startSlackMcp, startTowerMcp } from '../../../server/slack/mcp-bridge.js';
import { startTodosMcp, todoToolsKey } from '../../../server/todo/agent-mcp.js';
import { TODO_TOOLS_PATH } from '../../../server/todo/agent-tools.js';
import { callTool, credentialOf, listTools, post, stillServed } from '../../helpers/tool-endpoint.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { currentStorage } from '../../helpers/current-storage.js';
import { until } from '../../helpers/until.js';
import { importFixtureRuns, RunManager } from '../runs/sql-fixture.js';

const WORKFLOW = '11111111-1111-4111-8111-111111111111';
const THREAD = { teamId: 'T0TEAM', channel: 'C0CHANNEL', threadTs: '1792746520.260769' };
const session = (id: string, cwd = '/project'): Session => ({ id, nativeId: id.split(':')[1]!, provider: 'codex', title: 'Mine', cwd, project: 'project', status: 'idle', statusReason: '',
  createdAt: '', updatedAt: '', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true });

/**
 * A worker as it serves turns: its real endpoint and tool resolver over a run registry the test fills. Slack, GitHub and
 * the secret broker answer with what they were asked.
 */
async function worker(t: TestContext, exclusions?: (stateDir: string) => Promise<RemoteExclusionStore>) {
  const stateDir = await temporaryFixture('tower-turn-tools-');
  const storage = await currentStorage(stateDir, { initialize: false });
  await importFixtureRuns(storage);
  const runs = new RunManager({ stateDir, storage, getSession: () => undefined, refreshSessions: async () => {}, pollMs: 60_000, findExecutable: async () => undefined });
  await runs.start();
  const records: Run[] = [], processes = new Set<string>(), handedOver = new Map<string, string>();
  let resolve!: (run: Run, target: Session) => RunTools;
  runs.servingRun = id => records.find(run => run.id === (handedOver.get(id) ?? id));
  runs.holdsProcess = id => processes.has(handedOver.get(id) ?? id);
  runs.setRunToolResolver = resolver => { resolve = resolver; };
  const capabilities = new CapabilityRegistry(heldByTurn(runs));
  const asked: unknown[] = [];
  const echo = (service: string) => async (...args: unknown[]) => { asked.push([service, ...args]); return { service }; };
  const options = { stateDir, runs, capabilities, sessions: Object.assign(new EventEmitter(), { list: () => [] }) as unknown as SessionService,
    api: { call: echo('api'), toolOperations: async () => undefined, heartbeatBlocked: () => false } as unknown as TowerApi,
    slack: { on: () => undefined, off: () => undefined, sessionWorkflow: (id: string) => id === 'codex:slack' ? WORKFLOW : undefined, sessionThread: (id: string) => id === 'codex:slack' ? THREAD : undefined, tool: echo('slack'), coordinatorSessionIds: () => [] },
    github: { sessionWorkflow: (id: string) => id === 'codex:github' ? 'github-1' : undefined, tool: echo('github'), coordinatorSessionIds: () => [] },
    ...(exclusions ? { exclusions: await exclusions(stateDir) } : {}),
    secrets: { initialized: () => true, subject: () => ({ mode: 'owner' }), authorizeCapability: async () => {}, publicChain: () => undefined, tool: echo('secrets') } } as unknown as RunnerHostOptions;
  const host = await startRunnerHost(options);
  let closed: Promise<void> | undefined;
  const close = () => closed ??= host.close();
  t.after(async () => { await close(); await runs.close(); await storage.close(); await removeTemporaryFixture(stateDir); });
  /** A turn whose provider runs, with the servers it was given. */
  const turn = (target: Session, patch: Partial<Run> = {}) => {
    const run: Run = { id: `run-${records.length + 1}`, sessionId: target.id, prompt: '', status: 'running', createdAt: '', output: '', origin: { kind: 'owner' }, ...patch };
    records.push(run); processes.add(run.id);
    const tools = resolve(run, target);
    if (tools.towerTools) run.towerTools = tools.towerTools;
    return { run, tools, server: (name: string) => { const found = tools.servers?.[name]; assert.ok(found && 'url' in found, name); return found as HttpMcpServer; } };
  };
  /** Its provider process is gone. */
  const end = (run: Run) => { run.status = 'completed'; processes.delete(run.id); };
  return { stateDir, capabilities, records, asked, turn, end, close, options, handedOver, servingRun: (id: string) => runs.servingRun(id) };
}
const master = (stateDir: string) => session('claude:master', join(stateDir, 'master-session'));

/** What a tool server started as a program answers to the same requests, over stdio. */
async function overStdio(start: (input: Readable, output: Writable) => Promise<void>, frames: unknown[]) {
  let text = '';
  await start(Readable.from(frames.map(frame => `${JSON.stringify(frame)}\n`)), new Writable({ write(chunk, _encoding, done) { text += chunk; done(); } }));
  return text.trim().split('\n').map(line => JSON.parse(line));
}

/**
 * A web of this state directory, found the way tool servers find it; `answer` gives each request's reply. While `restarting`
 * it is not found. The page token from before is refused from then on, whenever a request with it is read, as the next web does.
 */
async function web(t: TestContext, stateDir: string, answer: (path: string, headers: Record<string, unknown>, body: any) => unknown) {
  let restarts = 0;
  const token = () => String(restarts).padStart(64, 'e');
  const state = { down: false, set restarting(down: boolean) { state.down = down; if (down) restarts++; } };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (state.down || (req.headers['x-agent-monitor-token'] ?? token()) !== token()) { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '연결 인증이 만료되었습니다.' })); return; }
    const reply = req.url === '/api/health' ? { ok: true, application: HEALTH_APPLICATION_ID } : req.url === '/api/bootstrap' ? { token: token() }
      : answer(req.url!, req.headers, chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const release = await acquireStateLock(stateDir, (server.address() as { port: number }).port);
  t.after(async () => { await release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return state;
}

test('every server the worker gives a turn answers like the program it replaces', async t => {
  const f = await worker(t);
  await todoToolsKey(f.stateDir);
  f.capabilities.grant(await sessionToolsKey(f.stateDir), { kind: 'session-reader' });
  const own = f.turn(session('codex:mine')), slack = f.turn(session('codex:slack')), github = f.turn(session('codex:github'));
  const frames = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }];
  const withCapability = (server: HttpMcpServer, start: typeof overStdio extends (start: infer S, ...rest: any[]) => any ? S : never) => async (input: Readable, output: Writable) => {
    const previous = process.env.TOWER_MCP_CAPABILITY; process.env.TOWER_MCP_CAPABILITY = credentialOf(server);
    try { await start(input, output); } finally { if (previous === undefined) delete process.env.TOWER_MCP_CAPABILITY; else process.env.TOWER_MCP_CAPABILITY = previous; }
  };
  const programs: [HttpMcpServer, (input: Readable, output: Writable) => Promise<void>][] = [
    [own.server('tower'), withCapability(own.server('tower'), (input, output) => startTowerMcp(f.stateDir, input, output))],
    [github.server('tower_github'), withCapability(github.server('tower_github'), (input, output) => startTowerMcp(f.stateDir, input, output))],
    [slack.server('tower_slack'), withCapability(slack.server('tower_slack'), (input, output) => startSlackMcp(f.stateDir, WORKFLOW, input, output))],
    [own.server('tower_sessions'), (input, output) => startSessionsMcp(f.stateDir, input, output)],
    [own.server('tower_todos'), (input, output) => startTodosMcp(f.stateDir, input, output)],
    [own.server('tower_local'), (input, output) => startOwnerMcp(f.stateDir, input, output, '/project')],
  ];
  for (const [server, start] of programs) {
    const expected = await overStdio(start, frames);
    assert.ok(expected[1].result.tools.length, server.url);
    assert.deepEqual([(await post(server, frames[0])).body, (await post(server, frames[1])).body], expected, server.url);
  }
  // These two read their program's own stdin, so their lists are compared with what it answers from.
  assert.deepEqual(await listTools(own.server('tower_secrets')), JSON.parse(JSON.stringify(SECRET_TOOLS)));
  assert.deepEqual(await listTools(f.turn(master(f.stateDir)).server('tower_master')), JSON.parse(JSON.stringify(MASTER_TOOLS)));
  const heartbeat = f.turn(master(f.stateDir), { origin: { kind: 'agent' }, heartbeat: { targets: [{ sessionId: 'codex:x' }] } as unknown as Run['heartbeat'] });
  assert.deepEqual(Object.keys(heartbeat.tools.servers!).sort(), ['tower_master', 'tower_secrets']);
  assert.deepEqual(await listTools(heartbeat.server('tower_master')), JSON.parse(JSON.stringify(HEARTBEAT_TOOLS)));
});

test('a call reaches the service of its own turn, bound as its credential says', async t => {
  const f = await worker(t);
  const own = f.turn(session('codex:mine')), slack = f.turn(session('codex:slack')), github = f.turn(session('codex:github'));
  const thread = await listTools(slack.server('tower_slack')).then(tools => tools.find(tool => tool.name === 'slack_thread')!.name);
  assert.deepEqual(await callTool(slack.server('tower_slack'), thread), { value: { service: 'slack' } });
  const reply = (await listTools(github.server('tower_github')))[0]!.name;
  assert.deepEqual(await callTool(github.server('tower_github'), reply, { a: 1 }), { value: { service: 'github' } });
  assert.deepEqual(await callTool(own.server('tower_secrets'), 'secrets_list'), { value: { service: 'secrets' } });
  assert.deepEqual(await callTool(own.server('tower_sessions'), 'sessions_list', { limit: 1 }), { value: { service: 'api' } });
  assert.deepEqual(await callTool(own.server('tower'), 'sessions_list', { limit: 2 }), { value: { service: 'api' } });
  assert.deepEqual(f.asked.slice(0, 3), [['slack', WORKFLOW, thread, {}], ['github', 'github-1', reply, { a: 1 }], ['secrets', { kind: 'secret-run', runId: own.run.id, sessionId: 'codex:mine' }, 'secrets_list', {}]]);
  assert.deepEqual((f.asked as unknown[][]).slice(3).map(item => item.slice(1, 4)), [['sessions.list', { limit: 1 }, { kind: 'agent', via: 'mcp' }],
    ['sessions.list', { limit: 2 }, { kind: 'agent', via: 'mcp', sessionId: 'codex:mine', runId: own.run.id }]]);
  assert.match((await callTool(own.server('tower_sessions'), 'triggers_create')).error!, /Unknown session tool/, 'nothing but the lookups');
});

test('a credential opens one server, for a turn that was given it, until the turn’s process has ended', async t => {
  const f = await worker(t);
  const key = await sessionToolsKey(f.stateDir);
  f.capabilities.grant(key, { kind: 'session-reader' });
  const own = f.turn(session('codex:mine')), agent = f.turn(session('codex:mine'), { origin: { kind: 'agent' } });
  const names = ['tower', 'tower_github', 'tower_local', 'tower_master', 'tower_secrets', 'tower_sessions', 'tower_slack', 'tower_todos'];
  const at = (name: string, credential: string): HttpMcpServer => ({ url: own.server('tower').url.replace(/tower$/, name), headers: { Authorization: `Bearer ${credential}` } });
  const opened = async (credential: string) => {
    const status = await Promise.all(names.map(async name => [name, (await post(at(name, credential), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status] as const));
    assert.ok(status.every(([, code]) => code === 200 || code === 403));
    return status.filter(([, code]) => code === 200).map(([name]) => name);
  };
  for (const name of ['tower', 'tower_local', 'tower_secrets', 'tower_sessions', 'tower_todos']) assert.deepEqual(await opened(credentialOf(own.server(name))), [name]);
  assert.deepEqual(await opened(key), [], 'the standing key is for programs Tower did not start');
  assert.deepEqual(await opened(agent.tools.env!.TOWER_CALLER_CAPABILITY!), [], 'a turn without the owner’s tools only reports with its credential');
  f.end(own.run);
  for (const name of ['tower', 'tower_local', 'tower_secrets', 'tower_sessions', 'tower_todos']) assert.deepEqual(await opened(credentialOf(own.server(name))), [], name);
  assert.deepEqual(await opened(credentialOf(agent.server('tower_todos'))), ['tower_todos'], 'another turn goes on');
});

test('a turn that outlives its worker keeps its credentials with the next one, each opening what it opened', async t => {
  const f = await worker(t), next = await worker(t);
  const own = f.turn(session('codex:mine')), slack = f.turn(session('codex:slack')), other = f.turn(session('codex:mine'));
  const names = Object.keys(own.tools.servers!).filter(name => 'url' in own.tools.servers![name]!);
  assert.deepEqual(names.sort(), ['tower', 'tower_local', 'tower_secrets', 'tower_sessions', 'tower_todos']);
  // The next worker's endpoint is another, and its own turn's servers are only used for their addresses.
  const there = next.turn(session('codex:unrelated'), { id: 'run-there' });
  const opened = async (credential: string) => (await Promise.all(names.map(async name => [name, (await post({ url: there.server(name).url, headers: { Authorization: `Bearer ${credential}` } }, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status] as const)))
    .filter(([, code]) => code === 200).map(([name]) => name);
  // What the host keeps for the turn: nothing of another turn, and it survives being sent as JSON.
  const kept = JSON.parse(JSON.stringify(f.capabilities.ofRun(own.run.id))) as unknown;
  assert.ok(![credentialOf(other.server('tower')), credentialOf(slack.server('tower_slack'))].some(token => JSON.stringify(kept).includes(token)));
  const run = { ...own.run };
  next.records.push(run);
  for (const name of names) assert.deepEqual(await opened(credentialOf(own.server(name))), [], 'not known yet');
  next.capabilities.restore(kept);
  for (const name of names) assert.deepEqual(await opened(credentialOf(own.server(name))), [name]);
  assert.deepEqual(callerDelegation(next.capabilities, next.servingRun, own.tools.env!.TOWER_CALLER_CAPABILITY!).parentRunId, run.id);
  assert.equal(next.capabilities.issue({ kind: 'owner-run', runId: run.id, sessionId: run.sessionId }), credentialOf(own.server('tower')), 'one credential for one authority');
  assert.deepEqual(next.capabilities.ofRun(run.id), kept, 'and it can be handed on again');
  run.ownerStopped = true;
  for (const name of names) assert.deepEqual(await opened(credentialOf(own.server(name))), [], 'gone with the turn, as ever');
});

test('restored credentials widen nothing: what is not understood or already means something is left out', () => {
  const registry = new CapabilityRegistry(), standing = 'a'.repeat(64), known = registry.issue({ kind: 'todo-tools', runId: 'one', sessionId: 'codex:mine' });
  registry.grant(standing, { kind: 'session-reader' });
  const owner = { kind: 'owner-run', runId: 'two', sessionId: 'codex:mine' }, token = (index: number) => index.toString(16).padStart(64, '0');
  for (const nothing of [undefined, null, 'x', {}, [null, 'x', {}]]) registry.restore(nothing);
  registry.restore([{ token: known, capability: owner }, { token: standing, capability: owner }, { token: 'short', capability: owner },
    { token: token(1), capability: { kind: 'session-reader' } }, { token: token(2), capability: { ...owner, kind: 'later-kind' } }, { token: token(3), capability: { ...owner, sessionId: 1 } },
    // A limit a later version added: without knowing it, the credential would open more than it did.
    { token: token(4), capability: { ...owner, only: ['sessions_list'] } }, { token: token(5), capability: owner },
    { token: token(6), capability: { kind: 'todo-tools', runId: 'two', sessionId: 'codex:slack', slackThread: THREAD } }]);
  assert.deepEqual([known, standing, ...[1, 2, 3, 4, 5, 6].map(token)].map(item => registry.resolve(item)), [{ kind: 'todo-tools', runId: 'one', sessionId: 'codex:mine' }, { kind: 'session-reader' },
    undefined, undefined, undefined, undefined, owner, { kind: 'todo-tools', runId: 'two', sessionId: 'codex:slack', slackThread: THREAD }]);
  assert.deepEqual(registry.ofRun('three'), []);
});

test('a kept process’s credentials serve the run it serves now', async t => {
  const f = await worker(t);
  const first = f.turn(session('claude:mine'));
  // The run ended; its process stays for a server it started, then takes the next message.
  first.run.status = 'completed';
  assert.equal((await listTools(first.server('tower_todos'))).length > 0, true);
  assert.match((await callTool(first.server('tower'), 'sessions_list')).error!, /only during the turn/);
  const next: Run = { ...first.run, id: 'run-next', status: 'running' };
  f.records.push(next); f.handedOver.set(first.run.id, next.id);
  assert.deepEqual(await callTool(first.server('tower'), 'sessions_list'), { value: { service: 'api' } });
  assert.equal(((f.asked.at(-1) as unknown[])[3] as { runId: string }).runId, next.id);
  assert.deepEqual(callerDelegation(f.capabilities, f.servingRun, credentialOf(first.server('tower_local'))).parentRunId, next.id);
  next.status = 'completed';
  assert.equal((await post(first.server('tower'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 403, 'its process ended with it');
});

test('work a turn starts through tower_local records that turn as its parent, whichever turns call at the same time', async t => {
  const f = await worker(t);
  const headers: unknown[] = [];
  await web(t, f.stateDir, (path, sent) => {
    headers.push([path, sent['x-tower-agent'], sent['x-tower-run-capability'] !== undefined]);
    if (!path.endsWith('/messages')) return {};
    return { run: { id: 'child', delegation: callerDelegation(f.capabilities, f.servingRun, String(sent['x-tower-run-capability'])) } };
  });
  const turns = [f.turn(session('codex:one')), f.turn(session('codex:two'))];
  const started = await Promise.all(turns.map(turn => callTool(turn.server('tower_local'), 'tower_api', { method: 'POST', path: '/api/sessions/codex:child/messages', body: { prompt: 'work' } })));
  for (const [index, { value }] of started.entries()) {
    assert.deepEqual([value.state, value.tracking, value.body.run.delegation.parentRunId], ['succeeded', { state: 'linked' }, turns[index]!.run.id]);
  }
  await callTool(turns[0]!.server('tower_local'), 'tower_api', { method: 'GET', path: '/api/skills' });
  assert.deepEqual(headers.at(-1), ['/api/skills', 'local', false]);
});

test('a change that waits for the web is not sent once its turn has ended; another turn’s still is', async t => {
  const f = await worker(t);
  const sent: unknown[] = [];
  const tower = await web(t, f.stateDir, (path, _headers, body) => { if (body) sent.push([path, body]); return {}; });
  const ended = f.turn(session('codex:one')), goes = f.turn(session('codex:two')), stopped = f.turn(session('codex:three'));
  let taken = 0;
  const save = (turn: typeof ended, name: string) => callTool(turn.server('tower_local'), 'tower_api', { method: 'POST', path: '/api/groups', body: { name } }, () => { taken++; });
  assert.equal((await save(ended, 'before')).value.state, 'succeeded');
  tower.restarting = true;
  const waiting = [save(ended, 'ended'), save(goes, 'goes'), save(stopped, 'stopped')];
  await until(() => taken === 4);
  f.end(ended.run);
  stopped.run.status = 'cancelled'; // Its process is still on its way out.
  tower.restarting = false;
  assert.deepEqual((await Promise.all(waiting)).map(answer => answer.value.state), ['not-admitted', 'succeeded', 'not-admitted']);
  assert.deepEqual(sent, [['/api/groups', { name: 'before' }], ['/api/groups', { name: 'goes' }]]);
});

test('work a stopped turn was still asking for is not taken, though its provider has not confirmed the stop', async t => {
  const f = await worker(t);
  let entered!: () => void, admit!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { admit = resolve; });
  f.options.api!.call = (async (_operation: string, _input: unknown, _caller: unknown, _key: unknown, internal: { validate(): void }) => {
    entered(); await gate; internal.validate(); return { accepted: true };
  }) as unknown as TowerApi['call'];
  const { run, server } = f.turn(session('codex:one'));
  const asked = callTool(server('tower'), 'autoPrompt_submit', { prompt: 'work', requestKey: 'one' });
  await preparing;
  run.ownerStopped = true; // Codex: the run stays `running` until the interrupt is confirmed.
  admit();
  assert.match(JSON.stringify(await asked), /lost its Tower authority/);
  assert.throws(() => callerDelegation(f.capabilities, f.servingRun, credentialOf(server('tower_local'))), { kind: 'forbidden', disposition: 'not-admitted' });
  assert.equal((await post(server('tower_todos'), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 403);
});

test('what a turn asks of a controlling Tower’s todo waits here for that Tower alone, its files from folders shared as it asks', async t => {
  const f = await worker(t, async stateDir => { const list = new RemoteExclusionStore(stateDir); await list.start(); return list; });
  const [controllerId, assignment] = ['c'.repeat(32), randomUUID()];
  const { run, server } = f.turn(session('codex:mine'), { id: randomUUID(), origin: { kind: 'owner', controllerId }, hostTodo: { assignment, todo: 'issue' } });
  assert.deepEqual((await listTools(server('tower_host_todo'))).map(tool => tool.name), ['host_todo_read', 'host_todo_comment']);
  const web = new DurableRunManager({ stateDir: f.stateDir });
  t.after(() => web.close());
  await web.start();
  const poll = async (controller: string) => ((await web.hostTodoCall('poll', [controller])) as { requests: { id: string }[] }).requests;
  const shot = join(f.stateDir, 'after.png');
  await writeFile(shot, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.alloc(16, 1)]));
  const asked = callTool(server('tower_host_todo'), 'host_todo_comment', { body: 'Done', files: [shot] });
  const [request] = await until(async () => { const waiting = await poll(controllerId); return waiting.length ? waiting : undefined; });
  assert.deepEqual(request, { id: request!.id, assignment, run: run.id, tool: 'host_todo_comment', body: 'Done', files: [{ name: 'after.png', mimeType: 'image/png', size: 32 }] }, 'it names no path of this computer');
  assert.deepEqual(await poll('d'.repeat(32)), [], 'another controlling Tower sees nothing of it');
  await assert.rejects(web.hostTodoCall('answer', ['d'.repeat(32), request!.id, { result: {} }]), /Nothing waits/);
  await assert.rejects(web.hostTodoCall('piece', ['d'.repeat(32), request!.id, 0, 0]), /Nothing waits/);
  await assert.rejects(web.hostTodoCall('piece', [controllerId, request!.id, 1, 0]), /names no such file/);
  assert.equal(((await web.hostTodoCall('piece', [controllerId, request!.id, 0, 0])) as { data: string }).data, (await readFile(shot)).toString('base64'));
  await web.hostTodoCall('answer', [controllerId, request!.id, { result: { commented: 'x' } }]);
  assert.deepEqual(await asked, { value: { commented: 'x' } });
  assert.deepEqual(await poll(controllerId), []);
  // The owner's page keeps the folder from other computers from now on; the worker has its own copy of that list.
  const page = new RemoteExclusionStore(f.stateDir);
  await page.start();
  await page.add(await realpath(f.stateDir));
  assert.match((await callTool(server('tower_host_todo'), 'host_todo_comment', { body: 'Done', files: [shot] })).error!, /not shared with other computers/);
  // A stopped turn's request is not handed over any more, though its provider has not confirmed the stop.
  const stopped = callTool(server('tower_host_todo'), 'host_todo_read');
  const { id } = await until(async () => (await poll(controllerId))[0]);
  run.ownerStopped = true;
  assert.deepEqual(await poll(controllerId), []);
  await assert.rejects(web.hostTodoCall('answer', [controllerId, id, { result: {} }]), /Nothing waits/);
  delete run.ownerStopped;
  await web.hostTodoCall('answer', [controllerId, id, { result: {} }]);
  await stopped;
});

test('no turn in a master’s folder gets the owner’s own tools, the folders below it included', async t => {
  const f = await worker(t);
  const given = (cwd: string) => { const { tools } = f.turn(session('codex:mine', cwd)); assert.equal(tools.towerTools, 'attached'); return 'tower_local' in tools.servers!; };
  assert.deepEqual(['master-session', 'master-session/below', 'todo-masters/task-1', 'todo-masters/task-1/below'].map(folder => given(join(f.stateDir, folder))), [false, false, false, false]);
  assert.equal(given('/project'), true);
});

test('tasks a Slack conversation’s turn adds link to its thread; another turn’s do not', async t => {
  const f = await worker(t);
  const key = await todoToolsKey(f.stateDir), seen: any[] = [];
  await web(t, f.stateDir, (path, sent, body) => { seen.push([path, sent.authorization === `TodoKey ${key}`, body]); return { result: { added: true } }; });
  for (const id of ['codex:slack', 'codex:mine']) assert.deepEqual(await callTool(f.turn(session(id)).server('tower_todos'), 'todos_add', { text: '회신' }), { value: { added: true } });
  assert.deepEqual(seen, [THREAD, undefined].map(slackThread => [TODO_TOOLS_PATH, true, { method: 'tools/call', name: 'todos_add', arguments: { text: '회신' }, ...(slackThread ? { origin: { slackThread } } : {}) }]));
});

test('the endpoint closes with the worker', async t => {
  const f = await worker(t);
  const server = f.turn(session('codex:mine')).server('tower_todos');
  assert.ok((await listTools(server)).length);
  await f.close();
  assert.equal(await stillServed(server), false);
});

test('a worker that cannot open the endpoint does not start, so no turn runs without its tools unnoticed', async t => {
  const f = await worker(t);
  await f.close();
  const listen = NetServer.prototype.listen;
  t.mock.method(NetServer.prototype, 'listen', function (this: NetServer, ...args: unknown[]) {
    if (args[1] !== '127.0.0.1') return (listen as (...args: unknown[]) => NetServer).apply(this, args);
    queueMicrotask(() => this.emit('error', Object.assign(new Error('no loopback port'), { code: 'EADDRNOTAVAIL' })));
    return this;
  });
  let given = false;
  (f.options.runs as RunManager).setRunToolResolver = () => { given = true; };
  await assert.rejects(startRunnerHost(f.options), /no loopback port/);
  assert.equal(given, false);
  t.mock.restoreAll();
  // It left nothing behind that would keep the next one out.
  await (await startRunnerHost(f.options)).close();
});
