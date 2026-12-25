import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { TriggerEventNode } from '../../../client/src/graph/TriggerGraphNodes.js';
import { TriggerEventDetail, TriggerMonitorPanel } from '../../../client/src/triggers/TriggerMonitorPanel.js';
import { keepTriggerEvents, laneWorthy, RecheckQueue, reconcileSnapshot, mergeTriggerEvents, monitorItems, monitorVisible, monitorTabs, monitorCountText, defaultMonitorTab, readOlderRuns, triggerEventTab, readMonitorPosition, readTriggerState, triggerUnread, TRIGGER_POSITION_KEY } from '../../../client/src/triggers/trigger-monitor.js';
import { MonitorTabs } from '../../../client/src/triggers/MonitorTabs.js';
import { SLACK_POSITION_KEY } from '../../../client/src/graph/slack-graph.js';
import { summarizeSlackWorkflow, type SlackWorkflow, type SlackWorkflowSummary } from '../../../shared/slack.js';
import type { TriggerEvent, TriggerSummary } from '../../../shared/triggers.js';

const run = (id: string, minute: number, status: TriggerEvent['status'] = 'completed', values: Partial<TriggerEvent> = {}): TriggerEvent => ({
  id, triggerId: 't1', triggerName: 'Nightly report', triggerRevision: 1, kind: 'schedule', dedupKey: id, occurredAt: `2026-09-24T00:${String(minute).padStart(2, '0')}:00Z`,
  receivedAt: `2026-09-24T00:${String(minute).padStart(2, '0')}:00Z`, updatedAt: `2026-09-24T00:${String(minute).padStart(2, '0')}:30Z`, status, summary: 'Scheduled',
  input: { instructions: '', provider: 'codex', approvals: 'auto', target: { node: 'local', mode: 'auto' }, untrustedInput: false, overlap: 'skip' }, requestId: id, ...values,
});
const mention = (id: string, minute: number, values: Partial<SlackWorkflow> = {}): SlackWorkflowSummary => summarizeSlackWorkflow({ id, status: 'completed', createdAt: `2026-09-24T00:${String(minute).padStart(2, '0')}:00Z`, updatedAt: '', rules: [],
  mention: { id, teamId: 'T', channel: 'C', user: 'U', ts: '1', threadTs: '1', text: 'Please look' }, ...values });
const node = (data: unknown) => renderToStaticMarkup(createElement(ReactFlowProvider, null, createElement(TriggerEventNode as unknown as FunctionComponent<{ data: unknown }>, { data })));

const summary = (id: string, kind: TriggerSummary['kind'], values: Partial<TriggerSummary> = {}): TriggerSummary => ({ id, name: id, enabled: true, kind, revision: 1, updatedAt: '', updatedBy: { kind: 'owner', via: 'ui' }, ...values });
const tabs = (values: Partial<Parameters<typeof monitorTabs>[0]>) => monitorTabs({ mentions: [], runs: [], triggers: [], more: false, ...values });

test('each kind has its own tab, Slack first, so frequent schedules never push mentions out', () => {
  const schedules = Array.from({ length: 40 }, (_, index) => run(`s${index}`, 59 - index));
  const shown = tabs({ mentions: [mention('m1', 1), mention('m3', 3)], runs: [...schedules, run('g', 2, 'completed', { kind: 'github' }), run('h', 1, 'completed', { kind: 'http' })] });
  assert.deepEqual(shown.map(tab => `${tab.id}:${tab.items.length}`), ['slack:2', 'schedule:40', 'github:1', 'http:1']);
  assert.deepEqual(monitorItems(shown[0].items, 5).map(item => item.id), ['m3', 'm1']);
  assert.deepEqual(monitorItems(shown[1].items, 2).map(item => item.id), ['s0', 's1']);
  assert.deepEqual(monitorItems(shown[1].items, 2, 's9').map(item => item.id), ['s0', 's1', 's9'], 'an older selection stays visible');
  assert.deepEqual(monitorItems(shown[1].items, 2, 'm1').map(item => item.id), ['s0', 's1'], 'a selection from another tab stays in its own');
});

test('a run started by hand stays with its trigger’s kind, and one whose trigger is gone goes to the last tab', () => {
  const triggers = [summary('t1', 'schedule'), summary('hook', 'http', { archivedAt: 'x' })];
  assert.equal(triggerEventTab({ kind: 'manual', triggerId: 't1' }, triggers), 'schedule');
  assert.equal(triggerEventTab({ kind: 'manual', triggerId: 'hook' }, triggers), 'http');
  assert.equal(triggerEventTab({ kind: 'manual', triggerId: 'gone' }, triggers), 'other');
  assert.equal(triggerEventTab({ kind: 'github', triggerId: 'gone' }, triggers), 'github');
  assert.deepEqual(tabs({ triggers }).map(tab => tab.id), ['slack', 'schedule'], 'an archived trigger alone asks for no tab');
  assert.deepEqual(tabs({ triggers: [summary('g', 'github', { enabled: false }), summary('s', 'slack'), summary('p', 'public')] }).map(tab => tab.id), ['slack', 'schedule', 'github']);
  assert.deepEqual(tabs({ runs: [run('x', 1, 'completed', { kind: 'manual', triggerId: 'gone' })] }).map(tab => tab.id), ['slack', 'schedule', 'other']);
});

test('the monitor starts on Slack unless Slack is known to be unused', () => {
  assert.equal(defaultMonitorTab(null), 'slack', 'not read yet');
  assert.equal(defaultMonitorTab({ connected: true, events: [] }), 'slack');
  assert.equal(defaultMonitorTab({ connected: false, events: [mention('m', 1)] }), 'slack');
  assert.equal(defaultMonitorTab({ connected: false, events: [], error: 'Sign in again' }), 'slack');
  assert.equal(defaultMonitorTab({ connected: false, events: [] }), 'schedule');
});

test('a tab tells how much it holds and what needs a look', () => {
  const runs = [run('a', 9, 'running'), run('b', 8, 'error'), run('c', 7), run('d', 6, 'error')];
  const [slack, schedule] = tabs({ mentions: [{ ...mention('m1', 1), status: 'running' }, mention('m2', 2)], runs, slackUnread: new Set(['m2']), runUnread: new Set(['b', 'c']), more: true });
  assert.deepEqual([slack.working, slack.unread, slack.failed, slack.more], [1, 1, 0, false]);
  assert.deepEqual([schedule.working, schedule.unread, schedule.failed, schedule.more], [1, 2, 1, true]);
  const count = (length: number, more: boolean) => monitorCountText({ items: Array.from({ length }, () => slack.items[0]), more });
  assert.deepEqual([count(0, false), count(0, true), count(20, false), count(20, true), count(99, false), count(540, false), count(120, true)], ['0', '', '20', '20+', '99', '99+', '99+']);
  const html = renderToStaticMarkup(createElement(MonitorTabs, { tabs: [slack, schedule], tab: 'slack', onPick() {} }));
  assert.match(html, /aria-selected="true"[^>]*title="Slack · 2 · 1개 작업 중 · 1개 읽지 않음"/);
  assert.match(html, /aria-selected="false"[^>]*title="예약 · 4\+ · 1개 작업 중 · 2개 읽지 않음 · 1개 실패"/);
  assert.match(html, /class="unread"/);
  assert.match(html, /class="failed"/);
});

test('looking for older runs of a kind reads past pages without one, and stops at the first or at the end', async () => {
  const history = Array.from({ length: 300 }, (_, index) => run(`e${index}`, 0, 'completed', index === 150 ? { kind: 'github' } : {}));
  const asked: string[] = [];
  const read = async (from: { id: string }, limit: number) => { asked.push(`${from.id}:${limit}`); const at = history.findIndex(event => event.id === from.id) + 1; return history.slice(at, at + limit); };
  const found = await readOlderRuns(history[19], event => event.kind === 'github', 20, read);
  assert.deepEqual(asked, ['e19:20', 'e39:100', 'e139:100']);
  assert.equal(found.exhausted, false);
  assert.deepEqual(found.events.map(event => event.id), history.slice(20, 240).map(event => event.id), 'nothing between is skipped');
  // A run already on the page is not what was asked for.
  const none = await readOlderRuns(history[19], () => false, 20, read);
  assert.equal(none.exhausted, true);
  assert.equal(none.events.length, 280);
  await assert.rejects(readOlderRuns(history[19], () => true, 20, async () => { throw new Error('offline'); }), /offline/);
});

test('the panel lists only the shown tab, and an empty one says whether history may still hold runs', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 1440, localStorage: { getItem: () => null } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window'); });
  const panel = (tab: number, values: Partial<Parameters<typeof monitorTabs>[0]>, eventId: string | null = null) => {
    const all = tabs(values);
    return renderToStaticMarkup(createElement(TriggerMonitorPanel, { token: '', connected: false, monitor: { tabs: all, tab: all[tab], pick() {}, loadMore() {} }, slack: { connected: true, enabled: true, status: 'connected', rules: [], events: values.mentions ?? [] },
      slackError: '', mentionId: null, jobs: [], events: values.runs ?? [], eventId, onEventUpdate() {}, onClose() {}, onSelectMention() {}, onSelectEvent() {}, onNavigate() {} }));
  };
  const data = { mentions: [mention('m1', 1)], runs: [run('r', 2)], triggers: [summary('g', 'github')] };
  assert.match(panel(0, data), /Please look/);
  assert.doesNotMatch(panel(0, data), /Nightly report/);
  assert.match(panel(1, data), /Nightly report/);
  assert.match(panel(0, data), /<div><details class="slack-tone-panel/);
  assert.match(panel(1, data), /<div hidden=""><details class="slack-tone-panel/, 'Slack is out of sight but kept, with a reply tone being written');
  assert.match(panel(2, data), /남아 있는 실행 기록이 없습니다/);
  assert.match(panel(2, { ...data, more: true }), /이전 기록에서 찾습니다.*실행 더 보기/);
  assert.match(panel(1, {}), /트리거는 설정의 트리거에서 만듭니다/);
  assert.doesNotMatch(panel(1, data, 'r'), /role="tablist"/, 'an opened run shows its detail instead');
});

test('runs that were skipped or merged stay out, and the later copy of a run wins', () => {
  assert.equal(laneWorthy(run('s', 1, 'skipped')), false);
  assert.equal(laneWorthy(run('c', 1, 'coalesced')), false);
  assert.equal(laneWorthy(run('e', 1, 'error')), true);
  assert.deepEqual(mergeTriggerEvents([run('a', 5, 'running')], [run('a', 5, 'queued'), run('b', 1)]).map(item => `${item.id}:${item.status}`), ['a:running', 'b:completed']);
  // A copy pushed out of the live list keeps updating from the run itself: the later update wins.
  const fresher = run('a', 5, 'completed', { updatedAt: '2026-09-24T01:00:00Z' });
  assert.equal(mergeTriggerEvents([run('a', 5, 'running')], [fresher])[0].status, 'completed');
  // Runs recorded at the same moment keep a stable order.
  assert.deepEqual(mergeTriggerEvents([run('x', 5), run('y', 5)], []).map(item => item.id), ['y', 'x']);
});

test('a Slack conversation takes its place in the lane from the latest message it took up', () => {
  const followed = mention('m1', 1, { followUps: [{ ts: '2', user: 'U2', text: 'One more question', mentioned: true, status: 'delivered', receivedAt: '2026-09-24T00:50:00Z' }] });
  const [slack] = tabs({ mentions: [mention('m3', 30), followed] });
  assert.deepEqual(monitorItems(slack.items, 2).map(item => item.id), ['m1', 'm3']);
});

test('the lane appears for Slack or any trigger, and takes over where the Slack monitor was left', () => {
  assert.equal(monitorVisible(false, undefined), false);
  assert.equal(monitorVisible(false, { triggers: [{ id: 's', name: 'Slack', enabled: true, kind: 'slack', revision: 0, updatedAt: '', updatedBy: { kind: 'owner', via: 'ui' } }], recent: [] }), false);
  assert.equal(monitorVisible(false, { triggers: [{ id: 'a', name: 'A', enabled: false, kind: 'http', revision: 1, updatedAt: '', updatedBy: { kind: 'owner', via: 'ui' } }], recent: [] }), true);
  assert.equal(monitorVisible(true, undefined), true);
  const storage = (values: Record<string, string>) => ({ values, getItem: (key: string) => values[key] ?? null, setItem: (key: string, value: string) => { values[key] = value; } });
  const earlier = storage({ [SLACK_POSITION_KEY]: '{"x":5,"y":6}' });
  assert.deepEqual(readMonitorPosition(earlier), { x: 5, y: 6 });
  assert.equal(earlier.values[TRIGGER_POSITION_KEY], '{"x":5,"y":6}', 'carried over once into the lane’s own key');
  assert.deepEqual(readMonitorPosition(storage({ [SLACK_POSITION_KEY]: '{"x":5,"y":6}', [TRIGGER_POSITION_KEY]: '{"x":1,"y":2}' })), { x: 1, y: 2 });
});

test('runs finished before the monitor was first used start out read, even when loaded later', () => {
  assert.deepEqual(readTriggerState(null), {});
  assert.deepEqual(readTriggerState('{"a":"x","b":3}'), { a: 'x' });
  assert.deepEqual(readTriggerState('broken'), {});
  const since = '2026-09-24T00:10:00Z';
  assert.equal(triggerUnread(run('old', 1), {}, since), false, 'finished before first use');
  assert.equal(triggerUnread(run('later', 20), {}, since), true);
  assert.equal(triggerUnread(run('later', 20), { later: 'completed:2026-09-24T00:20:30Z' }, since), false);
  assert.equal(triggerUnread(run('working', 20, 'running'), {}, since), false);
  assert.equal(triggerUnread(run('skipped', 20, 'skipped'), {}, since), false);
  assert.equal(triggerUnread(run('later', 20), {}, null), false, 'nothing is unread before the start is recorded');
});

test('trigger run cards show their state, and working runs reuse the activity border', () => {
  assert.match(node({ event: run('r', 1, 'running'), selected: false }), /agent-activity-border/);
  const failed = node({ event: run('r', 1, 'error', { error: 'The folder is gone' }), selected: false });
  assert.match(failed, /trigger-event-card failed/);
  assert.match(failed, /title="The folder is gone"/);
  assert.match(node({ event: run('r', 1), selected: true, unread: true }), /읽지 않음/);
  assert.match(node({ event: run('r', 1, 'completed', { kind: 'http' }), selected: false }), /Nightly report/);
  assert.doesNotMatch(node({ event: run('r', 1), selected: false }), /replied/, 'a finished run is not styled like a sent reply');
});

test('a run shows why it ran, what it saw and what went wrong, without executing markup', () => {
  const html = renderToStaticMarkup(createElement(TriggerEventDetail, { token: '', onNavigate() {}, eventId: 'r', initial: run('r', 1, 'error', {
    kind: 'http', summary: 'HTTP 200 · down', error: 'Auto Prompt could not route this run.', payload: { status: 200, selected: '<b>down</b>', trimmed: true },
    input: { instructions: 'Check the status page', provider: 'codex', approvals: 'auto', target: { node: 'local', mode: 'auto' }, untrustedInput: true, overlap: 'skip' } }) }));
  for (const text of ['Nightly report', 'HTTP 응답', 'HTTP 200 · down', 'Auto Prompt could not route this run.', 'Check the status page', '받은 응답']) assert.ok(html.includes(text), text);
  assert.ok(html.includes('&lt;b&gt;down&lt;/b&gt;'));
  assert.ok(!html.includes('<b>down</b>'));
});

test('a long history keeps its newest 500 runs, and runs still working always stay', () => {
  const many = Array.from({ length: 600 }, (_, index) => run(`r${String(index).padStart(3, '0')}`, 0, index === 0 ? 'running' : 'completed',
    { receivedAt: new Date(Date.UTC(2026, 8, 24, 0, 0, 600 - index)).toISOString() }));
  const kept = keepTriggerEvents(many);
  assert.equal(kept.length, 500);
  assert.ok(kept.some(event => event.id === 'r000'));
  const oldWorking = [...many.slice(1), run('old', 0, 'running', { receivedAt: '2026-09-23T00:00:00Z' })];
  assert.ok(keepTriggerEvents(oldWorking).some(event => event.id === 'old'));
  assert.equal(keepTriggerEvents(many.slice(0, 10)).length, 10);
});

test('an open run renders from its own copy even when it is no longer in the list', () => {
  const html = renderToStaticMarkup(createElement(TriggerEventDetail, { token: '', onNavigate() {}, eventId: 'gone' }));
  assert.match(html, /불러오는 중/);
});

test('a snapshot joins the runs already shown, starts over after a gap, and flags runs that finished unseen', () => {
  const page = (from: number, count: number, status: TriggerEvent['status'] = 'completed') => Array.from({ length: count }, (_, index) => run(`e${from + index}`, from + index, status)).reverse();
  const shown = [...page(20, 20), ...page(0, 20)];
  const joined = reconcileSnapshot(shown, page(21, 20));
  assert.equal(joined.joined, true);
  assert.equal(joined.next.length, 41);
  const newer = Array.from({ length: 20 }, (_, index) => run(`n${index}`, 50, 'completed', { receivedAt: `2026-09-24T01:${String(index).padStart(2, '0')}:00Z` }));
  const gap = reconcileSnapshot(shown, newer);
  assert.equal(gap.joined, false);
  assert.ok(gap.next.every(event => event.id.startsWith('n')), 'no run from before the gap stays next to the new ones');
  const working = run('w', 5, 'running');
  const later = reconcileSnapshot([...page(20, 20), working], page(21, 20), []);
  assert.deepEqual(later.stale, ['w'], 'no longer listed as working, so it is read again');
  assert.deepEqual(reconcileSnapshot([...page(20, 20), working], page(21, 20), [working]).stale, []);
});

test('runs are read again a few at a time until all are done, and a failed read is tried again later', async () => {
  const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  let peak = 0;
  const done: string[] = [];
  const queue = new RecheckQueue(id => new Promise<void>((resolve, reject) => { pending.set(id, { resolve: () => { done.push(id); resolve(); }, reject }); peak = Math.max(peak, pending.size); }), { concurrency: 4, retryMs: 5 });
  const settle = async (id: string, fail = false) => { const call = pending.get(id)!; pending.delete(id); if (fail) call.reject(new Error('offline')); else call.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); };
  queue.add(Array.from({ length: 41 }, (_, index) => `r${index}`));
  queue.add(Array.from({ length: 41 }, (_, index) => `r${index}`));
  assert.equal(pending.size, 4);
  await settle('r0', true);
  while (pending.size) await settle([...pending.keys()][0]);
  await new Promise(resolve => setTimeout(resolve, 20));
  while (pending.size) await settle([...pending.keys()][0]);
  assert.equal(peak, 4, 'never more than four at once, however often runs are added');
  assert.equal(new Set(done).size, 41, 'every run was read, the failed one on a later try');
  queue.add(['late']);
  queue.stop();
  const permanent = new RecheckQueue(async () => { throw new Error('Unknown Tower operation.'); }, { retryMs: 1, permanent: error => /Unknown Tower operation/.test(String(error)) });
  permanent.add(['x']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(permanent.busy + permanent.queued, 0, 'a worker that cannot answer is not asked again');
});

test('a failed read waits before it is tried again, however often the run is added, and nothing continues after stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = async () => { for (let index = 0; index < 10; index++) await Promise.resolve(); };
  let calls = 0;
  let fail = true;
  const queue = new RecheckQueue(async () => { calls++; if (fail) throw new Error('offline'); }, { retryMs: 15_000 });
  queue.add(['a']);
  await flush();
  for (let index = 0; index < 10; index++) { queue.add(['a']); await flush(); }
  assert.equal(calls, 1, 'adding it again while it waits does not read it again');
  fail = false;
  t.mock.timers.tick(14_999);
  await flush();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls, 2, 'read again once the wait is over');
  const permanent = new RecheckQueue(async () => { calls++; throw new Error('Unknown Tower operation.'); }, { retryMs: 1, permanent: error => /Unknown Tower operation/.test(String(error)) });
  permanent.add(['x']); await flush(); permanent.add(['x']); await flush();
  assert.equal(calls, 3, 'a worker that cannot answer is asked once');
  // A read that finishes after stop, even once the queue has started again, changes nothing.
  const releases: Array<() => void> = [];
  const seen: boolean[] = [];
  const stopping = new RecheckQueue((_id, current) => new Promise<void>(resolve => { releases.push(() => { seen.push(current()); resolve(); }); }), { retryMs: 1 });
  stopping.add(['s']);
  stopping.stop();
  stopping.start();
  stopping.add(['t']);
  assert.equal(stopping.busy, 1, 'starting again accepts new work');
  releases[0]();
  releases[1]();
  await flush();
  assert.deepEqual(seen, [false, true]);
  assert.equal(stopping.busy, 0);
});
