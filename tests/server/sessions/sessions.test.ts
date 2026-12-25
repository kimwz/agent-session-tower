import test from 'node:test';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionService } from '../../../server/sessions/service.js';
import { applyStatus, initial, parseMessages } from '../../../server/sessions/parser.js';
import { thinkingSignature } from '../../helpers/claude-signature.ts';
import { isClaudeRegistryCommand, parseCodexOpenFiles, type LiveSession } from '../../../server/sessions/processes.js';

const rootId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
const old = '2025-01-01T00:00:00.000Z';
const now = () => new Date().toISOString();
const row = (type: string, payload: Record<string, unknown>, timestamp = now()) => ({ type, payload, timestamp });
const codexMessage = (role: string, content: string, timestamp = now(), phase?: string) => row('response_item', {
  type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }], phase,
}, timestamp);
const lines = (rows: unknown[]) => rows.map((value) => JSON.stringify(value)).join('\n') + '\n';

async function fixture(t: { after: (fn: () => unknown) => void }) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-monitor-sessions-'));
  const codexHome = join(directory, 'codex');
  const claudeHome = join(directory, 'claude');
  await Promise.all([mkdir(join(codexHome, 'sessions'), { recursive: true }), mkdir(join(claudeHome, 'projects', 'test'), { recursive: true })]);
  const service = new SessionService({ codexHome, claudeHome });
  t.after(async () => { service.stop(); await rm(directory, { recursive: true, force: true }); });
  return { directory, codexHome, claudeHome, service, codex: join(codexHome, 'sessions', `rollout-${rootId}.jsonl`), claude: join(claudeHome, 'projects', 'test', `${rootId}.jsonl`) };
}

test('Codex starts, completes and resumes a real turn using append-only updates', async (t) => {
  const { service, codex } = await fixture(t);
  await writeFile(codex, lines([
    row('session_meta', { id: rootId, cwd: '/work/project', timestamp: now() }),
    row('event_msg', { type: 'task_started' }),
    codexMessage('user', 'Fix the missing login button'),
    codexMessage('assistant', 'Investigating the navigation.', now(), 'commentary'),
  ]));
  await service.refresh();
  assert.equal(service.list().length, 1);
  assert.equal(service.get(`codex:${rootId}`)?.status, 'working');
  assert.equal(service.get(`codex:${rootId}`)?.title, 'Fix the missing login button');
  assert.equal(service.get(`codex:${rootId}`)?.project, 'project');
  await appendFile(codex, lines([codexMessage('assistant', 'The button is restored.', now(), 'final'), row('event_msg', { type: 'task_complete' })]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.status, 'completed');
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 3);
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 3, 'unchanged files must not duplicate messages');
  await appendFile(codex, lines([row('event_msg', { type: 'task_started' }), codexMessage('user', 'Add a keyboard shortcut') ]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.status, 'working');
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 4);
});

test('retention metadata includes internal guardians and follows the latest event rather than a stale completion', async t => {
  const { service, codexHome, codex } = await fixture(t);
  await mkdir(join(codexHome, 'archived_sessions'));
  await writeFile(codex, lines([
    row('session_meta', { id: rootId, cwd: '/work', thread_source: 'guardian_review', parent_thread_id: childId }),
    row('event_msg', { type: 'task_complete' }, '2026-01-01T00:00:00Z'),
  ]));
  await service.refresh();
  assert.equal(service.list().length, 0, 'guardian stays excluded from normal discovery');
  const first = service.retentionRecords();
  assert.equal(first.complete, true);
  assert.deepEqual(first.issues, []);
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].internal, true);
  assert.equal(first.records[0].latestTaskEndedAt, '2026-01-01T00:00:00.000Z');
  const fingerprint = first.records[0].fingerprint;
  await appendFile(codex, lines([row('event_msg', { type: 'task_started' }, '2025-12-31T23:00:00Z')]));
  await service.refresh();
  const resumed = service.retentionRecords().records[0];
  assert.equal(resumed.latestTaskEndedAt, undefined, 'later event ordinal cancels completion even with an older timestamp');
  assert.notEqual(resumed.fingerprint, fingerprint);
  resumed.session.title = 'not the stored title';
  assert.notEqual(service.retentionRecords().records[0].session.title, resumed.session.title);
  await rm(join(codexHome, 'sessions'), { recursive: true });
  await service.refresh();
  assert.equal(service.retentionRecords().complete, false, 'lost native history cannot establish inactivity');
  assert.ok(service.retentionRecords().issues.includes('native-history-incomplete:codex'));
});

test('completed retention metadata waits for forced scans queued ahead of its Promise continuation', async t => {
  const f = await fixture(t);
  await mkdir(join(f.codexHome, 'archived_sessions'));
  await writeFile(f.codex, lines([
    row('session_meta', { id: rootId, cwd: '/work' }),
    row('event_msg', { type: 'task_complete' }, old),
  ]));
  const gate = () => {
    let finish!: () => void, entered!: () => void;
    return { wait: new Promise<void>(resolve => { finish = resolve; }), ready: new Promise<void>(resolve => { entered = resolve; }),
      finish: () => finish(), entered: () => entered() };
  };
  const gates = Array.from({ length: 4 }, gate);
  let scans = 0;
  const service = new SessionService({ codexHome: f.codexHome, claudeHome: f.claudeHome, inspectProcesses: async () => {
    const pending = gates[scans++];
    pending.entered(); await pending.wait;
    return { claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } };
  } });
  t.after(() => { for (const pending of gates) pending.finish(); service.stop(); });
  const first = service.refresh(true); await gates[0].ready;
  // Each forced request's then is registered before the getter's await continuation.
  const forced = [service.refresh(true), service.refresh(true), service.refresh(true)];
  let finished = false;
  const observation = service.completedRetentionRecords().then(value => { finished = true; return value; });
  for (let index = 0; index < gates.length - 1; index++) {
    gates[index].finish(); await gates[index + 1].ready;
    await Promise.resolve();
    assert.equal(finished, false, `scan ${index + 2} must finish before copying retention metadata`);
    assert.equal(service.retentionRecords().complete, false, 'the synchronous getter alone still sees a scan in progress');
  }
  gates.at(-1)!.finish();
  const snapshot = await observation;
  await Promise.all([first, ...forced]);
  assert.equal(scans, 4);
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.issues, []);
  assert.equal(snapshot.records[0].latestTaskEndedAt, old);
});

test('completed retention metadata returns real incomplete and paused states without retrying failed discovery', async t => {
  const f = await fixture(t);
  await mkdir(join(f.codexHome, 'archived_sessions'));
  await writeFile(f.codex, lines([row('session_meta', { id: rootId, cwd: '/work' })]));
  assert.equal((await f.service.completedRetentionRecords()).complete, true);
  await rm(join(f.codexHome, 'sessions'), { recursive: true });
  const incomplete = await f.service.completedRetentionRecords();
  assert.equal(incomplete.complete, false);
  assert.ok(incomplete.issues.includes('native-history-incomplete:codex'));
  await f.service.quiesce();
  const paused = await f.service.completedRetentionRecords();
  assert.equal(paused.complete, false);
  assert.ok(paused.issues.includes('observer-paused'));
});

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider} keeps its originating project across directory changes and a fresh scan`, async t => {
    const f = await fixture(t);
    const path = provider === 'claude' ? f.claude : f.codex;
    const cwd = '/work/twoflex-mono';
    const context = (folder: string) => provider === 'claude'
      ? { type: 'user', sessionId: rootId, cwd: folder, timestamp: now(), message: { role: 'user', content: 'Continue' } }
      : row('turn_context', { cwd: folder, model: 'codex-model' });
    await writeFile(path, lines(provider === 'claude' ? [context(cwd)] : [row('session_meta', { id: rootId, cwd, timestamp: now() })]));
    await f.service.refresh();
    for (const folder of [`${cwd}/twoflex/src/twoflex/src`, cwd, `${cwd}/another`]) {
      await appendFile(path, lines([context(folder)]));
      await f.service.refresh();
      assert.equal(f.service.get(`${provider}:${rootId}`)?.cwd, cwd);
      assert.equal(f.service.get(`${provider}:${rootId}`)?.project, 'twoflex-mono');
    }
    const fresh = new SessionService({ codexHome: f.codexHome, claudeHome: f.claudeHome });
    t.after(() => fresh.stop());
    await fresh.refresh();
    assert.equal(fresh.get(`${provider}:${rootId}`)?.cwd, cwd);
    assert.equal(fresh.get(`${provider}:${rootId}`)?.project, 'twoflex-mono');
  });

  test(`${provider} ignores malformed initial folders and preserves the first valid path literally`, async t => {
    const f = await fixture(t);
    const path = provider === 'claude' ? f.claude : f.codex;
    const context = (cwd: unknown) => provider === 'claude'
      ? { type: 'user', sessionId: rootId, cwd, timestamp: now(), message: { role: 'user', content: 'Continue' } }
      : row('turn_context', { cwd });
    const metadata = provider === 'codex' ? [row('session_meta', { id: rootId, cwd: 'relative/invalid', timestamp: now() })] : [];
    await writeFile(path, lines([...metadata, ...[undefined, null, '', '  ', './relative', '/invalid\0path', 42].map(context)]));
    await f.service.refresh();
    assert.equal(f.service.get(`${provider}:${rootId}`)?.cwd, '');
    const valid = '/work/project with spaces ';
    await appendFile(path, lines([context(valid), context('/another/project'), context('')]));
    await f.service.refresh();
    assert.equal(f.service.get(`${provider}:${rootId}`)?.cwd, valid);
    assert.equal(f.service.get(`${provider}:${rootId}`)?.project, 'project with spaces ');
    const fresh = new SessionService({ codexHome: f.codexHome, claudeHome: f.claudeHome });
    t.after(() => fresh.stop()); await fresh.refresh();
    assert.equal(fresh.get(`${provider}:${rootId}`)?.cwd, valid);
  });
}

test('Claude child keeps its own first project folder when later tool records change cwd', async t => {
  const { service, claudeHome } = await fixture(t);
  const folder = join(claudeHome, 'projects', 'test', rootId, 'subagents');
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'agent-child-project.jsonl');
  const message = (cwd: string) => ({ type: 'user', sessionId: rootId, cwd, timestamp: now(), message: { role: 'user', content: 'Child task' } });
  await writeFile(path, lines([message('/work/child-project')]));
  await service.refresh();
  await appendFile(path, lines([message('/work/child-project/deep/src')]));
  await service.refresh();
  assert.equal(service.get('claude:child-project')?.cwd, '/work/child-project');
  assert.equal(service.get('claude:child-project')?.parentId, `claude:${rootId}`);
});

test('Codex malformed child metadata falls back only to its own history and ignores copied metadata', async t => {
  const { service, codex } = await fixture(t);
  const created = now();
  await writeFile(codex, lines([
    row('session_meta', { id: childId, timestamp: created, cwd: '/invalid\0path', thread_source: 'subagent', parent_thread_id: rootId, subagent_history_start_ordinal: 3 }, created),
    row('session_meta', { id: rootId, cwd: '/parent', timestamp: old }, old),
    row('turn_context', { cwd: '/parent/copied' }, created),
    row('turn_context', { cwd: '/work/child' }, created),
    row('session_meta', { id: childId, cwd: '/later/duplicate', timestamp: created }, created),
    row('turn_context', { cwd: '/work/child/nested' }, created),
  ]));
  await service.refresh();
  assert.equal(service.get(`codex:${childId}`)?.cwd, '/work/child');
  assert.equal(service.get(`codex:${childId}`)?.project, 'child');
});

test('freshly copied old unfinished transcripts never appear working', async (t) => {
  const { service, codex } = await fixture(t);
  await writeFile(codex, lines([row('session_meta', { id: rootId, cwd: '/old', timestamp: old }, old), row('event_msg', { type: 'task_started' }, old), codexMessage('user', 'An old abandoned task', old)]));
  await service.refresh();
  const session = service.get(`codex:${rootId}`)!;
  assert.equal(session.status, 'error');
  assert.equal(session.updatedAt, old, 'file birthtime must not manufacture recent activity');
});

test('Codex copied parent metadata cannot replace subagent identity or finish its new turn', async (t) => {
  const { service, codex } = await fixture(t);
  const current = now();
  await writeFile(codex, lines([
    row('session_meta', { id: childId, session_id: rootId, parent_thread_id: rootId, timestamp: current, cwd: '/work', agent_nickname: 'Ada', source: { subagent: { thread_spawn: { parent_thread_id: rootId } } } }, current),
    row('session_meta', { id: rootId, timestamp: old, cwd: '/old' }, old),
    codexMessage('user', 'Copied parent prompt', old),
    row('event_msg', { type: 'task_complete' }, old),
    row('event_msg', { type: 'task_started' }, current),
    codexMessage('user', 'Review authentication', current),
  ]));
  await service.refresh();
  const session = service.get(`codex:${childId}`)!;
  assert.equal(service.get(`codex:${rootId}`), undefined);
  assert.equal(session.parentId, `codex:${rootId}`);
  assert.equal(session.agentName, 'Ada');
  assert.equal(session.cwd, '/work');
  assert.equal(session.title, 'Review authentication');
  assert.equal(session.status, 'working');
  assert.equal(session.messageCount, 1);
  assert.deepEqual((await service.detail(session.id))?.messages.map(message => message.text), ['Review authentication']);
});

test('Codex explicit child history boundary excludes copied records with rewritten timestamps from every page', async t => {
  const { service, codexHome, claudeHome, codex } = await fixture(t);
  const created = now();
  const request = new Date(Date.parse(created) + 1000).toISOString();
  const completed = new Date(Date.parse(created) + 2000).toISOString();
  const metadata = row('session_meta', { id: childId, timestamp: created, cwd: '/work/child', agent_nickname: 'Ada',
    source: { subagent: { thread_spawn: { parent_thread_id: rootId } } }, subagent_history_start_ordinal: 6 }, created);
  const inherited = [metadata, row('session_meta', { id: rootId, timestamp: old }, old),
    codexMessage('user', 'Copied parent prompt', created), codexMessage('assistant', 'Copied parent answer', created, 'final_answer'),
    row('event_msg', { type: 'task_complete' }, created), row('turn_context', { model: 'parent-model', cwd: '/parent' }, created)];
  await writeFile(codex, lines(inherited));
  await service.refresh();
  assert.equal(service.get(`codex:${childId}`)?.messageCount, 0, 'a partial child file never exposes inherited messages');
  assert.equal(service.get(`codex:${childId}`)?.lastCompletedAt, undefined);
  assert.deepEqual((await service.detail(`codex:${childId}`))?.messages, []);
  const own = [row('event_msg', { type: 'task_started' }, request),
    row('response_item', { type: 'agent_message', author: '/root', recipient: '/root/reviewer', content: [{ type: 'input_text', text: 'Review the login implementation' }] }, request),
    codexMessage('user', 'Check authentication', request), codexMessage('assistant', 'Checking the login flow.', request, 'commentary'),
    codexMessage('assistant', 'Authentication checked.', completed, 'final_answer')];
  await appendFile(codex, lines(own));
  await service.refresh();
  const expected = ['Review the login implementation', 'Check authentication', 'Checking the login flow.', 'Authentication checked.'];
  const session = service.get(`codex:${childId}`)!;
  assert.equal(session.title, 'Check authentication');
  assert.equal(session.cwd, '/work/child');
  assert.equal(session.model, undefined, 'copied context cannot overwrite child metadata');
  assert.equal(session.messageCount, 4);
  assert.equal(session.lastRequestAt, request);
  assert.equal(session.lastCompletedAt, completed);
  const received: string[] = [];
  let before: number | undefined;
  do {
    const page = (await service.detail(session.id, before, 1))!;
    received.unshift(...page.messages.map(message => message.text));
    if (before !== undefined && page.nextBefore !== undefined) assert.ok(page.nextBefore < before);
    before = page.nextBefore;
  } while (before !== undefined);
  assert.deepEqual(received, expected);
  const reloaded = new SessionService({ codexHome, claudeHome });
  await reloaded.refresh();
  assert.deepEqual((await reloaded.detail(session.id))?.messages.map(message => message.text), expected);
  await writeFile(codex, lines([row('session_meta', { ...metadata.payload, subagent_history_start_ordinal: 1 }, created),
    codexMessage('user', 'Rotated child request', request)]));
  await service.refresh();
  assert.equal(service.get(session.id)?.messageCount, 1);
  assert.equal(service.get(session.id)?.lastCompletedAt, undefined);
  assert.deepEqual((await service.detail(session.id))?.messages.map(message => message.text), ['Rotated child request']);
});

test('user-created Codex forks remain independent sessions even with parent metadata', async t => {
  const { service, codex } = await fixture(t);
  await writeFile(codex, lines([row('session_meta', { id: childId, forked_from_id: rootId, parent_thread_id: rootId,
    source: 'vscode', thread_source: 'user', timestamp: now() }), codexMessage('user', 'My independent task')]));
  await service.refresh();
  const session = service.get(`codex:${childId}`)!;
  assert.equal(session.isSubagent, false);
  assert.equal(session.resumable, true);
  assert.equal(session.parentId, `codex:${rootId}`);
  assert.equal((await service.detail(session.id))?.messages[0]?.text, 'My independent task');
});

test('Codex ordering changes only for human requests and terminal events, never streaming activity or file mtime', async t => {
  const { service, codexHome, codex } = await fixture(t);
  const timestamp = Date.now();
  const at = (seconds: number) => new Date(timestamp + seconds * 1000).toISOString();
  const other = join(codexHome, 'sessions', `rollout-${childId}.jsonl`);
  await writeFile(codex, lines([row('session_meta', { id: rootId, timestamp: at(0) }, at(0)), codexMessage('user', 'Older task', at(1))]));
  await writeFile(other, lines([row('session_meta', { id: childId, timestamp: at(0) }, at(0)), codexMessage('user', 'Newer task', at(2))]));
  await service.refresh();
  const expectedOrder = [`codex:${childId}`, `codex:${rootId}`];
  assert.deepEqual(service.list().map(session => session.id), expectedOrder);
  await appendFile(codex, lines([
    codexMessage('assistant', 'Streaming progress', at(3), 'commentary'),
    row('response_item', { type: 'function_call', name: 'exec', arguments: '{}' }, at(4)),
    row('response_item', { type: 'function_call_output', output: 'Completed a tool call' }, at(5)),
    codexMessage('user', '# AGENTS.md instructions\nInjected configuration', at(6)),
    row('event_msg', { type: 'token_count' }, at(7)),
    row('event_msg', { type: 'task_started' }, at(8)),
    row('event_msg', { type: 'error', will_retry: true }, at(9)),
  ]));
  await service.refresh(true);
  let session = service.get(`codex:${rootId}`)!;
  assert.equal(session.lastRequestAt, at(1));
  assert.equal(session.lastCompletedAt, undefined);
  assert.equal(session.updatedAt, at(9));
  assert.deepEqual(service.list().map(session => session.id), expectedOrder);
  await appendFile(codex, lines([codexMessage('assistant', 'Finished.', at(10), 'final')]));
  await service.refresh();
  session = service.get(`codex:${rootId}`)!;
  assert.equal(session.lastCompletedAt, at(10));
  assert.deepEqual(service.list().map(session => session.id), expectedOrder.toReversed());
  await appendFile(codex, lines([codexMessage('user', 'Follow up', at(11)), row('event_msg', { type: 'turn_aborted' }, at(12))]));
  await service.refresh();
  assert.equal(service.get(session.id)?.lastRequestAt, at(11));
  assert.equal(service.get(session.id)?.lastCompletedAt, at(12));
  await appendFile(codex, lines([row('event_msg', { type: 'error' }, at(13))]));
  await service.refresh();
  assert.equal(service.get(session.id)?.lastCompletedAt, at(13));
});

test('Claude tool results, injected context and partial responses do not change request or completion times', async t => {
  const { service, claude } = await fixture(t);
  const timestamp = Date.now();
  const at = (seconds: number) => new Date(timestamp + seconds * 1000).toISOString();
  const message = (type: string, content: unknown, second: number, stop_reason?: string) => ({ type, sessionId: rootId,
    timestamp: at(second), message: { role: type, content, stop_reason } });
  await writeFile(claude, lines([message('user', 'Check the migration', 1),
    message('assistant', [{ type: 'text', text: 'Working' }], 2),
    message('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], 3, 'tool_use'),
    message('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'Done' }], 4),
    message('user', '<system-reminder>Injected context</system-reminder>', 5),
    { ...message('assistant', 'Synthetic result', 6, 'end_turn'), isMeta: true },
    { type: 'system', subtype: 'stop_hook_summary', preventedContinuation: true, timestamp: at(7) },
  ]));
  await service.refresh();
  const id = `claude:${rootId}`;
  assert.equal(service.get(id)?.lastRequestAt, at(1));
  assert.equal(service.get(id)?.lastCompletedAt, undefined);
  await appendFile(claude, lines([message('assistant', 'Finished', 8, 'end_turn')]));
  await service.refresh();
  assert.equal(service.get(id)?.lastCompletedAt, at(8));
  await appendFile(claude, lines([message('user', 'Continue', 9), message('assistant', 'Output limit', 10, 'max_tokens')]));
  await service.refresh();
  assert.equal(service.get(id)?.lastRequestAt, at(9));
  assert.equal(service.get(id)?.lastCompletedAt, at(10));
});

test('missing or invalid log timestamps never manufacture request and completion times', async t => {
  const { service, codex } = await fixture(t);
  const original = codexMessage('user', 'Real request', '2026-09-15T00:00:00.000Z');
  const createdAt = Date.parse(old) / 1000;
  original.payload.internal_chat_message_metadata_passthrough = { create_time: createdAt };
  await writeFile(codex, lines([row('session_meta', { id: rootId, timestamp: old }, old), original,
    codexMessage('user', 'Missing timestamp', 'invalid'), codexMessage('assistant', 'Missing completion time', '', 'final')]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.lastRequestAt, old);
  assert.equal(service.get(`codex:${rootId}`)?.lastCompletedAt, undefined);
});

test('native guardian permission assessors are excluded while user code-reviewer children remain visible',async(t)=>{
  const {service,codexHome,codex}=await fixture(t);
  await writeFile(codex,lines([row('session_meta',{id:rootId,cwd:'/work',thread_source:'guardian_review',source:{subagent:{other:'guardian'}},parent_thread_id:childId}),codexMessage('user','Internal permission assessment')]));
  await writeFile(join(codexHome,'sessions',`rollout-${childId}.jsonl`),lines([row('session_meta',{id:childId,cwd:'/work',thread_source:'subagent',source:{subagent:{thread_spawn:{parent_thread_id:rootId}}},agent_nickname:'code-reviewer'}),codexMessage('user','Review the user-facing changes')]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`),undefined);
  assert.equal(await service.detail(`codex:${rootId}`),undefined);
  assert.equal(service.get(`codex:${childId}`)?.agentName,'code-reviewer');
  assert.equal(service.list().length,1);
});

test('Claude subagents retain separate IDs and tool results are not mistaken for human prompts', async (t) => {
  const { service, claudeHome } = await fixture(t);
  const folder = join(claudeHome, 'projects', 'test', rootId, 'subagents');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'agent-a123.jsonl'), lines([
    { type: 'user', sessionId: rootId, agentId: 'a123', cwd: '/work/claude', timestamp: now(), uuid: 'u1', message: { role: 'user', content: 'Run the database migration tests' } },
    { type: 'assistant', sessionId: rootId, timestamp: now(), uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], stop_reason: 'tool_use' } },
    { type: 'user', sessionId: rootId, timestamp: now(), uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'All tests passed.' }] } },
    { type: 'assistant', sessionId: rootId, timestamp: now(), uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'The migration is verified.' }], stop_reason: 'end_turn' } },
  ]));
  await service.refresh();
  const session = service.get('claude:a123')!;
  assert.equal(session.parentId, `claude:${rootId}`);
  assert.equal(session.resumable, false);
  assert.equal(session.model, 'claude-opus-4-6');
  assert.equal(session.status, 'completed');
  const detail = await service.detail('claude:a123');
  assert.deepEqual(detail?.messages.map((message) => message.role), ['user', 'tool', 'tool', 'assistant']);
  assert.equal(detail?.messages[2]?.toolName, 'result');
  assert.equal(detail?.messages[2]?.text, 'All tests passed.');
});

test('pagination crosses large UTF-8 records without duplicates, gaps, or loading all history', async (t) => {
  const { service, codex } = await fixture(t);
  const expected = Array.from({ length: 31 }, (_, i) => `${i} 메시지 ${i === 14 ? '한글'.repeat(100_000) : '내용'}`);
  await writeFile(codex, lines([row('session_meta', { id: rootId, timestamp: old, cwd: '/work' }, old), ...expected.map((value) => codexMessage('user', value, old))]));
  await service.refresh();
  const received: string[] = [];
  let before: number | undefined;
  let pages = 0;
  do {
    const detail = await service.detail(`codex:${rootId}`, before, 7);
    assert.ok(detail);
    received.unshift(...detail.messages.map((message) => message.text));
    if (before !== undefined && detail.nextBefore !== undefined) assert.ok(detail.nextBefore < before);
    before = detail.nextBefore;
    assert.ok(++pages < 10);
  } while (before !== undefined);
  assert.equal(received.length, expected.length);
  assert.deepEqual(received.map((value) => value.split(' ')[0]), expected.map((value) => value.split(' ')[0]));
  assert.ok(!received[14]!.includes('�'), 'UTF-8 must not break at chunk boundaries');
});

test('partial trailing writes and malformed lines recover, then rotation resets summary', async (t) => {
  const { service, codex } = await fixture(t);
  const partial = JSON.stringify(codexMessage('user', 'A partially written message'));
  await writeFile(codex, lines([row('session_meta', { id: rootId, timestamp: now() })]) + partial.slice(0, 50));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 0);
  await appendFile(codex, partial.slice(50) + '\n{malformed}\n' + lines([codexMessage('assistant', 'Recovered.', now(), 'final')]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 2);
  assert.equal((await service.detail(`codex:${rootId}`))?.messages.length, 2);
  await writeFile(codex, lines([row('session_meta', { id: rootId, timestamp: now() }), codexMessage('user', 'New rotated file')]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.messageCount, 1);
  assert.equal(service.get(`codex:${rootId}`)?.title, 'New rotated file');
  await rm(codex);
  await service.refresh();
  assert.equal(service.list().length, 0);
});

test('archiving does not falsely mark an unfinished task completed', async (t) => {
  const { service, codexHome } = await fixture(t);
  await mkdir(join(codexHome, 'archived_sessions'), { recursive: true });
  await writeFile(join(codexHome, 'archived_sessions', `${rootId}.jsonl`), lines([
    row('session_meta', { id: rootId, timestamp: now() }), row('event_msg', { type: 'task_started' }), codexMessage('user', 'Archived task'),
  ]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.status, 'error');
  assert.equal(service.get(`codex:${rootId}`)?.statusReason, 'Archived without a completed last task');
  await appendFile(join(codexHome, 'archived_sessions', `${rootId}.jsonl`), lines([row('event_msg', {type:'task_complete'})]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.status, 'completed');
});

test('giant metadata records cannot trap pagination on an empty page', async (t) => {
  const {service,codex}=await fixture(t);
  await writeFile(codex, lines([row('session_meta',{id:rootId,timestamp:old,cwd:'/work'},old),codexMessage('user','Before giant metadata',old)]));
  await appendFile(codex,'{"type":"world_state","payload":"');
  await appendFile(codex,'x'.repeat(40*1024*1024));
  await appendFile(codex,'"}\n'+lines([codexMessage('assistant','After giant metadata',now(),'final')]));
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.messageCount,2);
  const received:string[]=[];
  let before:number|undefined;
  let pages=0;
  do{
    const detail=await service.detail(`codex:${rootId}`,before,1);
    assert.ok(detail);
    received.unshift(...detail.messages.map(message=>message.text));
    if(before!==undefined&&detail.nextBefore!==undefined)assert.ok(detail.nextBefore<before,'every page must advance its cursor, including empty metadata pages');
    before=detail.nextBefore;
    assert.ok(++pages<8,'history must remain reachable behind an oversized record');
  }while(before!==undefined);
  assert.deepEqual(received,['Before giant metadata','After giant metadata']);
});

test('newer Claude turn logs take precedence over cached idle or busy registry states', async (t)=>{
  const {service,claude,claudeHome}=await fixture(t);
  await mkdir(join(claudeHome,'sessions'),{recursive:true});
  const timestamp=Date.now();
  await writeFile(join(claudeHome,'sessions',`${process.pid}.json`),JSON.stringify({pid:process.pid,sessionId:rootId,status:'idle',updatedAt:timestamp-1000}));
  await writeFile(claude,lines([{type:'user',sessionId:rootId,cwd:'/work',timestamp:new Date(timestamp).toISOString(),message:{role:'user',content:'A new live turn'}}]));
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status,'working','stale cached idle cannot authorize a concurrent writer');
  const second=new SessionService({codexHome:service.codexHome,claudeHome,inspectProcesses:async()=>({claude:new Map([[rootId,{status:'busy',updatedAt:timestamp-1000}]]),codex:new Set(),providerRunning:{claude:true,codex:false}})});
  await appendFile(claude,lines([{type:'assistant',sessionId:rootId,timestamp:new Date(timestamp+1).toISOString(),message:{role:'assistant',content:'Finished',stop_reason:'end_turn'}}]));
  await second.refresh();
  assert.equal(second.get(`claude:${rootId}`)?.status,'idle','a newer completed turn overrides an older busy registry');
});

test('exact open Codex rollout keeps a silent long-running turn live without reviving unrelated sessions', async (t)=>{
  const {codexHome,claudeHome,codex}=await fixture(t);
  const openFiles=`p123\nn${join(codexHome,'sessions','2026','09','14',`rollout-2026-09-14-${rootId}.jsonl`)}\nn/elsewhere/sessions/${childId}.jsonl\nn${join(codexHome,'auth.json')}\n`;
  const live=parseCodexOpenFiles(openFiles,codexHome);
  assert.deepEqual([...live],[rootId]);
  await writeFile(codex,lines([row('session_meta',{id:rootId,cwd:'/work',timestamp:old},old),codexMessage('user','A long silent turn',old)]));
  const service=new SessionService({codexHome,claudeHome,inspectProcesses:async()=>({claude:new Map(),codex:live,providerRunning:{claude:false,codex:true}})});
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.status,'working');
  assert.equal(service.get(`codex:${rootId}`)?.activeProcess,true);
});

test('instruction admission can refresh writer ownership without waiting for the display cache', async t => {
  const { codexHome, claudeHome, codex } = await fixture(t);
  await writeFile(codex, lines([
    row('session_meta', { id: rootId, cwd: '/work', timestamp: old }, old),
    codexMessage('assistant', 'Finished', old, 'final'),
  ]));
  let live = false;
  let probes = 0;
  const service = new SessionService({ codexHome, claudeHome, inspectProcesses: async () => {
    probes++;
    return { claude: new Map(), codex: new Set(live ? [rootId] : []), providerRunning: { claude: false, codex: live } };
  } });
  await service.refresh();
  assert.equal(service.get(`codex:${rootId}`)?.activeProcess, false);
  live = true;
  await service.refresh();
  assert.equal(probes, 1);
  await service.refresh(true);
  assert.equal(probes, 2);
  assert.equal(service.get(`codex:${rootId}`)?.status, 'idle');
  assert.equal(service.get(`codex:${rootId}`)?.activeProcess, true);
});

test('a background task notice Claude Code writes as a user turn reads as a notice, not as the owner speaking', () => {
  const content = '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/private/tmp/tasks/b1.output</output-file>\n<status>completed</status>\n'
    + '<summary>Background command "Run the checks" completed (exit code 0)</summary>\n<event>check exit=0</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>';
  const row = { type: 'user', uuid: 'notice', origin: { kind: 'task-notification' }, timestamp: '2026-09-24T00:00:00.000Z', message: { role: 'user', content } };
  assert.deepEqual(parseMessages('claude', row), [{ id: 'notice:0', role: 'system', toolName: 'Background task', timestamp: '2026-09-24T00:00:00.000Z',
    text: '**completed** · Background command "Run the checks" completed (exit code 0)\n\ncheck exit=0' }]);
  // Older transcripts carry no origin; the tag alone tells it apart. One with nothing to read is left out.
  assert.equal(parseMessages('claude', { ...row, origin: undefined })[0]?.role, 'system');
  assert.deepEqual(parseMessages('claude', { ...row, message: { role: 'user', content: '<task-notification>\n</task-notification>' } }), []);
  assert.equal(parseMessages('claude', { ...row, origin: undefined, message: { role: 'user', content: 'Please explain <task-notification> tags' } })[0]?.role, 'user');
});

test('Claude\'s narration between tool calls reads as the agent\'s words, marked as a summary; its reasoning stays hidden', () => {
  const at = '2026-11-13T00:47:17.000Z';
  const row = (uuid: string, content: unknown[]) => ({ type: 'assistant', uuid, timestamp: at, message: { role: 'assistant', content } });
  // Claude Code writes each block as its own row: reasoning, narration, then the tool call.
  assert.deepEqual(parseMessages('claude', row('reason', [{ type: 'thinking', thinking: 'Private reasoning', signature: thinkingSignature('thinking') }])), []);
  assert.deepEqual(parseMessages('claude', row('narr', [{ type: 'thinking', thinking: '두 작업자가 끝날 때까지 대기하며, 완료되면 보고하겠습니다.\n\n', signature: thinkingSignature('narration') }])),
    [{ id: 'narr:0', role: 'assistant', text: '두 작업자가 끝날 때까지 대기하며, 완료되면 보고하겠습니다.', timestamp: at, summary: true }]);
  // Within one row it keeps its place among the other blocks.
  const mixed = parseMessages('claude', row('mixed', [{ type: 'text', text: 'Before' }, { type: 'thinking', thinking: 'Between', signature: thinkingSignature('narration') },
    { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }]));
  assert.deepEqual(mixed.map(message => [message.role, message.text, message.summary]), [['assistant', 'Before', undefined], ['assistant', 'Between', true], ['tool', '{\n  "command": "ls"\n}', undefined]]);
  // A user row never carries narration.
  assert.deepEqual(parseMessages('claude', { type: 'user', uuid: 'u', timestamp: at, message: { role: 'user', content: [{ type: 'thinking', thinking: 'x', signature: thinkingSignature('narration') }] } }), []);
});

test('a message sent while Claude works reads as the owner speaking, though Claude Code writes it only as the command it took', () => {
  const row = { type: 'attachment', uuid: 'queued', timestamp: '2026-09-27T10:21:55.026Z', attachment: { type: 'queued_command',
    prompt: [{ type: 'text', text: 'Both run in the Korean region, so latency is fine.' }], source_uuid: 'run-1', commandMode: 'prompt' } };
  assert.deepEqual(parseMessages('claude', row), [{ id: 'queued:0', role: 'user', text: 'Both run in the Korean region, so latency is fine.', timestamp: '2026-09-27T10:21:55.026Z' }]);
  assert.equal(parseMessages('claude', { ...row, attachment: { ...row.attachment, prompt: 'As a plain string' } })[0]?.text, 'As a plain string');
  // Other queued modes and attachments are not the owner speaking.
  assert.deepEqual(parseMessages('claude', { ...row, attachment: { ...row.attachment, commandMode: 'bash' } }), []);
  assert.deepEqual(parseMessages('claude', { ...row, attachment: { ...row.attachment, isMeta: true } }), []);
  assert.deepEqual(parseMessages('claude', { ...row, attachment: { type: 'hook_success' } }), []);
});

test('a background task that ends while Claude works reads as its notice, though Claude Code writes it only as a queued command', () => {
  // As Claude Code 2.1.322 wrote it into a terminal session's transcript.
  const prompt = '<task-notification>\n<task-id>b63u9ztgr</task-id>\n<tool-use-id>toolu_01</tool-use-id>\n<output-file>/private/tmp/b63u9ztgr.output</output-file>\n'
    + '<status>completed</status>\n<summary>Background command "Check machine load" completed (exit code 0)</summary>\n</task-notification>';
  const row = { type: 'attachment', uuid: 'notice', timestamp: '2026-11-12T12:00:09.000Z', entrypoint: 'cli',
    attachment: { type: 'queued_command', prompt, commandMode: 'task-notification' } };
  assert.deepEqual(parseMessages('claude', row), [{ id: 'notice:0', role: 'system', toolName: 'Background task', timestamp: '2026-11-12T12:00:09.000Z',
    text: '**completed** · Background command "Check machine load" completed (exit code 0)' }]);
  assert.equal(parseMessages('claude', { ...row, attachment: { ...row.attachment, prompt: prompt.replace('completed</status>', 'failed</status>') } })[0]?.isError, true);
  assert.deepEqual(parseMessages('claude', { ...row, attachment: { ...row.attachment, prompt: '<task-notification>\n</task-notification>' } }), []);
});

test('a slash command Claude Code records as a system row reads like one recorded as a user row', () => {
  const row = { type: 'system', subtype: 'local_command', uuid: 'model', timestamp: '2026-11-12T12:27:44.569Z', isMeta: false, level: 'info',
    content: '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args></command-args>' };
  assert.deepEqual(parseMessages('claude', row), [{ id: 'model:0', role: 'user', text: row.content, timestamp: row.timestamp }]);
  assert.equal(parseMessages('claude', { ...row, content: '<local-command-stdout>Kept model as `Fable 5.2`</local-command-stdout>' })[0]?.text,
    '<local-command-stdout>Kept model as `Fable 5.2`</local-command-stdout>');
  assert.deepEqual(parseMessages('claude', { ...row, isMeta: true }), []);
  assert.deepEqual(parseMessages('claude', { ...row, subtype: 'informational', content: 'Claude can\'t use thinking from another organization' }), []);
});

function terminalCommandRows() {
  const at = (seconds: number) => new Date(Date.now() - 60_000 + seconds * 1000).toISOString();
  const base = { sessionId: rootId, cwd: '/work/game', entrypoint: 'cli' };
  return lines([
    { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'continue' } },
    { ...base, type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-fable-5-2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } },
    { ...base, type: 'system', subtype: 'turn_duration', timestamp: at(1) },
    { ...base, type: 'user', isMeta: true, timestamp: at(2), message: { role: 'user', content: '<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>' } },
    { ...base, type: 'user', timestamp: at(2), message: { role: 'user', content: '<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args></command-args>' } },
    { ...base, type: 'user', timestamp: at(2), message: { role: 'user', content: '<local-command-stdout>Cancelled</local-command-stdout>' } },
    { ...base, type: 'system', subtype: 'local_command', timestamp: at(3), content: '<command-name>/model</command-name>' },
  ]);
}

test('slash commands run in the terminal after a finished turn start no work', async (t) => {
  const { service, claude } = await fixture(t);
  await writeFile(claude, terminalCommandRows());
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status, 'completed');
  assert.equal(service.get(`claude:${rootId}`)?.lastMessage, '<command-name>/model</command-name>');
  // They are no request either: the last one is still `continue`.
  assert.equal(service.get(`claude:${rootId}`)?.lastRequestAt, new Date(Date.parse(service.get(`claude:${rootId}`)!.createdAt)).toISOString());
});

test('an open Claude window waiting for input while its background shell runs is not working', async (t) => {
  const { service, claude, claudeHome } = await fixture(t);
  await mkdir(join(claudeHome, 'sessions'), { recursive: true });
  await writeFile(join(claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: rootId, status: 'shell', updatedAt: Date.now() }));
  await writeFile(claude, terminalCommandRows());
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status, 'idle');
  assert.equal(service.get(`claude:${rootId}`)?.statusReason, 'Claude process is waiting for input while a background shell runs');
});

/** What Claude Code's registry file held while a terminal session waited, was answered, and went on. */
const terminal = (status: string, more: object = {}) => ({ pid: process.pid, sessionId: rootId, cwd: '/work/game', version: '2.1.355', kind: 'interactive', entrypoint: 'cli', status, ...more });

test('a terminal session whose permission prompt is open waits for an approval, until the registry says it goes on', async (t) => {
  const { service, claude, claudeHome } = await fixture(t);
  await mkdir(join(claudeHome, 'sessions'), { recursive: true });
  // Written after this test process started, or it would be the record of an earlier process with its number.
  const registry = (value: object, pid: number = process.pid) => writeFile(join(claudeHome, 'sessions', `${pid}.json`), JSON.stringify({ ...value, updatedAt: Date.now(), pid }));
  const start = Date.now() - 10_000, at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const base = { sessionId: rootId, cwd: '/work/game', entrypoint: 'cli' };
  const call = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'rm -rf build' } });
  const result = (id: string, seconds: number) => ({ ...base, type: 'user', timestamp: at(seconds), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  await writeFile(claude, lines([
    { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'clean up' } },
    { ...base, type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-opus-5-6', content: [call('t1'), call('t2')] } },
  ]));
  const opened = start + 2_000, session = () => service.get(`claude:${rootId}`)!;
  await registry(terminal('waiting', { waitingFor: 'permission prompt', statusUpdatedAt: opened }));
  await service.refresh(true);
  assert.deepEqual([session().status, session().waiting], ['working', { for: 'approval', since: new Date(opened).toISOString() }]);
  // The other tool of the same answer ends: its record is newer than the registry, and the prompt is still open.
  await appendFile(claude, lines([result('t1', 20)]));
  await service.refresh();
  assert.equal(session().waiting?.for, 'approval');
  // Approved: the registry says so at its next reading.
  await appendFile(claude, lines([result('t2', 21)]));
  await registry(terminal('busy', { statusUpdatedAt: start + 5_000 }));
  await service.refresh(true);
  assert.deepEqual([session().status, session().waiting], ['working', undefined]);
  await registry(terminal('waiting', { waitingFor: 'input needed', statusUpdatedAt: start + 6_000 }));
  await service.refresh(true);
  assert.deepEqual(session().waiting, { for: 'answer', since: new Date(start + 6_000).toISOString() });
  // `claude -p`, as Tower's own turns, writes the same while its approval card is open: no terminal can answer that.
  await registry(terminal('waiting', { waitingFor: 'input needed', statusUpdatedAt: start + 6_000, entrypoint: 'sdk-cli' }));
  await service.refresh(true);
  assert.equal(session().waiting, undefined);
  // A process that is gone waits for nobody, whatever its file still says.
  await rm(join(claudeHome, 'sessions', `${process.pid}.json`));
  await registry(terminal('waiting', { waitingFor: 'input needed', statusUpdatedAt: start + 6_000 }), 2147483647);
  await service.refresh(true);
  assert.equal(session().waiting, undefined);
});

test('what each registry state of a terminal session says of waiting', () => {
  const clock = Date.parse('2026-12-20T09:00:00.000Z'), first = new Date(clock).toISOString();
  const file = { ino: 1, size: 0, mtimeMs: clock, birthtimeMs: clock, birthtime: new Date(clock), mtime: new Date(clock) } as unknown as Parameters<typeof initial>[2];
  const state = (archived = false) => initial(`/claude/projects/test/${rootId}.jsonl`, 'claude', file, archived);
  const read = (of: ReturnType<typeof state>, live: LiveSession | undefined, now = clock) => {
    applyStatus(of, { claude: new Map(live ? [[rootId, live]] : []), codex: new Set(), providerRunning: { claude: true, codex: false } }, now);
    return of.session.waiting;
  };
  for (const [status, waitingFor, expected] of [
    ['waiting', 'permission prompt', 'approval'], ['waiting', 'sandbox request', 'approval'], ['waiting', 'worker request', 'approval'], ['waiting', 'input needed', 'answer'],
    ['waiting', 'dialog open', undefined], ['waiting', 'something newer', undefined], ['waiting', undefined, undefined], ['waiting', 'constructor', undefined],
    ['busy', 'permission prompt', undefined], ['idle', undefined, undefined], ['shell', undefined, undefined], [undefined, undefined, undefined],
  ] as const) assert.equal(read(state(), { status, waitingFor, updatedAt: clock })?.for, expected, `${status} for ${waitingFor}`);
  for (const [entrypoint, expected] of [['cli', 'answer'], ['claude-vscode', 'answer'], ['sdk-cli', undefined], ['sdk-ts', undefined], ['sdk-py', undefined]] as const)
    assert.equal(read(state(), { status: 'waiting', waitingFor: 'input needed', entrypoint })?.for, expected, entrypoint);
  assert.equal(read(state(true), { status: 'waiting', waitingFor: 'input needed' }), undefined, 'an archived session waits for nobody');

  const one = state();
  one.activity = 'completed'; one.activityAt = clock + 9_000; one.session.status = 'completed';
  assert.deepEqual(read(one, { status: 'waiting', waitingFor: 'worker request', updatedAt: clock }), { for: 'approval', since: first }, 'the main answer is over; its subagent waits');
  assert.equal(one.session.status, 'working');
  // Without a time of its own it is the first sight of it that counts.
  assert.equal(read(one, { status: 'waiting', waitingFor: 'worker request' }, clock + 8_000)?.since, first);
  assert.deepEqual(read(one, { status: 'waiting', waitingFor: 'input needed' }, clock + 24_000), { for: 'answer', since: new Date(clock + 24_000).toISOString() }, 'another thing to wait for is another wait');
  assert.equal(read(one, { status: 'busy', updatedAt: clock + 32_000 }, clock + 32_000), undefined);
  assert.equal(read(one, { status: 'waiting', waitingFor: 'input needed' }, clock + 40_000)?.since, new Date(clock + 40_000).toISOString(), 'asked again after going on, it is a new wait');
  assert.equal(read(one, undefined, clock + 48_000), undefined, 'its process is gone');

  const two = state(), prompt = (statusUpdatedAt: number): LiveSession => ({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt });
  const since = (seconds: number) => new Date(clock + seconds * 1000).toISOString();
  assert.equal(read(two, prompt(clock), clock + 4_000)?.since, first);
  assert.equal(read(two, prompt(clock), clock + 12_000)?.since, first, 'one wait keeps its time');
  assert.equal(read(two, prompt(clock + 15_000), clock + 20_000)?.since, since(15), 'approved and asked again between two readings: the next prompt');
  assert.equal(read(two, prompt(clock + 3_600_000), clock + 28_000)?.since, since(15), 'a time ahead of the clock tells nothing');
  assert.equal(read(state(), prompt(clock + 3_600_000))?.since, first);
});

test('a slash command Claude answers is the request and its answer the work, as with a typed request', async (t) => {
  const { service, claude } = await fixture(t);
  const start = Date.now() - 10_000; // well inside the two minutes a log turn stays fresh
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const base = { sessionId: rootId, cwd: '/work/game', entrypoint: 'cli' };
  const rows = [
    { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'continue' } },
    { ...base, type: 'assistant', timestamp: at(1), message: { role: 'assistant', model: 'claude-fable-5-2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } },
    { ...base, type: 'system', subtype: 'turn_duration', timestamp: at(1) },
    { ...base, type: 'user', timestamp: at(3), message: { role: 'user', content: '<command-name>/effort</command-name>' } },
    { ...base, type: 'user', timestamp: at(3), message: { role: 'user', content: '<local-command-stdout>Cancelled</local-command-stdout>' } },
    { ...base, type: 'user', timestamp: at(5), message: { role: 'user', content: '<command-name>/goal</command-name>\n<command-args>Ship it</command-args>' } },
    { ...base, type: 'system', subtype: 'local_command', timestamp: at(5), content: '<local-command-stdout>Goal set: Ship it</local-command-stdout>' },
    { ...base, type: 'user', isMeta: true, timestamp: at(5), message: { role: 'user', content: 'Work toward the goal: Ship it' } },
  ];
  await writeFile(claude, lines(rows));
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status, 'completed', 'no answer yet: the command alone starts nothing');
  assert.equal(service.get(`claude:${rootId}`)?.lastRequestAt, at(0));
  await appendFile(claude, lines([{ ...base, type: 'assistant', timestamp: at(6), message: { role: 'assistant', model: 'claude-fable-5-2', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }]));
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status, 'working');
  // The latest command before the answer is the request, not the /effort before it.
  assert.equal(service.get(`claude:${rootId}`)?.lastRequestAt, at(5));
  // A page that holds only the answer names the command it answers as the request before it.
  const page = await service.detail(`claude:${rootId}`, undefined, 1);
  assert.equal(page?.messages.at(-1)?.toolName, 'Bash');
  assert.equal(page?.previousUser?.text, '<command-name>/goal</command-name>\n<command-args>Ship it</command-args>');
});

test("Tower's hand-over of finished background work reads as a notice, not as the owner speaking", () => {
  const content = [{ type: 'text', text: '[Agent Session Tower] Background work you started in this conversation has finished:\n'
    + '- completed: Background command "Run the checks" completed (exit code 0) (output: /private/tmp/b1.output)\nContinue with what you planned to do once it finished, and report the result.' }];
  const row = { type: 'user', uuid: 'tower', timestamp: '2026-09-27T00:00:00.000Z', message: { role: 'user', content } };
  assert.deepEqual(parseMessages('claude', row), [{ id: 'tower:0', role: 'system', toolName: 'Background task', timestamp: '2026-09-27T00:00:00.000Z',
    text: '**completed** · Background command "Run the checks" completed (exit code 0)' }]);
});

test('a notice without tags reads as written, a failed task is marked, and a row carrying a tool result is never taken for a notice', () => {
  const base = { type: 'user', uuid: 'n', origin: { kind: 'task-notification' }, timestamp: '2026-09-24T00:00:00.000Z' };
  assert.deepEqual(parseMessages('claude', { ...base, message: { role: 'user', content: '2 background agents were stopped by the user.' } })[0],
    { id: 'n:0', role: 'system', toolName: 'Background task', text: '2 background agents were stopped by the user.', timestamp: base.timestamp });
  const failed = parseMessages('claude', { ...base, message: { role: 'user', content: '<task-notification>\n<status>failed</status>\n<summary>Deploy failed</summary>\n</task-notification>' } })[0];
  assert.equal(failed.isError, true);
  const mixed = parseMessages('claude', { ...base, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: '<task-notification><summary>x</summary></task-notification>' }] } });
  assert.deepEqual(mixed.map(message => message.role), ['tool', 'user']);
});

test('a notice leaves the title, the latest message and your latest request as they were', async (t) => {
  const { service, claude } = await fixture(t);
  const at = (minutes: number) => new Date(Date.parse('2026-09-24T00:00:00.000Z') + minutes * 60_000).toISOString();
  await writeFile(claude, lines([
    { type: 'user', uuid: 'u1', sessionId: rootId, cwd: '/work/project', timestamp: at(0), message: { role: 'user', content: 'Ship the fix' } },
    { type: 'assistant', uuid: 'a1', sessionId: rootId, timestamp: at(1), message: { role: 'assistant', content: [{ type: 'text', text: 'Shipping it.' }] } },
    { type: 'user', uuid: 'n1', sessionId: rootId, origin: { kind: 'task-notification' }, timestamp: at(5), message: { role: 'user', content: '<task-notification>\n<status>completed</status>\n<summary>Build done</summary>\n</task-notification>' } },
  ]));
  await service.refresh();
  const session = service.get(`claude:${rootId}`)!;
  assert.equal(session.title, 'Ship the fix');
  assert.equal(session.lastMessage, 'Shipping it.');
  assert.equal(session.lastRequestAt, at(0), 'a notice is not a request of yours, so a scheduled continuation is not superseded by it');
});

test('a page of history names your message from before it, found however far back it is', async (t) => {
  const { service, claude } = await fixture(t);
  const at = (minutes: number) => new Date(Date.parse('2026-09-24T00:00:00.000Z') + minutes * 60_000).toISOString();
  const work = Array.from({ length: 30 }, (_, index) => ({ type: 'assistant', uuid: `w${index}`, sessionId: rootId, timestamp: at(2 + index), message: { role: 'assistant', content: [{ type: 'text', text: `Step ${index}` }] } }));
  await writeFile(claude, lines([
    { type: 'user', uuid: 'u0', sessionId: rootId, cwd: '/work/project', timestamp: at(0), message: { role: 'user', content: 'First request' } },
    { type: 'user', uuid: 'u1', sessionId: rootId, timestamp: at(1), message: { role: 'user', content: 'Second request' } },
    ...work,
  ]));
  await service.refresh();
  const latest = (await service.detail(`claude:${rootId}`, undefined, 5))!;
  assert.deepEqual(latest.messages.map(message => message.text), ['Step 25', 'Step 26', 'Step 27', 'Step 28', 'Step 29']);
  assert.equal(latest.previousUser?.text, 'Second request');
  const first = (await service.detail(`claude:${rootId}`, undefined, 40))!;
  assert.equal(first.hasMore, false);
  assert.equal(first.previousUser, undefined, 'a page that starts the conversation has nothing before it');
});

test('chat extraction omits injected setup and internal reasoning but retains visible commentary', () => {
  assert.deepEqual(parseMessages('codex', codexMessage('user', '# AGENTS.md instructions\nInternal setup')), []);
  assert.deepEqual(parseMessages('codex', row('response_item', { type: 'reasoning', summary: [{ text: 'Private reasoning' }] })), []);
  assert.deepEqual(parseMessages('claude', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Private reasoning' }] } }), []);
  assert.equal(parseMessages('codex', codexMessage('assistant', 'Running the checks now.', now(), 'commentary'))[0]?.text, 'Running the checks now.');
});

test('a verified Claude process can remain idle despite an old transcript, while dead PID records cannot revive history', async (t) => {
  const { service, claude, claudeHome } = await fixture(t);
  await mkdir(join(claudeHome, 'sessions'), { recursive: true });
  await writeFile(join(claudeHome, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: rootId, status: 'idle', updatedAt: Date.now() }));
  // Sidecar peer keys must never be parsed as session registry metadata.
  await writeFile(join(claudeHome, 'sessions', '123.fake.key'), JSON.stringify({ pid: process.pid, sessionId: childId, status: 'busy' }));
  await writeFile(claude, lines([{ type: 'user', sessionId: rootId, cwd: '/old/claude', timestamp: old, message: { role: 'user', content: 'An old prompt' } }]));
  await writeFile(join(claudeHome, 'projects', 'test', `${childId}.jsonl`), lines([{ type: 'user', sessionId: childId, timestamp: old, message: { role: 'user', content: 'Another old prompt' } }]));
  await writeFile(join(claudeHome, 'sessions', '2147483647.json'), JSON.stringify({ pid: 2147483647, sessionId: childId, status: 'busy', updatedAt: Date.now() }));
  await service.refresh();
  assert.equal(service.get(`claude:${rootId}`)?.status, 'idle');
  assert.equal(service.get(`claude:${rootId}`)?.activeProcess, true);
  assert.equal(service.get(`claude:${childId}`)?.status, 'error');
  assert.equal(service.get(`claude:${childId}`)?.activeProcess, false);
});

test('a Claude registry entry is kept for a Claude or Node.js process, including Node.js 24+ on Linux, and for nothing else', () => {
  // Node.js 24 names its main thread "MainThread", which Linux `ps -o comm=` reports instead of "node".
  for (const command of ['claude', '/usr/local/bin/claude', 'node', 'node-MainThread', 'MainThread']) assert.equal(isClaudeRegistryCommand(command), true, command);
  for (const command of ['python', 'MainThreadX', 'XMainThread', 'mainthread', 'bash']) assert.equal(isClaudeRegistryCommand(command), false, command);
});

test('a conversation keeps its latest user requests, newest first and shortened, without injected context', async (t) => {
  const { service, codex } = await fixture(t);
  await writeFile(codex, lines([
    row('session_meta', { id: rootId, cwd: '/work/project', timestamp: now() }),
    codexMessage('user', '<environment_context>\n<cwd>/work</cwd>\n</environment_context>'),
    ...Array.from({ length: 10 }, (_, i) => [codexMessage('user', `request ${i} ${i === 9 ? 'y'.repeat(400) : ''}`), codexMessage('assistant', `answer ${i}`)]).flat(),
  ]));
  await service.refresh();
  const requests = service.recentRequests(`codex:${rootId}`);
  assert.equal(requests.length, 8);
  assert.match(requests[0]!, /^request 9 y+$/);
  assert.equal(requests[0]!.length, 300);
  assert.deepEqual(requests.slice(1, 3), ['request 8', 'request 7']);
  assert.ok(!requests.some(text => /answer|environment_context/.test(text)));
  assert.deepEqual(service.recentRequests('codex:missing'), []);
});

test('a history page reports the records it could not read', async (t) => {
  const { service, codex } = await fixture(t);
  const current = now();
  await writeFile(codex, `${lines([row('session_meta', { id: childId, timestamp: current, cwd: '/work' }, current), codexMessage('user', 'Ship it', current)])}{ not json\n${lines([codexMessage('user', 'Then deploy', current)])}`);
  await service.refresh();
  const page = await service.detail(`codex:${childId}`);
  assert.deepEqual(page?.messages.map(message => message.text), ['Ship it', 'Then deploy']);
  assert.equal(page?.skipped, 1);
});

test('managed cold paths have zero stat/read calls and reenter after same-ID restoration', async t => {
  const { service, codexHome, codex } = await fixture(t);
  await mkdir(join(codexHome, 'archived_sessions'));
  await writeFile(codex, lines([row('session_meta', { id: rootId, cwd: '/fixture' }), codexMessage('user', 'kept transcript'), row('event_msg', { type: 'task_complete' })]));
  await service.refresh(); assert.equal(service.list().length, 1);
  const originalStat = fs.statSync, originalOpen = fsPromises.open;
  let stats = 0, reads = 0;
  const stat = t.mock.method(fs, 'statSync', ((...args: Parameters<typeof fs.statSync>) => { if (String(args[0]) === codex) stats++; return originalStat(...args); }) as typeof fs.statSync);
  fsPromises.open = (async (...args: Parameters<typeof fsPromises.open>) => { if (String(args[0]) === codex) reads++; return originalOpen(...args); }) as typeof fsPromises.open;
  syncBuiltinESMExports();
  try {
    service.setColdRegistry([codex], [`codex:${rootId}`]); await service.refresh(true);
    assert.equal(service.get(`codex:${rootId}`), undefined); assert.equal(service.list().length, 0); assert.equal(service.diagnostics.length, 0);
    assert.equal(await service.detail(`codex:${rootId}`), undefined); assert.equal(stats, 0); assert.equal(reads, 0);
    service.setColdRegistry([], []); await service.refresh(true);
    assert.equal(service.get(`codex:${rootId}`)?.title, 'kept transcript'); assert.ok(stats > 0); assert.ok(reads > 0);
  } finally { stat.mock.restore(); fsPromises.open = originalOpen; syncBuiltinESMExports(); }
});

test('a scan writes out only sessions whose file changed, and still tells of a status that changed by itself', async t => {
  const f = await fixture(t);
  await mkdir(join(f.codexHome, 'archived_sessions'));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T09:00:00Z') });
  const at = () => new Date().toISOString();
  const other = join(f.codexHome, 'sessions', `rollout-${childId}.jsonl`);
  await writeFile(f.codex, lines([row('session_meta', { id: rootId, cwd: '/work' }, at()), row('event_msg', { type: 'task_started' }, at()), codexMessage('user', 'Fix the login', at())]));
  await writeFile(other, lines([row('session_meta', { id: childId, cwd: '/work' }, at()), codexMessage('user', 'Something else', at()), row('event_msg', { type: 'task_complete' }, at())]));
  let open: string[] = [], waits: number | undefined;
  const terminal = () => new Map(waits ? [[rootId, { status: 'waiting', waitingFor: 'permission prompt', updatedAt: waits, statusUpdatedAt: waits }]] : []);
  const service = new SessionService({ codexHome: f.codexHome, claudeHome: f.claudeHome, inspectProcesses: async () => ({ claude: terminal(), codex: new Set(open), providerRunning: { claude: false, codex: open.length > 0 } }) });
  t.after(() => service.stop());
  let changes = 0; service.on('change', () => { changes++; });
  const stringify = JSON.stringify;
  const written: string[] = [];
  t.mock.method(JSON, 'stringify', ((value: unknown, ...rest: []) => { const path = (value as { filePath?: string } | null)?.filePath; if (path) written.push(path); return stringify(value, ...rest); }) as typeof JSON.stringify);
  const scan = async () => { written.length = 0; const before = changes; await service.refresh(); return { told: changes - before, written: [...new Set(written)] }; };

  assert.equal((await scan()).told, 1, 'the first look tells what is there');
  assert.equal(service.get(`codex:${rootId}`)?.status, 'working');
  assert.deepEqual(await scan(), { told: 0, written: [] }, 'nothing changed: nobody is told, and no session is written out to find that');

  await appendFile(f.codex, lines([codexMessage('assistant', 'Looking at the form.', at(), 'commentary')]));
  assert.deepEqual(await scan(), { told: 1, written: [f.codex] }, 'one file grew: only its session is compared');
  assert.equal(service.get(`codex:${rootId}`)?.lastMessage, 'Looking at the form.');

  // No file changes from here on: the clock and the processes alone decide.
  t.mock.timers.setTime(Date.now() + 60 * 60_000);
  assert.deepEqual(await scan(), { told: 1, written: [] }, 'an unfinished turn nobody works on stops counting as working');
  assert.equal(service.get(`codex:${rootId}`)?.status, 'error');
  open = [rootId]; t.mock.timers.setTime(Date.now() + 9_000);
  assert.deepEqual(await scan(), { told: 1, written: [] }, 'its process appeared');
  assert.equal(service.get(`codex:${rootId}`)?.status, 'working');

  await writeFile(f.claude, lines([{ type: 'user', sessionId: rootId, cwd: '/work', timestamp: at(), message: { role: 'user', content: 'Deploy it' } }]));
  await scan();
  waits = Date.now(); t.mock.timers.setTime(Date.now() + 9_000); await scan();
  const first = service.get(`claude:${rootId}`)?.waiting?.since;
  assert.ok(first);
  t.mock.timers.setTime(Date.now() + 9_000);
  assert.deepEqual(await scan(), { told: 0, written: [] }, 'the same prompt waits on');
  waits = Date.now(); t.mock.timers.setTime(Date.now() + 9_000);
  assert.deepEqual(await scan(), { told: 1, written: [] }, 'the next prompt of its terminal, though nothing was recorded between them');
  assert.notEqual(service.get(`claude:${rootId}`)?.waiting?.since, first);
});

test('cold inspection failure blocks maintenance while ordinary hot session refresh still succeeds', async t => {
  const {service,codexHome,codex}=await fixture(t);await mkdir(join(codexHome,'archived_sessions'));
  await writeFile(codex,lines([row('session_meta',{id:rootId,cwd:'/fixture'}),codexMessage('user','hot instruction')]));
  service.setColdRegistry([],[],async()=>{throw new Error('fixture cold inspection failure');});
  await service.refresh(true);assert.equal(service.get(`codex:${rootId}`)?.title,'hot instruction');
  assert.equal(service.retentionRecords().complete,false);assert.ok(service.retentionRecords().issues.some(issue=>issue.includes('cold inspection failure')));
  service.setColdRegistry([],[],async()=>({complete:true,issues:[]}));await service.refresh(true);assert.equal(service.retentionRecords().complete,true);
});

test('Claude\'s narration shows in the conversation but leaves the session\'s count and last message as they were', async t => {
  const { service, claude } = await fixture(t);
  const at = (second: number) => new Date(Date.now() + second * 1000).toISOString();
  const message = (type: string, content: unknown, second: number) => ({ type, uuid: `${type}-${second}`, sessionId: rootId, cwd: '/work', timestamp: at(second), message: { role: type, content } });
  await writeFile(claude, lines([message('user', 'Wait for both workers', 1),
    message('assistant', [{ type: 'text', text: 'Waiting.' }], 2),
    message('assistant', [{ type: 'thinking', thinking: 'Both still run; I will report when they finish.', signature: thinkingSignature('narration') }], 3),
  ]));
  await service.refresh();
  const id = `claude:${rootId}`;
  // Counting it would mark every older conversation with narration unread, and reset its outcome, on the first read.
  assert.equal(service.get(id)?.messageCount, 2);
  assert.equal(service.get(id)?.lastMessage, 'Waiting.');
  assert.deepEqual((await service.detail(id))?.messages.map(item => [item.text, item.summary]),
    [['Wait for both workers', undefined], ['Waiting.', undefined], ['Both still run; I will report when they finish.', true]]);
});
