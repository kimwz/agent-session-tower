import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { MASTER_FOLDER } from '../../../shared/master.js';
import { CapabilityRegistry } from '../../../server/api/mcp.js';
import { runToolResolver } from '../../../server/api/run-tools.js';
import { NO_ENDPOINT } from '../../helpers/tool-endpoint.js';
import { RunManager, fixtureDocuments, fixtureReplaceRuns, fixtureCommandError } from './sql-fixture.js';
import { canonical } from '../../../server/runs/storage-codec.js';
import { sha256 } from '../../../server/storage/rows.js';
import { savedText } from '../../helpers/row-writes.js';
import { RunsRepository } from '../../../server/runs/storage-repository.js';
import { AttachmentStore } from '../../../server/stores/attachments.js';
import { buildCreateArgs, buildResumeArgs } from '../../../server/runs/claude-args.js';
import { findExecutable } from '../../../server/providers/discovery.js';
import { nativeContextObservation } from '../../../server/sessions/context.js';
import type { Run, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';

const ID = '10000000-0000-4000-8000-000000000001';
const ID2 = '10000000-0000-4000-8000-000000000002';
type OpenCodexBridge = NonNullable<ConstructorParameters<typeof RunManager>[0]['openCodexBridge']>;
type CodexBridgeOptions = Parameters<OpenCodexBridge>[0];

function makeSession(cwd: string, overrides: Partial<Session> = {}): Session {
  return { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Runner fixture', cwd,
    project: 'fixture', status: 'completed', statusReason: 'Finished', createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...overrides };
}


async function fixture(options: { inheritedCaller?: string; permissionMode?: string; mode?: string; provider?: 'codex' | 'claude'; busy?: boolean; refreshError?: boolean; path?: string; shebang?: boolean; openCodexBridge?: OpenCodexBridge; resolveRunTools?: ConstructorParameters<typeof RunManager>[0]['resolveRunTools']; contextFrames?: unknown[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-monitor-runner-'));
  const script = join(directory, 'provider.mjs');
  await writeFile(script, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startCodexFixture } from ${JSON.stringify(new URL('./fixtures/provider-stdio.mjs', import.meta.url).href)};
writeFileSync(process.env.RECEIVED_PATH + '.env', JSON.stringify({ caller: process.env.TOWER_CALLER_CAPABILITY }));
let prompt = '';
process.stdin.setEncoding('utf8');
const claudeInput = process.argv.includes('-p');
if (claudeInput) createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (message.type === 'control_request' && message.request.subtype === 'initialize') process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{}}})+'\\n');
  else if (message.type === 'user') { prompt = line; processPrompt(); }
});
else startCodexFixture({defaultId:'${ID}',otherId:'${ID2}'});
function processPrompt() {
  const args = process.argv.slice(2);
  const id = args.find(value => /^10000000-/.test(value));
  const provider = args.includes('--resume') ? 'claude' : 'codex';
  const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
  writeFileSync(process.env.RECEIVED_PATH, JSON.stringify({prompt,args,cwd:process.cwd(),nested:process.env.CLAUDECODE}));
  // One conversation's own fixture behaviour (see claudeConversation), over the fixture-wide settings.
  let control = {}; try { control = JSON.parse(readFileSync(process.env.RECEIVED_PATH + '.' + id + '.json', 'utf8')); } catch {}
  const mode = control.mode ?? process.env.FIXTURE_MODE;
  const permissionMode = control.permissionMode ?? process.env.FIXTURE_PERMISSION_MODE;
  const frames = control.frames ?? (process.env.FIXTURE_CONTEXT_FRAMES ? JSON.parse(process.env.FIXTURE_CONTEXT_FRAMES) : undefined);
  if (mode === 'invalid-event') { process.stdout.write('null\\n'); return; }
  if (mode === 'orphan') { spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',process.stdout,process.stderr]}); process.exit(0); }
  if (mode === 'empty') { process.exit(0); return; }
  if (mode === 'fail') { process.stderr.write('authentication expired'); process.exit(2); return; }
  // Open stdin keeps the turn running until Tower ends it.
  if (mode === 'hold') return;
  if (provider === 'claude') {
    send({type:'system',subtype:'init',session_id: mode === 'mismatch' ? '${ID2}' : id, ...(permissionMode ? {permissionMode: permissionMode === 'none' ? undefined : permissionMode} : {permissionMode: process.argv.includes('--permission-mode') ? process.argv[process.argv.indexOf('--permission-mode') + 1] : 'default'})});
    if (frames) { for (const frame of frames) send(frame); return; }
    send({type:'stream_event',event:{type:'message_start'}});
    send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hello '}}});
    send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Claude'}}});
    send({type:'stream_event',event:{type:'message_stop'}});
    send({type:'assistant',message:{content:[{type:'text',text:'Hello Claude'}]}});
    send({type:'result',is_error:mode==='stream-error',errors:mode==='stream-error'?['provider declined']:undefined,result:'Hello Claude'});
  }
}
`);
  await chmod(script, 0o700);
  let session = makeSession(directory, { provider: options.provider ?? 'codex', status: options.busy ? 'working' : 'completed' });
  const sessions = new Map([[session.id, session]]);
  const launches: Array<{ file: string; args: string[]; path?: string }> = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  let refreshes = 0;
  const stateDir = join(directory, 'state');
  const manager = new RunManager({
    getSession: (id) => sessions.get(id), refreshSessions: async () => { refreshes++; if(options.refreshError) throw new Error('activity unavailable'); }, stateDir,
    pollMs: 25, findExecutable: async (provider) => `/fixture/${provider}`,
    openCodexBridge: options.openCodexBridge, resolveRunTools: options.resolveRunTools,
    env: { ...(options.inheritedCaller ? { TOWER_CALLER_CAPABILITY: options.inheritedCaller } : {}), FIXTURE_MODE: options.mode ?? '', RECEIVED_PATH: join(directory, 'received.json'), CLAUDECODE: '1', ...(options.permissionMode ? { FIXTURE_PERMISSION_MODE: options.permissionMode } : {}), ...(options.path !== undefined ? { PATH: options.path } : {}),
      ...(options.contextFrames ? { FIXTURE_CONTEXT_FRAMES: JSON.stringify(options.contextFrames) } : {}) },
    spawnProcess: (file, args, spawnOptions) => {
      launches.push({file,args,path:spawnOptions.env?.PATH});
      const child=options.shebang ? spawn(script, args, spawnOptions) : spawn(process.execPath, [script, ...args], spawnOptions); children.push(child); return child;
    },
  });
  await manager.start();
  return { manager, sessions, session, launches, children, directory, stateDir, refreshes: () => refreshes,
    cleanup: async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); } };
}

/**
 * Another Claude conversation in the same fixture, with its own provider behaviour: several cases then run side by side
 * on one manager instead of one fixture each. `ID` in the frames becomes this conversation's own ID.
 */
async function claudeConversation(f: Awaited<ReturnType<typeof fixture>>, n: number, control: { mode?: string; permissionMode?: string; frames?: unknown[] } = {}): Promise<Session> {
  const nativeId = `10000000-0000-4000-8000-1${String(n).padStart(11, '0')}`;
  const session = makeSession(f.directory, { id: `claude:${nativeId}`, nativeId, provider: 'claude' });
  f.sessions.set(session.id, session);
  await writeFile(join(f.directory, `received.json.${nativeId}.json`), JSON.stringify(control).replaceAll(ID, nativeId));
  return session;
}
/** The launch of one conversation's turn, when several run at once. */
const launchOf = (f: Awaited<ReturnType<typeof fixture>>, session: Session) => f.launches.find(launch => launch.args.includes(session.nativeId))!;

/** Waits until an asynchronous check holds (`until` takes only synchronous ones). */
async function eventually(check: () => Promise<boolean>, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout}ms waiting for: ${check}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const finished = (manager: RunManager, id: string) => until(() => {
  const run = manager.list().find((entry) => entry.id === id);
  return run && ['completed', 'error', 'cancelled'].includes(run.status) ? run : undefined;
});

test('Claude CLI model overrides are explicit; Codex uses its app-server protocol', () => {
  for (const provider of ['claude', 'codex'] as const) {
    const session = makeSession('/tmp', { provider, model: 'native-existing' });
    for (const build of [buildCreateArgs, buildResumeArgs]) {
      assert.equal(build(session).includes('--model'), false);
      const args = build(session, 'provider/model-v2[1m]');
      if (provider === 'claude') assert.equal(args[args.indexOf('--model') + 1], 'provider/model-v2[1m]');
      else assert.deepEqual(args, ['app-server', '--stdio']);
      assert.throws(() => build(session, '--config'), /Invalid model/);
    }
  }
});

test('Claude effort overrides are explicit native levels; Codex takes effort over its app-server protocol', () => {
  for (const build of [buildCreateArgs, buildResumeArgs]) {
    const claude = makeSession('/tmp', { provider: 'claude' });
    assert.equal(build(claude).includes('--effort'), false);
    const args = build(claude, 'opus', 'xhigh');
    assert.deepEqual(args.slice(-4), ['--model', 'opus', '--effort', 'xhigh']);
    assert.throws(() => build(claude, undefined, 'minimal'), /Invalid reasoning effort/);
    assert.throws(() => build(claude, undefined, '--config'), /Invalid reasoning effort/);
    const codex = makeSession('/tmp', { provider: 'codex' });
    assert.deepEqual(build(codex, undefined, 'minimal'), ['app-server', '--stdio']);
    assert.throws(() => build(codex, undefined, 'High Effort'), /Invalid reasoning effort/);
  }
});

test('effort request is persisted and passed to the native Codex turn', async t => {
  const f = await fixture({ busy: true }); t.after(f.cleanup);
  const accepted = await f.manager.enqueue(f.session.id, 'Think harder', { effort: 'xhigh' });
  assert.equal(accepted.effort, 'xhigh');
  assert.equal(JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs))[0].effort, 'xhigh');
  f.sessions.set(f.session.id, { ...f.session, status: 'completed' });
  assert.equal((await finished(f.manager, accepted.id)).status, 'completed');
  const received = JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8'));
  assert.equal(received.turnEffort, 'xhigh');
  assert.equal(received.threadParams.effort, undefined);
  await assert.rejects(f.manager.enqueue(f.session.id, 'test', { effort: 'Not A Level' }), /Invalid reasoning effort/);
});

test('model request is snapshotted, persisted and passed to the native thread', async t => {
  const f = await fixture({ busy: true }); t.after(f.cleanup);
  const request = { model: 'native-chosen' };
  const accepted = await f.manager.enqueue(f.session.id, 'Use the chosen model', request);
  request.model = 'changed-later';
  assert.equal(accepted.model, 'native-chosen');
  assert.equal(JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs))[0].model, 'native-chosen');
  f.sessions.set(f.session.id, { ...f.session, status: 'completed' });
  assert.equal((await finished(f.manager, accepted.id)).status, 'completed');
  const received = JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8'));
  assert.equal(received.threadParams.model, 'native-chosen');
});

test('invalid model is rejected before attachment preparation and queue admission', async t => {
  const f = await fixture(); t.after(f.cleanup);
  for (const model of ['', '--model', 'has space', 'x'.repeat(161), 42, null]) {
    await assert.rejects(f.manager.enqueue(f.session.id, 'test', { model: model as string, attachments: [{ name: 'invalid', mimeType: 'bad', data: 'bad' }] }), /Invalid model/);
  }
  assert.equal(f.manager.list().length, 0); assert.equal(f.launches.length, 0);
});

test('two queued model choices for one native session are bridged in order and never overlap', async t => {
  const starts: CodexBridgeOptions[] = [];
  const release = new Map<string, () => void>();
  const f = await fixture({ openCodexBridge: async options => {
    let resolve!: () => void;
    const done = new Promise<void>(accept => { resolve = accept; });
    const finish = () => { options.onFinished({ status: 'completed' }); resolve(); };
    release.set(options.runId, finish);
    return { start: async () => { starts.push(options); options.onStarted(`turn-${options.runId}`); },
      cancel: async () => { finish(); }, close: () => { finish(); }, done };
  } });
  t.after(f.cleanup);
  const first = await f.manager.enqueue(f.session.id, 'First instruction', { model: 'model-a' });
  const second = await f.manager.enqueue(f.session.id, 'Second instruction', { model: 'model-b' });
  await until(() => starts.length === 1 ? true : undefined);
  assert.equal(starts[0].model, 'model-a');
  assert.equal(f.manager.list().find(run => run.id === second.id)?.status, 'queued');
  release.get(first.id)!();
  await until(() => starts.length === 2 ? true : undefined);
  assert.deepEqual(starts.map(start => [start.prompt, start.model]), [['First instruction', 'model-a'], ['Second instruction', 'model-b']]);
  release.get(second.id)!(); await finished(f.manager, second.id);
  assert.equal(f.launches.length, 0);
});

test('resume commands keep prompts off argv and enable ordinary sandbox permissions', () => {
  const codex = buildResumeArgs(makeSession('/tmp'));
  assert.deepEqual(codex, ['app-server', '--stdio']);
  const claude = buildResumeArgs(makeSession('/tmp', {provider:'claude'}));
  assert.ok(claude.includes('--resume') && claude.includes(ID));
  assert.equal(claude.includes('--permission-mode'), false);
  assert.equal(claude[claude.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.equal(claude[claude.indexOf('--permission-prompts') + 1], 'host');
  assert.ok(![...codex, ...claude].some((value) => value.includes('bypass') || value.includes('dangerously')));
});

test('resumes exact Codex session, streams output, and treats shell syntax as literal stdin', async () => {
  const f = await fixture();
  try {
    const prompt = 'Do not execute: $(touch INJECTION) `touch INJECTION2`\nhello';
    const run = await f.manager.enqueue(f.session.id, prompt);
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'completed');
    assert.match(result.output, /Hello Codex/);
    const received = JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8'));
    assert.equal(received.prompt, prompt);
    assert.equal(received.cwd, await realpath(f.directory));
    assert.equal(received.nested, undefined);
    assert.ok(!received.args.includes(prompt));
    assert.ok(f.refreshes() > 0);
    await assert.rejects(stat(join(f.directory, 'INJECTION')), {code:'ENOENT'});
    await until(() => f.manager.list().find((entry) => entry.status === 'completed'));
  } finally { await f.cleanup(); }
});

test('Claude partial text is streamed without duplicating the final assistant message', async () => {
  const f = await fixture({ provider: 'claude' });
  try {
    const result = await finished(f.manager, (await f.manager.enqueue(f.session.id, 'hello')).id);
    assert.equal(result.status, 'completed');
    assert.equal(result.output.trim(), 'Hello Claude');
  } finally { await f.cleanup(); }
});

const contextAssistant = {
  type: 'assistant', session_id: ID, parent_tool_use_id: null,
  message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'Context fixture.' }],
    usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 15, output_tokens: 50_000 } },
};
const contextResult = {
  type: 'result', session_id: ID, is_error: false, result: 'Done.',
  usage: { input_tokens: 9_000_000 },
  modelUsage: { 'claude-opus-5': { contextWindow: 200_000, inputTokens: 9_000_000 }, 'claude-haiku-other': { contextWindow: 100_000 } },
};

test('Claude retains exact root context, persists it, and enriches only the matching native observation', async t => {
  const f = await fixture({ provider: 'claude', contextFrames: [contextAssistant,
    { ...contextAssistant, parent_tool_use_id: 'child-tool', message: { ...contextAssistant.message, model: 'claude-haiku-other', usage: { input_tokens: 999 } } },
    { ...contextAssistant, isMeta: true, message: { ...contextAssistant.message, usage: { input_tokens: 888 } } },
    { ...contextAssistant, is_meta: true, message: { ...contextAssistant.message, usage: { input_tokens: 666 } } },
    { ...contextAssistant, message: { ...contextAssistant.message, model: '<synthetic>', usage: { input_tokens: 777 } } },
    contextResult,
  ] });
  let restored: RunManager | undefined;
  t.after(async () => { await restored?.close(); await f.cleanup(); });
  const usage = { usedTokens: 30, contextWindow: 1_000_000, usedPercent: 0.003, capacitySource: 'model-default' as const, updatedAt: '2026-01-01T00:00:00.000Z' };
  f.session.model = 'claude-opus-5'; f.session.contextUsage = usage;
  const accepted = await f.manager.enqueue(f.session.id, 'Synthetic context observation');
  const result = await finished(f.manager, accepted.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.contextUsage, { model: 'claude-opus-5', usedTokens: 30, contextWindow: 200_000, usedPercent: 0.015, updatedAt: result.contextUsage!.updatedAt });
  assert.equal(f.manager.getSession(f.session.id)?.contextUsage?.contextWindow, 200_000);
  assert.equal(f.manager.getSession(f.session.id)?.contextUsage?.capacitySource, undefined);
  assert.equal(f.manager.sessionList([f.session])[0]?.contextUsage?.contextWindow, 200_000);
  result.contextUsage!.contextWindow = 1;
  assert.equal(f.manager.list().find(run => run.id === accepted.id)?.contextUsage?.contextWindow, 200_000);
  const alone = f.manager.get(accepted.id)!;
  assert.deepEqual(alone, f.manager.list()[0], 'one run reads as the list has it');
  alone.contextUsage!.contextWindow = 1;
  assert.equal(f.manager.get(accepted.id)?.contextUsage?.contextWindow, 200_000, 'and is a copy too');
  assert.equal(f.manager.get('unknown'), undefined);
  await f.manager.close();
  const saved = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs));
  assert.equal(saved[0].contextUsage.contextWindow, 200_000);
  restored = new RunManager({ getSession: id => f.sessions.get(id), refreshSessions: async () => {}, stateDir: f.stateDir });
  await restored.start();
  assert.equal(restored.getSession(f.session.id)?.contextUsage?.contextWindow, 200_000);
  const cases: Array<Partial<Session>> = [
    { contextUsage: undefined },
    { model: 'claude-fable-5', contextUsage: usage },
    { contextUsage: { ...usage, usedTokens: 31 } },
    { contextUsage: { ...usage, updatedAt: new Date(Date.parse(saved[0].contextUsage.updatedAt) + 1000).toISOString() } },
    { contextUsage: { ...usage, updatedAt: 'invalid' } },
    { contextUsage: { ...usage, contextWindow: 100_000, usedPercent: 0.03, capacitySource: undefined } },
  ];
  for (const patch of cases) {
    f.sessions.set(f.session.id, { ...f.session, ...patch });
    assert.deepEqual(restored.getSession(f.session.id)?.contextUsage, patch.contextUsage);
  }
});

test('Claude reads capacity reported under a context-variant model key such as [1m]', async t => {
  const variant = { ...contextResult, modelUsage: { 'claude-opus-5[1m]': { contextWindow: 1_000_000 }, 'claude-haiku-other': { contextWindow: 100_000 } } };
  const f = await fixture({ provider: 'claude', contextFrames: [contextAssistant, variant] }); t.after(f.cleanup);
  const result = await finished(f.manager, (await f.manager.enqueue(f.session.id, 'Variant key')).id);
  assert.equal(result.contextUsage?.model, 'claude-opus-5');
  assert.equal(result.contextUsage?.contextWindow, 1_000_000);
});

test('Claude does not persist subagent, unconfirmed, compacted, mismatched-model or invalid-capacity context', async t => {
  const cases = [
    { mode: 'mismatch', frames: [contextAssistant, contextResult] },
    { frames: [{ ...contextAssistant, parent_tool_use_id: 'child-tool' }, contextResult] },
    { frames: [{ ...contextAssistant, session_id: ID2 }, contextResult] },
    { frames: [{ ...contextAssistant, isMeta: true }, contextResult] },
    { frames: [{ ...contextAssistant, is_meta: true }, contextResult] },
    { frames: [{ ...contextAssistant, message: { ...contextAssistant.message, model: '<synthetic>' } }, contextResult] },
    { frames: [contextAssistant, { type: 'system', subtype: 'compact_boundary', session_id: ID }, contextResult] },
    { frames: [contextAssistant, { ...contextAssistant, message: { model: 'claude-fable-5', content: [] } }, contextResult] },
    { frames: [contextAssistant, { ...contextAssistant, message: { content: [], usage: { input_tokens: 99 } } }, contextResult] },
    { frames: [contextAssistant, { ...contextResult, modelUsage: { 'claude-other': { contextWindow: 200_000 } } }] },
    { frames: [contextAssistant, { ...contextResult, modelUsage: { 'claude-opus-5[1m]': { contextWindow: 1_000_000 }, 'claude-opus-5[200k]': { contextWindow: 200_000 } } }] },
    { frames: [contextAssistant, { ...contextResult, modelUsage: { 'claude-opus-5-5[1m]': { contextWindow: 1_000_000 } } }] },
    { frames: [contextAssistant, { ...contextResult, modelUsage: { 'claude-opus-5': { contextWindow: '200000' } } }] },
    { frames: [contextAssistant, { ...contextResult, parent_tool_use_id: 'child-tool' }, { type: 'result', is_error: false, result: 'Parent done' }] },
  ];
  const f = await fixture({ provider: 'claude' }); t.after(f.cleanup);
  // The last conversation gets the frames unaltered and keeps its context, so each case is refused for its own difference.
  await Promise.all([...cases, { frames: [contextAssistant, contextResult] }].map(async (entry, n) => {
    const session = await claudeConversation(f, n, entry);
    const result = await finished(f.manager, (await f.manager.enqueue(session.id, 'Synthetic context observation')).id);
    if (n === cases.length) { assert.equal(result.contextUsage?.contextWindow, 200_000); return; }
    assert.equal(result.contextUsage, undefined, JSON.stringify(entry));
    assert.equal(f.manager.getSession(session.id)?.contextUsage, undefined, JSON.stringify(entry));
  }));
});

test('invalid persisted context metadata is discarded without losing the saved run', async t => {
  const f = await fixture({ provider: 'claude', contextFrames: [contextAssistant, contextResult] }); t.after(f.cleanup);
  const accepted = await f.manager.enqueue(f.session.id, 'Synthetic context observation');
  await finished(f.manager, accepted.id); await f.manager.close();
  const saved = (await fixtureDocuments(f.manager)).runs;
  const original = saved[0].contextUsage;
  const patches = [{ capacitySource: 'model-default' }, { model: '--invalid' }, { usedTokens: -1 }, { contextWindow: 0 }, { usedPercent: 25 }, { updatedAt: 'invalid' }];
  // The check a restart applies to each saved run; one restart below proves it is applied there.
  assert.deepEqual(nativeContextObservation(original), original);
  for (const patch of patches) assert.equal(nativeContextObservation({ ...original, ...patch }), undefined, JSON.stringify(patch));
  saved[0].contextUsage = { ...original, ...patches[0] } as Run['contextUsage']; await fixtureReplaceRuns(f.manager, saved);
  const restored = new RunManager({ getSession: id => f.sessions.get(id), refreshSessions: async () => {}, stateDir: f.stateDir });
  try {
    await restored.start();
    assert.equal(restored.list().length, 1);
    assert.equal(restored.list()[0].contextUsage, undefined);
  } finally { await restored.close(); }
});

for (const decision of ['allow', 'deny'] as const) test(`owned Codex exposes a live approval and sends exactly the selected ${decision}`, async t => {
  const f = await fixture({ mode: 'approval' }); t.after(f.cleanup);
  const accepted = await f.manager.enqueue(f.session.id, 'Run the approved command');
  const pending = await until(() => f.manager.list().find(run => run.id === accepted.id && run.approvals?.length));
  const approval = pending.approvals![0];
  assert.equal(pending.status, 'running');
  assert.equal(approval.input.command, 'gh pr view 1');
  assert.equal(JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8')).approvalResponse, undefined);
  approval.input.command = 'browser cannot change the requested command';
  assert.equal(f.manager.list().find(run => run.id === accepted.id)?.approvals?.[0].input.command, 'gh pr view 1');
  await f.manager.table.flush();
  assert.equal(JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs))[0].approvals, undefined);
  await f.manager.respondToApproval(accepted.id, approval.id, decision);
  await assert.rejects(f.manager.respondToApproval(accepted.id, approval.id, decision), { kind: 'conflict' });
  const result = await finished(f.manager, accepted.id);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.approvals, undefined);
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8')).approvalResponse, { decision: decision === 'allow' ? 'accept' : 'decline' });
});

const ATTACHED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2S8AAAAASUVORK5CYII=';
for (const provider of ['claude', 'codex'] as const) test(`${provider} receives native image input and readable general files in the exact resumed conversation`, async () => {
  const f = await fixture({ provider });
  try {
    const run = await f.manager.enqueue(f.session.id, '', { attachments: [
      { name: 'picture.png', mimeType: 'image/png', data: ATTACHED_PNG },
      { name: 'notes $(touch INJECTION).txt', mimeType: 'text/plain', data: Buffer.from('private attachment contents').toString('base64') },
    ] });
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    const received = JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8'));
    let prompt = received.prompt;
    if (provider === 'claude') {
      assert.ok(received.args.includes(ID));
      assert.equal(received.args[received.args.indexOf('--input-format') + 1], 'stream-json');
      const message = JSON.parse(received.prompt);
      assert.equal(message.session_id, ID);
      assert.deepEqual(message.message.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: ATTACHED_PNG } });
      assert.equal(message.message.role, 'user');
      prompt = message.message.content[0].text;
      assert.ok(received.args.includes('--add-dir'));
    } else {
      assert.equal(received.threadParams.threadId, ID);
      const imagePath = received.input.find((item: { type: string }) => item.type === 'localImage').path;
      assert.equal((await readFile(imagePath)).toString('base64'), ATTACHED_PNG);
    }
    assert.match(prompt, /첨부한 파일을 확인/);
    assert.match(prompt, /notes \$\(touch INJECTION\)\.txt/);
    assert.doesNotMatch(JSON.stringify(f.manager.list()), /private attachment contents|base64|\/attachments\//);
    assert.equal(f.manager.list()[0].prompt, '');
    assert.deepEqual(Object.keys(run.attachments![0]).sort(), ['id', 'mimeType', 'name', 'size']);
    assert.equal((await new AttachmentStore(f.stateDir).read(run.attachments![1].id)).content.toString(), 'private attachment contents');
    await assert.rejects(stat(join(f.directory, 'INJECTION')), { code: 'ENOENT' });
  } finally { await f.cleanup(); }
});

test('native app bridge receives stored image paths without launching a second writer', async () => {
  let received: CodexBridgeOptions | undefined;
  const f = await fixture({ openCodexBridge: async options => {
    received = options;
    return { start: async () => { options.onStarted('owned'); options.onFinished({ status: 'completed' }); }, cancel: async () => {}, close: () => {}, done: Promise.resolve() };
  } });
  try {
    f.sessions.set(f.session.id, { ...f.session, activeProcess: true });
    const run = await f.manager.enqueue(f.session.id, 'explain picture', { attachments: [{ name: 'picture.png', mimeType: 'image/png', data: ATTACHED_PNG }] });
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.launches.length, 0);
    assert.equal(received?.threadId, ID);
    assert.match(received!.prompt, /^explain picture/);
    assert.equal((await readFile(received!.imagePaths![0])).toString('base64'), ATTACHED_PNG);
  } finally { await f.cleanup(); }
});

test('retries retain attachments after restart, enforce session ownership, and never auto-submit old runs', async () => {
  const f = await fixture({ busy: true });
  let reopened: RunManager | undefined;
  try {
    const run = await f.manager.enqueue(f.session.id, '', { attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }] });
    await f.manager.close();
    reopened = new RunManager({ getSession: id => f.sessions.get(id), refreshSessions: async () => {}, stateDir: f.stateDir, findExecutable: async () => '/fixture/codex' });
    await reopened.start();
    assert.equal(reopened.list()[0].status, 'cancelled');
    assert.deepEqual(reopened.list()[0].attachments, run.attachments);
    const retry = await reopened.enqueue(f.session.id, '', { attachmentIds: [run.attachments![0].id] });
    assert.deepEqual(retry.attachments, run.attachments);
    const other = makeSession(f.directory, { id: `codex:${ID2}`, nativeId: ID2 });
    f.sessions.set(other.id, other);
    await assert.rejects(reopened.enqueue(other.id, 'other session', { attachmentIds: [run.attachments![0].id] }), { kind: 'not-found' });
    assert.equal(f.launches.length, 0);
  } finally { await reopened?.close(); await f.cleanup(); }
});

test('failed admission and full queues roll back only newly saved attachment files', async () => {
  const f = await fixture({ busy: true });
  try {
    const input = { name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8=' };
    const first = await f.manager.enqueue(f.session.id, 'first', { attachments: [input] });
    const client = f.manager.sqlFixture(), write = client.write.bind(client);
    let refused = false;
    client.write = async <T>(...args: Parameters<typeof client.write>) => {
      if (!refused && savedText(args)) { refused = true; throw new Error('Known SQL admission refusal'); }
      return write<T>(...args);
    };
    await assert.rejects(f.manager.enqueue(f.session.id, 'rejected', { attachmentIds: [first.attachments![0].id], attachments: [input] }), /Cannot save/);
    assert.deepEqual(await readdir(join(f.stateDir, 'attachments')), [first.attachments![0].id]);
    client.write = write;
    const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => f.manager.enqueue(f.session.id, `queued ${i}`, { attachments: [input] })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 31);
    assert.equal((await readdir(join(f.stateDir, 'attachments'))).length, 32);
    assert.equal(f.launches.length, 0);
  } finally { await rm(join(f.stateDir, 'runs.json'), { recursive: true, force: true }); await f.cleanup(); }
});

test('shutdown during attachment preparation rejects admission and cleans fresh files before any provider launch', async () => {
  const f = await fixture();
  const store = f.manager.table.attachments;
  const prepare = store.prepare.bind(store);
  let prepared!: () => void;
  const preparedSignal = new Promise<void>(resolve => { prepared = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  store.prepare = async (...args: Parameters<typeof prepare>) => { const result = await prepare(...args); prepared(); await gate; return result; };
  try {
    const pending = f.manager.enqueue(f.session.id, '', { attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }] });
    const rejected = assert.rejects(pending, /not accepting/);
    await preparedSignal;
    await f.manager.close();
    release(); await rejected;
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.launches.length, 0);
    assert.deepEqual(await readdir(join(f.stateDir, 'attachments')), []);
  } finally { release(); await f.cleanup(); }
});

test('Finder-style PATH can run a Node CLI wrapper without searching its monitored working directory', async () => {
  const f = await fixture({ path: '/usr/bin:/bin:.:relative::', shebang: true });
  try {
    // An unsafe inherited PATH would choose this workspace executable before ~/.local/bin/node.
    await writeFile(join(f.directory, 'node'), '#!/bin/sh\nexit 88\n', { mode: 0o700 });
    const accepted = await f.manager.enqueue(f.session.id, 'continue from Finder');
    // Cold shebang startup and the initialize/resume round trips precede turn/start.
    // Keep the usual completion budget after this external fixture is ready.
    let result: Run;
    try {
      await eventually(async () => {
        const run = f.manager.list().find(entry => entry.id === accepted.id);
        if (run && ['completed', 'error', 'cancelled'].includes(run.status)) return true;
        try { await readFile(join(f.directory, 'received.json')); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      }, 15000);
      result = await finished(f.manager, accepted.id);
    } catch (error) {
      throw new Error(`Finder fixture readiness/completion failed: ${JSON.stringify({
        run: f.manager.list().find(entry => entry.id === accepted.id),
        children: f.children.map(child => ({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, spawnfile: child.spawnfile })),
        launches: f.launches,
      })}`, { cause: error });
    }
    assert.equal(result.status, 'completed', result.error);
    assert.match(result.output, /Hello Codex/);
    const directories = f.launches[0].path!.split(delimiter);
    assert.ok(directories.every(directory => directory && isAbsolute(directory)));
    assert.deepEqual(directories.slice(0, 2), ['/usr/bin', '/bin']);
    assert.ok(directories.includes(join(homedir(), '.local', 'bin')));
    assert.ok(directories.includes('/opt/homebrew/bin'));
  } finally { await f.cleanup(); }
});

test('busy native conversations wait and resume automatically after their writer exits', async () => {
  const f = await fixture({busy:true});
  try {
    const run = await f.manager.enqueue(f.session.id, 'next turn');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(f.launches.length, 0);
    assert.match(f.manager.list()[0].output, /current turn/);
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:false});
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    assert.equal(f.launches.length, 1);
  } finally { await f.cleanup(); }
});

test('an idle Codex conversation with an active native writer cannot start a second writer', async () => {
  const f = await fixture();
  try {
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:true});
    const run = await f.manager.enqueue(f.session.id, 'continue the desktop conversation');
    await until(() => f.launches.length > 0 || f.refreshes() >= 3 ? true : undefined);
    assert.equal(f.launches.length, 0, 'the idle desktop writer still owns the Codex conversation');
    assert.equal(f.manager.list().find(entry => entry.id === run.id)?.status, 'queued');
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:false});
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    assert.equal(f.launches.length, 1, 'resume starts only after the native writer exits');
  } finally { await f.cleanup(); }
});

test('an idle Claude conversation with an active process retains its existing resume behavior', async () => {
  const f = await fixture({provider:'claude'});
  try {
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:true});
    const run = await f.manager.enqueue(f.session.id, 'continue the idle Claude conversation');
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'completed');
    assert.equal(result.output.trim(), 'Hello Claude');
    assert.equal(f.launches.length, 1);
    assert.ok(f.launches[0].args.includes('--resume'));
  } finally { await f.cleanup(); }
});

test('an idle Codex desktop writer receives the exact instruction through its bridge without a new CLI', async () => {
  let bridgeOptions: CodexBridgeOptions | undefined;
  let starts = 0;
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const f = await fixture({openCodexBridge: async options => {
    bridgeOptions = options;
    return {
      done,
      start: async () => { starts++; },
      cancel: async () => { options.onFinished({status:'cancelled'}); resolveDone(); },
      close: () => resolveDone(),
    };
  }});
  try {
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:true});
    const prompt = 'Continue this exact desktop thread.\nKeep $(commands) as literal text.';
    const run = await f.manager.enqueue(f.session.id, prompt);
    await until(() => starts === 1 ? true : undefined);
    assert.ok(bridgeOptions);
    assert.equal(bridgeOptions.threadId, f.session.nativeId);
    assert.equal(bridgeOptions.runId, run.id);
    assert.equal(bridgeOptions.prompt, prompt);
    assert.equal(f.manager.list().find(entry => entry.id === run.id)?.status, 'queued', 'opening the bridge does not claim the turn started');
    assert.equal(f.launches.length, 0);
    bridgeOptions.onStarted('turn');
    const running = f.manager.list().find(entry => entry.id === run.id)!;
    assert.equal(running.status, 'running');
    assert.ok(running.startedAt);
    bridgeOptions.onOutput('Hello ');
    bridgeOptions.onOutput('desktop Codex');
    assert.equal(f.manager.list().find(entry => entry.id === run.id)?.output, 'Hello desktop Codex');
    bridgeOptions.onFinished({status:'completed'});
    resolveDone();
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'Hello desktop Codex');
    assert.ok(result.finishedAt);
    assert.equal(f.manager.settledRunIds().has(run.id), true);
    assert.equal(starts, 1);
    assert.equal(f.launches.length, 0);
    assert.equal(f.children.length, 0);
  } finally { await f.cleanup(); }
});

test('cancel during bridge startup interrupts only the bridged turn and ignores later output', async () => {
  let bridgeOptions: CodexBridgeOptions | undefined;
  let cancels = 0;
  let releaseStart!: () => void;
  const starting = new Promise<void>(resolve => { releaseStart = resolve; });
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const f = await fixture({openCodexBridge: async options => {
    bridgeOptions = options;
    return {
      done,
      start: async () => { options.onStarted('turn'); await starting; },
      cancel: async () => { cancels++; options.onFinished({status:'cancelled'}); resolveDone(); releaseStart(); },
      close: () => { resolveDone(); releaseStart(); },
    };
  }});
  try {
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:true});
    const run = await f.manager.enqueue(f.session.id, 'cancel only this desktop turn');
    await until(() => f.manager.list().find(entry => entry.id === run.id && entry.status === 'running'));
    await f.manager.cancel(run.id);
    assert.equal(cancels, 1, 'the bridge must be registered before start() finishes');
    assert.equal((await finished(f.manager, run.id)).status, 'cancelled');
    bridgeOptions!.onStarted('turn');
    bridgeOptions!.onOutput('late output after cancellation');
    const result = f.manager.list().find(entry => entry.id === run.id)!;
    assert.equal(result.status, 'cancelled');
    assert.doesNotMatch(result.output, /late output/);
    assert.equal(f.launches.length, 0);
    assert.equal(f.children.length, 0, 'there is no owned CLI process to signal');
  } finally { releaseStart(); await f.cleanup(); }
});

test('a bridge submission error after possible delivery never falls back to a second CLI writer', async () => {
  let starts = 0;
  let closes = 0;
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const f = await fixture({openCodexBridge: async options => ({
    done,
    start: async () => { starts++; options.onStarted('turn'); throw new Error('Desktop acknowledgement lost after possible delivery'); },
    cancel: async () => { options.onFinished({status:'cancelled'}); resolveDone(); },
    close: () => { closes++; resolveDone(); },
  })});
  try {
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:true});
    const run = await f.manager.enqueue(f.session.id, 'submit exactly once');
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'error');
    assert.match(result.error || '', /acknowledgement lost after possible delivery/);
    assert.equal(starts, 1);
    assert.equal(closes, 1);
    f.sessions.set(f.session.id, {...f.session, status:'idle', activeProcess:false});
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(f.launches.length, 0, 'even when the writer disappears, an uncertain delivery must never replay');
    assert.equal(f.children.length, 0);
    assert.equal(starts, 1);
  } finally { await f.cleanup(); }
});

test('Auto Prompt tasks in independent sessions start despite two active tasks, while the same session waits', async () => {
  const f = await fixture({ mode: 'hold' });
  try {
    const secondSession = makeSession(f.directory, { id: `codex:${ID2}`, nativeId: ID2 });
    const thirdId = '10000000-0000-4000-8000-000000000003';
    const thirdSession = makeSession(f.directory, { id: `codex:${thirdId}`, nativeId: thirdId });
    f.sessions.set(secondSession.id, secondSession);
    f.sessions.set(thirdSession.id, thirdSession);
    const first = await f.manager.enqueue(f.session.id, 'already running');
    const second = await f.manager.enqueue(secondSession.id, 'first auto prompt', {}, { autoPromptId: ID });
    await until(() => f.manager.list().filter(run => run.startedAt).length === 2 ? true : undefined);
    const queued = await f.manager.enqueue(secondSession.id, 'same agent follow-up');
    const third = await f.manager.enqueue(thirdSession.id, 'second auto prompt', {}, { autoPromptId: ID2 });
    await until(() => f.manager.list().find(run => run.id === third.id)?.startedAt);
    const runs = f.manager.list();
    for (const run of [first, second, third]) assert.equal(runs.find(value => value.id === run.id)?.status, 'running');
    assert.equal(runs.find(run => run.id === queued.id)?.status, 'queued');
    assert.equal(f.launches.length, 3);
    await f.manager.cancel(second.id);
    await until(() => f.manager.list().find(run => run.id === queued.id)?.startedAt);
    assert.equal(f.manager.list().find(run => run.id === queued.id)?.status, 'running');
    assert.equal(f.launches.length, 4);
  } finally { await f.cleanup(); }
});

for (const mode of ['fail', 'stream-error', 'mismatch', 'empty', 'invalid-event']) test(`provider ${mode} is an error, never false success`, async () => {
  const f = await fixture({mode});
  try {
    const result = await finished(f.manager, (await f.manager.enqueue(f.session.id, 'hello')).id);
    assert.equal(result.status, 'error');
    assert.match(result.error ?? '', mode === 'fail' ? /authentication expired/ : mode === 'mismatch' ? /different or invalid conversation/ : mode === 'empty' ? /exited/ : mode === 'invalid-event' ? /Invalid protocol frame/ : /provider declined/);
  } finally { await f.cleanup(); }
});

test('rejected persistence never launches an instruction later from the polling queue',async()=>{
  const f=await fixture();
  const client = f.manager.sqlFixture(), write = client.write.bind(client);
  try{
    const before = await fixtureDocuments(f.manager);
    const repository = new RunsRepository(client), head = await repository.head();
    let failedCommand: string | undefined, commits = 0;
    client.write = async <T>(...args: Parameters<typeof client.write>) => {
      const text = savedText(args);
      if (text) {
        commits++;
        const lines = text.trimEnd().split('\n');
        const header = JSON.parse(lines[0]);
        assert.ok(lines.slice(1).some(line => JSON.parse(line).kind === 'instruction'));
        // The real SQL handler rejects the canonical request hash; no row may stay behind,
        // and admission must not be acknowledged.
        lines[0] = canonical({ ...header, requestSha256: '0'.repeat(64) });
        const bytes = Buffer.from(lines.join('\n') + '\n');
        failedCommand = args[3];
        try { return await write<T>('runs', 'apply', { intent: 'fault', sha256: sha256(bytes), data: bytes.toString('base64') }, args[3]); }
        catch (error) {
          assert.ok(error instanceof fixtureCommandError(client));
          assert.equal(error.code, 'domain-failed');
          assert.equal(error.disposition, 'not-committed');
          assert.match(error.message, /Runs canonical request hash mismatch/);
          throw error;
        }
      }
      return write<T>(...args);
    };
    await assert.rejects(f.manager.enqueue(f.session.id,'must not run', {}, { instructions: { text: 'must not reach a provider', required: true } }),/Cannot save/);
    await f.manager.flushState();
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(commits, 1, 'the refused admission is never replayed');
    assert.ok(failedCommand);
    assert.equal((await client.receipt(failedCommand)).found, false, 'no receipt authorizes delivery');
    assert.deepEqual(await fixtureDocuments(f.manager), before, 'SQL rolls back the run and required instructions');
    assert.deepEqual(await repository.head(), head, 'a refused commit cannot advance the durable revision or authority');
    assert.equal(f.launches.length,0);
    assert.equal(f.manager.list().length,0);
    client.write = write;
    await f.manager.close();
    assert.deepEqual(await fixtureDocuments(f.manager), before, 'the durable queue stays empty after reopening');
  }finally{client.write = write; await f.cleanup();}
});

test('an executable lookup finishing after shutdown cannot admit or launch work',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'agent-monitor-admission-'));
  let release!:(path:string)=>void;
  const lookup=new Promise<string>(resolve=>{release=resolve;});
  const session=makeSession(directory);
  const manager=new RunManager({getSession:()=>session,refreshSessions:async()=>{},stateDir:directory,findExecutable:()=>lookup});
  try{
    await manager.start();
    const admission=manager.enqueue(session.id,'too late');
    const rejected=assert.rejects(admission,/not accepting/);
    await manager.close();
    release('/fixture/codex');
    await rejected;
    assert.equal(manager.list().length,0);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('simultaneous admission cannot exceed the waiting queue capacity',async()=>{
  const f=await fixture({busy:true});
  try{
    const attempts=await Promise.allSettled(Array.from({length:40},(_,i)=>f.manager.enqueue(f.session.id,`task ${i}`)));
    assert.equal(attempts.filter(result=>result.status==='fulfilled').length,32);
    assert.equal(f.manager.list().length,32);
    assert.equal(f.launches.length,0);
  }finally{await f.cleanup();}
});

test('cancellation cleans owned descendants after leader exit and reports unconfirmed native completion',async()=>{
  const f=await fixture({mode:'orphan'});
  try{
    const run=await f.manager.enqueue(f.session.id,'orphan');
    await until(()=>f.children[0]?.exitCode===0?true:undefined);
    assert.equal(f.manager.settledRunIds().has(run.id),false,'the descendant still holds the owned pipe open');
    await assert.rejects(f.manager.cancel(run.id), /exited|connection|closed/);
    await until(()=>f.manager.settledRunIds().has(run.id)?true:undefined);
    assert.equal(f.manager.list()[0].status,'error');
    assert.match(f.manager.list()[0].error || '', /not resent automatically/);
  }finally{await f.cleanup();}
});

test('after an owned child closes, stale native working state cannot block the next instruction',async()=>{
  const f=await fixture({mode:'hold'});
  try{
    const first=await f.manager.enqueue(f.session.id,'first');
    await until(()=>f.manager.list().find(run => run.id === first.id)?.startedAt ? true : undefined);
    f.sessions.set(f.session.id,{...f.session,status:'working'});
    await f.manager.cancel(first.id);
    await until(()=>f.manager.settledRunIds().has(first.id)?true:undefined);
    const second=await f.manager.enqueue(f.session.id,'next');
    await until(()=>f.manager.list().find(run => run.id === second.id)?.startedAt ? true : undefined);
    await f.manager.cancel(second.id);
    await until(()=>f.manager.settledRunIds().has(second.id)?true:undefined);
    f.sessions.set(f.session.id,{...f.session,status:'working',updatedAt:new Date(Date.now()+1000).toISOString()});
    const third=await f.manager.enqueue(f.session.id,'external task wins');
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(f.children.length,2,'newer external turn still blocks another writer');
    await f.manager.cancel(third.id);
  }finally{await f.cleanup();}
});

test('failed activity refresh keeps instructions queued until explicitly cancelled', async () => {
  const f = await fixture({refreshError:true});
  try {
    const run = await f.manager.enqueue(f.session.id, 'hello');
    await until(() => f.manager.list()[0].output.includes('activity unavailable') ? true : undefined);
    assert.equal(f.launches.length, 0);
    assert.equal(f.manager.list()[0].status, 'queued');
    await f.manager.cancel(run.id);
    await new Promise(resolve=>setTimeout(resolve,75));
    assert.equal(f.launches.length, 0);
  } finally { await f.cleanup(); }
});

test('cancels only its owned process and persists private terminal run state', async () => {
  const f = await fixture({mode:'hold'});
  try {
    const run = await f.manager.enqueue(f.session.id, 'hold');
    await until(() => f.manager.list().find((entry) => entry.status === 'running'));
    await f.manager.cancel(run.id);
    assert.equal((await finished(f.manager, run.id)).status, 'cancelled');
    await assert.rejects(f.manager.cancel('unknown'), /Task not found/);
    const persisted: Run[] = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs));
    assert.equal(persisted.find((entry) => entry.id === run.id)?.status, 'cancelled');
    assert.equal((await stat(join(f.stateDir, 'state.sqlite'))).mode & 0o777, 0o600);
    await assert.rejects(stat(join(f.stateDir, 'runs.json')), { code: 'ENOENT' });
  } finally { await f.cleanup(); }
});

test('bounds streamed history and rejects invalid or unavailable native sessions', async () => {
  const f = await fixture({mode:'large'});
  try {
    await assert.rejects(f.manager.enqueue('missing', 'hello'), /no longer exists/);
    await assert.rejects(f.manager.enqueue(f.session.id, '  '), /Enter an instruction/);
    await assert.rejects(f.manager.enqueue(f.session.id, 'x'.repeat(32001)), /at most/);
    const result = await finished(f.manager, (await f.manager.enqueue(f.session.id, 'hello')).id);
    assert.equal(result.status, 'completed');
    assert.equal(result.output.length, 64000);
    f.sessions.set(f.session.id, {...f.session, nativeId:'--malicious'});
    await assert.rejects(f.manager.enqueue(f.session.id, 'hello'), /ID is invalid/);
  } finally { await f.cleanup(); }
});

test('restart preserves finished history and never replays interrupted or queued tasks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-monitor-recovery-'));
  const records: Run[] = ['running','queued','completed'].map((status, index) => ({id:String(index),sessionId:`codex:${ID}`,prompt:'must not replay',status:status as Run['status'],createdAt:new Date().toISOString(),output:'history'}));
  await writeFile(join(directory, 'runs.json'), JSON.stringify(records));
  const manager = new RunManager({getSession:()=>undefined,refreshSessions:async()=>{},stateDir:directory,fixtureInitial:{runs:records,created:[],instructions:{}}});
  try {
    await manager.start();
    assert.deepEqual(manager.list().map((run)=>run.status), ['error','cancelled','completed']);
    assert.match(manager.list()[0].error ?? '', /not restarted/);
    assert.equal(manager.list()[2].output, 'history');
  } finally { await manager.close(); await rm(directory,{recursive:true,force:true}); }
});

test('executable discovery supports paths containing spaces without shell evaluation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent monitor path '));
  try {
    await writeFile(join(directory, 'claude'), '#!/bin/sh\nexit 0\n');
    await chmod(join(directory, 'claude'), 0o755);
    assert.equal(await findExecutable('claude', {PATH:directory}), join(directory,'claude'));
  } finally { await rm(directory,{recursive:true,force:true}); }
});


test('session-scoped tools bypass the desktop writer and resolve again for follow-up turns', async t => {
  const resolved: string[] = [];
  let bridgeCalls = 0;
  const f = await fixture({
    resolveRunTools: (_run, session) => { resolved.push(session.id); return { servers: { tower_slack: { command: '/fixture/node', args: ['bridge.mjs', session.id] } }, required: true }; },
    openCodexBridge: async () => { bridgeCalls++; return undefined; },
  });
  t.after(f.cleanup);
  for (const prompt of ['Initial mention', 'Follow-up comment']) {
    const run = await f.manager.enqueue(f.session.id, prompt);
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    const received = JSON.parse(await readFile(join(f.directory, 'received.json'), 'utf8'));
    assert.equal(received.threadParams.approvalsReviewer, 'auto_review');
  }
  assert.equal(bridgeCalls, 0);
  assert.equal(f.launches.length, 2);
  assert.ok(resolved.length >= 2);
  assert.ok(resolved.every(id => id === f.session.id));
});

test('Claude may call the todo tools without asking wherever the turn has them, and gets no such allowance otherwise', async t => {
  const servers = new Map<string, Record<string, { command: string; args: string[] }> | undefined>();
  const f = await fixture({ provider: 'claude', resolveRunTools: (_run, session) => ({ servers: servers.get(session.id), required: false }) });
  t.after(f.cleanup);
  const withTodos = await claudeConversation(f, 0), without = await claudeConversation(f, 1), handed = await claudeConversation(f, 2);
  servers.set(handed.id, { tower_host_todo: { command: '/fixture/node', args: [] } });
  servers.set(withTodos.id, { tower_todos: { command: '/fixture/node', args: ['index.js', '--todos-mcp', '/state'] } });
  servers.set(without.id, { tower_sessions: { command: '/fixture/node', args: ['index.js', '--sessions-mcp', '/state'] } });
  for (const session of [withTodos, without, handed]) assert.equal((await finished(f.manager, (await f.manager.enqueue(session.id, 'Add a todo')).id)).status, 'completed');
  assert.ok(launchOf(f, withTodos).args.includes('--allowedTools=mcp__tower_todos'));
  assert.ok(launchOf(f, handed).args.includes('--allowedTools=mcp__tower_host_todo'), 'nor the todo of the Tower that sent the work');
  assert.ok(!launchOf(f, without).args.some(arg => arg.startsWith('--allowedTools')));
});

test('a master turn hands work out without asking; the same servers elsewhere get no such allowance', async t => {
  const servers = { tower: { command: '/fixture/node', args: ['--tower-mcp'] }, tower_master: { command: '/fixture/node', args: ['--master-mcp'] }, tower_todos: { command: '/fixture/node', args: ['--todos-mcp'] } };
  const allowed = (args: string[]) => args.find(arg => arg.startsWith('--allowedTools='))?.slice('--allowedTools='.length).split(',');
  const master = await fakeClaude(t, { master: true, resolveRunTools: () => ({ servers, required: false }) });
  assert.deepEqual(allowed(master.spawned[0]!), ['mcp__tower_todos', 'mcp__tower_master__session_start', 'mcp__tower_master__session_message', 'mcp__tower_master__master_reply', 'mcp__tower__autoPrompt_submit']);
  const other = await fakeClaude(t, { resolveRunTools: () => ({ servers, required: false }) });
  assert.deepEqual(allowed(other.spawned[0]!), ['mcp__tower_todos']);
});

test('Claude gets the owner\'s Chrome only when it is the turn\'s strong browser, and is told not to use it otherwise', async t => {
  const settings = [true, false, undefined];
  const chrome = new Map<string, boolean | undefined>();
  const f = await fixture({ provider: 'claude', resolveRunTools: (_run, session) => { const claudeChrome = chrome.get(session.id); return { required: false, ...(claudeChrome === undefined ? {} : { claudeChrome }) }; } });
  t.after(f.cleanup);
  await Promise.all(settings.map(async (claudeChrome, n) => {
    const session = await claudeConversation(f, n);
    chrome.set(session.id, claudeChrome);
    const run = await f.manager.enqueue(session.id, 'Look at the dashboard');
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    const args = launchOf(f, session).args;
    assert.deepEqual([args.includes('--chrome'), args.includes('--no-chrome')], claudeChrome ? [true, false] : [false, true], String(claudeChrome));
  }));
});

test('optional tools still let a turn go to the open Codex app, and a lost acknowledgement is never replayed', async t => {
  const starts: CodexBridgeOptions[] = [];
  const f = await fixture({
    resolveRunTools: () => ({ servers: { tower: { command: '/fixture/tower', args: [] } }, required: false }),
    openCodexBridge: async options => ({ done: Promise.resolve(),
      start: async () => { starts.push(options); options.onStarted('turn'); throw new Error('Desktop acknowledgement lost after possible delivery'); },
      cancel: async () => {}, close: () => {} }),
  });
  t.after(f.cleanup);
  f.sessions.set(f.session.id, { ...f.session, status: 'idle', activeProcess: true });
  const run = await f.manager.enqueue(f.session.id, 'Forward to the desktop app');
  assert.equal((await finished(f.manager, run.id)).status, 'error');
  f.sessions.set(f.session.id, { ...f.session, status: 'idle', activeProcess: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(starts.length, 1);
  assert.equal(f.launches.length, 0, 'optional tools never trigger a second writer after an uncertain desktop delivery');
});

test('an unattended Claude run continues only in automatic mode or a mode that asks the owner', async t => {
  const f = await fixture({ provider: 'claude' }); t.after(f.cleanup);
  await Promise.all(([['auto', 'completed'], ['default', 'completed'], ['bypassPermissions', 'error'], ['acceptEdits', 'error'], ['none', 'error']] as const).map(async ([mode, expected], n) => {
    const session = await claudeConversation(f, n, { permissionMode: mode });
    const run = await f.manager.enqueue(session.id, 'Scheduled check', {}, { origin: { kind: 'trigger', triggerId: 'daily' }, unattended: true });
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, expected, mode);
    const args = launchOf(f, session).args;
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto', mode);
    if (mode === 'default') assert.match(result.output, /wait for you in Tower/);
    if (expected === 'error') assert.match(result.error ?? '', /unexpected permission mode/, mode);
  }));
});

test("the owner's Claude turns always start in automatic mode, and say so when Claude falls back", async t => {
  const f = await fixture({ provider: 'claude' }); t.after(f.cleanup);
  const replies = await Promise.all(([
    ['auto', undefined],
    ['default', /^\[Tower\] Claude did not start in automatic permission mode \(default\)\. Approval requests will wait for you in Tower\.\n/],
    ['acceptEdits', /^\[Tower\] Claude did not start in automatic permission mode \(acceptEdits\)\.\n/],
  ] as const).map(async ([mode, note], n) => {
    const session = await claudeConversation(f, n, { permissionMode: mode });
    const run = await f.manager.enqueue(session.id, 'Owner work', {}, { origin: { kind: 'owner' } });
    const result = await finished(f.manager, run.id);
    assert.equal(result.status, 'completed', mode);
    const args = launchOf(f, session).args;
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto', mode);
    if (note) assert.match(result.output, note); else assert.doesNotMatch(result.output, /\[Tower\]/);
    return note ? result.output.replace(note, '') : result.output;
  }));
  // The note comes before Claude's own reply and never replaces it.
  assert.ok(replies[0]);
  assert.deepEqual(replies, [replies[0], replies[0], replies[0]]);
});

test("Tower's note never hides a reply Claude gives only as its result", async t => {
  const f = await fixture({ provider: 'claude', permissionMode: 'default', contextFrames: [{ type: 'result', is_error: false, result: 'Only the result' }] });
  t.after(f.cleanup);
  const run = await f.manager.enqueue(f.session.id, 'Owner work', {}, { origin: { kind: 'owner' } });
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'completed');
  assert.match(result.output, /\(default\)\. Approval requests will wait for you in Tower\.\nOnly the result$/);
});

test('work the owner starts through an agent or from a controller runs Claude automatically; Slack and unrecorded work keep its own mode', async t => {
  const f = await fixture({ provider: 'claude' });
  t.after(f.cleanup);
  const origins = [{ kind: 'agent', runId: '40000000-0000-4000-8000-000000000001' }, { kind: 'owner', controllerId: 'a'.repeat(32) },
    { kind: 'slack', workflowId: '40000000-0000-4000-8000-000000000002' }, undefined] as const;
  const modes = await Promise.all(origins.map(async (origin, n) => {
    const session = await claudeConversation(f, n);
    const run = await f.manager.enqueue(session.id, `From ${origin?.kind ?? 'nowhere'}`, {}, origin ? { origin } : {});
    assert.equal((await finished(f.manager, run.id)).status, 'completed');
    const args = launchOf(f, session).args;
    return args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : 'own';
  }));
  assert.deepEqual(modes, ['auto', 'auto', 'own', 'own']);
});

test("the owner's turn in a Slack conversation still requires Codex's automatic reviewer", async t => {
  const f = await fixture({ mode: 'old-reviewer', resolveRunTools: () => ({ servers: { tower_slack: { command: '/fixture/node', args: ['bridge.mjs'] } }, required: true }) });
  t.after(f.cleanup);
  const run = await f.manager.enqueue(f.session.id, 'Send the reply', {}, { origin: { kind: 'owner' } });
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error ?? '', /did not confirm Auto approval review\. No message was submitted/);
});

test('an update of a CLI holds its new runs only while none of them is starting or running, and starts them once released', async t => {
  const f = await fixture({ provider: 'claude' });
  t.after(f.cleanup);
  const release = f.manager.holdProvider('claude');
  assert.ok(release);
  assert.equal(f.manager.holdProvider('claude'), undefined, 'one update at a time');
  const run = await f.manager.enqueue(f.session.id, 'Held for the update', {}, { origin: { kind: 'owner' } });
  await until(() => f.manager.list().find(item => item.id === run.id)?.output.includes('is being updated') ? true : undefined);
  assert.equal(f.launches.length, 0);
  release!();
  assert.equal((await finished(f.manager, run.id)).status, 'completed');
  const busy = await fixture({ provider: 'claude', mode: 'hold' });
  t.after(busy.cleanup);
  const running = await busy.manager.enqueue(busy.session.id, 'Still working', {}, { origin: { kind: 'owner' } });
  await until(() => busy.manager.list().find(item => item.id === running.id)?.status === 'running' ? true : undefined);
  assert.equal(busy.manager.holdProvider('claude'), undefined, 'never under a running turn');
  const other = busy.manager.holdProvider('codex');
  assert.ok(other, 'another CLI is not affected');
  other!();
  await busy.manager.cancel(running.id);
});

test('a trigger set to wait for the owner starts Claude in its own mode', async t => {
  const f = await fixture({ provider: 'claude' });
  t.after(f.cleanup);
  const run = await f.manager.enqueue(f.session.id, 'Scheduled check', {}, { origin: { kind: 'trigger', triggerId: 'daily' } });
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'completed');
  assert.equal(f.launches[0].args.includes('--permission-mode'), false);
  assert.doesNotMatch(result.output, /\[Tower\]/);
});

test("a bridged Codex turn asks the desktop app for the automatic reviewer for Tower's own turns only", async t => {
  const starts: CodexBridgeOptions[] = [];
  const f = await fixture({ openCodexBridge: async options => {
    let resolve!: () => void;
    const done = new Promise<void>(accept => { resolve = accept; });
    return { start: async () => { starts.push(options); options.onStarted(`turn-${options.runId}`); options.onFinished({ status: 'completed' }); resolve(); },
      cancel: async () => {}, close: () => {}, done };
  } });
  t.after(f.cleanup);
  const owner = await f.manager.enqueue(f.session.id, 'From the owner', {}, { origin: { kind: 'owner' } });
  await finished(f.manager, owner.id);
  const trigger = await f.manager.enqueue(f.session.id, 'From a trigger', {}, { origin: { kind: 'trigger', triggerId: 'daily' }, unattended: true });
  await finished(f.manager, trigger.id);
  assert.deepEqual(starts.map(start => [start.prompt, start.approvalsReviewer]), [['From the owner', 'auto_review'], ['From a trigger', undefined]]);
  assert.equal(f.launches.length, 0);
});

test('a tool capability reaches Claude through a private file that is gone when the turn ends, never through argv', async t => {
  const headers = { Authorization: `Bearer ${'a'.repeat(64)}` }, browser = { command: '/fixture/node', args: ['a path/browser.js'] };
  const mcpServers = { tower: { url: 'http://127.0.0.1:1/mcp/tower', headers }, browser };
  // The fake provider holds the turn open until the test ends it, so the file is looked at while the turn runs.
  const f = await fakeClaude(t, { resolveRunTools: () => ({ servers: mcpServers, required: false, towerTools: 'attached' }) });
  const args = f.spawned[0];
  const path = args[args.indexOf('--mcp-config') + 1];
  assert.equal(args.join(' ').includes('a'.repeat(64)), false);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { mcpServers: { tower: { type: 'http', url: 'http://127.0.0.1:1/mcp/tower', headers, timeout: 1_800_000 }, browser } });
  f.send({ type: 'system', subtype: 'init', session_id: ID, permissionMode: 'auto' });
  f.send({ type: 'result', is_error: false, result: 'Set up' });
  const result = await finished(f.manager, f.run.id);
  assert.equal(result.status, 'completed');
  assert.equal(result.towerTools, 'attached');
  await eventually(() => stat(path).then(() => false, () => true));
  await eventually(() => stat(dirname(path)).then(() => false, () => true));
});

test('a turn forwarded to the open Codex app is marked as having no Tower tools', async t => {
  const f = await fixture({
    resolveRunTools: () => ({ servers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'b'.repeat(64) } } }, required: false, towerTools: 'attached' }),
    openCodexBridge: async options => ({ done: Promise.resolve(), start: async () => { options.onStarted('turn'); options.onFinished({ status: 'completed' }); }, cancel: async () => {}, close: () => {} }),
  });
  t.after(f.cleanup);
  f.sessions.set(f.session.id, { ...f.session, status: 'idle', activeProcess: true });
  const run = await f.manager.enqueue(f.session.id, 'Forward to the desktop app', {}, { origin: { kind: 'owner' } });
  assert.equal((await finished(f.manager, run.id)).towerTools, 'desktop-app');
});


test('fake CLI launches inherit only the resolver-issued caller credential, and remove stale credentials without a resolver', async t => {
  // Each provider, with and without a resolver, on its own manager; all four run at once.
  await Promise.all((['codex', 'claude'] as const).flatMap(provider => [async () => {
    const capabilities = new CapabilityRegistry();
    let resolve!: ReturnType<typeof runToolResolver>;
    const f = await fixture({ provider, inheritedCaller: 'stale-caller', resolveRunTools: (run, session) => resolve(run, session) });
    t.after(f.cleanup);
    resolve = runToolResolver({ stateDir: f.stateDir, runs: { sessionOrigin: () => undefined }, endpoint: NO_ENDPOINT, capabilities });
    const run = await f.manager.enqueue(f.session.id, 'fake launch with caller identity', {}, { origin: { kind: 'owner' } });
    assert.equal((await finished(f.manager, run.id)).status, 'completed', provider);
    const observed = JSON.parse(await readFile(join(f.directory, 'received.json.env'), 'utf8'));
    assert.notEqual(observed.caller, 'stale-caller', provider);
    assert.deepEqual(capabilities.resolve(observed.caller), { kind: 'caller-run', runId: run.id, sessionId: run.sessionId }, provider);
    assert.equal(f.launches.length, 1, provider);
    assert.equal(f.launches[0].args.join(' ').includes(observed.caller), false, 'the reporting credential never goes through argv');
  }, async () => {
    const untracked = await fixture({ provider, inheritedCaller: 'stale-caller' });
    t.after(untracked.cleanup);
    const plain = await untracked.manager.enqueue(untracked.session.id, 'fake launch without caller identity');
    assert.equal((await finished(untracked.manager, plain.id)).status, 'completed', provider);
    assert.deepEqual(JSON.parse(await readFile(join(untracked.directory, 'received.json.env'), 'utf8')), {}, `${provider}: a child cannot reuse its launcher’s stale reporting credential`);
  }]).map(check => check()));
});

test('optional desktop forwarding attaches neither caller environment nor CLI tool configuration', async t => {
  let bridge!: CodexBridgeOptions;
  const f = await fixture({ inheritedCaller: 'stale-caller',
    resolveRunTools: () => ({ env: { TOWER_CALLER_CAPABILITY: 'c'.repeat(64) }, servers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'd'.repeat(64) } } }, required: false, towerTools: 'attached' }),
    openCodexBridge: async options => { bridge = options; return { done: Promise.resolve(), start: async () => { options.onStarted('turn'); options.onFinished({ status: 'completed' }); }, cancel: async () => {}, close: () => {} }; },
  });
  t.after(f.cleanup);
  f.sessions.set(f.session.id, { ...f.session, status: 'idle', activeProcess: true });
  const run = await f.manager.enqueue(f.session.id, 'fake desktop fallback', {}, { origin: { kind: 'owner' } });
  const result = await finished(f.manager, run.id);
  assert.equal(result.towerTools, 'desktop-app');
  assert.equal(f.launches.length, 0, 'no provider CLI is spawned');
  assert.equal('env' in bridge, false);
  assert.equal('mcpServers' in bridge, false);
  assert.doesNotMatch(JSON.stringify(bridge), /stale-caller|cccccccc|dddddddd/, 'bridge receives neither reporting nor MCP credentials');
  await assert.rejects(stat(join(f.directory, 'received.json.env')), { code: 'ENOENT' });
});

test('a private notice is not sent to a Codex app (bridged) turn', async t => {
  const steered: unknown[] = [];
  let bridge!: CodexBridgeOptions;
  const f = await fixture({
    resolveRunTools: () => ({ required: false, towerTools: 'attached', servers: { tower_secrets: { command: '/fixture/secret-tool', args: [] } } }),
    openCodexBridge: async options => { bridge = options; return { done: new Promise<void>(() => {}), start: async () => { options.onStarted('turn'); },
      canSteer: () => true, steer: async input => { steered.push(input); }, cancel: async () => { options.onFinished({ status: 'cancelled' }); }, close: () => {} }; },
  });
  t.after(f.cleanup);
  f.sessions.set(f.session.id, { ...f.session, status: 'idle', activeProcess: true });
  const run = await f.manager.enqueue(f.session.id, 'Work in the desktop app', {}, { origin: { kind: 'owner' } });
  await until(() => f.manager.list().find(item => item.id === run.id)?.status === 'running');
  f.manager.notifyToolChange('A private notice', f.session.id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(steered, []);
  assert.equal(f.manager.busy(), true, 'the bridged turn itself is live');
  bridge.onFinished({ status: 'completed' });
});

test('the private MCP config is removed when the provider cannot be spawned', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-mcp-spawn-failure-'));
  const privateTmp = join(directory, 'tmp'); await mkdir(privateTmp);
  const previous = process.env.TMPDIR; process.env.TMPDIR = privateTmp;
  const session = makeSession(directory, { provider: 'claude', id: `claude:${ID}` });
  const namespace = join(await realpath(privateTmp), `tower-owned-${process.getuid?.() ?? 0}`);
  let configPath: string | undefined;
  let writtenConfig: unknown;
  const manager = new RunManager({ stateDir: join(directory, 'state'), getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`,
    resolveRunTools: () => ({ required: false, servers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'e'.repeat(64) } } } }),
    spawnProcess: ((_file: string, args: string[]) => { configPath = args[args.indexOf('--mcp-config') + 1]; writtenConfig = JSON.parse(readFileSync(configPath!, 'utf8')); throw new Error('spawn refused by the fixture'); }) as never });
  await manager.start();
  t.after(async () => {
    await manager.close();
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const run = await manager.enqueue(session.id, 'Use the tools');
  const result = await finished(manager, run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error!, /spawn refused by the fixture/);
  assert.equal(dirname(dirname(configPath!)), join(namespace, 'data'), 'the config belongs to its canonical private allocation');
  assert.deepEqual(writtenConfig, { mcpServers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'e'.repeat(64) } } } });
  await eventually(async () => (await readdir(join(namespace, 'data'))).length === 0 && (await readdir(join(namespace, 'records'))).length === 0);
  await assert.rejects(stat(configPath!), { code: 'ENOENT' });
});

/** A Claude conversation whose provider is a fake child that sends whatever the test writes. */
async function fakeClaude(t: TestContext, options: { master?: boolean; resolveRunTools?: ConstructorParameters<typeof RunManager>[0]['resolveRunTools'] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-fake-claude-'));
  const stateDir = join(directory, 'state');
  const cwd = options.master ? join(stateDir, MASTER_FOLDER) : directory;
  await mkdir(cwd, { recursive: true });
  const session = makeSession(cwd, { id: `claude:${ID}`, provider: 'claude' });
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const received: Record<string, any>[] = [];
  const exit = (code = 0) => { if (child.exitCode !== null) return; Object.assign(child, { exitCode: code }); child.emit('close', code, null); };
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: undefined, kill: () => { exit(1); return true; },
    stdin: new Writable({ write(chunk, _encoding, done) {
      const input = JSON.parse(String(chunk)); received.push(input);
      if (input.type === 'control_request') setImmediate(() => send({ type: 'control_response', response: { subtype: 'success', request_id: input.request_id } }));
      done();
    } }) });
  child.stdin.on('finish', () => setImmediate(() => exit()));
  const send = (frame: unknown) => child.stdout.push(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`);
  const spawned: string[][] = [];
  const manager = new RunManager({ stateDir, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 10,
    findExecutable: async () => '/fixture/claude', checkClaudeSubscription: async () => {}, resolveRunTools: options.resolveRunTools,
    spawnProcess: (_file, args) => { spawned.push(args); return child; } });
  await manager.start();
  t.after(async () => { exit(); await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const run = await manager.enqueue(session.id, 'Fake turn', {}, { origin: { kind: 'owner' } });
  await until(() => received.some(frame => frame.type === 'user'));
  return { manager, run, send, exit, child, spawned, read: () => manager.list().find(item => item.id === run.id)! };
}

test('an output event over 2 MB stops the turn with its reason', async t => {
  const f = await fakeClaude(t);
  f.send({ type: 'system', subtype: 'init', session_id: ID, permissionMode: 'auto' });
  f.child.stdout.push('x'.repeat(2_000_001));
  const result = await finished(f.manager, f.run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error!, /^Provider emitted an oversized output event\./);
});

test('a non-object event stops the turn as invalid output', async t => {
  const f = await fakeClaude(t);
  f.send({ type: 'system', subtype: 'init', session_id: ID, permissionMode: 'auto' });
  f.send('[1,2]');
  const result = await finished(f.manager, f.run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error!, /^The provider emitted an invalid output event\. The task was stopped\./);
});

test('master replies stream block by block and complete messages add nothing after partial text', async t => {
  const f = await fakeClaude(t, { master: true });
  f.send({ type: 'system', subtype: 'init', session_id: ID, permissionMode: 'auto' });
  f.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  f.send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  f.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } } });
  await until(() => f.read().replies?.[0]?.text === 'Hello ');
  f.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there' } } });
  f.send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  f.send({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello there' }] } });
  f.send({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Second whole message' }] } });
  f.send({ type: 'result', is_error: false, result: 'done' });
  await until(() => f.read().replies?.length === 2);
  const replies = f.read().replies!;
  assert.deepEqual(replies.map(reply => [reply.id, reply.text, reply.done]), [['m1:0', 'Hello there', true], ['m2:a0', 'Second whole message', true]]);
  f.exit();
  await finished(f.manager, f.run.id);
});

test('a Claude master reply records firstAt on its first text and completedAt when done', async t => {
  const f = await fakeClaude(t, { master: true });
  f.send({ type: 'system', subtype: 'init', session_id: ID, permissionMode: 'auto' });
  const before = Date.now();
  f.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  f.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } } });
  await until(() => f.read().replies?.[0]?.text === 'Hi');
  const first = f.read().replies![0];
  assert.ok(first.firstAt !== undefined && first.firstAt >= before, 'first text is timed');
  assert.equal(first.completedAt, undefined);
  f.send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  await until(() => f.read().replies?.[0]?.done);
  const done = f.read().replies![0];
  assert.ok(done.completedAt !== undefined && done.completedAt >= first.firstAt!, 'completion is timed');
  f.send({ type: 'result', is_error: false, result: 'done' });
  f.exit();
  await finished(f.manager, f.run.id);
});

/** Codex conversations whose turns go to injected adapters; nothing is spawned. `held` sessions are open in the Codex app. */
async function adapters(t: TestContext, options: { stdio?: ConstructorParameters<typeof RunManager>[0]['openCodexStdio']; bridge?: OpenCodexBridge; held?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-turn-adapters-'));
  const sessions = new Map([ID, ID2].map(id => [`codex:${id}`, makeSession(directory, { id: `codex:${id}`, nativeId: id, status: 'idle', activeProcess: options.held })]));
  const manager = new RunManager({ stateDir: join(directory, 'state'), getSession: id => sessions.get(id), refreshSessions: async () => {}, pollMs: 10,
    findExecutable: async () => '/fixture/codex', spawnProcess: () => { throw new Error('Native provider launch is forbidden in this fixture.'); },
    openCodexStdio: options.stdio, openCodexBridge: options.bridge });
  await manager.start();
  t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const read = (id: string) => manager.list().find(run => run.id === id);
  return { manager, sessions, read, first: `codex:${ID}`, second: `codex:${ID2}` };
}
type StdioOptions = Parameters<NonNullable<ConstructorParameters<typeof RunManager>[0]['openCodexStdio']>>[0];
/** A Codex adapter that records what happens to it; `start` waits for `gate`. */
function stdioAdapter(log: string[], gate?: Promise<void>) {
  return async (options: StdioOptions) => {
    log.push('open');
    let ended = false;
    const finish = (status: 'completed' | 'cancelled') => { if (ended) return; ended = true; options.onFinished({ status }); };
    return { done: Promise.resolve(), respondToApproval: async () => {},
      start: async () => { log.push('start'); await gate; await options.onSession(options.threadId!); options.onStarted?.('turn', new Date().toISOString()); },
      cancel: async () => { log.push('cancel'); finish('cancelled'); }, close: () => { log.push('close'); finish('cancelled'); },
      complete: () => finish('completed') } as never;
  };
}

test('a Codex turn cancelled right after it is registered, before its start completes, is interrupted and ends cancelled', async t => {
  const log: string[] = [];
  let release!: () => void;
  const f = await adapters(t, { stdio: stdioAdapter(log, new Promise<void>(resolve => { release = resolve; })) });
  t.after(() => release());
  const run = await f.manager.enqueue(f.first, 'Cancel me early', {}, { origin: { kind: 'owner' } });
  await until(() => f.read(run.id)?.status === 'running' && log.includes('start'));
  await f.manager.cancel(run.id);
  assert.deepEqual(log.slice(0, 3), ['open', 'start', 'cancel']);
  assert.equal((await finished(f.manager, run.id)).status, 'cancelled');
});

/** A Codex adapter that stays running until `complete`, and hands its options to the test. */
function holdingStdio(seen: StdioOptions[]) {
  const ends: Array<() => void> = [];
  const open = async (options: StdioOptions) => {
    seen.push(options);
    const end = () => options.onFinished({ status: 'completed' });
    ends.push(end);
    return { done: Promise.resolve(), respondToApproval: async () => {}, start: async () => { await options.onSession(options.threadId!); options.onStarted?.('turn', new Date().toISOString()); }, cancel: async () => { end(); }, close: () => {} } as never;
  };
  return { open, complete: () => ends.shift()!() };
}

test('a goal gives way at a turn end to what waits for its conversation, to a new worker, and is not followed by automation', async t => {
  const seen: StdioOptions[] = []; const stdio = holdingStdio(seen);
  const f = await adapters(t, { stdio: stdio.open });
  const run = await f.manager.enqueue(f.first, 'Work', {}, { origin: { kind: 'owner' } });
  await until(() => seen.length === 1 && f.read(run.id)?.status === 'running');
  const allowed = () => seen[0].continueGoal!();
  assert.equal(allowed(), true);
  f.manager.holdGoalFollowing(true); assert.equal(allowed(), false);
  f.manager.holdGoalFollowing(false); assert.equal(allowed(), true);
  const other = await f.manager.enqueue(f.second, 'Elsewhere', {}, { origin: { kind: 'owner' } });
  await until(() => seen.length === 2 && f.read(other.id)?.status === 'running');
  assert.equal(allowed(), true, 'another conversation does not matter');
  await f.manager.enqueue(f.first, 'Next', {}, { origin: { kind: 'owner' } });
  assert.equal(allowed(), false);
  const automatic = await f.manager.enqueue(f.second, 'From a trigger', {}, { origin: { kind: 'trigger', triggerId: 'x', eventId: 'e' } });
  stdio.complete(); stdio.complete(); await until(() => f.read(automatic.id)?.status === 'running' && seen.some(item => item.prompt === 'From a trigger'));
  assert.equal(seen.find(item => item.prompt === 'From a trigger')!.continueGoal!(), false);
});

test('/goal resume is honoured only from the owner, and a run that sends no turn settles', async t => {
  const seen: StdioOptions[] = []; const stdio = holdingStdio(seen);
  const f = await adapters(t, { stdio: stdio.open });
  await f.manager.enqueue(f.first, '/goal resume\nGo on', {}, { origin: { kind: 'owner' } });
  await until(() => seen.length === 1);
  assert.equal(seen[0].resumeGoal, true); assert.equal(seen[0].prompt, 'Go on');
  const agent = await f.manager.enqueue(f.second, '/goal resume\nGo on', {}, { origin: { kind: 'agent' } });
  await until(() => seen.length === 2 && f.read(agent.id)?.status === 'running');
  assert.equal(seen[1].resumeGoal, undefined); assert.equal(seen[1].prompt, '/goal resume\nGo on');
});

for (const kind of ['codex', 'bridge'] as const) {
  test(`a ${kind} turn refused at its last check leaves no handle and releases the conversation for the next queued run`, async t => {
    const log: string[] = [];
    const bridge: OpenCodexBridge = async options => { log.push('open'); return { done: Promise.resolve(), start: async () => { log.push('start'); options.onStarted('turn'); options.onFinished({ status: 'completed' }); },
      cancel: async () => { log.push('cancel'); }, close: () => { log.push('close'); } }; };
    const f = await adapters(t, kind === 'codex' ? { stdio: stdioAdapter(log) } : { bridge, held: true });
    const refused = new Set<string>();
    const looks = new Map<string, number>();
    let firstId = '';
    // The pump's own look passes; the turn's look after its adapter opened refuses the first run.
    f.manager.setLaunchGate(run => refused.has(run.id) ? 'Refused at the last look.' : undefined,
      async run => { const count = (looks.get(run.id) ?? 0) + 1; looks.set(run.id, count); if (run.id === firstId && count === 2) refused.add(run.id); });
    const first = await f.manager.enqueue(f.first, 'Refused', {}, { origin: { kind: 'owner' } });
    firstId = first.id;
    const second = await f.manager.enqueue(f.first, 'Goes next', {}, { origin: { kind: 'owner' } });
    const ended = await finished(f.manager, first.id);
    assert.equal(ended.status, 'cancelled');
    assert.equal(ended.error, 'Refused at the last look.');
    await until(() => log.filter(entry => entry === 'start').length === 1);
    assert.deepEqual(log.slice(0, 3), ['open', 'close', 'open'], 'the refused adapter is closed and never started');
    if (kind === 'codex') await until(() => f.read(second.id)?.status === 'running');
    else assert.equal((await finished(f.manager, second.id)).status, 'completed');
  });
}

test('a cancel that lands while a turn is being prepared stops it before register: the adapter is closed, nothing starts', async t => {
  const log: string[] = [];
  const f = await adapters(t, { stdio: stdioAdapter(log) });
  const looks = new Map<string, number>();
  f.manager.setLaunchGate(() => undefined, async run => {
    const count = (looks.get(run.id) ?? 0) + 1; looks.set(run.id, count);
    if (count === 2) await f.manager.cancel(run.id);
  });
  const run = await f.manager.enqueue(f.first, 'Cancelled while preparing', {}, { origin: { kind: 'owner' } });
  assert.equal((await finished(f.manager, run.id)).status, 'cancelled');
  await until(() => log.includes('close'));
  assert.deepEqual(log, ['open', 'close']);
});

test('a bridged turn that finished keeps the session settled only when it started', async t => {
  let started = true;
  const f = await adapters(t, { held: true, bridge: async options => ({ done: Promise.resolve(), cancel: async () => {}, close: () => {},
    start: async () => { if (started) options.onStarted('turn'); options.onFinished({ status: 'completed' }); } }) });
  const run = await f.manager.enqueue(f.first, 'Started', {}, { origin: { kind: 'owner' } });
  assert.equal((await finished(f.manager, run.id)).status, 'completed');
  assert.equal(f.manager.settledRunIds().has(run.id), true);
  started = false;
  const other = await f.manager.enqueue(f.second, 'Never started', {}, { origin: { kind: 'owner' } });
  assert.equal((await finished(f.manager, other.id)).status, 'completed');
  assert.equal(f.manager.settledRunIds().has(other.id), false);
});

test('a bridge whose start reports the end and then rejects ends with its error, and the conversation is released', async t => {
  let attempts = 0;
  const f = await adapters(t, { held: true, bridge: async options => ({ done: Promise.resolve(), cancel: async () => {}, close: () => {},
    start: async () => { attempts++; if (attempts === 1) { options.onFinished({ status: 'error', error: 'The app refused the turn.' }); throw new Error('The app refused the turn.'); } options.onStarted('turn'); options.onFinished({ status: 'completed' }); } }) });
  const run = await f.manager.enqueue(f.first, 'Refused by the app', {}, { origin: { kind: 'owner' } });
  const next = await f.manager.enqueue(f.first, 'Next', {}, { origin: { kind: 'owner' } });
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'error');
  assert.equal(result.error, 'The app refused the turn.');
  assert.equal((await finished(f.manager, next.id)).status, 'completed');
});

test('while a Codex app submission is being started, the queue waits for it before launching other runs', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const log: string[] = [];
  // Only the first conversation is open in the Codex app; the other one goes to Tower's own Codex.
  const f = await adapters(t, { stdio: stdioAdapter(log), bridge: async options => options.threadId !== ID ? undefined : ({ done: Promise.resolve(), cancel: async () => {}, close: () => {},
    start: async () => { await gate; options.onStarted('turn'); options.onFinished({ status: 'completed' }); } }) });
  t.after(() => release());
  f.sessions.set(f.first, { ...f.sessions.get(f.first)!, activeProcess: true });
  const submitted = await f.manager.enqueue(f.first, 'To the app', {}, { origin: { kind: 'owner' } });
  await until(() => f.read(submitted.id)?.output.includes('Codex 앱'));
  const other = await f.manager.enqueue(f.second, 'Elsewhere', {}, { origin: { kind: 'owner' } });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(log, [], 'no other run launches while the submission is being started');
  release();
  await until(() => f.read(other.id)?.status === 'running');
  assert.equal((await finished(f.manager, submitted.id)).status, 'completed');
});

/** A Claude turn with a private MCP config, in a private TMPDIR, whose provider never starts unless `spawned` allows it. */
async function claudeWithPrivateConfig(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-mcp-final-'));
  const privateTmp = join(directory, 'tmp'); await mkdir(privateTmp);
  const previous = process.env.TMPDIR; process.env.TMPDIR = privateTmp;
  const sessions = new Map([[`claude:${ID}`, makeSession(directory, { provider: 'claude', id: `claude:${ID}` })]]);
  const spawned: string[][] = [];
  const manager = new RunManager({ stateDir: join(directory, 'state'), getSession: id => sessions.get(id), refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async provider => `/fixture/${provider}`,
    resolveRunTools: () => ({ required: false, servers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'f'.repeat(64) } } } }),
    spawnProcess: ((_file: string, args: string[]) => { spawned.push(args); throw new Error('Fixtures never start providers.'); }) as never });
  await manager.start();
  t.after(async () => {
    await manager.close();
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const namespace = join(await realpath(privateTmp), `tower-owned-${process.getuid?.() ?? 0}`);
  const dataDirectory = join(namespace, 'data');
  const configs = () => readdir(dataDirectory);
  const writtenConfigs = () => readdirSync(dataDirectory).map(name => {
    const path = join(dataDirectory, name, 'config.json');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { mcpServers: { tower: { command: '/fixture/node', args: [], env: { TOWER_MCP_CAPABILITY: 'f'.repeat(64) } } } });
    return path;
  });
  const removed = async (paths: string[]) => {
    await eventually(async () => (await configs()).length === 0 && (await readdir(join(namespace, 'records'))).length === 0);
    for (const path of paths) await assert.rejects(stat(path), { code: 'ENOENT' });
  };
  return { manager, sessions, spawned, configs, writtenConfigs, removed, privateTmp, id: `claude:${ID}` };
}

test('a launch look that throws after the private MCP config was written removes the config and starts nothing', async t => {
  const f = await claudeWithPrivateConfig(t);
  let looks = 0;
  // The pump's look and the one before the session check pass; the look after the config was written throws.
  let written: string[] = [];
  f.manager.setLaunchGate(() => undefined, (() => {
    looks++;
    if (looks === 3) { written = f.writtenConfigs(); throw new Error('The launch look failed.'); }
    return Promise.resolve();
  }) as (run: Run) => Promise<void>);
  const run = await f.manager.enqueue(f.id, 'Use the tools');
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error!, /The launch look failed/);
  assert.equal(looks, 3);
  assert.equal(written.length, 1, 'the config had been written when the look threw');
  assert.deepEqual(f.spawned, []);
  await f.removed(written);
});

test('a session that disappears before the last look fails the run, removes the private MCP config and starts nothing', async t => {
  const f = await claudeWithPrivateConfig(t);
  let looks = 0;
  let written: string[] = [];
  f.manager.setLaunchGate(() => undefined, async () => { looks++; if (looks === 3) { written = f.writtenConfigs(); f.sessions.delete(f.id); } });
  const run = await f.manager.enqueue(f.id, 'Use the tools');
  const result = await finished(f.manager, run.id);
  assert.equal(result.status, 'error');
  assert.match(result.error!, /Session no longer exists/);
  assert.equal(written.length, 1, 'the config had been written before the last look');
  assert.deepEqual(f.spawned, []);
  await f.removed(written);
});

for (const kind of ['codex', 'bridge'] as const) {
  test(`a session that disappears before a ${kind} turn's last look fails the run, closes the prepared adapter and starts nothing`, async t => {
    const log: string[] = [];
    const bridge: OpenCodexBridge = async () => { log.push('open'); return { done: Promise.resolve(), start: async () => { log.push('start'); }, cancel: async () => {}, close: () => { log.push('close'); } }; };
    const f = await adapters(t, kind === 'codex' ? { stdio: stdioAdapter(log) } : { bridge, held: true });
    let looks = 0;
    // The pump's look passes; the one after the adapter was opened is the last that waits.
    f.manager.setLaunchGate(() => undefined, async () => { if (++looks === 2) { assert.deepEqual(log, ['open']); f.sessions.delete(f.first); } });
    const run = await f.manager.enqueue(f.first, 'Never sent', {}, { origin: { kind: 'owner' } });
    const result = await finished(f.manager, run.id);
    assert.deepEqual([result.status, result.error], ['error', 'Session no longer exists. Refresh and select another session.']);
    assert.deepEqual(log, ['open', 'close']);
  });
}

test('a private MCP config that cannot be removed does not hide why the turn did not start', async t => {
  t.mock.method(console, 'error', () => {});
  for (const [why, act] of [
    ['The launch look failed.', () => { throw new Error('The launch look failed.'); }],
    ['Session no longer exists. Refresh and select another session.', f => { f.sessions.delete(f.id); }],
  ] as [string, (f: Awaited<ReturnType<typeof claudeWithPrivateConfig>>) => void][]) await t.test(why, async t => {
    const f = await claudeWithPrivateConfig(t);
    let looks = 0;
    f.manager.setLaunchGate(() => undefined, (() => {
      if (++looks !== 3) return Promise.resolve();
      // Another folder stands in its place, which the removal refuses to touch.
      const folder = dirname(f.writtenConfigs()[0]!); renameSync(folder, `${folder}-moved`); mkdirSync(folder, { mode: 0o700 });
      act(f);
      return Promise.resolve();
    }) as (run: Run) => Promise<void>);
    const run = await f.manager.enqueue(f.id, 'Use the tools');
    assert.equal((await finished(f.manager, run.id)).error, why);
    assert.equal((await f.configs()).length, 2, 'the removal failed');
  });
});

test('a bridge whose start reports the end and then rejects ends once: the reported error stays and is not written again', async t => {
  let closes = 0;
  const f = await adapters(t, { held: true, bridge: async options => ({ done: Promise.resolve(), cancel: async () => {}, close: () => { closes++; },
    start: async () => { options.onFinished({ status: 'error', error: 'The app refused the turn.' }); throw new Error('The submission failed after its end was reported.'); } }) });
  const run = await f.manager.enqueue(f.first, 'Refused by the app', {}, { origin: { kind: 'owner' } });
  const ended = await finished(f.manager, run.id);
  await new Promise(resolve => setTimeout(resolve, 30));
  const result = f.read(run.id)!;
  assert.equal(result.error, 'The app refused the turn.');
  assert.equal(result.finishedAt, ended.finishedAt);
  assert.equal(closes, 1, 'the rejection only closes the adapter');
});

for (const kind of ['codex', 'bridge'] as const) {
  test(`a ${kind} launch gate that throws at the last look closes the prepared adapter, registers nothing and lets the next run go`, async t => {
    const log: string[] = [];
    const bridge: OpenCodexBridge = async options => { log.push('open'); return { done: Promise.resolve(), start: async () => { log.push('start'); options.onStarted('turn'); options.onFinished({ status: 'completed' }); },
      cancel: async () => { log.push('cancel'); }, close: () => { log.push('close'); } }; };
    const f = await adapters(t, kind === 'codex' ? { stdio: stdioAdapter(log) } : { bridge, held: true });
    const looks = new Map<string, number>();
    let firstId = '';
    // The pump's look passes; the synchronous gate at the manager's last look throws for the first run only.
    f.manager.setLaunchGate(run => {
      const count = (looks.get(run.id) ?? 0) + 1; looks.set(run.id, count);
      if (run.id === firstId && count === 2) throw new Error('The gate failed.');
      return undefined;
    });
    const first = await f.manager.enqueue(f.first, 'Gate throws', {}, { origin: { kind: 'owner' } });
    firstId = first.id;
    const second = await f.manager.enqueue(f.first, 'Goes next', {}, { origin: { kind: 'owner' } });
    const failed = await finished(f.manager, first.id);
    assert.equal(failed.status, 'error');
    assert.match(failed.error!, /The gate failed/);
    await until(() => log.filter(entry => entry === 'start').length === 1);
    assert.deepEqual(log.slice(0, 3), ['open', 'close', 'open'], 'the prepared adapter is closed once and never started');
    assert.equal(f.manager.live.get(first.id), undefined, 'nothing is registered for it');
    if (kind === 'codex') await until(() => f.read(second.id)?.status === 'running');
    else assert.equal((await finished(f.manager, second.id)).status, 'completed');
  });
}
