import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RunManager } from './sql-fixture.js';
import type { CodexBridgeOptions } from '../../../server/runs/codex-bridge.js';
import type { CodexStdioOptions } from '../../../server/runs/codex-stdio.js';
import { addAsked, MAX_ASKED } from '../../../server/runs/questions.js';
import { isSavedRun } from '../../../server/runs/saved-state.js';
import type { Run, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.js';

const nativeId = '10000000-0000-4000-8000-00000000abcd';
const questions = [{ title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Why?', options: null }];
const kept = [{ title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Why?' }];
const now = () => Date.UTC(2026, 11, 20);

test('a run keeps what its agent asked once per message, newest last, within bounds', () => {
  const run = {} as Run;
  assert.equal(addAsked(run, 'call_0', questions, now), true);
  assert.deepEqual(run.asked, [{ id: 'call_0', askedAt: '2026-12-20T00:00:00.000Z', questions: kept }]);
  assert.equal(addAsked(run, 'call_0', questions, now), false, 'the provider may report a message again');
  assert.equal(addAsked(run, 'call_x', null, now), false, 'an ordinary message asks nothing');
  assert.equal(addAsked(run, 'x'.repeat(1000), questions, now), false);
  for (let index = 1; index <= MAX_ASKED; index++) addAsked(run, `call_${index}`, questions, now);
  assert.equal(run.asked!.length, MAX_ASKED);
  assert.equal(run.asked!.at(-1)!.id, `call_${MAX_ASKED}`);
  assert.equal(run.asked![0].id, 'call_1');
});

test('a saved run may hold questions, and only well-formed ones', () => {
  const run = { id: 'r', sessionId: 's', prompt: 'p', createdAt: 'now', output: '', status: 'completed' };
  assert.equal(isSavedRun(run), true);
  assert.equal(isSavedRun({ ...run, asked: [{ id: 'call_0', askedAt: '2026-12-20T00:00:00.000Z', questions: kept }] }), true);
  for (const asked of [{}, [null], [{ id: 1, askedAt: '2026-12-20T00:00:00.000Z', questions: kept }], [{ id: 'a', askedAt: 'never', questions: kept }],
    [{ id: 'a', askedAt: '2026-12-20T00:00:00.000Z', questions: [{ title: 1 }] }], [{ id: 'a', askedAt: '2026-12-20T00:00:00.000Z', questions: [{ title: 'a', options: [1] }] }]]) {
    assert.equal(isSavedRun({ ...run, asked }), false, JSON.stringify(asked));
  }
});

async function managed(t: TestContext, adapters: Partial<ConstructorParameters<typeof RunManager>[0]>) {
  const stateDir = await mkdtemp(join(tmpdir(), 'tower-codex-questions-')), cwd = join(stateDir, 'project');
  await mkdir(cwd);
  const session: Session = { id: `codex:${nativeId}`, nativeId, provider: 'codex', title: 'Fixture', cwd, project: 'fixture', status: 'completed', statusReason: 'Done',
    createdAt: '', updatedAt: '', lastMessage: '', messageCount: 1, isSubagent: false, resumable: true };
  const manager = new RunManager({ stateDir, getSession: id => id === session.id ? session : undefined, refreshSessions: async () => {}, findExecutable: async () => '/fixture/codex', pollMs: 10,
    spawnProcess: () => { throw new Error('Question fixtures must never spawn native providers'); }, ...adapters });
  await manager.start();
  t.after(async () => { await manager.close(); await rm(stateDir, { recursive: true, force: true }); });
  const run = await manager.enqueue(session.id, 'fixture', {}, { origin: { kind: 'owner' } });
  return { current: () => manager.list().find(item => item.id === run.id)! };
}

test('a question asked in Tower\'s own Codex turn is on its run while the turn goes on', async t => {
  let config!: CodexStdioOptions;
  const f = await managed(t, { openCodexStdio: async options => {
    config = options;
    let resolve!: () => void;
    const done = new Promise<void>(r => { resolve = r; });
    let finished = false;
    const finish = () => { if (!finished) { finished = true; config.onFinished({ status: 'cancelled' }); resolve(); } };
    return { done, start: async () => { await config.onSession(nativeId); config.onStarted?.('fixture-turn', new Date().toISOString()); }, cancel: async () => finish(), close: finish, respondToApproval: async () => {} };
  } });
  await until(() => f.current().startedAt);
  config.onQuestions!('call_abc', questions, Date.now());
  assert.equal(f.current().status, 'running');
  assert.deepEqual(f.current().asked?.map(asked => [asked.id, asked.questions]), [['call_abc', kept]]);
  assert.ok(Number.isFinite(Date.parse(f.current().asked![0].askedAt)));
});

test('a question asked in a turn the open Codex app runs is on its run too', async t => {
  let config!: Omit<CodexBridgeOptions, 'codexHome'>;
  const f = await managed(t, { openCodexBridge: async options => {
    config = options;
    let resolve!: () => void;
    const done = new Promise<void>(r => { resolve = r; });
    let finished = false;
    const finish = () => { if (!finished) { finished = true; config.onFinished({ status: 'cancelled' }); resolve(); } };
    return { done, start: async () => { config.onStarted('fixture-turn'); }, cancel: async () => finish(), close: finish };
  } });
  await until(() => f.current().status === 'running');
  config.onQuestions!('call_abc', questions);
  assert.deepEqual(f.current().asked?.map(asked => [asked.id, asked.questions]), [['call_abc', kept]]);
});
