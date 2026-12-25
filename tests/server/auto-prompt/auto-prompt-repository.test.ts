import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AutoPromptManager, type AutoPromptOptions } from '../../../server/auto-prompt/manager.js';
import type { AutoPromptModelRequest } from '../../../server/auto-prompt/native.js';
import type { RunAdmission } from '../../../server/runs/admission.js';
import { cloneRepository, folderRepository, workspaceClones } from '../../../server/repositories/clone.js';
import type { GitRunner } from '../../../server/repositories/git.js';
import { remoteUrlOf } from '../../../server/repositories/remote-url.js';
import type { AutoPromptRequest, CreateSessionRequest, Run, Session, Snapshot } from '../../../shared/types.js';
import { remoteJob } from '../../../server/remote/visibility.js';
import { localRemotes } from '../../helpers/git-remotes.js';
import { until } from '../../helpers/until.ts';
import { externalStorageFixture } from '../remote/external-storage-fixture.js';

interface Offer { directories: Array<{ id: string; cwd: string; repository?: string; worktree?: boolean }>; repositories: Array<{ id: string; repository: string; guess?: true }> }
const SLACK = { origin: { kind: 'slack' as const, workflowId: randomUUID() }, untrustedInput: true };
const review = (text: string, values: Partial<AutoPromptRequest> = {}): AutoPromptRequest => ({ requestId: randomUUID(), provider: 'codex', prompt: text, sessionMode: 'new', ...values });
const PR = 'Review https://github.com/kimwz/app/pull/49';

/** A Tower whose owner works in `orchestrator`, a clone of kimwz/orchestrator, beside an untouched Workspace folder. */
async function fixture(t: TestContext, options: { git?: (real: GitRunner) => GitRunner; sessions?: boolean } = {}) {
  const remotes = await localRemotes(t, ['app', 'orchestrator']);
  const git = options.git?.(remotes.git) ?? remotes.git;
  const state = await realpath(await mkdtemp(join(tmpdir(), 'tower-route-repository-')));
  const { workspace } = remotes;
  await mkdir(workspace);
  const sessions: Session[] = [];
  if (options.sessions !== false) {
    const { cwd } = await cloneRepository('https://github.com/kimwz/orchestrator', { workspace, git: remotes.git });
    sessions.push({ id: 'codex:11111111-1111-4111-8111-111111111111', nativeId: '11111111-1111-4111-8111-111111111111', provider: 'codex', cwd, project: 'orchestrator', title: 'Reviewed kimwz/app PR #47',
      status: 'completed', statusReason: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', lastMessage: 'kimwz/app #47: LGTM', messageCount: 2, isSubagent: false, resumable: true });
  }
  const runs: Run[] = [], created: Array<{ input: CreateSessionRequest; internal?: RunAdmission }> = [], offers: Offer[] = [], cloned: string[] = [];
  const snapshot = (): Snapshot => ({ sessions: structuredClone(sessions), runs: structuredClone(runs), providers: [{ provider: 'codex', available: true, sessionCount: 1 }], scanning: false, updatedAt: '', hostname: 'fixture', version: 'test', groups: [] });
  // What the router model is told to do: the folder of a repository the request is about, else that repository.
  let respond = (offer: Offer): unknown => {
    const folder = offer.directories.find(item => item.repository === 'github.com/kimwz/app');
    return { directoryId: folder?.id ?? null, repositoryId: folder ? null : offer.repositories[0]?.id ?? null, reason: 'The request is about this repository.' };
  };
  const storage = await externalStorageFixture(t, state, true, 'normal', false);
  const managerOptions: AutoPromptOptions = { repository: storage.autoPrompt, effectGate: storage.effectGate, stateDir: state, snapshot, refresh: async () => {}, detail: async () => undefined,
    runs: { list: () => structuredClone(runs), enqueue: async () => { throw new Error('Only new conversations here.'); },
      create: async (input, internal) => {
        internal?.validate?.();
        const run: Run = { id: randomUUID(), sessionId: `codex:${randomUUID()}`, prompt: input.prompt, status: 'queued', output: '', createdAt: new Date().toISOString(), autoPromptId: internal?.autoPromptId };
        runs.push(run); created.push({ input, internal });
        return { session: { ...sessions[0]!, id: run.sessionId, cwd: input.cwd }, run };
      } },
    model: async (input: AutoPromptModelRequest) => { const offer = JSON.parse(input.prompt) as Offer; offers.push(offer); return respond(offer); },
    workspace: { clones: () => workspaceClones(remotes.root), repositoryOf: cwd => folderRepository(cwd, git), clone: (url, signal) => { cloned.push(url); return cloneRepository(url, { workspace, git, signal }); } } };
  const manager = new AutoPromptManager(managerOptions);
  await manager.start(); await manager.startRuntimeEffects();
  t.after(async () => { await manager.close(); await storage.storage.close(); await rm(state, { recursive: true, force: true }); });
  const finished = (id: string) => until(() => { const job = manager.get(id); return job && ['completed', 'error', 'cancelled'].includes(job.status) ? job : undefined; });
  return { ...remotes, git, manager, sessions, created, offers, cloned, finished, respond: (next: typeof respond) => { respond = next; } };
}

test('a repository cloned outside Tower is found by the pull request that names it, not the project earlier reviews ran in', async t => {
  const f = await fixture(t);
  const { cwd } = await cloneRepository('https://github.com/kimwz/app', { workspace: f.workspace, git: f.git });
  const job = await f.finished((await f.manager.submit(review(PR), SLACK)).id);
  assert.equal(job.status, 'completed', job.error); assert.equal(job.cwd, cwd);
  assert.deepEqual(f.offers[0].directories.map(item => [item.cwd, item.repository]), [[cwd, 'github.com/kimwz/app'], [join(f.workspace, 'orchestrator'), 'github.com/kimwz/orchestrator']]);
  assert.deepEqual(f.offers[0].repositories, [], 'a repository with a folder here is not offered for cloning');
  assert.deepEqual(f.cloned, []);
  assert.equal(f.created[0].internal?.createFolder, false, 'a folder that vanished is not made again empty');
  // Naming the folder outright works the same, without the router.
  const named = await f.finished((await f.manager.submit(review('Review it', { cwd }), SLACK)).id);
  assert.equal(named.status, 'completed', named.error); assert.equal(f.offers.length, 1);
});

test('a repository that is not here is cloned and the work starts in it; the next request finds that clone', async t => {
  const f = await fixture(t);
  const job = await f.finished((await f.manager.submit(review(PR), SLACK)).id);
  assert.equal(job.status, 'completed', job.error); assert.equal(job.cwd, join(f.workspace, 'app'));
  assert.deepEqual(f.offers[0].repositories, [{ id: 'r1', repository: 'github.com/kimwz/app' }]);
  assert.match(job.decision!.reason, /^github\.com\/kimwz\/app 저장소를 새로 받았습니다/);
  assert.equal(await remoteUrlOf(f.created[0].input.cwd, f.git), 'github.com/kimwz/app');
  const next = await f.finished((await f.manager.submit(review('kimwz/app PR #50 리뷰'), SLACK)).id);
  assert.equal(next.cwd, job.cwd); assert.equal(f.cloned.length, 1);
});

test('a worktree Tower already has conversations in is marked, beside the main clone', async t => {
  const f = await fixture(t);
  const { cwd } = await cloneRepository('https://github.com/kimwz/app', { workspace: f.workspace, git: f.git });
  const worktree = join(f.workspace, 'app-task');
  await f.git(cwd, ['worktree', 'add', '-q', worktree, '-b', 'task'], 5000);
  f.sessions.push({ ...f.sessions[0]!, id: 'codex:22222222-2222-4222-8222-222222222222', cwd: worktree });
  await f.finished((await f.manager.submit(review(PR), SLACK)).id);
  assert.deepEqual(f.offers[0].directories.filter(item => item.repository === 'github.com/kimwz/app').map(item => [item.cwd, item.worktree]), [[cwd, undefined], [worktree, true]]);
});

test('a folder of the same name that is another repository is neither used nor touched', async t => {
  const f = await fixture(t);
  await mkdir(join(f.workspace, 'app', '.git'), { recursive: true });
  const job = await f.finished((await f.manager.submit(review(PR), SLACK)).id);
  assert.equal(job.status, 'completed', job.error); assert.equal(job.cwd, join(f.workspace, 'app-2'));
});

test('refused access and an unreachable server are told apart, name the repository, and start nothing', async t => {
  for (const [detail, message] of [['remote: Repository not found.', /^github\.com\/kimwz\/app: 저장소에 접근하지 못했습니다/], ['fatal: Could not resolve host: github.com', /^github\.com\/kimwz\/app: 저장소 서버에 연결하지 못했습니다/]] as const) {
    const f = await fixture(t, { git: real => async (cwd, args, timeout) => { if (args[0] === 'clone') throw new Error(detail); return real(cwd, args, timeout); } });
    const job = await f.finished((await f.manager.submit(review(PR), SLACK)).id);
    assert.equal(job.status, 'error'); assert.match(job.error!, message);
    assert.equal(f.created.length, 0); assert.equal(f.cloned.length, 1, 'one request tries once');
  }
});

test('outside content does not bring in a repository of an account new to this computer; the owner can', async t => {
  const f = await fixture(t, { git: real => async (cwd, args, timeout) => {
    if (args[0] !== 'clone') return real(cwd, args, timeout);
    return real(cwd, ['clone', '--', 'https://github.com/kimwz/app', args.at(-1)!], timeout);
  } });
  const prompt = 'Review https://github.com/stranger/app/pull/1';
  const refused = await f.finished((await f.manager.submit(review(prompt), SLACK)).id);
  assert.equal(refused.status, 'error'); assert.match(refused.error!, /^github\.com\/stranger\/app: .*외부 요청만으로는 받지 않았습니다/);
  assert.deepEqual(f.cloned, []); assert.equal(f.created.length, 0);
  // The same owner name on another host is another account.
  const elsewhere = await f.finished((await f.manager.submit(review('Review https://example.com/kimwz/app.git'), SLACK)).id);
  assert.match(elsewhere.error!, /외부 요청만으로는 받지 않았습니다/);
  // Named without a link it is refused for the same reason, not as a request that names nothing.
  const bare = await f.finished((await f.manager.submit(review('Review stranger/app'), SLACK)).id);
  assert.equal(bare.error, refused.error); assert.deepEqual(f.offers.at(-1)!.repositories, [{ id: 'r1', repository: 'github.com/stranger/app', guess: true }]);
  const owner = await f.finished((await f.manager.submit(review('stranger/app 리뷰'), { origin: { kind: 'owner' } })).id);
  assert.equal(owner.status, 'completed', owner.error); assert.equal(f.cloned.length, 1);
});

test('a repository only the owner\'s instructions name is cloned too', async t => {
  const f = await fixture(t);
  const job = await f.finished((await f.manager.submit(review('Fix the login', { routingContext: 'Work in kimwz/app' }), SLACK)).id);
  assert.equal(job.status, 'completed', job.error); assert.equal(job.cwd, join(f.workspace, 'app'));
});

test('an undecided request keeps the router\'s reason apart from its error, and an invented or doubled choice runs nothing', async t => {
  const f = await fixture(t);
  f.respond(() => ({ directoryId: null, repositoryId: null, reason: 'a/x와 b/x 중 어느 저장소인지 알 수 없습니다.' }));
  const job = await f.finished((await f.manager.submit(review('x 저장소 리뷰'))).id);
  assert.equal(job.error, '작업할 프로젝트를 판단하지 못했습니다. 저장소 주소(PR 링크나 owner/repo)나 폴더를 적어 다시 보내 주세요.', 'triggers and controlling computers pass this on');
  assert.match(job.routerReason!, /a\/x와 b\/x 중 어느 저장소인지/); assert.equal(remoteJob(job, undefined, 0).routerReason, undefined);
  for (const answer of [{ directoryId: null, repositoryId: 'r9' }, { directoryId: 'd1', repositoryId: 'r1' }]) {
    f.respond(() => ({ ...answer, reason: 'Because.' }));
    assert.equal((await f.finished((await f.manager.submit(review(PR))).id)).status, 'error');
  }
  assert.equal(f.created.length, 0); assert.deepEqual(f.cloned, []);
});

test('a computer with no project yet takes a request that names a repository, and still refuses one that names nothing', async t => {
  const f = await fixture(t, { sessions: false });
  await assert.rejects(f.manager.submit(review('Fix the editor'), { origin: { kind: 'owner' } }), /작업 폴더가 없습니다/);
  const job = await f.finished((await f.manager.submit(review(PR), { origin: { kind: 'owner' } })).id);
  assert.equal(job.status, 'completed', job.error); assert.equal(job.cwd, join(f.workspace, 'app'));
});

test('cancelling while a repository is being cloned stops git and starts nothing', async t => {
  let cloning = false;
  const f = await fixture(t, { git: real => (cwd, args, timeout, signal) => args[0] === 'clone'
    ? new Promise((_resolve, reject) => { cloning = true; signal!.addEventListener('abort', () => reject(new Error('git clone cancelled')), { once: true }); }) : real(cwd, args, timeout, signal) });
  const { id } = await f.manager.submit(review(PR), { origin: { kind: 'owner' } });
  await until(() => cloning || undefined);
  assert.equal((await f.manager.cancel(id)).status, 'cancelled');
  await until(() => f.manager.busy() ? undefined : true);
  assert.equal(f.manager.get(id)!.status, 'cancelled'); assert.equal(f.created.length, 0);
});
