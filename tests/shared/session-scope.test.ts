import test from 'node:test';
import assert from 'node:assert/strict';
import type { AutoPromptJob, Run, Session } from '../../shared/types.js';
import { PROMPT_PREVIEW, pageSelector, putAway, scopeFromBody, scopeFromParams, scopeParams, sameScope, sessionSummary, temporaryFolder } from '../../shared/session-scope.js';

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, nativeId: id, provider: 'claude', title: id, cwd: '/work/app', project: 'app', status: 'completed', statusReason: '', createdAt: hoursAgo(1),
    updatedAt: hoursAgo(1), lastCompletedAt: hoursAgo(1), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...extra };
}
const run = (sessionId: string, status: Run['status']): Run => ({ id: `run-${sessionId}-${status}`, sessionId, prompt: '', status, createdAt: hoursAgo(0), output: '' });
const ids = (sessions: Session[]) => sessions.map(item => item.id);
const sessionSelector = (snapshot: Parameters<typeof pageSelector>[0], now: number) => { const select = pageSelector(snapshot, now); return (scope: Parameters<ReturnType<typeof pageSelector>>[0]) => select(scope).sessions; };

test('a scope is read from the page request and written back the same way; anything else is the whole list', () => {
  const scope = scopeFromParams(new URLSearchParams('scoped=1&days=7&closed=1&focus=claude:a'));
  assert.deepEqual(scope, { days: 7, closed: true, focus: 'claude:a' });
  assert.deepEqual(scopeFromParams(new URLSearchParams(scopeParams(scope!))), scope);
  assert.equal(scopeFromParams(new URLSearchParams('patch=1&nodes=1')), undefined);
  assert.deepEqual(scopeFromParams(new URLSearchParams('scoped=1&days=all')), { closed: false });
  assert.deepEqual(scopeFromBody({ days: -3, closed: 'yes', focus: 'x'.repeat(2000) }), { closed: false });
  assert.deepEqual(scopeFromBody(null), { closed: false });
  assert.ok(sameScope({ days: 1, closed: false }, { days: 1, closed: false }));
  assert.ok(!sameScope({ days: 1, closed: false }, { days: 1, closed: false, focus: 'a' }));
  const masters = scopeFromParams(new URLSearchParams(scopeParams({ closed: false, masters: true })));
  assert.deepEqual(masters, { closed: false, masters: true });
  assert.deepEqual(scopeFromBody({ masters: true }), { closed: false, masters: true });
  assert.ok(!sameScope({ closed: false }, masters!));
});

test('with masters the page also holds every open master session, without their subagents', () => {
  const sessions = [
    session('recent'),
    session('master', { master: true, lastCompletedAt: hoursAgo(500), createdAt: hoursAgo(500) }),
    session('master-sub', { master: true, isSubagent: true, parentId: 'master' }),
    session('issue', { master: true }),
    session('issue-closed', { master: true, closed: true }),
  ];
  const select = sessionSelector({ sessions, runs: [] }, NOW);
  assert.deepEqual(ids(select({ days: 1, closed: false })), ['recent']);
  assert.deepEqual(ids(select({ days: 1, closed: false, masters: true })), ['recent', 'master', 'issue']);
});

test('the default scope holds only the open main sessions the list can show', () => {
  const sessions = [
    session('recent'),
    session('old', { lastCompletedAt: hoursAgo(72), createdAt: hoursAgo(80) }),
    session('old-working', { lastCompletedAt: hoursAgo(72), status: 'working' }),
    session('old-waiting', { lastCompletedAt: hoursAgo(72), outcome: 'needsOwner' }),
    session('old-process', { lastCompletedAt: hoursAgo(72), activeProcess: true }),
    session('archived', { closed: true }),
    session('sub', { isSubagent: true, parentId: 'recent' }),
    session('review-run', { launchedByAgent: true }),
    session('master', { master: true }),
  ];
  const select = sessionSelector({ sessions, runs: [] }, NOW);
  assert.deepEqual(ids(select({ days: 1, closed: false })), ['recent', 'old-working', 'old-waiting', 'old-process']);
  assert.deepEqual(ids(select({ closed: false })), ['recent', 'old', 'old-working', 'old-waiting', 'old-process']);
  // The archived list shows every closed main session, whatever its age.
  assert.deepEqual(ids(select({ days: 1, closed: true })), ['recent', 'old-working', 'old-waiting', 'old-process', 'archived']);
});

test('a session waiting to leave for cold storage is listed with the closed ones, even while it works', () => {
  const sessions = [session('open'), session('leaving', { archiveRequested: true }), session('leaving-working', { archiveRequested: true, status: 'working' })];
  const select = sessionSelector({ sessions, runs: [] }, NOW);
  assert.deepEqual(ids(select({ days: 1, closed: false })), ['open']);
  assert.deepEqual(ids(select({ days: 1, closed: true })), ['open', 'leaving', 'leaving-working']);
  const summary = sessionSummary(sessions, []);
  assert.deepEqual(summary.counts, { open: 1, closed: 2, working: 0, completed: 1 });
  // Its folder keeps its canvas place: reopening the todo brings the session back where it was.
  const leavingOnly = sessionSummary([session('x', { cwd: '/work/x', project: 'x', archiveRequested: true }), session('y', { cwd: '/work/y', project: 'y', closed: true })], []);
  assert.deepEqual(leavingOnly.projects.map(project => project.open), [true, false]);
  assert.ok(putAway(sessions[1]) && putAway(session('c', { closed: true })) && !putAway(sessions[0]));
});

test('opening a session brings its whole family, by any id it is known by', () => {
  const sessions = [
    session('root', { lastCompletedAt: hoursAgo(100) }),
    session('child', { isSubagent: true, parentId: 'root' }),
    session('grandchild', { isSubagent: true, parentId: 'child' }),
    session('other'),
    session('other-child', { isSubagent: true, parentId: 'other' }),
    session('codex:monitor-1', { nativeId: 'native-1', provider: 'codex', closed: true }),
  ];
  const select = sessionSelector({ sessions, runs: [] }, NOW);
  assert.deepEqual(ids(select({ days: 1, closed: false, focus: 'grandchild' })), ['root', 'child', 'grandchild', 'other']);
  assert.deepEqual(ids(select({ days: 1, closed: false, focus: 'codex:native-1' })), ['other', 'codex:monitor-1']);
  assert.deepEqual(ids(select({ days: 1, closed: false, focus: 'gone' })), ['other']);
});

test('sessions a turn or a pending Auto Prompt names stay with their ancestors, and a busy family marks its root', () => {
  const sessions = [
    session('root', { lastCompletedAt: hoursAgo(100) }),
    session('child', { isSubagent: true, parentId: 'root', lastCompletedAt: hoursAgo(100) }),
    session('target', { lastCompletedAt: hoursAgo(100) }),
    session('done-target', { lastCompletedAt: hoursAgo(100) }),
    session('recent'),
    session('recent-child', { isSubagent: true, parentId: 'recent', status: 'working' }),
  ];
  const jobs = [{ id: 'job', status: 'routing', targetSessionId: 'target' }, { id: 'old', status: 'completed', sessionId: 'done-target' }] as AutoPromptJob[];
  const select = sessionSelector({ sessions, runs: [run('child', 'running'), run('root', 'completed')], autoPrompts: jobs }, NOW);
  const shown = select({ days: 1, closed: false });
  assert.deepEqual(ids(shown), ['root', 'child', 'target', 'recent']);
  assert.equal(shown.find(item => item.id === 'root')!.familyActive, true);
  assert.equal(shown.find(item => item.id === 'recent')!.familyActive, true);
  assert.equal(shown.find(item => item.id === 'target')!.familyActive, undefined);
  // The complete snapshot's sessions are not changed.
  assert.equal(sessions[0].familyActive, undefined);
});

test('the summary counts and lists every main session, as the page would from all of them', () => {
  const sessions = [
    session('a', { status: 'working', cwd: '/work/a', project: 'a' }),
    session('b', { cwd: '/work/b', project: 'b', lastCompletedAt: hoursAgo(500) }),
    session('c', { closed: true, cwd: '/work/c', project: 'c' }),
    session('sub', { isSubagent: true, parentId: 'a', cwd: '/work/sub' }),
    session('run', { launchedByAgent: true, cwd: '/work/run' }),
  ];
  const summary = sessionSummary(sessions, []);
  assert.deepEqual(summary.counts, { open: 2, closed: 1, working: 1, completed: 1 });
  assert.deepEqual(summary.projects, [{ cwd: '/work/a', project: 'a', open: true }, { cwd: '/work/b', project: 'b', open: true }, { cwd: '/work/c', project: 'c', open: false }]);
  assert.equal(summary.canvasHistory, true);
});

test('canvas history leaves out temporary folders and finished trigger sessions, but not a trigger session still at work', () => {
  assert.ok(temporaryFolder('/tmp/x') && temporaryFolder('/private/tmp') && !temporaryFolder('/work/tmp'));
  const trigger = { kind: 'trigger', triggerId: 't' } as const;
  assert.equal(sessionSummary([session('t', { cwd: '/tmp/w' }), session('c', { closed: true })], []).canvasHistory, false);
  assert.equal(sessionSummary([session('t', { launchedBy: trigger })], []).canvasHistory, false);
  assert.equal(sessionSummary([session('t', { launchedBy: trigger }), session('s', { isSubagent: true, parentId: 't', status: 'working' })], []).canvasHistory, true);
  assert.equal(sessionSummary([session('t', { launchedBy: trigger })], [run('t', 'queued')]).canvasHistory, true);
});

test('a session with no folder is listed by project, as the canvas groups it, and projects stay apart', () => {
  const summary = sessionSummary([session('a', { cwd: '', project: 'orphan', lastCompletedAt: hoursAgo(500) }), session('b', { cwd: '', project: 'other', closed: true }), session('c', { cwd: '', project: 'orphan' })], []);
  assert.deepEqual(summary.projects, [{ cwd: '', project: 'orphan', open: true }, { cwd: '', project: 'other', open: false }]);
});

test('a page holds the turns of the sessions it holds, every turn at work, and turns of sessions not known yet', () => {
  const long = 'x'.repeat(PROMPT_PREVIEW + 50);
  const sessions = [
    session('shown'),
    session('codex:shown-codex', { provider: 'codex', nativeId: 'native-codex' }),
    session('old', { lastCompletedAt: hoursAgo(100) }),
    session('busy', { lastCompletedAt: hoursAgo(100) }),
  ];
  const turn = (id: string, sessionId: string, status: Run['status']): Run => ({ ...run(sessionId, status), id, prompt: long });
  const runs = [turn('a', 'shown', 'completed'), turn('b', 'codex:native-codex', 'cancelled'), turn('c', 'old', 'completed'),
    turn('d', 'busy', 'running'), turn('e', 'busy', 'queued'), turn('f', 'claude:new-one', 'completed'), turn('g', 'shown', 'error')];
  const select = pageSelector({ sessions, runs }, NOW);
  const page = select({ days: 1, closed: false });
  assert.deepEqual(page.runs.map(item => item.id), ['a', 'b', 'd', 'e', 'f', 'g']);
  const prompt = (id: string) => page.runs.find(item => item.id === id)!.prompt;
  // Only the opened chat matches whole prompts; a completed or cancelled turn elsewhere carries a preview.
  assert.equal(prompt('a'), long.slice(0, PROMPT_PREVIEW));
  assert.equal(prompt('b'), long.slice(0, PROMPT_PREVIEW));
  assert.equal(prompt('d'), long);
  assert.equal(prompt('e'), long);
  // A turn of a session not known yet is kept; it is whole only while its chat is open.
  assert.equal(prompt('f'), long.slice(0, PROMPT_PREVIEW));
  assert.equal(select({ days: 1, closed: false, focus: 'claude:new-one' }).runs.find(item => item.id === 'f')!.prompt, long);
  // A failed turn is shown with its prompt and can be written again, even before its chat's focus arrives.
  assert.equal(prompt('g'), long);
  // The complete snapshot's runs are not changed.
  assert.equal(runs[0].prompt, long);
});

test('the opened family keeps whole prompts, by any id its session is known by', () => {
  const long = 'y'.repeat(PROMPT_PREVIEW * 2);
  const sessions = [session('root', { lastCompletedAt: hoursAgo(100) }), session('child', { isSubagent: true, parentId: 'root' }), session('other')];
  const runs: Run[] = [{ ...run('root', 'completed'), prompt: long }, { ...run('child', 'cancelled'), prompt: long }, { ...run('other', 'completed'), prompt: long }];
  const select = pageSelector({ sessions, runs }, NOW);
  const page = select({ days: 1, closed: false, focus: 'child' });
  assert.deepEqual(page.runs.map(item => [item.sessionId, item.prompt.length]), [['root', long.length], ['child', long.length], ['other', PROMPT_PREVIEW]]);
  // A turn may name its session as `provider:nativeId`, and the page may focus it that way.
  const aliased = pageSelector({ sessions, runs: [{ ...run('claude:root', 'completed'), prompt: long }] }, NOW)({ days: 1, closed: false, focus: 'claude:child' });
  assert.deepEqual(aliased.runs.map(item => item.prompt.length), [long.length]);
  // Out of focus, the old root and its turns leave the page.
  assert.deepEqual(select({ days: 1, closed: false }).runs.map(item => item.sessionId), ['other']);
});

test('a preview never ends in half a character', () => {
  const prompt = `${'z'.repeat(PROMPT_PREVIEW - 1)}😀 and more`;
  const page = pageSelector({ sessions: [session('a')], runs: [{ ...run('a', 'completed'), prompt }] }, NOW)({ days: 1, closed: false });
  assert.equal(page.runs[0].prompt, 'z'.repeat(PROMPT_PREVIEW - 1));
});

test('every Auto Prompt job is listed without its routing context, and a settled one with a preview of its prompt', () => {
  const long = 'p'.repeat(PROMPT_PREVIEW + 1);
  const jobs = [
    { id: 'routing', status: 'routing', prompt: long, routingContext: 'context' },
    { id: 'done', status: 'completed', prompt: long, routingContext: 'context' },
    { id: 'failed', status: 'error', prompt: 'short' },
  ] as AutoPromptJob[];
  const page = pageSelector({ sessions: [], runs: [], autoPrompts: jobs }, NOW)({ closed: false });
  assert.deepEqual(page.autoPrompts, [{ id: 'routing', status: 'routing', prompt: long }, { id: 'done', status: 'completed', prompt: long.slice(0, PROMPT_PREVIEW) }, { id: 'failed', status: 'error', prompt: 'short' }]);
  assert.equal(jobs[1].routingContext, 'context');
  assert.equal('autoPrompts' in pageSelector({ sessions: [], runs: [] }, NOW)({ closed: false }), false);
});

test('refused actions of an ended turn go only with the opened family; a turn at work always has them', () => {
  const denied = [{ id: 'd', tool: 'Bash', at: '2026-12-25T00:00:00.000Z' }];
  const item = (sessionId: string, status: Run['status']): Run => ({ ...run(sessionId, status), denied });
  const page = pageSelector({ sessions: [session('open'), session('other')], runs: [item('open', 'completed'), item('other', 'completed'), item('other', 'error'), item('other', 'running')] }, NOW)({ closed: false, focus: 'open' });
  assert.deepEqual(page.runs.map(run => [run.sessionId, run.status, run.denied?.length]), [['open', 'completed', 1], ['other', 'completed', undefined], ['other', 'error', undefined], ['other', 'running', 1]]);
});
