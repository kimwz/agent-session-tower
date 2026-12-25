import { runInNewContext } from 'node:vm';
import { tickUntil } from '../../helpers/until.ts';
import { openFixture, stateDir as storageStateDir } from '../storage/helpers.js';
import { TowerError } from '../../../shared/errors.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runAutoPromptModel, type AutoPromptModelRequest, type AutoPromptNativeDependencies } from '../../../server/auto-prompt/native.js';

const DECISION = { action: 'existing', sessionId: 'fixture-A' };
const SCHEMA = { type: 'object', properties: { action: { const: 'existing' }, sessionId: { const: 'fixture-A' } }, required: ['action', 'sessionId'], additionalProperties: false };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
const CLAUDE_PROGRESS = [
  { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown' },
  { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 12, estimated_tokens_delta: 4, user_message_uuid: 'fixture-message' },
  { type: 'system', subtype: 'thinking', content: 'Synthetic reasoning progress.' },
].map(frame => ({ ...frame, uuid: '11111111-1111-4111-8111-111111111111', session_id: 'fixture-session' }));
const CLAUDE_STATUS = [
  { type: 'system', subtype: 'commands_changed', commands: [{ name: 'review', description: 'Review a pull request', argumentHint: '' }] },
  { type: 'system', subtype: 'status', status: 'requesting' },
  { type: 'system', subtype: 'status', status: null, permissionMode: 'default' },
  { type: 'system', subtype: 'session_state_changed', state: 'running' },
  { type: 'system', subtype: 'notification', key: 'fixture', text: 'Synthetic notice.', priority: 'low' },
  { type: 'system', subtype: 'session_state_changed', state: 'idle' },
].map(frame => ({ ...frame, uuid: '11111111-1111-4111-8111-111111111111', session_id: 'fixture-session' }));
// Claude Code 2.1.290 opens every run, before init, with the first; the hooks engine can name the drawn instances.
const CLAUDE_UI_INVALIDATE = [
  { type: 'system', subtype: 'ui_invalidate', event: 'ui.render' },
  { type: 'system', subtype: 'ui_invalidate', event: 'ui.render', instances: [{ surface: 'fixture-surface', component: 'fixture', instance_id: 'fixture-1' }] },
].map(frame => ({ ...frame, uuid: '11111111-1111-4111-8111-111111111111', session_id: 'fixture-session' }));
const CLAUDE_NOTICES = [...CLAUDE_STATUS, ...CLAUDE_UI_INVALIDATE];

async function fixture(t: TestContext, provider: 'claude' | 'codex' = 'codex', mode = 'success', progress: object[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'tower-native-router-'));
  const reportFile = join(directory, 'report.json');
  const script = join(directory, 'provider.mjs');
  await writeFile(script, `
import { writeFileSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
let input = ''; for await (const chunk of process.stdin) input += chunk;
const args = JSON.parse(process.env.ROUTER_ARGS);
const images = args.flatMap((arg, i) => arg === '--image' ? [{ path: args[i+1], base64: readFileSync(args[i+1]).toString('base64') }] : []);
writeFileSync(process.env.ROUTER_REPORT, JSON.stringify({ input, images, cwd: process.cwd(), pid: process.pid, instructions: readFileSync('instructions.txt','utf8'), schema: JSON.parse(readFileSync('schema.json','utf8')) }));
const mode = process.env.ROUTER_MODE;
const provider = process.env.ROUTER_PROVIDER;
const send = (value, newline = true) => process.stdout.write(JSON.stringify(value) + (newline ? '\\n' : ''));
const decision = ${JSON.stringify(DECISION)};
if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
else if (mode === 'orphan') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', process.stdout, process.stderr] });
  writeFileSync(process.env.ROUTER_ORPHAN, String(child.pid)); process.exit(0);
}
else if (mode === 'nonzero') { process.stderr.write('AUTH_SECRET_DO_NOT_EXPOSE=token-private'); process.exit(3); }
else if (mode === 'oversized') process.stdout.write('x'.repeat(1000001));
else if (mode === 'stderr') process.stderr.write('private'.repeat(10000));
else if (mode === 'malformed') process.stdout.write('not JSON');
else if (provider === 'claude') {
  if (mode === 'status-before-init') for (const frame of JSON.parse(process.env.ROUTER_PROGRESS)) send(frame);
  const reviewTools = ['StructuredOutput', 'mcp__tower_review__read_file', 'mcp__tower_review__list_dir', 'mcp__tower_review__search_text'];
  if (mode.startsWith('review-')) send({type:'system', subtype:'init', tools: mode === 'review-extra-tool' ? [...reviewTools, 'Read'] : reviewTools,
    mcp_servers: mode === 'review-not-started' ? [{name:'tower_review', status:'failed'}] : mode === 'review-extra-server' ? [{name:'tower_review', status:'connected'}, {name:'other', status:'connected'}] : [{name:'tower_review', status:'connected'}]});
  else if (mode !== 'no-init') send({type:'system', subtype:'init', tools: mode === 'tools' ? ['Bash'] : ['StructuredOutput'], mcp_servers:[]});
  if (mode === 'review-read') { send({type:'assistant',message:{content:[{type:'tool_use',name:'mcp__tower_review__read_file',input:{path:'/x/child.mjs'}}]}}); send({type:'user',message:{content:[{type:'tool_result',content:[{type:'text',text:'{}'}]}]}}); }
  if (mode === 'review-other-tool') send({type:'assistant',message:{content:[{type:'tool_use',name:'mcp__other__write',input:{}}]}});
  for (const frame of JSON.parse(process.env.ROUTER_PROGRESS)) send(frame);
  if (mode === 'unknown-event') send({type:'fixture_unknown',content:'private response content'});
  if (mode === 'unsafe-event-name') send({type:'private event content',subtype:'x'.repeat(65),content:'private response content'});
  if (mode === 'tool-call') send({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',input:{command:'exit'}}]}});
  send({type:'assistant',message:{content:[{type:'tool_use',name:'StructuredOutput',input:decision}]}});
  for (const frame of JSON.parse(process.env.ROUTER_PROGRESS)) send(frame);
  const result = {type:'result',subtype:'success',is_error:false,structured_output:decision};
  if (mode === 'missing-structured') { delete result.structured_output; result.result = JSON.stringify(decision); }
  if (mode === 'error-result') { result.is_error=true; result.subtype='error_during_execution'; }
  if (mode !== 'incomplete') send(result, mode !== 'no-newline');
  if (mode === 'status-after-result') { send({type:'keep_alive'}); for (const frame of JSON.parse(process.env.ROUTER_PROGRESS)) send(frame); }
  if (mode === 'trailing') process.stdout.write('bad tail');
}
else {
  send({type:'thread.started',thread_id:'fixture-only'}); send({type:'turn.started'});
  if (mode === 'safe-warning') send({type:'item.completed',item:{type:'error',message:'Code Mode is unavailable because a later release says why. Code mode will fail closed.',severity:'warning'}});
  if (mode === 'other-warning') send({type:'item.completed',item:{type:'error',message:'A setting was replaced.',severity:'warning'}});
  if (mode === 'startup-error') send({type:'item.completed',item:{type:'error',message:'Unknown unsupported isolation setting.'}});
  // Codex 0.162 before retrying a model request it lost (seen live: a 503 during a permission review).
  if (mode === 'retry-notice') send({type:'error',message:'Reconnecting... 2/5 (unexpected status 503 Service Unavailable: An error occurred while processing your request.)'});
  if (mode === 'retries-exhausted') { send({type:'error',message:'Reconnecting... 5/5 (unexpected status 503 Service Unavailable)'}); send({type:'error',message:'unexpected status 503 Service Unavailable:\\n\\tAn error occurred while processing your request.'}); send({type:'turn.failed',error:{message:'unexpected status 503'}}); process.exit(1); }
  if (mode === 'turn-failed') { send({type:'turn.failed',error:{message:"You've hit your usage limit."}}); process.exit(1); }
  if (mode === 'long-failure') { send({type:'turn.failed',error:{message:'x'.repeat(500)}}); process.exit(1); }
  if (mode === 'unknown-event') send({type:'fixture.unknown',text:'private response content'});
  if (mode === 'tools') send({type:'item.started',item:{type:'command_execution',command:'exit'}});
  if (mode === 'review-read') { const item = {id:'item_0',type:'mcp_tool_call',server:'tower_review',tool:'read_file',arguments:{path:'/x/child.mjs'},result:null,error:null,status:'in_progress'};
    send({type:'item.started',item}); send({type:'item.completed',item:{...item,result:{content:[{type:'text',text:'{}'}]},status:'completed'}}); }
  // As Codex 0.178 reports one review: Code Mode's own call around the read, and one that only looked at its tools.
  if (mode === 'review-code-mode') { const read = {id:'item_2',type:'mcp_tool_call',server:'tower_review',tool:'read_file',arguments:{path:'/x/clean.sh'},result:null,error:null,status:'in_progress'};
    for (const [type, item] of [['item.started',{id:'item_0',type:'tool_call',tool:'exec'}],['item.completed',{id:'item_0',type:'tool_call',tool:'exec'}],['item.started',{id:'item_1',type:'tool_call',tool:'exec'}],
      ['item.started',read],['item.completed',{...read,result:{content:[{type:'text',text:'{}'}],structured_content:null},status:'completed'}],['item.completed',{id:'item_3',type:'tool_call',tool:'wait'}],['item.completed',{id:'item_1',type:'tool_call',tool:'exec'}]]) send({type,item}); }
  // A model that tries Code Mode where routing turned it off: Codex answers it with an error, and it decides without.
  if (mode === 'code-mode-off') for (const type of ['item.started','item.completed']) send({type,item:{id:'item_1',type:'tool_call',tool:'exec'}});
  if (mode === 'code-mode-patch') { send({type:'item.started',item:{id:'item_0',type:'tool_call',tool:'exec'}}); send({type:'item.completed',item:{id:'item_1',type:'file_change',changes:[{path:'/x/a',kind:'add'}],status:'failed'}}); }
  if (mode === 'review-code-mode-shell') { send({type:'item.started',item:{id:'item_0',type:'tool_call',tool:'exec'}}); send({type:'item.started',item:{id:'item_1',type:'command_execution',command:'id'}}); }
  if (mode === 'review-named-tool') send({type:'item.completed',item:{id:'item_0',type:'tool_call',tool:'mcp__tower_review__write_file'}});
  if (mode === 'review-other-tool') send({type:'item.started',item:{id:'item_0',type:'mcp_tool_call',server:'other',tool:'read_file',arguments:{},status:'in_progress'}});
  if (mode === 'review-unlisted-tool') send({type:'item.started',item:{id:'item_0',type:'mcp_tool_call',server:'tower_review',tool:'write_file',arguments:{},status:'in_progress'}});
  send({type:'item.completed',item:{type:'agent_message',text: mode === 'bad-decision' ? 'prefix '+JSON.stringify(decision) : JSON.stringify(decision)}});
  if (mode !== 'incomplete') send({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}},mode !== 'no-newline');
  if (mode === 'trailing') process.stdout.write('bad tail');
}
`);
  let launched: { file: string; args: string[]; options: any; pid?: number } | undefined;
  const dependencies: AutoPromptNativeDependencies = {
    stateDir: join(directory, 'state'), timeoutMs: 3000, killGraceMs: 30,
    findExecutable: async () => '/fixture/native-cli',
    spawnProcess: (file, args, options) => {
      const child = spawn(process.execPath, [script], { ...options, env: { ...options.env, ROUTER_ARGS: JSON.stringify(args), ROUTER_REPORT: reportFile, ROUTER_ORPHAN: join(directory, 'orphan.pid'), ROUTER_MODE: mode, ROUTER_PROVIDER: provider, ROUTER_PROGRESS: JSON.stringify(progress) } });
      launched = { file, args, options, pid: child.pid };
      return child;
    },
  };
  const controller = new AbortController();
  const request: AutoPromptModelRequest = { provider, model: provider === 'claude' ? 'opus' : 'gpt-5.6-sol', systemPrompt: 'Choose only from the supplied IDs.', prompt: 'User input $(never execute) `literal`\nfixture-A', schema: SCHEMA, signal: controller.signal };
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return { directory, dependencies, request, controller, launched: () => launched!, report: async () => JSON.parse(await readFile(reportFile, 'utf8')) };
}

test('Codex router preserves native auth location and supplies isolated strict reasoning settings', async t => {
  const f = await fixture(t);
  assert.deepEqual(await runAutoPromptModel(f.request, f.dependencies), DECISION);
  const launch = f.launched();
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--strict-config', '--skip-git-repo-check', '--output-schema']) assert.ok(launch.args.includes(flag));
  for (const config of ['features.shell_tool=false', 'features.unified_exec=false', 'features.hooks=false', 'features.plugins=false', 'features.apps=false', 'orchestrator.mcp.enabled=false', 'orchestrator.skills.enabled=false', 'skills.include_instructions=false', 'project_doc_max_bytes=0', 'approval_policy="never"', 'web_search="disabled"']) assert.ok(launch.args.includes(config), config);
  assert.equal(launch.args[launch.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(launch.args[launch.args.indexOf('--model') + 1], 'gpt-5.6-sol');
  assert.equal(launch.options.env.CODEX_HOME, process.env.CODEX_HOME);
  assert.equal(launch.options.env.HOME, process.env.HOME);
  assert.equal(launch.options.shell, false);
  assert.equal(launch.options.detached, true);
  assert.match(launch.options.cwd, /state\/tmp\/auto-prompt-/);
  const report = await f.report();
  assert.equal(report.input, f.request.prompt);
  assert.equal(report.instructions, f.request.systemPrompt);
  assert.deepEqual(report.schema, SCHEMA);
  assert.deepEqual(await readdir(join(f.directory, 'state', 'tmp')), []);
});

test('Claude router uses safe mode, no tools or persistence, and strict structured output', async t => {
  const f = await fixture(t, 'claude');
  assert.deepEqual(await runAutoPromptModel(f.request, f.dependencies), DECISION);
  const args = f.launched().args;
  for (const flag of ['--safe-mode', '--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config', '--json-schema']) assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(!args.includes('--bare'));
  assert.ok(!args.includes('--resume'));
  assert.equal(JSON.parse((await f.report()).input).message.content[0].text, f.request.prompt);
});

for (const provider of ['codex', 'claude'] as const) {
  test(`${provider} routing images travel through private copies or base64 input`, async t => {
    const f = await fixture(t, provider);
    const path = join(f.directory, 'input.png');
    await writeFile(path, PNG);
    f.request.imagePaths = [path];
    assert.deepEqual(await runAutoPromptModel(f.request, f.dependencies), DECISION);
    const report = await f.report();
    if (provider === 'codex') {
      assert.notEqual(report.images[0].path, path);
      assert.equal(report.images[0].base64, PNG.toString('base64'));
    } else {
      const image = JSON.parse(report.input).message.content[1];
      assert.equal(image.type, 'image');
      assert.equal(image.source.media_type, 'image/png');
      assert.equal(image.source.data, PNG.toString('base64'));
    }
    assert.equal((await readFile(path)).toString('base64'), PNG.toString('base64'));
  });
  for (const mode of ['nonzero', 'malformed', 'incomplete', 'oversized', 'stderr', 'tools', 'trailing']) {
    test(`${provider} rejects ${mode} without accepting a routing decision or exposing stderr`, async t => {
      const f = await fixture(t, provider, mode);
      await assert.rejects(runAutoPromptModel(f.request, f.dependencies), error => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes('token-private'));
        return true;
      });
      assert.deepEqual(await readdir(join(f.directory, 'state', 'tmp')), []);
    });
  }
  test(`${provider} accepts complete final event without a trailing newline`, async t => {
    const f = await fixture(t, provider, 'no-newline');
    assert.deepEqual(await runAutoPromptModel(f.request, f.dependencies), DECISION);
  });
}

for (const mode of ['missing-structured', 'error-result', 'tool-call']) {
  test(`Claude rejects ${mode} even if result text resembles JSON`, async t => {
    const f = await fixture(t, 'claude', mode);
    await assert.rejects(runAutoPromptModel(f.request, f.dependencies));
  });
}
test('judgments pass the role\'s reasoning effort, turn Claude\'s thinking off, and leave an unset model to the CLI', async t => {
  const codex = await fixture(t);
  assert.deepEqual(await runAutoPromptModel({ ...codex.request, effort: 'high' }, codex.dependencies), DECISION);
  assert.ok(codex.launched().args.includes('model_reasoning_effort="high"'));
  const claude = await fixture(t, 'claude');
  assert.deepEqual(await runAutoPromptModel({ ...claude.request, effort: 'xhigh' }, claude.dependencies), DECISION);
  assert.equal(claude.launched().args[claude.launched().args.indexOf('--effort') + 1], 'xhigh');
  assert.equal(claude.launched().options.env.MAX_THINKING_TOKENS, process.env.MAX_THINKING_TOKENS);
  const off = await fixture(t, 'claude');
  assert.deepEqual(await runAutoPromptModel({ ...off.request, model: 'haiku', effort: 'off' }, off.dependencies), DECISION);
  assert.ok(!off.launched().args.includes('--effort'));
  assert.equal(off.launched().options.env.MAX_THINKING_TOKENS, '0');
  // Any argv-safe model now runs as asked, a Claude alias outside the catalog included; none leaves the CLI's own.
  const fable = await fixture(t, 'claude');
  await runAutoPromptModel({ ...fable.request, model: 'fable' }, fable.dependencies);
  assert.equal(fable.launched().args[fable.launched().args.indexOf('--model') + 1], 'fable');
  const unset = await fixture(t);
  await runAutoPromptModel({ ...unset.request, model: undefined }, unset.dependencies);
  assert.ok(!unset.launched().args.includes('--model'));
  assert.ok(!unset.launched().args.some(arg => arg.startsWith('model_reasoning_effort')));
});

test('Claude reports only bounded event names for unsupported protocol frames', async t => {
  const knownName = await fixture(t, 'claude', 'unknown-event');
  await assert.rejects(runAutoPromptModel(knownName.request, knownName.dependencies), {
    message: 'Auto Prompt: Claude Code returned an unsupported routing event (fixture_unknown).',
  });
  const unsafeName = await fixture(t, 'claude', 'unsafe-event-name');
  await assert.rejects(runAutoPromptModel(unsafeName.request, unsafeName.dependencies), {
    message: 'Auto Prompt: Claude Code returned an unsupported routing event (unknown/unknown).',
  });
});
// Claude Code adds system events with most releases; one Tower has never heard of must not stop every judgment.
const CLAUDE_UNKNOWN = [{ type: 'system', subtype: 'fixture_from_a_later_release', detail: { any: 'shape' } }];
test('Claude\'s system events, known or new, neither stop a decision nor stand in for one', async t => {
  const notices = [...CLAUDE_PROGRESS, ...CLAUDE_NOTICES, ...CLAUDE_UNKNOWN];
  const f = await fixture(t, 'claude', 'success', [{ type: 'keep_alive' }, ...notices]);
  assert.deepEqual(await runAutoPromptModel(f.request, f.dependencies), DECISION);
  const after = await fixture(t, 'claude', 'status-after-result', notices);
  assert.deepEqual(await runAutoPromptModel(after.request, after.dependencies), DECISION);
  const before = await fixture(t, 'claude', 'status-before-init', CLAUDE_UI_INVALIDATE);
  assert.deepEqual(await runAutoPromptModel(before.request, before.dependencies), DECISION);
  for (const mode of ['incomplete', 'missing-structured', 'error-result', 'tool-call', 'tools', 'no-init', 'unknown-event']) {
    const hidden = await fixture(t, 'claude', mode, notices);
    await assert.rejects(runAutoPromptModel(hidden.request, hidden.dependencies), mode);
    assert.deepEqual(await readdir(join(hidden.directory, 'state', 'tmp')), []);
  }
});
test('Claude events that change what the model reads, or say something ran, stop routing', async t => {
  const [status] = CLAUDE_STATUS;
  for (const frame of [
    { ...status, subtype: 'status', status: 'compacting' }, { ...status, subtype: 'status', status: null, compact_result: 'success' }, { ...status, subtype: 'status', status: null, compact_error: 'Too long.' },
    { ...status, subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 1000 } }, { ...status, subtype: 'microcompact_boundary' },
    { ...status, subtype: 'memory_recall', mode: 'select', memories: [{ path: '/private/memory.md', scope: 'personal' }] },
    { ...status, subtype: 'hook_started', hook_name: 'fixture' }, { ...status, subtype: 'task_started', task_id: 'fixture' },
    { ...status, subtype: 'model_fallback', original_model: 'fixture-a', fallback_model: 'fixture-b' }, { ...status, subtype: undefined }, { ...status, type: 'tool_progress', tool_name: 'Bash' },
  ]) {
    const refused = await fixture(t, 'claude', 'success', [frame]);
    await assert.rejects(runAutoPromptModel(refused.request, refused.dependencies), /unsupported routing event/, JSON.stringify(frame));
  }
});
test('Codex never extracts a JSON substring from a malformed decision', async t => {
  const f = await fixture(t, 'codex', 'bad-decision');
  await assert.rejects(runAutoPromptModel(f.request, f.dependencies), /malformed structured/);
});

test('Codex accepts only the notice that its code mode is off, and not while the reviewer needs it', async t => {
  const safe = await fixture(t, 'codex', 'safe-warning');
  assert.deepEqual(await runAutoPromptModel(safe.request, safe.dependencies), DECISION);
  await assert.rejects(runAutoPromptModel({ ...safe.request, readTools: READ_TOOLS }, safe.dependencies), /unsupported routing configuration/);
  for (const mode of ['startup-error', 'other-warning']) {
    const unknown = await fixture(t, 'codex', mode);
    await assert.rejects(runAutoPromptModel(unknown.request, unknown.dependencies), /unsupported routing configuration/, mode);
  }
});

test('Codex retrying a lost model request is no failure; the turn\u0027s end decides, and a failure names Codex\u0027s reason', async t => {
  const retried = await fixture(t, 'codex', 'retry-notice');
  assert.deepEqual(await runAutoPromptModel(retried.request, retried.dependencies), DECISION);
  const exhausted = await fixture(t, 'codex', 'retries-exhausted');
  await assert.rejects(runAutoPromptModel(exhausted.request, exhausted.dependencies), /Codex could not finish \(unexpected status 503 Service Unavailable: An error occurred while processing your request\.\)/);
  const failed = await fixture(t, 'codex', 'turn-failed');
  await assert.rejects(runAutoPromptModel(failed.request, failed.dependencies), /Codex could not finish \(You've hit your usage limit\.\)/);
  const long = await fixture(t, 'codex', 'long-failure');
  await assert.rejects(runAutoPromptModel(long.request, long.dependencies), (error: Error) => error.message.includes(`(${'x'.repeat(199)}…)`) && !error.message.includes('x'.repeat(200)));
  const unknown = await fixture(t, 'codex', 'unknown-event');
  await assert.rejects(runAutoPromptModel(unknown.request, unknown.dependencies), (error: Error) => /unsupported routing event \(fixture\.unknown\)/.test(error.message) && !/private/.test(error.message));
});

test('native interpreter PATH retains only absolute entries and Finder fallback locations', async t => {
  const f = await fixture(t);
  f.dependencies.env = { PATH: ':relative:/fixture/absolute', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'unrelated' };
  await runAutoPromptModel(f.request, f.dependencies);
  const env = f.launched().options.env;
  assert.ok(env.PATH.includes('/fixture/absolute'));
  assert.ok(env.PATH.includes('/usr/local/bin'));
  assert.ok(env.PATH.includes('/opt/homebrew/bin'));
  assert.ok(!env.PATH.split(':').some((entry: string) => !entry.startsWith('/')));
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

for (const abort of [false, true]) {
  test(`${abort ? 'cancellation' : 'timeout'} waits for process termination and temp cleanup`, async t => {
    const f = await fixture(t, 'codex', 'hang');
    f.dependencies.timeoutMs = abort ? 3000 : 150;
    const result = runAutoPromptModel(f.request, f.dependencies);
    if (abort) setTimeout(() => f.controller.abort(), 150);
    await assert.rejects(result, abort ? { name: 'AbortError' } : /timed out/);
    assert.throws(() => process.kill(f.launched().pid!, 0));
    assert.deepEqual(await readdir(join(f.directory, 'state', 'tmp')), []);
  });
}

test('orphaned descendant holding stdout is terminated before routing settles', async t => {
  const f = await fixture(t, 'codex', 'orphan');
  await assert.rejects(runAutoPromptModel(f.request, f.dependencies), /unfinished routing process/);
  const pid = Number(await readFile(join(f.directory, 'orphan.pid'), 'utf8'));
  for (let attempt = 0; attempt < 20; attempt++) {
    try { process.kill(pid, 0); await delay(10); } catch { return; }
  }
  assert.fail('orphan process survived routing cleanup');
});

test('already cancelled and invalid model or effort requests never launch a native process', async t => {
  const f = await fixture(t);
  f.controller.abort();
  await assert.rejects(runAutoPromptModel(f.request, f.dependencies), { name: 'AbortError' });
  const live = { ...f.request, signal: new AbortController().signal };
  await assert.rejects(runAutoPromptModel({ ...live, model: '--dangerously-skip-permissions' }, f.dependencies), /unsupported/);
  await assert.rejects(runAutoPromptModel({ ...live, effort: 'high; rm -rf' }, f.dependencies), /unsupported/);
  // Thinking off is Claude's alone.
  await assert.rejects(runAutoPromptModel({ ...live, provider: 'codex', model: 'gpt-5.6-sol', effort: 'off' }, f.dependencies), /unsupported/);
  assert.equal(f.launched(), undefined);
});

test('invalid images fail before native launch and temporary data is removed', async t => {
  const f = await fixture(t);
  const path = join(f.directory, 'not-an-image');
  await writeFile(path, 'not an image');
  await assert.rejects(runAutoPromptModel({ ...f.request, imagePaths: [path] }, f.dependencies), /unsupported/);
  assert.equal(f.launched(), undefined);
  assert.deepEqual(await readdir(join(f.directory, 'state', 'tmp')), []);
  assert.equal((await stat(path)).isFile(), true);
});

test('routing waits for an update of its CLI before it even looks the CLI up, then routes', async t => {
  const f = await fixture(t);
  const flags = join(f.dependencies.stateDir!, 'runtime', 'tool-updates');
  await mkdir(flags, { recursive: true });
  await writeFile(join(flags, 'codex.update'), String(process.pid));
  let lookups = 0;
  const find = f.dependencies.findExecutable!;
  // The router looks again every second while the update is under way: a fake clock stands in for those pauses, and the
  // real one is back once it looks the CLI up (the routing itself keeps its real timers).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const routing = runAutoPromptModel(f.request, { ...f.dependencies, findExecutable: async (...args) => { lookups++; t.mock.timers.reset(); return find(...args); } });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  for (let step = 0; step < 200; step++) { t.mock.timers.tick(250); await turn(); }
  assert.equal(lookups, 0, 'nothing of the CLI is touched while it is being replaced');
  await rm(join(flags, 'codex.update'));
  // Each look reads the flag file for real: the clock moves on until one has seen it gone.
  await tickUntil(t, () => lookups > 0, 250);
  assert.deepEqual(await routing, DECISION);
  assert.equal(lookups, 1);
});

const READ_TOOLS = { server: 'tower_review', command: '/fixture/node', args: ['/fixture/index.js', '--review-files-mcp', '/fixture/scope.json'], tools: ['read_file', 'list_dir', 'search_text'] };

test('the permission reviewer gets only Tower\'s read-only file tools: Claude in restricted mode with that one MCP server', async t => {
  const f = await fixture(t, 'claude', 'review-read');
  assert.deepEqual(await runAutoPromptModel({ ...f.request, readTools: READ_TOOLS }, f.dependencies), DECISION);
  const args = f.launched().args;
  assert.ok(args.includes('--restricted') && !args.includes('--safe-mode'), 'safe mode would turn the MCP server off');
  assert.equal(args[args.indexOf('--tools') + 1], '', 'no built-in tool');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]), { mcpServers: { tower_review: { command: '/fixture/node', args: READ_TOOLS.args } } });
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__tower_review__read_file,mcp__tower_review__list_dir,mcp__tower_review__search_text');
  for (const mode of ['review-other-tool', 'review-extra-tool', 'review-extra-server']) {
    const g = await fixture(t, 'claude', mode);
    await assert.rejects(runAutoPromptModel({ ...g.request, readTools: READ_TOOLS }, g.dependencies), /tool/, mode);
  }
  const notStarted = await fixture(t, 'claude', 'review-not-started');
  await assert.rejects(runAutoPromptModel({ ...notStarted.request, readTools: READ_TOOLS }, notStarted.dependencies), /file tools did not start/);
  // Every other routing call keeps no tools at all.
  const plain = await fixture(t, 'claude', 'review-read');
  await assert.rejects(runAutoPromptModel(plain.request, plain.dependencies), /exposed tools/);
});

test('the permission reviewer gets only Tower\'s read-only file tools: Codex with its code-mode host and that MCP server, shell still off', async t => {
  const f = await fixture(t, 'codex', 'review-read');
  assert.deepEqual(await runAutoPromptModel({ ...f.request, readTools: READ_TOOLS }, f.dependencies), DECISION);
  const args = f.launched().args;
  for (const config of ['features.shell_tool=false', 'features.unified_exec=false', 'features.code_mode=true', 'features.code_mode_host=true',
    'mcp_servers.tower_review.command="/fixture/node"', `mcp_servers.tower_review.args=${JSON.stringify(READ_TOOLS.args)}`,
    // Else Codex decides without the files when their server is slow to start, or does not start at all.
    'mcp_servers.tower_review.required=true']) assert.ok(args.includes(config), config);
  assert.ok(!args.includes('features.code_mode=false') && !args.includes('features.code_mode_host=false'), 'a later false would win');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  const coded = await fixture(t, 'codex', 'review-code-mode');
  assert.deepEqual(await runAutoPromptModel({ ...coded.request, readTools: READ_TOOLS }, coded.dependencies), DECISION, 'the read it makes through code mode');
  for (const mode of ['review-other-tool', 'review-unlisted-tool', 'review-named-tool', 'review-code-mode-shell', 'code-mode-patch', 'tools']) {
    const g = await fixture(t, 'codex', mode);
    await assert.rejects(runAutoPromptModel({ ...g.request, readTools: READ_TOOLS }, g.dependencies), /tool operation/, mode);
  }
  const off = await fixture(t, 'codex', 'code-mode-off');
  assert.deepEqual(await runAutoPromptModel(off.request, off.dependencies), DECISION);
  for (const mode of ['review-read', 'review-code-mode', 'review-named-tool', 'review-code-mode-shell', 'code-mode-patch', 'tools']) {
    const plain = await fixture(t, 'codex', mode);
    await assert.rejects(runAutoPromptModel(plain.request, plain.dependencies), /tool operation/, `${mode}, without tools`);
  }
  const routing = await fixture(t, 'codex');
  await runAutoPromptModel(routing.request, routing.dependencies);
  assert.ok(routing.launched().args.includes('features.code_mode=false') && !routing.launched().args.some(arg => arg.startsWith('mcp_servers.')), 'other routing calls are unchanged');
  await assert.rejects(runAutoPromptModel({ ...f.request, readTools: { ...READ_TOOLS, server: 'bad name' } }, f.dependencies), /tools are invalid/);
});

test('a review the model\'s safeguards stop fails with that reason, never as approval and never as an unknown event', async t => {
  for (const frame of [{ type: 'system', subtype: 'informational', content: "Opus 5.5's safeguards stopped the response above · continuing once with that noted", level: 'notice' },
    { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', original_model: 'claude-opus-5-5', fallback_model: 'claude-opus-4-8' },
    { type: 'system', subtype: 'model_refusal_no_fallback', trigger: 'refusal' }]) {
    const f = await fixture(t, 'claude', 'success', [{ ...frame, uuid: '11111111-1111-4111-8111-111111111111', session_id: 'fixture-session' }]);
    await assert.rejects(runAutoPromptModel(f.request, f.dependencies), /safeguards stopped its answer/);
  }
});

test('hold during CLI preparation refuses the actual spawn after files are ready', async t => {
  const f = await fixture(t); let held = false, effects = 0;
  f.dependencies.findExecutable = async () => { held = true; return '/fixture/native-cli'; };
  f.dependencies.beforeSpawn = async () => {
    const tempRoot = join(f.dependencies.stateDir!, 'tmp');
    const [directory] = await readdir(tempRoot);
    assert.equal(await readFile(join(tempRoot, directory, 'instructions.txt'), 'utf8'), f.request.systemPrompt);
    if (held) throw new Error('fixture storage/history hold');
  };
  f.dependencies.spawnProcess = () => { effects++; throw new Error('must not spawn'); };
  await assert.rejects(runAutoPromptModel(f.request, f.dependencies), /storage\/history hold/);
  assert.equal(effects, 0);
});


test('completed-start SDK thread fault during native preparation runs the actual worker hold and fresh spawn gate', async t => {
  const source = await readFile(new URL('../../../server/runs/worker.ts', import.meta.url), 'utf8');
  const opening = source.slice(source.indexOf('  const attempt = async'), source.indexOf('  const closeStorage ='));
  assert.match(opening, /openWorkerStorage\(\{[^\n]*onUnavailable: unavailable/);
  const holdStart = source.indexOf('  const unavailable =');
  const holdEnd = source.indexOf('  /** A refusal of openWorkerStorage', holdStart);
  const hold = source.slice(holdStart, holdEnd).replace("reported?: ReturnType<StorageClient['status']>", 'reported').replaceAll(' as const', '');
  const gateStart = source.indexOf('  const requireEffects = async () => {');
  const gateEnd = source.indexOf('  const startupGate =', gateStart);
  const f = await fixture(t);
  const dir = await storageStateDir(t);
  const initial = await openFixture(t, dir);
  await initial.prepare({ allowMigration: true });
  await initial.close();
  const context: Record<string, unknown> = { TowerError, console, Promise, stateDir: dir, database: undefined, offlineBootstrapHeld: async () => false, offlineStorageId: async () => undefined };
  // Execute the production callback and requireEffects bodies, retaining their global admission and maintenance state.
  const ports = runInNewContext(`
    let storageStatus = { state: 'ready', admissionOpen: true, healthStatus: 200 };
    let storageHoldGeneration = 0, maintenanceHeld = Promise.resolve(), paused = 0, runHolds = 0;
    const runs = { holdStorage: () => { runHolds++; } };
    const startupHolds = [() => { paused++; }];
    const storageEffects = () => { paused++; };
    const domainsReady = true, externalIntentHeld = () => false, permissionIntentHeld = async () => false;
    ${hold}
    ${source.slice(gateStart, gateEnd)}
    ({ unavailable, requireEffects, inspect: () => ({ ...storageStatus, paused, runHolds }) });
  `, context) as { unavailable(status: unknown): void; requireEffects(): Promise<void>; inspect(): { state: string; admissionOpen: boolean; healthStatus: number; paused: number; runHolds: number } };
  const database = await openFixture(t, dir, { onUnavailable: status => ports.unavailable(status) });
  context.database = database;
  await database.prepare({ allowMigration: false });
  await ports.requireEffects();
  let providers = 0, prepared = 0;
  f.dependencies.findExecutable = async () => {
    prepared++;
    await assert.rejects(database.write('fixture', 'putThenDie', { key: 'preparation-fault' }, 'preparation-fault'));
    assert.equal(database.status().state, 'unavailable');
    return '/fixture/native-cli';
  };
  f.dependencies.beforeSpawn = ports.requireEffects;
  f.dependencies.spawnProcess = () => { providers++; throw new Error('must not spawn'); };
  await assert.rejects(runAutoPromptModel(f.request, f.dependencies));
  assert.equal(prepared, 1);
  assert.equal(providers, 0);
  assert.equal(ports.inspect().state, 'unavailable');
  assert.equal(ports.inspect().admissionOpen, false);
  assert.equal(ports.inspect().healthStatus, 503);
  assert.equal(ports.inspect().runHolds, 1);
  assert.equal(ports.inspect().paused, 2);
});
