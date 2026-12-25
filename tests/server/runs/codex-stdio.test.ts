import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CapabilityRegistry } from '../../../server/api/mcp.js';
import { runToolResolver } from '../../../server/api/run-tools.js';
import { codexMcpServers } from '../../../server/runs/codex-mcp.js';
import { credentialOf, NO_ENDPOINT } from '../../helpers/tool-endpoint.js';
import type { Run, Session } from '../../../shared/types.js';
import type { RunApproval } from '../../../shared/types.js';
import { openCodexStdioRun, type CodexStdioOptions, type CodexStdioResult } from '../../../server/runs/codex-stdio.js';
import { settle, until } from '../../helpers/until.ts';
import { recordedCodex } from './fixtures/recorded-codex.js';
import { SECRET_CONNECTION_INSTRUCTIONS, SECRET_USE_INSTRUCTIONS } from '../../../server/secrets/notices.js';
import { parseMessages, towerInstructionsBlock } from '../../../server/sessions/parser.js';

const ID = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';
const TURN = '20000000-0000-4000-8000-000000000001';
type Frame = { id?: string | number; method?: string; params?: any; result?: any; error?: any };


async function fixture(t: TestContext, mode = 'complete', overrides: Partial<CodexStdioOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-codex-stdio-'));
  const script = join(directory, 'provider.mjs');
  await writeFile(script, `
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const mode = process.env.FIXTURE_MODE;
if (mode === 'ignore-stop') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
const threadId = '${ID}';
const turnId = '${TURN}';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const reply = (request, result) => send({ id: request.id, result });
const notice = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const finish = (status='completed') => {
  notice('item/agentMessage/delta', { itemId: 'message', delta: 'Hello ' });
  notice('item/completed', { item: { id: 'message', type: 'agentMessage', text: 'Hello Codex' } });
  const question = { id: 'call_question', type: 'agentMessage', text: 'Which colour?\\n- Red', questions: [{ title: 'Which colour?', options: ['Red'] }] };
  if (mode === 'question') { notice('item/completed', { item: question }); notice('item/completed', { item: question }); }
  notice('turn/completed', { turn: { id: turnId, status, completedAt: 1789516801, items: [{ id: 'message', type: 'agentMessage', text: 'Hello Codex' }] } });
};
const approval = () => {
  let method = 'item/commandExecution/requestApproval';
  let params = { threadId, turnId, itemId: 'tool', command: 'printf safe-marker', cwd: '/tmp/fixture', environmentId: 'remote:command-fixture', reason: 'Need network access', networkApprovalContext: { host: 'api.github.com', protocol: 'https' }, availableDecisions: ['accept', 'decline'] };
  if (mode === 'file' || mode === 'file-without-patch') {
    method = 'item/fileChange/requestApproval';
    if (mode === 'file') notice('item/started', { item: { id: 'tool', type: 'fileChange', changes: [{ path: '/tmp/fixture/target.txt', kind: { type: 'add' }, diff: '+ original change' }] } });
    params = { threadId, turnId, itemId: 'tool', reason: 'Write outside the workspace', grantRoot: '/tmp/fixture' };
  }
  if (mode === 'permissions') { method = 'item/permissions/requestApproval'; params = { threadId, turnId, itemId: 'tool', cwd: '/tmp/fixture', environmentId: 'remote:permissions-fixture', reason: 'Read an external repository', permissions: { network: { enabled: true }, fileSystem: { read: ['/tmp/fixture/source'], write: null } } }; }
  if (['cached-command', 'command-without-details', 'subcommand-without-details', 'stdin-without-details'].includes(mode)) {
    params.command = null;
    params.networkApprovalContext = null;
    params.cwd = null;
    if (mode !== 'command-without-details') notice('item/started', { item: { id: 'tool', type: 'commandExecution', command: 'printf original-cached-command', cwd: '/tmp/fixture/cached' } });
    if (mode === 'subcommand-without-details') params.approvalId = 'distinct-native-subcommand';
    if (mode === 'stdin-without-details') params.kind = 'writeStdin';
  }
  if (mode === 'unknown') method = 'item/tool/requestUserInput';
  if (mode === 'amendment-only') params.availableDecisions = [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ['printf'] } }, 'decline'];
  if (mode === 'accept-only') params.availableDecisions = ['accept'];
  if (mode === 'network-cancel') {
    params.command = "/bin/zsh -lc 'gh pr view 4 --repo example/project --json number,title,state'";
    params.availableDecisions = ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['gh', 'pr', 'view', '4', '--repo', 'example/project', '--json', 'number,title,state'] } }, 'cancel'];
  }
  if (mode === 'other-thread') params.threadId = '${OTHER}';
  send({ id: mode === 'numeric-id' ? 0 : 'native-approval', method, params });
  if (mode === 'resolved') setTimeout(() => notice('serverRequest/resolved', { requestId: 'native-approval' }), 60);
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') { reply(request, {}); return; }
  if (request.method === 'initialized') return;
  if (request.method === 'account/read') { reply(request, { account: process.env.FIXTURE_ACCOUNT === 'apiKey' ? { type: 'apiKey' } : { type: 'chatgpt', email: null, planType: 'pro' }, requiresOpenaiAuth: true }); return; }
  if (request.method === 'thread/start' || request.method === 'thread/resume') {
    if (mode === 'writer-conflict') { send({ id: request.id, error: { code: -32000, message: 'thread-store conflict: already has an active writer' } }); return; }
    // As Codex 0.178.0 does when its own configuration has a stdio server under a name the thread gives a URL for.
    const clash = (process.env.FIXTURE_USER_SERVERS ?? '').split(',').find(name => request.params.config?.mcp_servers?.[name]?.url);
    if (clash) { send({ id: request.id, error: { code: -32600, message: 'failed to load configuration: url is not supported for stdio\\nin \`mcp_servers.' + clash + '\`\\n' } }); return; }
    reply(request, { thread: { id: mode === 'mismatch' ? '${OTHER}' : threadId, status: { type: mode === 'active' ? 'active' : 'idle' } }, modelProvider: process.env.FIXTURE_PROVIDER || 'openai', approvalPolicy: 'on-request', approvalsReviewer: mode === 'reviewer-missing' ? undefined : mode === 'reviewer-mismatch' ? 'user' : request.params.approvalsReviewer || 'user', sandbox: { type: 'readOnly', networkAccess: false } }); return;
  }
  if (request.method === 'turn/start') {
    if (mode === 'lost-start') { process.exit(3); return; }
    if (mode === 'badframe') { process.stdout.write('null\\n'); return; }
    if (mode === 'last-words') { process.stderr.write('codex: the provider fell over\\n', () => process.exit(3)); return; }
    if (mode === 'silent-start') return;
    if (mode === 'clock') send({ id: 0, method: 'currentTime/read', params: { threadId } });
    if (mode === 'early-approval') approval();
    if (mode === 'early-complete') finish();
    reply(request, { turn: { id: turnId, status: 'inProgress', startedAt: 1789516800, items: [] } });
    if (mode === 'early-approval' || mode === 'early-complete') return;
    if (mode === 'thread-closed') { notice('thread/closed', {}); return; }
    if (mode.startsWith('steer-') || mode === 'hold' || mode === 'clock' || mode === 'cancel-no-ack' || mode === 'ignore-stop') return;
    if (mode === 'orphan') { spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', process.stdout, process.stderr] }); process.exit(0); return; }
    if (mode === 'premature-exit') { process.exit(0); return; }
    if (mode === 'image') notice('item/completed', { item: { id: 'image', type: 'imageGeneration', result: 'A'.repeat(3_000_000) } });
    if (mode === 'complete' || mode === 'image' || mode === 'question') finish(); else approval();
    return;
  }
  if (request.method === 'turn/steer') {
    if (mode === 'steer-timeout') return;
    if (mode === 'steer-lost') { process.exit(3); return; }
    if (mode === 'steer-rejected') { send({ id: request.id, error: { message: 'active turn mismatch' } }); return; }
    reply(request, { turnId: mode === 'steer-mismatch' ? 'other-turn' : turnId });
    return;
  }
  if (request.method === 'turn/interrupt') {
    reply(request, {});
    if (mode !== 'cancel-no-ack') setTimeout(() => finish('interrupted'), 80);
    return;
  }
  if (mode === 'clock' && request.id === 0) { finish(); return; }
  if (request.id === 'native-approval' || request.id === 0) {
    if (mode === 'resolved') return;
    if (!request.error) finish();
    return;
  }
});
`);
  const sent: Frame[] = [];
  const launches: { executable: string; args: string[]; options: any }[] = [];
  const sessions: string[] = [];
  const output: string[] = [];
  const started: { turnId: string; at?: string }[] = [];
  const approvals: RunApproval[] = [];
  const cleared: string[] = [];
  const finished: CodexStdioResult[] = [];
  let child!: ChildProcessWithoutNullStreams;
  const recorded = recordedCodex({ executable: '/fixture/codex', cwd: directory, threadId: ID, prompt: 'Exact prompt $(never execute)\n원문',
    env: { ...process.env, FIXTURE_MODE: mode },
    spawnProcess(executable, args, options) {
      launches.push({ executable, args, options });
      child = spawn(process.execPath, [script, ...args], options);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: any, ...rest: any[]) => { sent.push(JSON.parse(String(chunk))); return write(chunk, ...rest); }) as typeof child.stdin.write;
      return child;
    },
    onSession(id) { sessions.push(id); }, onStarted(turnId, at) { started.push({ turnId, at }); },
    onOutput(text) { output.push(text); }, onApproval(approval) { approvals.push(approval); },
    onApprovalCancelled(id) { cleared.push(id); }, onFinished(result) { finished.push(result); }, ...overrides });
  const run = await openCodexStdioRun(recorded.options);
  t.after(async () => { run.close(); await run.done; await recorded.check(t); await rm(directory, { recursive: true, force: true }); });
  return { run, sent, launches, sessions, output, started, approvals, cleared, finished, directory, child: () => child };
}

test('stdio resumes the exact conversation with native settings, streams once, and reaps its process', async t => {
  const f = await fixture(t);
  await f.run.start(); await f.run.done;
  assert.deepEqual(f.launches[0].args, ['app-server', '--stdio']);
  assert.equal(f.launches[0].options.cwd, f.directory);
  assert.equal(f.launches[0].options.detached, true);
  assert.equal(f.launches[0].options.shell, false);
  assert.deepEqual(f.sent.find(frame => frame.method === 'thread/resume')?.params, { threadId: ID, excludeTurns: true });
  const turn = f.sent.find(frame => frame.method === 'turn/start')!;
  assert.deepEqual(turn.params, { threadId: ID, input: [{ type: 'text', text: 'Exact prompt $(never execute)\n원문', text_elements: [] }] });
  assert.deepEqual(f.sessions, [ID]);
  assert.equal(f.output.join(''), 'Hello Codex\n\n');
  assert.equal(f.started[0].at, new Date(1789516800 * 1000).toISOString());
  assert.equal(f.finished[0].finishedAt, new Date(1789516801 * 1000).toISOString());
  assert.equal(f.finished[0].status, 'completed');
  assert.equal(f.finished.length, 1);
  assert.ok(f.child().exitCode !== null || f.child().signalCode !== null);
});

test('a message that asks something reports its questions once, under the message\'s ID', async t => {
  const asked: [string, unknown][] = [];
  const f = await fixture(t, 'question', { onQuestions: (id, questions) => { asked.push([id, questions]); } });
  await f.run.start(); await f.run.done;
  assert.deepEqual(asked, [['call_question', [{ title: 'Which colour?', options: ['Red'] }]]]);
  assert.equal(f.finished[0].status, 'completed');
});

test('new native identity is durable before prompt admission, with only an explicit model override', async t => {
  let release!: () => void;
  let saving = false;
  const saved = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, 'complete', { threadId: undefined, model: 'native/model', imagePaths: ['/tmp/exact image.png'], onSession: async id => { assert.equal(id, ID); saving = true; await saved; } });
  const start = f.run.start();
  await until(() => saving);
  assert.equal(f.sent.some(frame => frame.method === 'turn/start'), false);
  release(); await start; await f.run.done;
  assert.deepEqual(f.sent.find(frame => frame.method === 'thread/start')?.params, { cwd: f.directory, model: 'native/model' });
  assert.deepEqual(f.sent.find(frame => frame.method === 'turn/start')?.params.input[1], { type: 'localImage', path: '/tmp/exact image.png' });
  assert.equal(f.sent.some(frame => frame.method === 'thread/resume'), false);
});

test('session tools are attached to both new and resumed native conversations', async t => {
  const mcpServers = { tower_slack: { command: '/fixture/node', args: ['/fixture/bridge.mjs', 'workflow-id'] } };
  for (const threadId of [undefined, ID]) {
    const f = await fixture(t, 'complete', { threadId, mcpServers });
    await f.run.start(); await f.run.done;
    const request = f.sent.find(frame => frame.method === (threadId ? 'thread/resume' : 'thread/start'))!;
    assert.deepEqual(request.params.config, { mcp_servers: mcpServers });
    assert.equal(f.finished[0].status, 'completed');
  }
});

test('an explicit approval reviewer is sent on create and resume, while omitted settings stay native', async t => {
  const created = await fixture(t, 'complete', { threadId: undefined, approvalsReviewer: 'auto_review' });
  await created.run.start(); await created.run.done;
  assert.deepEqual(created.sent.find(frame => frame.method === 'thread/start')?.params, { cwd: created.directory, approvalsReviewer: 'auto_review' });
  assert.equal(created.finished[0].status, 'completed');
  const resumed = await fixture(t, 'complete', { approvalsReviewer: 'auto_review' });
  await resumed.run.start(); await resumed.run.done;
  assert.deepEqual(resumed.sent.find(frame => frame.method === 'thread/resume')?.params, { threadId: ID, excludeTurns: true, approvalsReviewer: 'auto_review' });
  const omitted = await fixture(t, 'complete', { threadId: undefined });
  await omitted.run.start(); await omitted.run.done;
  assert.deepEqual(omitted.sent.find(frame => frame.method === 'thread/start')?.params, { cwd: omitted.directory });
});

test('explicit Auto approval review fails before submitting a task if Codex does not confirm it', async t => {
  for (const threadId of [undefined, ID]) for (const mode of ['reviewer-mismatch', 'reviewer-missing']) await t.test(`${threadId ? 'resume' : 'create'} ${mode}`, async t => {
    const f = await fixture(t, mode, { threadId, approvalsReviewer: 'auto_review' });
    await assert.rejects(f.run.start(), /did not confirm Auto approval review/);
    await f.run.done;
    assert.equal(f.sent.some(frame => frame.method === 'turn/start'), false);
    assert.equal(f.finished[0].status, 'error');
  });
});

test('identity persistence failure and resume ownership conflicts never submit a prompt', async t => {
  for (const mode of ['save-failure', 'mismatch', 'active', 'writer-conflict']) await t.test(mode, async t => {
    const f = await fixture(t, mode, mode === 'save-failure' ? { onSession: async () => { throw new Error('Cannot save native identity.'); } } : {});
    await assert.rejects(f.run.start()); await f.run.done;
    assert.equal(f.sent.some(frame => frame.method === 'turn/start'), false);
    assert.equal(f.finished[0].status, 'error');
    assert.equal(f.launches.length, 1);
  });
});

test('command approvals are correlated, retain network details, and grant only one command', async t => {
  for (const mode of ['approval', 'numeric-id', 'early-approval']) await t.test(mode, async t => {
    const f = await fixture(t, mode);
    await f.run.start(); await until(() => f.approvals.length === 1);
    const approval = f.approvals[0];
    assert.equal(approval.input.command, 'printf safe-marker');
    assert.equal(approval.input.environmentId, 'remote:command-fixture');
    assert.equal((approval.input.networkApprovalContext as any).host, 'api.github.com');
    await assert.rejects(f.run.respondToApproval('not-pending', 'allow'), { kind: 'conflict' });
    await f.run.respondToApproval(approval.id, 'allow');
    await assert.rejects(f.run.respondToApproval(approval.id, 'allow'), { kind: 'conflict' });
    await f.run.done;
    assert.deepEqual(f.sent.find(frame => frame.id === (mode === 'numeric-id' ? 0 : 'native-approval'))?.result, { decision: 'accept' });
    assert.deepEqual(f.cleared, [approval.id]);
    assert.equal(f.finished[0].status, 'completed');
  });
});

test('ordinary command approvals retain an omitted command and cwd from the exact started item', async t => {
  const f = await fixture(t, 'cached-command');
  await f.run.start(); await until(() => f.approvals.length === 1);
  const approval = f.approvals[0];
  assert.equal(approval.input.command, 'printf original-cached-command');
  assert.equal(approval.input.cwd, '/tmp/fixture/cached');
  await f.run.respondToApproval(approval.id, 'deny'); await f.run.done;
  assert.deepEqual(f.sent.find(frame => frame.id === 'native-approval')?.result, { decision: 'decline' });
});

test('file approvals show the actual patch and denying never grants a root or persists a rule', async t => {
  const f = await fixture(t, 'file');
  await f.run.start(); await until(() => f.approvals.length === 1);
  const approval = f.approvals[0];
  assert.equal((approval.input.changes as any[])[0].path, '/tmp/fixture/target.txt');
  assert.equal((approval.input.changes as any[])[0].diff, '+ original change');
  await f.run.respondToApproval(approval.id, 'deny'); await f.run.done;
  assert.deepEqual(f.sent.find(frame => frame.id === 'native-approval')?.result, { decision: 'decline' });
});

test('native network approvals accept once or use the advertised cancel decision without amending policy', async t => {
  for (const decision of ['allow', 'deny'] as const) await t.test(decision, async t => {
    const f = await fixture(t, 'network-cancel');
    await f.run.start(); await until(() => f.approvals.length === 1);
    const approval = f.approvals[0];
    assert.equal(approval.input.command, "/bin/zsh -lc 'gh pr view 4 --repo example/project --json number,title,state'");
    await f.run.respondToApproval(approval.id, decision); await f.run.done;
    assert.deepEqual(f.sent.find(frame => frame.id === 'native-approval')?.result, { decision: decision === 'allow' ? 'accept' : 'cancel' });
    assert.deepEqual(f.cleared, [approval.id]);
  });
});

test('permission profiles are granted for this turn only from retained native input, or denied as empty', async t => {
  for (const decision of ['allow', 'deny'] as const) await t.test(decision, async t => {
    const f = await fixture(t, 'permissions');
    await f.run.start(); await until(() => f.approvals.length === 1);
    const approval = f.approvals[0];
    assert.equal((approval as RunApproval & { scope?: string }).scope, 'turn');
    assert.equal(approval.input.scope, 'turn');
    assert.equal(approval.input.environmentId, 'remote:permissions-fixture');
    // UI consumers cannot replace the internally retained permission request.
    (approval.input.permissions as any).fileSystem.write = ['/changed-by-consumer'];
    await f.run.respondToApproval(approval.id, decision); await f.run.done;
    assert.deepEqual(f.sent.find(frame => frame.id === 'native-approval')?.result, { permissions: decision === 'allow' ? { network: { enabled: true }, fileSystem: { read: ['/tmp/fixture/source'], write: null } } : {}, scope: 'turn' });
  });
});

test('unsupported interactions, persistent-only decisions, and approvals for another turn fail without hanging', async t => {
  for (const mode of ['unknown', 'amendment-only', 'accept-only', 'file-without-patch', 'command-without-details', 'subcommand-without-details', 'stdin-without-details']) await t.test(mode, async t => {
    const f = await fixture(t, mode);
    await f.run.start(); await f.run.done;
    assert.equal(f.approvals.length, 0);
    assert.equal(f.finished[0].status, 'error');
    assert.match(f.finished[0].error!, /unsupported interaction/);
    assert.ok(f.sent.find(frame => frame.id === 'native-approval')?.error);
  });
});

test('lost acknowledgement, invalid frames and exit without terminal status never retry admission', async t => {
  for (const mode of ['lost-start', 'badframe', 'premature-exit']) await t.test(mode, async t => {
    const f = await fixture(t, mode);
    await f.run.start().catch(() => {}); await f.run.done;
    assert.equal(f.finished[0].status, 'error');
    assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
    assert.equal(f.launches.length, 1);
    if (mode !== 'badframe') assert.match(f.finished[0].error!, /not resent automatically/);
  });
});

test('the owner reads why the connection to Codex ended, and that a request already sent was not sent again', async t => {
  const sent = ' Codex may have received the request. It was not resent automatically; check the native conversation before retrying.';
  for (const [mode, error] of [
    ['lost-start', `Codex exited with code 3.${sent}`],
    ['last-words', `codex: the provider fell over${sent}`],
    ['badframe', 'Could not read the Codex protocol: Invalid protocol frame.'],
  ] as const) await t.test(mode, async t => {
    const f = await fixture(t, mode);
    // Its moment for last messages never passes on the fake clock, however slow this computer is: what it wrote to stderr comes first.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await assert.rejects(f.run.start(), { message: error });
    await f.run.done;
    assert.deepEqual(f.finished, [{ status: 'error', error }]);
  });
  await t.test('its input broke', async t => {
    const f = await fixture(t, 'hold');
    await f.run.start();
    f.child().stdin.destroy(new Error('write EPIPE'));
    await f.run.done;
    assert.deepEqual(f.finished, [{ status: 'error', error: `write EPIPE${sent}` }]);
  });
  await t.test('no answer in time', async t => {
    const f = await fixture(t, 'silent-start');
    const start = assert.rejects(f.run.start(), { message: `Codex did not acknowledge turn/start within 15 seconds.${sent}` });
    // Mocked before the turn is submitted: its 15 s deadline is on the fake clock, the provider process stays real.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await settle(() => f.sent.some(frame => frame.method === 'turn/start'));
    t.mock.timers.tick(15_000);
    await start; await f.run.done;
    assert.equal(f.finished[0].status, 'error');
    assert.equal(f.child().signalCode, 'SIGTERM', 'the owned process is stopped');
  });
});

test('a Codex up to 0.170 that asks for the time, also before it confirmed the turn, is told', async t => {
  const f = await fixture(t, 'clock');
  const before = Math.floor(Date.now() / 1000);
  await f.run.start(); await f.run.done;
  const { currentTimeAt } = f.sent.find(frame => frame.id === 0)!.result;
  assert.ok(currentTimeAt >= before && currentTimeAt <= Date.now() / 1000);
  assert.equal(f.finished[0].status, 'completed');
});

test('a generated image frame larger than a text frame does not abort the turn', async t => {
  const f = await fixture(t, 'image');
  await f.run.start(); await f.run.done;
  assert.equal(f.finished[0].status, 'completed');
  assert.equal(f.output.join(''), 'Hello Codex\n\n');
});

test('early turn completion is correlated and emitted once', async t => {
  const f = await fixture(t, 'early-complete');
  await f.run.start(); await f.run.done;
  assert.equal(f.output.join(''), 'Hello Codex\n\n');
  assert.equal(f.finished[0].status, 'completed');
});

test('a closed native thread fails explicitly instead of keeping the run open', async t => {
  const f = await fixture(t, 'thread-closed');
  await f.run.start(); await f.run.done;
  assert.equal(f.finished[0].status, 'error');
  assert.match(f.finished[0].error!, /conversation closed/);
});

test('cancel waits for the exact terminal notification and closes only the owned process', async t => {
  const f = await fixture(t, 'hold');
  await f.run.start();
  let cancelled = false;
  const cancel = f.run.cancel().then(() => { cancelled = true; });
  await until(() => f.sent.some(frame => frame.method === 'turn/interrupt'));
  await delay(15);
  assert.equal(cancelled, false);
  await cancel;
  assert.deepEqual(f.sent.find(frame => frame.method === 'turn/interrupt')?.params, { threadId: ID, turnId: TURN });
  assert.equal(f.finished[0].status, 'cancelled');
  assert.ok(f.child().signalCode || f.child().exitCode !== null);
});

test('closing an approval clears it and prevents stale responses or automatic resubmission', async t => {
  const f = await fixture(t, 'approval');
  await f.run.start(); await until(() => f.approvals.length === 1);
  f.run.close(); await f.run.done;
  assert.equal(f.finished[0].status, 'error');
  assert.deepEqual(f.cleared, [f.approvals[0].id]);
  await assert.rejects(f.run.respondToApproval(f.approvals[0].id, 'allow'), { kind: 'conflict' });
  assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
});

test('server-resolved approvals are removed before a stale browser response can grant them', async t => {
  const f = await fixture(t, 'resolved');
  await f.run.start(); await until(() => f.approvals.length === 1);
  await until(() => f.cleared.length === 1);
  await assert.rejects(f.run.respondToApproval(f.approvals[0].id, 'allow'), { kind: 'conflict' });
  assert.equal(f.sent.some(frame => frame.id === 'native-approval'), false);
});

test('owned processes that ignore termination or leave stdout descendants are reaped', async t => {
  for (const mode of ['ignore-stop', 'orphan']) await t.test(mode, async t => {
    const f = await fixture(t, mode);
    await f.run.start();
    if (mode === 'ignore-stop') {
      // The 3 s grace before SIGKILL runs on a fake clock.
      t.mock.timers.enable({ apis: ['setTimeout'] });
      f.run.close();
      t.mock.timers.tick(3000);
    }
    await f.run.done;
    assert.equal(f.finished[0].status, 'error');
    assert.ok(f.child().exitCode !== null || f.child().signalCode !== null);
    if (mode === 'ignore-stop') assert.equal(f.child().signalCode, 'SIGKILL');
  });
});

test('a Codex that ended by itself is not signalled, as what its commands left in the background shares its process group', async t => {
  const f = await fixture(t, 'premature-exit');
  const kill = t.mock.method(process, 'kill');
  // Its moment for last messages never passes on the fake clock: the run ends with the process itself.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await f.run.start().catch(() => {}); await f.run.done;
  assert.equal(f.finished[0].status, 'error');
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), []);
});

test('secret guidance and invalidation use hidden blocks on the existing native turn', async t => {
  const f = await fixture(t, 'steer-ok', { instructions: SECRET_USE_INSTRUCTIONS });
  await f.run.start();
  const start = f.sent.find(frame => frame.method === 'turn/start')!;
  assert.equal(start.params.input[1].text, towerInstructionsBlock(SECRET_USE_INSTRUCTIONS));
  await f.run.steer!({ id: 'private-secret-change', prompt: towerInstructionsBlock(SECRET_CONNECTION_INSTRUCTIONS) });
  const inserted = f.sent.find(frame => frame.method === 'turn/steer')!;
  assert.equal(inserted.params.expectedTurnId, TURN);
  assert.deepEqual(parseMessages('codex', { type: 'response_item', payload: { type: 'message', role: 'user', content: inserted.params.input.map((item: { text: string }) => ({ type: 'input_text', text: item.text })) } }), []);
  assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
  assert.equal(f.sent.some(frame => frame.method === 'turn/interrupt'), false);
});

for (const mode of ['steer-ok', 'steer-rejected', 'steer-mismatch', 'steer-lost', 'steer-timeout']) {
  test(`stdio steering ${mode} preserves identity and delivery certainty`, async t => {
    const f = await fixture(t, mode);
    assert.equal(f.run.canSteer!(), false);
    await assert.rejects(f.run.steer!({ id: 'queued', prompt: 'later' }), { disposition: 'rejected' });
    await f.run.start();
    assert.equal(f.run.canSteer!(), true);
    // The 15 s answer deadline runs on a fake clock; the provider process stays real.
    if (mode === 'steer-timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const result = f.run.steer!({ id: 'queued', prompt: 'New instruction', imagePaths: ['/tmp/image path.png'] });
    assert.equal(f.run.canSteer!(), false);
    await assert.rejects(f.run.steer!({ id: 'duplicate', prompt: 'later' }), { disposition: 'rejected' });
    if (mode === 'steer-timeout') {
      await settle(() => f.sent.some(frame => frame.method === 'turn/steer'));
      t.mock.timers.tick(15_000);
    }
    if (mode === 'steer-ok') await result;
    else await assert.rejects(result, { disposition: mode === 'steer-rejected' ? 'rejected' : 'uncertain' });
    assert.deepEqual(f.sent.find(frame => frame.method === 'turn/steer')?.params, {
      threadId: ID, expectedTurnId: TURN, clientUserMessageId: 'queued',
      input: [{ type: 'text', text: 'New instruction', text_elements: [] }, { type: 'localImage', path: '/tmp/image path.png' }],
    });
    assert.equal(f.sent.filter(frame => frame.method === 'turn/start').length, 1);
    assert.equal(f.sent.some(frame => frame.method === 'turn/interrupt'), false);
    if (mode !== 'steer-lost') {
      assert.equal(f.finished.length, 0);
      assert.equal(f.run.canSteer!(), true);
      await f.run.cancel(); // The original live turn can still be controlled after rejection.
    } else await f.run.done;
    assert.equal(f.run.canSteer!(), false);
    await assert.rejects(f.run.steer!({ id: 'late', prompt: 'later' }), { disposition: 'rejected' });
    assert.equal(f.sent.filter(frame => frame.method === 'turn/steer').length, 1);
  });
}

test('the master\'s Codex accepts only a ChatGPT sign-in, checked before its thread opens', async t => {
  const signedIn = await fixture(t, 'complete', { subscriptionOnly: true });
  await signedIn.run.start();
  await until(() => signedIn.finished.length === 1);
  assert.equal(signedIn.finished[0].status, 'completed');
  assert.deepEqual(signedIn.launches[0].args, ['app-server', '--stdio', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"']);
  const methods = signedIn.sent.map(frame => frame.method);
  assert.ok(methods.indexOf('account/read') >= 0 && methods.indexOf('account/read') < methods.indexOf('thread/resume'), 'the sign-in is read first');
  assert.deepEqual(signedIn.sent.find(frame => frame.method === 'account/read')?.params, { refreshToken: false });

  const keyed = await fixture(t, 'complete', { subscriptionOnly: true, env: { ...process.env, FIXTURE_MODE: 'complete', FIXTURE_ACCOUNT: 'apiKey' } });
  await keyed.run.start().catch(() => {});
  await until(() => keyed.finished.length === 1);
  assert.equal(keyed.finished[0].status, 'error');
  assert.match(String(keyed.finished[0].error), /ChatGPT 구독 로그인으로만/);
  assert.equal(keyed.sent.some(frame => frame.method === 'thread/resume' || frame.method === 'turn/start'), false, 'nothing is sent to a keyed Codex');

  const elsewhere = await fixture(t, 'complete', { subscriptionOnly: true, env: { ...process.env, FIXTURE_MODE: 'complete', FIXTURE_PROVIDER: 'custom-gateway' } });
  await elsewhere.run.start().catch(() => {});
  await until(() => elsewhere.finished.length === 1);
  assert.match(String(elsewhere.finished[0].error), /OpenAI의 기본 서비스로만/, 'a thread Codex opened on another provider (a profile, project settings) is refused');
  assert.equal(elsewhere.sent.some(frame => frame.method === 'turn/start'), false, 'nothing is sent to it');

  const ordinary = await fixture(t, 'complete');
  await ordinary.run.start();
  await until(() => ordinary.finished.length === 1);
  assert.deepEqual(ordinary.launches[0].args, ['app-server', '--stdio'], 'other sessions keep their own configuration');
  assert.equal(ordinary.sent.some(frame => frame.method === 'account/read'), false);
});

test('the agent\'s words go out by message as they stream, and what it did not stream is added when the message completes', async t => {
  const replies: Array<[string, string, boolean]> = [];
  const f = await fixture(t, 'complete', { onReply: (id: string, text: string, done: boolean) => { replies.push([id, text, done]); } });
  await f.run.start(); await f.run.done;
  assert.equal(replies.map(([, text]) => text).join(''), 'Hello Codex');
  assert.ok(replies.every(([id]) => id === 'message:0'));
  assert.equal(replies.at(-1)![2], true, 'the message is complete');
  assert.equal(replies.filter(([, , done]) => done).length, 1);
});


test('a program the user registered with Codex under the name of one of Tower’s servers is off for the turn, which keeps its own under another', async t => {
  const servers = Object.fromEntries(['tower', 'tower_sessions', 'tower_todos', 'tower_local', 'tower_secrets'].map(name => [name, { url: `http://127.0.0.1:1/mcp/${name}`, headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }]));
  const mcpServers = codexMcpServers(servers, false)!;
  const f = await fixture(t, 'complete', { mcpServers, env: { ...process.env, FIXTURE_MODE: 'complete', FIXTURE_USER_SERVERS: 'tower_todos,tower_local' } });
  await f.run.start(); await f.run.done;
  assert.equal(f.finished[0]?.status, 'completed');
  const opened = f.sent.filter(frame => frame.method === 'thread/resume').map(frame => frame.params.config.mcp_servers);
  assert.equal(opened.length, 3);
  // The same servers with this turn's credentials (its caller, its Slack thread), limits and approvals.
  assert.deepEqual(opened.at(-1), { ...mcpServers, tower_todos: { enabled: false }, tower_todos_turn: mcpServers.tower_todos, tower_local: { enabled: false }, tower_local_turn: mcpServers.tower_local });
  assert.ok(opened.at(-1).tower_todos_turn.tools.todos_add);
  assert.match(f.output.join(''), /has its own tower_todos server\. This turn uses Tower's as tower_todos_turn\.[\s\S]*as tower_local_turn\./);
});

test('a resumed agent session receives fresh secret MCP configuration, and loses it once it may not use secrets', async t => {
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Fixture', cwd: '/fixture', project: 'fixture', status: 'idle', statusReason: '', createdAt: '', updatedAt: '', lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const capabilities = new CapabilityRegistry();
  let eligible = false;
  const resolver = runToolResolver({ stateDir: '/fixture/state', runs: { sessionOrigin: () => ({ kind: 'agent', untrustedInput: false }) }, endpoint: NO_ENDPOINT, capabilities,
    secrets: { initialized: () => true, subject: () => eligible ? { mode: 'reviewed' } : { mode: 'none', reason: 'closed' } } });
  const turn = (id: string): Run => ({ id, sessionId: session.id, prompt: '', status: 'running', origin: { kind: 'owner' }, createdAt: '', output: '' });
  assert.equal(resolver(turn('before'), session).servers?.tower_secrets, undefined);
  eligible = true;
  const tools = resolver(turn('eligible'), session);
  assert.equal(tools.towerTools, 'not-owner-session');
  const f = await fixture(t, 'complete', { mcpServers: codexMcpServers(tools.servers, false) });
  await f.run.start(); await f.run.done;
  const config = f.sent.find(frame => frame.method === 'thread/resume')!.params.config.mcp_servers;
  assert.deepEqual(config.tower_secrets, { url: 'http://127.0.0.1:1/mcp/tower_secrets', http_headers: { Authorization: `Bearer ${credentialOf(tools.servers!.tower_secrets)}` }, tool_timeout_sec: 1800, tools: { secrets_list: { approval_mode: 'approve' } } });
  for (const name of ['tower', 'tower_local', 'tower_master']) assert.equal(config[name], undefined);
  eligible = false;
  const removed = resolver(turn('closed'), session);
  const next = await fixture(t, 'complete', { mcpServers: codexMcpServers(removed.servers, false) });
  await next.run.start(); await next.run.done;
  assert.equal(next.sent.find(frame => frame.method === 'thread/resume')!.params.config.mcp_servers.tower_secrets, undefined);
});
