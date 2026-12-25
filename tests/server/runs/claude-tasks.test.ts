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

/** Tasks that run, and a Claude whose answer each test gives; `during` and `after` are what it writes before and right behind it. */
function fixture(...events: object[]) {
  let now = NOW, over = false;
  const tasks = new BackgroundTaskTracker({ now: () => now }), asked: object[] = [];
  const claude = { answer: { kind: 'answered', response: {} } as ControlAnswer, during: (): void => {}, after: (): void => {} };
  const observe = (...list: object[]) => list.map(event => tasks.observe(event));
  observe(...events);
  const live: ClaudeTasks = new ClaudeTasks(tasks, { request: async (request, limitMs, heard) => { asked.push({ ...request, limitMs }); await Promise.resolve(); claude.during(); heard?.(claude.answer); claude.after(); return claude.answer; } }, () => over, request => live.send(request));
  return { tasks, live, claude, asked, observe, listed: () => live.shown().backgroundTasks?.map(task => task.id) ?? [], exits: () => { over = true; }, later: (ms: number) => { now += ms; } };
}

test('the list names each background task by kind, oldest first, without what runs in the foreground or was never work', () => {
  const f = fixture(call('build', 'Bash', { command: 'npm run build' }), started('build', { description: '  Build the app ' }));
  f.later(1000);
  f.observe(call('watch', 'Monitor', { command: 'tail -f log' }), started('watch'), started('review', { task_type: 'local_agent', description: '' }), started('flow', { task_type: 'local_workflow' }), started('front', { is_backgrounded: false }), started('ambient', { ambient: true }));
  const later = new Date(NOW + 1000).toISOString();
  const list = [{ id: 'build', label: 'Build the app', kind: 'command', startedAt: STARTED }, { id: 'watch', label: 'Run watch', kind: 'monitor', startedAt: later }, { id: 'review', label: 'review', kind: 'agent', startedAt: later }, { id: 'flow', label: 'Run flow', kind: 'other', startedAt: later }];
  assert.deepEqual(f.live.shown(), { backgroundTasks: list });
  f.tasks.detach();
  assert.deepEqual(f.live.shown(), { backgroundTasks: list }, 'the same once no run waits for them');
  f.observe({ type: 'system', subtype: 'task_updated', task_id: 'front', patch: { is_backgrounded: true } }, completed('build'));
  assert.deepEqual(f.listed(), ['front', 'watch', 'review', 'flow']);
});

test('a label and the list stay small, and a task that is only counted is still stopped and read by its ID', async () => {
  const f = fixture(...Array.from({ length: 25 }, (_, index) => started(`task-${index}`, { description: 'x'.repeat(500) })));
  assert.deepEqual([f.listed().length, f.live.shown().moreBackgroundTasks, f.live.shown().backgroundTasks![0].label.length], [20, 5, 200]);
  f.claude.answer = { kind: 'answered', response: { output: 'here' } };
  assert.equal((await f.live.output('task-24')).output, 'here');
  f.claude.during = () => { f.observe(...stopped('task-24')); };
  await f.live.stop('task-24');
  assert.equal(f.live.shown().moreBackgroundTasks, 4);
});

test('stopping one command ends only that one, and leaves nothing for Claude to take', async () => {
  const f = fixture(started('build'), started('test'));
  f.claude.during = () => assert.deepEqual(f.observe(...stopped('build', { output_file: '/tmp/build.out' })), ['ended', undefined]);
  await f.live.stop('build');
  assert.deepEqual(f.asked, [{ subtype: 'stop_task', task_id: 'build', limitMs: 5000 }]);
  assert.deepEqual([f.listed(), f.tasks.runningCount, f.tasks.unreadCount], [['test'], 1, 0]);
  f.observe(...stopped('test'));
  assert.equal(f.tasks.unreadCount, 1, 'one Claude stopped itself is still a notice it takes');
});

test('the same for a monitor or anything else in a kept process; a stopped agent is a notice Claude goes on with by itself', async () => {
  const f = fixture(call('watch', 'Monitor', { persistent: true }), started('watch'), started('flow', { task_type: 'local_workflow' }), started('review', { task_type: 'local_agent' }));
  f.tasks.detach();
  for (const id of ['watch', 'flow']) { f.claude.during = () => { f.observe(...stopped(id)); }; await f.live.stop(id); }
  assert.deepEqual([f.tasks.detachedCount, f.tasks.detachedUnreadCount], [1, 0]);
  f.claude.during = () => { f.observe(...stopped('review')); };
  await f.live.stop('review');
  assert.deepEqual([f.listed(), f.tasks.detachedCount, f.tasks.detachedUnreadCount], [[], 1, 1]);
});

test('a task a subagent started is stopped like any other', async () => {
  const f = fixture(started('child', { owned_by_subagent: true }));
  f.claude.during = () => { f.observe(...stopped('child')); };
  await f.live.stop('child');
  assert.deepEqual([f.listed(), f.tasks.outstanding], [[], 0]);
});

test("Claude's plain yes stops nothing by itself: only the task's own end says so", async () => {
  const f = fixture(started('build'));
  await assert.rejects(f.live.stop('build'), { kind: 'conflict', message: /확인하지 못했습니다/ });
  assert.deepEqual(f.listed(), ['build']);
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

test('only a Claude Code that refuses is told to be too old, and an end right behind the refusal is not the owner’s stop', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'refused' };
  await assert.rejects(f.live.output('build'), { kind: 'unavailable', message: /이 Claude Code에서는/ });
  f.claude.after = () => { f.observe(...stopped('build')); };
  await assert.rejects(f.live.stop('build'), { kind: 'unavailable', message: /이 Claude Code에서는/ });
  assert.equal(f.tasks.unreadCount, 1, 'its notice is one Claude takes');
});

test('a Claude Code that says nothing may still have stopped the task, and an end that comes later is the owner’s stop', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'silent' };
  await assert.rejects(f.live.output('build'), { kind: 'unavailable', message: /다시 시도하세요/ });
  await assert.rejects(f.live.stop('build'), { kind: 'conflict', message: /확인하지 못했습니다/ });
  assert.deepEqual(f.listed(), ['build']);
  f.observe(...stopped('build'));
  assert.equal(f.tasks.outstanding, 0);
});

test('a stop that took effect counts though its answer was lost', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'silent' }; f.claude.during = () => { f.observe(...stopped('build')); };
  await f.live.stop('build');
});

test('a task that is not here is not found and never asked about; one that Claude can no longer be asked about is, until its process ends', async () => {
  const f = fixture(started('build'));
  for (const ask of [f.live.stop('other'), f.live.output('other')]) await assert.rejects(ask, { kind: 'not-found' });
  assert.deepEqual(f.asked, []);
  f.claude.answer = { kind: 'closed' };
  const both = [() => f.live.stop('build'), () => f.live.output('build')];
  for (const ask of both) await assert.rejects(ask, { kind: 'unavailable', message: /모두 중지하세요/ });
  f.claude.during = () => f.exits();
  for (const ask of both) await assert.rejects(ask, { kind: 'not-found' });
});

test('pressing stop again while it is under way asks once', async () => {
  const f = fixture(started('build'));
  f.claude.during = () => { f.observe(...stopped('build')); };
  await Promise.all([f.live.stop('build'), f.live.stop('build')]);
  assert.equal(f.asked.length, 1);
});

test('the end of a log is given as Claude has it, without the character it cut, and never more than 8 KiB', async () => {
  const f = fixture(started('build'));
  f.claude.answer = { kind: 'answered', response: { output: 'ready\n', truncated: false, task_id: 'build' } };
  assert.deepEqual(await f.live.output('build'), { output: 'ready\n', truncated: false });
  assert.deepEqual(f.asked, [{ subtype: 'get_task_output', task_id: 'build', limitMs: 5000 }]);
  f.claude.answer = { kind: 'answered', response: { output: '\uFFFD\uFFFD끝', truncated: true } };
  assert.deepEqual(await f.live.output('build'), { output: '끝', truncated: true });
  f.claude.answer = { kind: 'answered', response: { output: `${'a'.repeat(9000)}end`, truncated: false } };
  const cut = await f.live.output('build');
  assert.deepEqual([cut.output.length, cut.output.endsWith('end'), cut.truncated], [8192, true, true]);
  f.claude.answer = { kind: 'answered', response: { frames: [] } };
  await assert.rejects(f.live.output('build'), { kind: 'unavailable' }, 'an answer of another shape is no log');
});

test("only commands and monitors have a log, and one that ended while it was asked for is gone rather than unsupported", async () => {
  const f = fixture(started('review', { task_type: 'local_agent' }), started('flow', { task_type: 'local_workflow' }), started('build'));
  for (const id of ['review', 'flow']) await assert.rejects(f.live.output(id), { kind: 'invalid' });
  assert.deepEqual(f.asked, []);
  f.claude.answer = { kind: 'refused' }; f.claude.during = () => { f.observe(completed('build')); };
  await assert.rejects(f.live.output('build'), { kind: 'not-found' });
});
