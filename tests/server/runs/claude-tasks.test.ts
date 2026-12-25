import assert from 'node:assert/strict';
import test from 'node:test';
import { BackgroundTaskTracker } from '../../../server/runs/background-tasks.js';
import type { ControlAnswer } from '../../../server/runs/claude-control.js';
import { ClaudeTasks } from '../../../server/runs/claude-tasks.js';

const NOW = Date.UTC(2026, 11, 1), STARTED = new Date(NOW).toISOString();
const started = (id: string, extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'task_started', task_id: id, task_type: 'local_bash', tool_use_id: `call-${id}`, description: `Run ${id}`, ...extra });
const call = (id: string, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: `call-${id}`, name, input }] }, ...extra });
/** How Claude Code 2.1.355 reports a task that was stopped: its status, then its notification. */
const stopped = (id: string, extra: Record<string, unknown> = {}) => [{ type: 'system', subtype: 'task_updated', task_id: id, patch: { status: 'killed' } }, { type: 'system', subtype: 'task_notification', task_id: id, status: 'stopped', ...extra }];
const completed = (id: string) => ({ type: 'system', subtype: 'task_notification', task_id: id, status: 'completed' });

/** Tasks that run, and a Claude whose answer each test gives; `during` is what Claude writes before it. */
function fixture(...events: object[]) {
  let now = NOW;
  const tasks = new BackgroundTaskTracker({ now: () => now }), asked: object[] = [];
  const claude = { answer: { kind: 'answered', response: {} } as ControlAnswer, during: (): void => {} };
  const observe = (...list: object[]) => list.map(event => tasks.observe(event));
  observe(...events);
  const live = new ClaudeTasks(tasks, { request: async (request, limitMs) => { asked.push({ ...request, limitMs }); await Promise.resolve(); claude.during(); return claude.answer; } });
  return { tasks, live, claude, asked, observe, later: (ms: number) => { now += ms; } };
}

test('the list names each background task by kind, oldest first, without what runs in the foreground or was never work', () => {
  const f = fixture(call('build', 'Bash', { command: 'npm run build' }), started('build', { description: '  Build the app ' }));
  f.later(1000);
  f.observe(call('watch', 'Monitor', { command: 'tail -f log' }), started('watch'), started('review', { task_type: 'local_agent', description: '' }), started('front', { is_backgrounded: false }), started('ambient', { ambient: true }));
  const later = new Date(NOW + 1000).toISOString();
  const list = [{ id: 'build', label: 'Build the app', kind: 'command', startedAt: STARTED }, { id: 'watch', label: 'Run watch', kind: 'monitor', startedAt: later }, { id: 'review', label: 'review', kind: 'agent', startedAt: later }];
  assert.deepEqual(f.live.list(), list);
  f.tasks.detach();
  assert.deepEqual(f.live.list(), list, 'the same once no run waits for them');
  f.observe({ type: 'system', subtype: 'task_updated', task_id: 'front', patch: { is_backgrounded: true } }, completed('build'));
  assert.deepEqual(f.live.list().map(task => task.id), ['front', 'watch', 'review']);
});

test('a label and the list stay small', () => {
  const f = fixture(...Array.from({ length: 25 }, (_, index) => started(`task-${index}`, { description: 'x'.repeat(500) })));
  assert.equal(f.live.list().length, 20);
  assert.equal(f.live.list()[0].label.length, 200);
});

test('stopping one command ends only that one, and leaves nothing for Claude to take', async () => {
  const f = fixture(started('build'), started('test'));
  f.claude.during = () => assert.deepEqual(f.observe(...stopped('build', { output_file: '/tmp/build.out' })), ['ended', undefined]);
  await f.live.stop('build');
  assert.deepEqual(f.asked, [{ subtype: 'stop_task', task_id: 'build', limitMs: 5000 }]);
  assert.deepEqual([f.live.list().map(task => task.id), f.tasks.runningCount, f.tasks.unreadCount], [['test'], 1, 0]);
  f.observe(...stopped('test'));
  assert.equal(f.tasks.unreadCount, 1, 'one Claude stopped itself is still a notice it takes');
});

test('the same for a monitor in a kept process; a stopped agent is a notice Claude goes on with by itself', async () => {
  const f = fixture(call('watch', 'Monitor', { persistent: true }), started('watch'), started('review', { task_type: 'local_agent' }));
  f.tasks.detach();
  f.claude.during = () => { f.observe(...stopped('watch')); };
  await f.live.stop('watch');
  assert.deepEqual([f.tasks.detachedCount, f.tasks.detachedUnreadCount], [1, 0]);
  f.claude.during = () => { f.observe(...stopped('review')); };
  await f.live.stop('review');
  assert.deepEqual([f.live.list(), f.tasks.detachedCount, f.tasks.detachedUnreadCount], [[], 1, 1]);
});

test('a task a subagent started is stopped like any other', async () => {
  const f = fixture(started('child', { owned_by_subagent: true }));
  f.claude.during = () => { f.observe(...stopped('child')); };
  await f.live.stop('child');
  assert.deepEqual([f.live.list(), f.tasks.outstanding], [[], 0]);
});

test("Claude's plain yes stops nothing by itself: only the task's own end says so", async () => {
  const f = fixture(started('build'));
  await assert.rejects(f.live.stop('build'), { kind: 'conflict', message: /확인하지 못했습니다/ });
  assert.deepEqual(f.live.list().map(task => task.id), ['build']);
  // The end that comes after all is still the owner's stop.
  f.observe(...stopped('build'));
  assert.equal(f.tasks.outstanding, 0);
});

test('a task that ends by itself first is told so, and its result goes to Claude as ever', async () => {
  const f = fixture(started('build'));
  f.claude.during = () => { f.observe(completed('build')); };
  await assert.rejects(f.live.stop('build'), { kind: 'conflict', message: /스스로 끝났습니다/ });
  assert.equal(f.tasks.unreadCount, 1);
});

test('a Claude Code that refuses or never answers cannot stop one task, and the task runs on as before', async () => {
  const f = fixture(started('build'));
  for (const kind of ['refused', 'silent'] as const) {
    f.claude.answer = { kind };
    await assert.rejects(f.live.stop('build'), { kind: 'unavailable', message: /이 Claude Code에서는/ }, kind);
    await assert.rejects(f.live.output('build'), { kind: 'unavailable', message: /이 Claude Code에서는/ }, kind);
  }
  f.claude.answer = { kind: 'refused' };
  await assert.rejects(f.live.stop('build'));
  f.observe(...stopped('build'));
  assert.equal(f.tasks.unreadCount, 1, 'after a refusal, whoever stopped it was not the owner');
});

test('a stop that took effect counts though its answer was lost', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'silent' }; f.claude.during = () => { f.observe(...stopped('build')); };
  await f.live.stop('build');
});

test('a task that is not here is not found and never asked about; so is one whose process ended meanwhile', async () => {
  const f = fixture(started('build'));
  for (const ask of [f.live.stop('other'), f.live.output('other')]) await assert.rejects(ask, { kind: 'not-found' });
  assert.deepEqual(f.asked, []);
  f.claude.answer = { kind: 'closed' };
  for (const ask of [() => f.live.stop('build'), () => f.live.output('build')]) await assert.rejects(ask, { kind: 'not-found' });
});

test('pressing stop again while it is under way asks once', async () => {
  const f = fixture(started('build'));
  f.claude.during = () => { f.observe(...stopped('build')); };
  await Promise.all([f.live.stop('build'), f.live.stop('build')]);
  assert.equal(f.asked.length, 1);
});

test('the end of a log is given as Claude has it, without the character it cut, and never more than 8 KiB', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'answered', response: { output: 'ready\n', total_bytes: 6, truncated: false, task_id: 'build' } };
  assert.deepEqual(await f.live.output('build'), { output: 'ready\n', totalBytes: 6, truncated: false });
  assert.deepEqual(f.asked, [{ subtype: 'get_task_output', task_id: 'build', limitMs: 5000 }]);
  f.claude.answer = { kind: 'answered', response: { output: '\uFFFD\uFFFD끝', total_bytes: 9000, truncated: true } };
  assert.deepEqual(await f.live.output('build'), { output: '끝', totalBytes: 9000, truncated: true });
  f.claude.answer = { kind: 'answered', response: { output: `${'a'.repeat(9000)}end`, total_bytes: 9003, truncated: false } };
  const cut = await f.live.output('build');
  assert.deepEqual([cut.output.length, cut.output.endsWith('end'), cut.truncated], [8192, true, true]);
  f.claude.answer = { kind: 'answered', response: { frames: [] } };
  await assert.rejects(f.live.output('build'), { kind: 'unavailable' }, 'an answer of another shape is no log');
});

test("an agent has no log here, and one that ended while it was asked for is gone rather than unsupported", async () => {
  const f = fixture(started('review', { task_type: 'local_agent' }), started('build'));
  await assert.rejects(f.live.output('review'), { kind: 'invalid' });
  assert.deepEqual(f.asked, []);
  f.claude.answer = { kind: 'refused' }; f.claude.during = () => { f.observe(completed('build')); };
  await assert.rejects(f.live.output('build'), { kind: 'not-found' });
});
