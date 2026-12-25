import test from 'node:test';
import assert from 'node:assert/strict';
import type { AutoPromptJob, Run, Session, Snapshot } from '../../../shared/types.js';
import type { ExclusionMatcher } from '../../../server/remote/exclusions.js';
import { remotePage, remoteSnapshot, remoteWorkingSnapshot, unsharedSessions, type RemoteScope } from '../../../server/remote/visibility.js';

const now = '2026-09-24T00:00:00.000Z';
const session = (id: string, cwd: string, extra: Partial<Session> = {}): Session => ({ id, nativeId: id.split(':')[1], provider: 'codex', title: id, cwd, project: 'p',
  status: 'idle', statusReason: '', createdAt: now, updatedAt: now, lastMessage: `last message of ${id}`, messageCount: 1, isSubagent: false, resumable: true, ...extra });
const run = (id: string, sessionId: string, extra: Partial<Run> = {}): Run => ({ id, sessionId, prompt: `prompt ${id}`, status: 'completed', createdAt: now, output: '', ...extra });
const job = (id: string, extra: Partial<AutoPromptJob> = {}): AutoPromptJob => ({ id, provider: 'codex', prompt: 'do it', routerModel: 'router', status: 'completed', createdAt: now, updatedAt: now, ...extra });
/** Excludes /work/secret and everything below it. */
const matcher = (revision = 3): ExclusionMatcher => ({ revision, excludes: path => path === '/work/secret' || path.startsWith('/work/secret/') });
const scope = (coordinators: string[] = []): RemoteScope => ({ matcher: matcher(), coordinators: new Set(coordinators) });
const base = (): Snapshot => ({
  sessions: [
    session('codex:open', '/work/open'),
    session('codex:secret', '/work/secret'),
    session('codex:deep', '/work/secret/deep'),
    session('codex:child', '/work/open', { parentId: 'codex:secret', isSubagent: true }),
    session('codex:orphan', '/work/open', { parentId: 'codex:missing', isSubagent: true }),
    session('codex:coordinator', '/state/slack'),
    { ...session('codex:file', '/work/open'), filePath: '/Users/me/.codex/sessions/file.jsonl' },
  ],
  runs: [run('r-open', 'codex:open', { origin: { kind: 'trigger', triggerId: 'daily' }, canSteer: false, steerBlocked: 'origin', editable: true, backgroundTasks: [{ id: 'build', label: 'Build', kind: 'command', startedAt: '2026-12-25T00:00:00.000Z' }], moreBackgroundTasks: 3 }), run('r-secret', 'codex:secret'), run('r-deep', 'codex:deep'), run('r-coordinator', 'codex:coordinator')],
  providers: [{ provider: 'codex', available: true, sessionCount: 7, executable: '/Users/me/bin/codex', error: 'raw provider error',
    usage: { status: 'available', windows: [{ id: 'week', usedPercent: 12 }], reason: 'raw usage reason' }, account: { email: 'ow***@example.com', plan: 'pro' } }],
  groups: [{ cwd: '/work/open', title: 'Open', pinned: true, hidden: true }, { cwd: '/work/secret', title: 'Secret', pinned: true }, { cwd: '/work/secret/deep', title: 'Deep', pinned: false }],
  autoPrompts: [],
  repositories: [
    { cwd: '/work/open', root: '/work', ahead: 0, behind: 1, changes: 0, checkedAt: now, fetchError: 'fatal: unable to access /work/secret', lastAction: { kind: 'pull', ok: false, error: 'error: /work/secret/deep conflicts', at: now } },
    { cwd: '/work/secret', root: '/work/secret', ahead: 0, behind: 0, changes: 2, checkedAt: now },
    { cwd: '/work/nested', root: '/work/secret/deep', ahead: 0, behind: 0, changes: 0, checkedAt: now },
  ],
  scanning: false, hostname: 'machine-b', version: '1.22.0', runnerVersion: '1.22.0', componentVersions: { terminalHost: null, master: '1.22.0', turnHost: { version: '1.22.0', turns: 2, memory: 3, journals: 4, secret: 'never sent' } as never }, updatedAt: now,
  triggers: { triggers: [], recent: [], limits: {} } as unknown as Snapshot['triggers'],
});

test('a remote controller never sees an excluded folder, its sessions, their subagents or their runs', () => {
  const view = remoteSnapshot(base(), scope(['codex:coordinator']), 'controller-a1b2c3d4e5f6');
  assert.deepEqual(view.sessions.map(item => item.id), ['codex:open', 'codex:file']);
  assert.deepEqual(view.runs.map(item => item.id), ['r-open']);
  assert.deepEqual(view.groups?.map(item => item.cwd), ['/work/open']);
  assert.equal(JSON.stringify(view).includes('/work/secret'), false, 'no excluded path appears anywhere in the view');
  assert.equal(JSON.stringify(view).includes('codex:coordinator'), false, 'coordinator conversations stay on this machine');
});

test('only listed fields leave the machine, so a field added to the snapshot later stays home', () => {
  const snapshot = { ...base(), futureSecret: 'never sent', nodes: [{ id: 'other-machine' }] } as unknown as Snapshot;
  const view = remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6');
  assert.deepEqual(Object.keys(view).sort(), ['autoPrompts', 'componentVersions', 'groups', 'hostname', 'providers', 'repositories', 'runnerVersion', 'runs', 'scanning', 'sessions', 'updatedAt', 'version']);
  assert.deepEqual(view.componentVersions, { terminalHost: null, master: '1.22.0', turnHost: { version: '1.22.0', turns: 2, memory: 3, journals: 4 } });
  assert.equal('filePath' in view.sessions.find(item => item.id === 'codex:file')!, false);
  assert.deepEqual(view.groups, [{ cwd: '/work/open', title: 'Open', pinned: true }], 'screen hiding is the viewer’s own setting and is not shared');
  assert.deepEqual(view.runs[0].origin, { kind: 'trigger' }, 'only the kind of origin is shared');
  assert.equal(view.runs[0].steerBlocked, 'origin', 'why a message waits is shown on the controlling computer too');
  assert.equal(view.runs[0].editable, true, 'and so is that it can be taken back');
  assert.deepEqual([view.runs[0].backgroundTasks?.map(task => task.label), view.runs[0].moreBackgroundTasks], [['Build'], 3], 'and what runs in its background, which the controller\'s owner may stop');
});

test('a session\'s task summaries reach the controller, which shows them and lets its master look them up', () => {
  const tasks = [{ id: 't1', title: 'Voice playback fix', stage: 'PR 리뷰중', startedAt: now, updatedAt: now }];
  const snapshot = { ...base(), sessions: [session('codex:open', '/work/open', { tasks })] };
  assert.deepEqual(remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6').sessions[0].tasks, tasks);
});

test('providers are summarized: counts follow what is visible, and local paths and raw errors stay home', () => {
  const [provider] = remoteSnapshot(base(), scope(), 'controller-a1b2c3d4e5f6').providers;
  assert.equal(provider.sessionCount, 3);
  assert.equal(provider.executable, undefined);
  assert.equal(provider.account, undefined, 'the signed-in account stays on its own computer\'s screen');
  assert.equal(provider.error, undefined);
  assert.equal(provider.usage?.reason, undefined);
  assert.deepEqual(provider.usage?.windows, [{ id: 'week', usedPercent: 12 }]);
  const snapshot = base();
  snapshot.providers[0].usage!.reason = 'rate_limited';
  assert.equal(remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6').providers[0].usage?.reason, 'rate_limited');
});

test('that a terminal session there waits on the owner reaches the controller, which shows it and tells them', () => {
  const snapshot = base();
  snapshot.sessions[0].waiting = { for: 'approval', since: now };
  const view = remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6').sessions;
  assert.deepEqual(view.find(session => session.id === snapshot.sessions[0].id)?.waiting, { for: 'approval', since: now });
});

test('the sessions no controller gets to see are known here, so this computer can speak for them itself', () => {
  const { sessions } = base(), of = (...ids: string[]) => sessions.filter(item => ids.includes(item.id));
  assert.deepEqual([...unsharedSessions(of('codex:open', 'codex:secret', 'codex:coordinator'), sessions, scope(['codex:coordinator']))], ['codex:secret', 'codex:coordinator']);
  assert.deepEqual([...unsharedSessions(of('codex:open'), sessions, undefined)], ['codex:open'], 'without a scope nothing is served to a controller');
});

test('of a sign-in only the day it ends reaches the controller, which tells the owner in time', () => {
  const snapshot = base();
  Object.assign(snapshot.providers[0], { loginEndsAt: '2026-10-25T00:00:00.000Z', loginAccount: 'fingerprint', loginToken: 'token' });
  const [provider] = remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6').providers;
  assert.equal(provider.loginEndsAt, '2026-10-25T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(provider), /fingerprint|token|account/);
});

test('repository status for an excluded folder is dropped, and raw git errors never leave the machine', () => {
  const view = remoteSnapshot(base(), scope(), 'controller-a1b2c3d4e5f6');
  assert.deepEqual(view.repositories?.map(item => item.cwd), ['/work/open']);
  const [status] = view.repositories!;
  assert.equal(status.fetchError, undefined);
  assert.deepEqual(status.lastAction, { kind: 'pull', ok: false, at: now });
});

test('a routing explanation is shown only to the controller that asked, under the exclusion list it was routed with', () => {
  const asker = 'controller-a1b2c3d4e5f6';
  const other = 'controller-ffffffffffff';
  const snapshot = { ...base(), autoPrompts: [
    job('local', { origin: { kind: 'owner' }, cwd: '/work/open', decision: { action: 'create', cwd: '/work/open', reason: 'mentions the secret project' }, routingContext: 'hint' }),
    job('own', { origin: { kind: 'owner', controllerId: asker }, exclusionRevision: 3, decision: { action: 'create', cwd: '/work/open', reason: 'fits the open project' } }),
    job('stale', { origin: { kind: 'owner', controllerId: asker }, exclusionRevision: 2, decision: { action: 'create', cwd: '/work/open', reason: 'routed before a folder was excluded' } }),
    job('into-secret', { origin: { kind: 'owner', controllerId: asker }, decision: { action: 'create', cwd: '/work/secret/deep', reason: 'x' } }),
    job('choosing', { origin: { kind: 'owner', controllerId: asker }, status: 'routing' }),
  ] };
  const mine = remoteSnapshot(snapshot, scope(), asker).autoPrompts!;
  assert.deepEqual(mine.map(item => item.id), ['local', 'own', 'stale', 'choosing']);
  assert.deepEqual(mine.map(item => item.decision?.reason), ['', 'fits the open project', '', undefined]);
  assert.equal(mine[0].routingContext, undefined);
  const theirs = remoteSnapshot(snapshot, scope(), other).autoPrompts!;
  assert.deepEqual(theirs.map(item => item.id), ['local', 'own', 'stale'], 'a request still choosing its folder is visible only to the controller that asked');
  assert.equal(theirs[1].decision?.reason, '');
});

test('remote work inside this machine routes with the same view: no excluded folders, sessions, runs or coordinators', () => {
  const working = remoteWorkingSnapshot(base(), scope(['codex:coordinator']));
  assert.deepEqual(working.sessions.map(item => item.id), ['codex:open', 'codex:file']);
  assert.deepEqual(working.groups?.map(item => item.cwd), ['/work/open']);
  assert.deepEqual(working.runs.map(item => item.id), ['r-open']);
});

test('a controlling Tower sees the computer status numbers', () => {
  const system = { cpu: 12, cores: 8, load: [1, 2, 3] as [number, number, number], memory: { total: 16, used: 8 }, disk: { total: 100, free: 40 }, sampledAt: now };
  assert.deepEqual(remoteSnapshot({ ...base(), system }, scope(), 'controller-a1b2c3d4e5f6').system, system);
  assert.equal(remoteSnapshot(base(), scope(), 'controller-a1b2c3d4e5f6').system, undefined);
});

test('a trigger\'s ids reach only the controller whose trigger started the run, which announces it starting', () => {
  const host = 'a'.repeat(32), other = 'c'.repeat(32);
  const snapshot = { ...base(), runs: [run('r-host', 'codex:open', { status: 'running', origin: { kind: 'trigger', triggerId: 't-host', eventId: 'e-1', controllerId: host } }),
    run('r-local', 'codex:open', { origin: { kind: 'trigger', triggerId: 't-local', eventId: 'e-2' } })] };
  const forHost = remoteSnapshot(snapshot, scope(), host).runs;
  assert.deepEqual(forHost.map(item => item.origin), [{ kind: 'trigger', controllerId: host, triggerId: 't-host', eventId: 'e-1' }, { kind: 'trigger' }]);
  assert.deepEqual(remoteSnapshot(snapshot, scope(), other).runs.map(item => item.origin), [{ kind: 'trigger', controllerId: host }, { kind: 'trigger' }]);
  assert.deepEqual(remoteSnapshot(snapshot, scope()).runs.map(item => item.origin), [{ kind: 'trigger', controllerId: host }, { kind: 'trigger' }]);
});

test('a conversation page keeps the mark on Claude\'s narration, so the controller shows it as a summary', () => {
  const page = remotePage({ session: { id: 'claude:a' } as Session, hasMore: false,
    messages: [{ id: 'm', role: 'assistant', text: 'Waiting for both workers.', timestamp: '2026-11-13T00:00:00.000Z', summary: true }] });
  assert.equal(page.messages[0].summary, true);
});

test('why an approval is asked and what was refused reach the controller, and neither appears for a run that has none', () => {
  const reason = { text: 'Path is outside', type: 'workingDir' };
  const denied = [{ id: 'r1', tool: 'Codex command', detail: 'touch /x', reason: 'No.', auto: true as const, at: now, retry: 'open' as const }];
  const snapshot = { ...base(), runs: [run('r-asks', 'codex:open', { status: 'running', approvals: [{ id: 'a', toolName: 'Read', input: {}, reason }], denied }), run('r-old', 'codex:open')] };
  const view = remoteSnapshot(snapshot, scope(), 'controller-a1b2c3d4e5f6').runs;
  assert.deepEqual(view[0].approvals![0].reason, reason); assert.deepEqual(view[0].denied, denied);
  assert.equal('denied' in view[1], false);
});

test('questions reach the controller with the page they are on and with the run that asked them', () => {
  const questions = [{ title: 'Which colour?', options: ['Red', 'Blue'] }];
  const page = remotePage({ session: { id: 'codex:a' } as Session, hasMore: false,
    messages: [{ id: 'call_1', callId: 'call_1', role: 'assistant', text: 'Which colour?', timestamp: now, questions }, { id: 'fco_1:result', callId: 'call_1', role: 'tool', toolName: 'result', text: '{"accepted":true}', timestamp: now }] });
  assert.deepEqual(page.messages[0].questions, questions);
  assert.deepEqual(page.messages.map(message => message.callId), ['call_1', 'call_1'], 'the receipt of a question is told by the ID they share');
  const asked = [{ id: 'call_1', askedAt: now, questions }];
  assert.deepEqual(remoteSnapshot({ ...base(), runs: [run('r-open', 'codex:open', { asked })] }, scope()).runs[0].asked, asked);
});
