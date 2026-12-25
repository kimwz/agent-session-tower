import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { restoreRuns } from '../../../server/runs/run-history.js';
import { RunManager, fixtureDocuments } from './sql-fixture.js';
import type { Run, RunApproval, RunApprovalResponse, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';

const ID = '40000000-0000-4000-8000-000000000001';
async function fixture(t: test.TestContext, mode = '') {
  const directory = await mkdtemp(join(tmpdir(), 'tower-approval-runner-'));
  const stateDir = join(directory, 'state');
  const script = join(directory, 'claude.mjs');
  const replies = join(directory, 'replies.jsonl');
  await writeFile(script, `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const value=JSON.parse(line);
 if(value.type==='control_request')send({type:'control_response',response:{subtype:'success',request_id:value.request_id,response:{}}});
 if(value.type==='user'){
  send({type:'system',subtype:'init',session_id:'${ID}'});
  send({type:'control_request',request_id:'permission-1',request:{subtype:'can_use_tool',tool_name:process.env.FIXTURE_MODE==='questions'?'AskUserQuestion':'Bash',tool_use_id:'tool-1',input:process.env.FIXTURE_MODE==='questions'?{questions:[{question:'Get game code?',header:'Game code',options:[{label:'Clone',description:'Read source'},{label:'Admin',description:'Find bundle'}],multiSelect:false}]}:{command:'gh --version'},description:'Read CLI version'}});
  if(process.env.FIXTURE_MODE==='auto-denied'){
   send({type:'assistant',session_id:'${ID}',parent_tool_use_id:null,message:{id:'m1',content:[{type:'tool_use',id:'tool-0',name:'Bash',input:{command:'curl example.com'}}]}});
   send({type:'system',subtype:'permission_denied',session_id:'${ID}',tool_name:'Bash',tool_use_id:'tool-0',decision_reason_type:'classifier',decision_reason:'Sends data outside',message:'told to the model'});
  }
  if(process.env.FIXTURE_MODE==='finish-pending')send({type:'result',is_error:false,result:'Finished without executing the pending tool'});
 }
 if(value.type==='control_response'){
  appendFileSync(process.env.REPLIES,JSON.stringify(value)+'\\n');
  const denied=value.response.response.behavior==='deny';
  send({type:'result',is_error:false,result:denied?'Declined':'Tool permitted',permission_denials:[...(process.env.FIXTURE_MODE==='auto-denied'?[{tool_name:'Bash',tool_use_id:'tool-0',tool_input:{command:'curl example.com'}}]:[]),...(denied?[{tool_name:'Bash',tool_use_id:'tool-1',tool_input:{command:'gh --version'}}]:[])]});
 }
});
`);
  const session: Session = { id: `claude:${ID}`, nativeId: ID, provider: 'claude', title: 'Approval fixture', cwd: directory, project: 'fixture',
    status: 'idle', statusReason: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const manager = new RunManager({ stateDir, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async () => '/fixture/claude', env: { REPLIES: replies, FIXTURE_MODE: mode },
    spawnProcess: (_file, args, options) => spawn(process.execPath, [script, ...args], options),
  });
  await manager.start(); t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const accepted = await manager.enqueue(session.id, 'Read the CLI version');
  return { manager, accepted, replies, stateDir, session };
}

test('runner publishes a live approval, keeps stdin open, and sends only an explicit allow', async t => {
  const f = await fixture(t);
  const pending = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.approvals?.length));
  assert.equal(pending.status, 'running'); assert.equal(pending.approvals![0].toolName, 'Bash');
  await assert.rejects(readFile(f.replies), { code: 'ENOENT' });
  pending.approvals![0].input.command = 'tampered copy';
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', { answers: { q: { answers: ['unsupported'] } } }), { kind: 'invalid' });
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', { action: 'accept', content: {} }), { kind: 'invalid' });
  assert.equal(f.manager.list()[0].approvals?.length, 1);
  await assert.rejects(readFile(f.replies), { code: 'ENOENT' });
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow');
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow'), { kind: 'conflict' });
  const finished = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.status === 'completed'));
  assert.equal(finished.approvals, undefined);
  const frames = (await readFile(f.replies, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.length, 1); assert.equal(frames[0].response.response.updatedInput.command, 'gh --version');
});

test('a denied tool call does not fail a turn that Claude still completed', async t => {
  const f = await fixture(t);
  await until(() => f.manager.list().find(run => run.approvals?.length));
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', 'deny');
  const finished = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.status === 'completed'));
  assert.equal(finished.error, undefined); assert.match(finished.output, /Declined/); assert.equal(finished.approvals, undefined);
});

test('what Claude refused by itself is listed and saved with the run; what the owner denied is not', async t => {
  const f = await fixture(t, 'auto-denied');
  const pending = await until(() => f.manager.list().find(run => run.approvals?.length && run.denied?.length));
  assert.deepEqual(pending.denied?.map(({ at, ...denial }) => denial), [{ id: 'tool-0', tool: 'Bash', detail: 'curl example.com', reason: 'Sends data outside', auto: true }]);
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', 'deny');
  const finished = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.status === 'completed'));
  assert.deepEqual(finished.denied?.map(denial => denial.id), ['tool-0'], 'the owner knows what they denied');
  await (f.manager as unknown as { flush(): Promise<void> }).flush();
  assert.deepEqual((JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs)) as Run[])[0]!.denied, finished.denied);
  // Claude offers no way to approve a refused call afterwards.
  await assert.rejects(f.manager.approveDenied(f.accepted.id, 'tool-0'), { kind: 'conflict' });
});

test('cancel and restart cannot revive or answer a pending permission request', async t => {
  const f = await fixture(t);
  await until(() => f.manager.list().find(run => run.approvals?.length));
  await (f.manager as unknown as { flush(): Promise<void> }).flush();
  const liveSaved = JSON.stringify((await fixtureDocuments(f.manager)).runs);
  assert.equal(JSON.parse(liveSaved)[0].approvals, undefined);
  assert.doesNotMatch(liveSaved, /gh --version/);
  await f.manager.cancel(f.accepted.id); await f.manager.close();
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow'), { kind: 'conflict' });
  assert.equal(f.manager.list()[0].approvals, undefined);
  const saved = JSON.parse(JSON.stringify((await fixtureDocuments(f.manager)).runs));
  assert.equal(saved[0].approvals, undefined);
  // Even a file written by an older version cannot restore a live decision.
  saved[0].approvals = [{ id: 'stale', toolName: 'Bash', input: { command: 'must not execute' } }];
  assert.equal(restoreRuns(saved, new Map()).runs[0].approvals, undefined);
  await writeFile(join(f.stateDir, 'runs.json'), JSON.stringify(saved)); // stale JSON must not override SQL
  const restarted = new RunManager({ stateDir: f.stateDir, getSession: () => f.session, refreshSessions: async () => {}, spawnProcess: () => { throw new Error('Must not start'); } });
  await restarted.start();
  try { assert.equal(restarted.list()[0].approvals, undefined); await assert.rejects(restarted.respondToApproval(f.accepted.id, 'stale', 'allow'), { kind: 'conflict' }); }
  finally { await restarted.close(); }
  await assert.rejects(readFile(f.replies), { code: 'ENOENT' });
});

// Until 2026-12-25 the result dropped the request, whoever asked it. How long the run waits is in claude-turn-replay.test.ts.
test('a native result does not end the run over an unanswered approval; the owner\'s answer still arrives, and then it ends', async t => {
  const f = await fixture(t, 'finish-pending');
  const pending = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.output.includes('Finished without executing')));
  assert.equal(pending.status, 'running'); assert.equal(pending.approvals?.length, 1); assert.equal(pending.backgroundWait, undefined);
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow');
  const finished = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.status === 'completed'));
  assert.equal(finished.approvals, undefined);
  assert.equal(JSON.parse(await readFile(f.replies, 'utf8')).response.response.behavior, 'allow');
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow'), { kind: 'conflict' });
});

test('runner forwards structured Codex answers and keeps child form metadata live without persisting answers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-structured-approval-runner-'));
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Structured approvals', cwd: directory, project: 'fixture', status: 'idle', statusReason: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const questions: RunApproval = { id: 'child-question', toolName: 'Questions', input: {}, origin: { threadId: 'child', turnId: 'child-turn', agentName: 'Researcher' }, interaction: { type: 'questions', questions: [{ id: 'secret', header: 'Credential', question: 'Enter secret', isOther: false, isSecret: true, options: null }] } };
  const form: RunApproval = { id: 'child-form', toolName: 'MCP form', input: {}, interaction: { type: 'mcp-form', serverName: 'fixture', schema: { type: 'object', properties: { enabled: { type: 'boolean' }, count: { type: 'integer' } } } } };
  const responses: Array<{ id: string; response: RunApprovalResponse }> = [];
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const manager = new RunManager({ stateDir: directory, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async () => '/fixture/codex', openCodexStdio: async options => ({ done,
      start: async () => { await options.onSession(ID); options.onStarted?.('parent-turn'); options.onApproval(questions); options.onApproval(form); },
      respondToApproval: async (id, response) => { responses.push({ id, response }); options.onApprovalCancelled?.(id); },
      cancel: async () => { options.onFinished({ status: 'cancelled' }); resolveDone(); }, close: () => resolveDone(),
    }),
  });
  await manager.start(); t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const accepted = await manager.enqueue(session.id, 'Collect inputs');
  const pending = await until(() => manager.list().find(run => run.id === accepted.id && run.approvals?.length === 2));
  assert.deepEqual(pending.approvals![0].origin, questions.origin);
  const published = pending.approvals![0].interaction;
  if (published?.type !== 'questions') throw new Error('Questions were not published.');
  published.questions[0].question = 'tampered snapshot';
  assert.equal((manager.list()[0].approvals![0].interaction as typeof published).questions[0].question, 'Enter secret');
  const answer = { answers: { secret: { answers: ['private-token-not-saved'] } } };
  const formResponse = { action: 'accept' as const, content: { count: 0, enabled: false } };
  await manager.respondToApproval(accepted.id, questions.id, answer);
  assert.equal(manager.list()[0].approvals?.length, 1);
  await manager.respondToApproval(accepted.id, form.id, formResponse);
  assert.deepEqual(responses, [{ id: questions.id, response: answer }, { id: form.id, response: formResponse }]);
  assert.equal(manager.list()[0].approvals, undefined);
  await assert.rejects(manager.respondToApproval(accepted.id, questions.id, answer), { kind: 'conflict' });
  await (manager as unknown as { flush(): Promise<void> }).flush();
  const saved = JSON.stringify((await fixtureDocuments(manager)).runs);
  assert.doesNotMatch(saved, /private-token-not-saved|Enter secret|Credential/);
  assert.equal(manager.list()[0].output, '');
});

test('runner roundtrips Claude question answers through the owned provider transport', async t => {
  const f = await fixture(t, 'questions');
  const pending = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.approvals?.length));
  const interaction = pending.approvals![0].interaction;
  assert.equal(interaction?.type, 'questions');
  if (interaction?.type !== 'questions') throw new Error('Expected question interaction');
  await assert.rejects(f.manager.respondToApproval(f.accepted.id, 'permission-1', 'allow'), { kind: 'invalid' });
  await assert.rejects(readFile(f.replies), { code: 'ENOENT' });
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', { answers: { [interaction.questions[0].id]: { answers: ['private-fixture-answer'] } } });
  const finished = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.status === 'completed'));
  assert.equal(finished.approvals, undefined);
  const frames = (await readFile(f.replies, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].response.response.updatedInput.answers, { 'Get game code?': 'private-fixture-answer' });
  await (f.manager as unknown as { flush(): Promise<void> }).flush();
  const saved = JSON.stringify((await fixtureDocuments(f.manager)).runs);
  assert.doesNotMatch(saved, /private-fixture-answer|Get game code/);
  assert.equal(JSON.parse(saved)[0].approvals, undefined);
});

test('the owner’s answers are kept per conversation with the question; allow and deny are not kept', async t => {
  const plain = await fixture(t);
  await until(() => plain.manager.list().find(run => run.id === plain.accepted.id && run.approvals?.length));
  await plain.manager.respondToApproval(plain.accepted.id, 'permission-1', 'allow');
  await until(() => plain.manager.list().find(run => run.id === plain.accepted.id && run.status === 'completed'));
  assert.deepEqual(plain.manager.ownerAnswers(plain.session.id), []);
  const f = await fixture(t, 'questions');
  const pending = await until(() => f.manager.list().find(run => run.id === f.accepted.id && run.approvals?.length));
  const interaction = pending.approvals![0].interaction;
  if (interaction?.type !== 'questions') throw new Error('Expected question interaction');
  const answer = { answers: { [interaction.questions[0].id]: { answers: ['Clone'] } } };
  await f.manager.respondToApproval(f.accepted.id, 'permission-1', answer);
  const kept = f.manager.ownerAnswers(f.session.id);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].question, JSON.stringify(interaction.questions));
  assert.equal(kept[0].answer, JSON.stringify(answer));
  assert.ok(Date.parse(kept[0].at));
  assert.deepEqual(f.manager.ownerAnswers('claude:other'), []);
});

test('a Codex refusal offers its one retry only while the adapter still can, and saves the refusal but never the offer', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-denied-runner-'));
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Denied', cwd: directory, project: 'fixture', status: 'idle', statusReason: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const at = '2026-12-25T00:00:00.000Z';
  const open = new Set(['r1', 'r2']); const approved: string[] = [];
  let resolveDone!: () => void, finish!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const manager = new RunManager({ stateDir: directory, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 20,
    findExecutable: async () => '/fixture/codex', openCodexStdio: async options => ({ done,
      start: async () => { await options.onSession(ID); options.onStarted?.('turn'); for (const id of ['r1', 'r2', 'listed-only']) options.onDenied?.({ id, tool: 'Codex command', detail: `touch /${id}`, reason: 'Not asked for.', auto: true, at });
        options.onDenied?.({ id: 'r1', tool: 'Codex command', at }); finish = () => { open.clear(); options.onFinished({ status: 'completed' }); resolveDone(); }; },
      canApproveDenied: id => open.has(id), approveDenied: async id => { open.delete(id); if (id === 'r2') throw Object.assign(new Error('Codex did not accept the retry: no'), { statusCode: 409 }); approved.push(id); },
      respondToApproval: async () => {}, cancel: async () => {}, close: () => resolveDone(),
    }),
  });
  await manager.start(); t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const accepted = await manager.enqueue(session.id, 'Work');
  const retries = () => manager.list()[0]!.denied?.map(denial => [denial.id, denial.retry]);
  await until(() => manager.list()[0]?.denied?.length === 3);
  assert.deepEqual(retries(), [['r1', 'open'], ['r2', 'open'], ['listed-only', undefined]]);
  const saved = async () => { await (manager as unknown as { flush(): Promise<void> }).flush(); return (JSON.parse(JSON.stringify((await fixtureDocuments(manager)).runs)) as Run[])[0]!.denied!.map(denial => denial.retry); };
  assert.deepEqual(await saved(), [undefined, undefined, undefined]);
  for (const id of ['listed-only', 'unknown']) await assert.rejects(manager.approveDenied(accepted.id, id), { kind: 'conflict' });
  await assert.rejects(manager.approveDenied('no-such-run', 'r1'), { kind: 'not-found' });
  assert.equal((await manager.approveDenied(accepted.id, 'r1')).denied![0]!.retry, 'approved');
  await assert.rejects(manager.approveDenied(accepted.id, 'r1'), { kind: 'conflict' });
  await assert.rejects(manager.approveDenied(accepted.id, 'r2'), /did not accept/);
  assert.deepEqual(approved, ['r1']);
  assert.deepEqual(retries(), [['r1', 'approved'], ['r2', undefined], ['listed-only', undefined]]);
  assert.deepEqual(await saved(), ['approved', undefined, undefined]);
  open.add('listed-only'); finish();
  await until(() => manager.list()[0]!.status === 'completed');
  open.add('listed-only');
  assert.deepEqual(retries()!.at(-1), ['listed-only', undefined], 'an ended run offers nothing');
  await assert.rejects(manager.approveDenied(accepted.id, 'listed-only'), { kind: 'conflict' });
});

test('the next turn of a Codex goal starts the same run without the refusals of the one before, and says so', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-denied-goal-'));
  const session: Session = { id: `codex:${ID}`, nativeId: ID, provider: 'codex', title: 'Goal', cwd: directory, project: 'fixture', status: 'idle', statusReason: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  let adapter!: Parameters<NonNullable<ConstructorParameters<typeof RunManager>[0]['openCodexStdio']>>[0], resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const deny = (id: string) => adapter.onDenied!({ id, tool: 'Codex command', detail: `touch /${id}`, auto: true, at: '2026-12-25T00:00:00.000Z' });
  let changes = 0;
  const manager = new RunManager({ stateDir: directory, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, pollMs: 20, findExecutable: async () => '/fixture/codex',
    openCodexStdio: async options => { adapter = options; return { done, start: async () => { await options.onSession(ID); options.onStarted?.('turn'); deny('first'); },
      // The answer comes back once the goal has already gone on.
      canApproveDenied: () => true, approveDenied: async () => { options.onContinued!(); },
      respondToApproval: async () => {}, cancel: async () => {}, close: () => resolveDone() }; } });
  await manager.start(); t.after(async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const accepted = await manager.enqueue(session.id, 'Work');
  await until(() => manager.list()[0]?.denied?.length === 1);
  assert.equal((await manager.approveDenied(accepted.id, 'first')).denied, undefined);
  await assert.rejects(manager.approveDenied(accepted.id, 'first'), { kind: 'conflict' });
  deny('second');
  assert.deepEqual(manager.list()[0]!.denied!.map(denial => denial.id), ['second']);
  manager.on('change', () => { changes++; });
  adapter.onContinued!();
  assert.equal('denied' in manager.list()[0]!, false); assert.equal(manager.list()[0]!.status, 'running');
  assert.equal(changes, 1, 'the page is told'); adapter.onContinued!(); assert.equal(changes, 1, 'but not when there was nothing to clear');
});
