import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { parseSlackPosition, visibleSlackMentions, SLACK_PAGE_SIZE, slackMentionLayout } from '../../../client/src/graph/slack-graph.js';
import { SlackMentionNode } from '../../../client/src/graph/SlackGraphNodes.js';
import { TriggerMonitorNode } from '../../../client/src/graph/TriggerGraphNodes.js';
import { monitorTabs } from '../../../client/src/triggers/trigger-monitor.js';
import { summarizeSlackWorkflow, type SlackFollowUp, type SlackWorkflow, type SlackWorkflowSummary } from '../../../shared/slack.js';
/** Cards are given what the server makes of a whole record. */
const event = (id: string, status: SlackWorkflow['status'] = 'running', values: Partial<SlackWorkflow> = {}): SlackWorkflowSummary => summarizeSlackWorkflow({ id, status, createdAt: `2026-09-${id.padStart(2, '0')}T00:00:00Z`, updatedAt: '2026-09-22T00:00:00Z', rules: [], mention: { id, teamId: 'team', channel: 'channel', user: 'user', ts: '1', threadTs: '1', text: 'Please review this PR' }, ...values });
const lane = (mentions: SlackWorkflowSummary[] = [], values: Partial<Parameters<typeof monitorTabs>[0]> = {}) => { const tabs = monitorTabs({ mentions, runs: [], triggers: [], more: false, ...values }); return { tabs, tab: tabs[0], onTab() {}, enabledTriggers: 0, remaining: 0, onMore() {} }; };
const node = (component: unknown, data: unknown) => renderToStaticMarkup(createElement(ReactFlowProvider, null, createElement(component as FunctionComponent<{ data: unknown }>, { data })));
test('Slack position accepts finite coordinates and ignores corrupt storage', () => {
  assert.deepEqual(parseSlackPosition('{"x":-55,"y":90}'), { x: -55, y: 90 });
  for (const value of [null, '{', '[]', '{"x":"4","y":2}', '{"x":1e999,"y":2}', '{"projects":{}}']) assert.equal(parseSlackPosition(value), null);
});
test('mention window sorts newest first and retains an older selected mention without mutating events', () => {
  const events = [event('1'), event('3'), event('2')];
  assert.deepEqual(visibleSlackMentions(events, 1, '1').map(item => item.id), ['3', '1']);
  assert.deepEqual(events.map(item => item.id), ['1', '3', '2']);
  assert.equal(visibleSlackMentions(events, 2, '3').length, 2);
});
test('compact mention list pages five newest conversations and expands without losing selection', () => {
  const events = Array.from({ length: 12 }, (_, index) => event(String(index + 1)));
  assert.deepEqual(visibleSlackMentions(events, SLACK_PAGE_SIZE).map(item => item.id), ['12', '11', '10', '9', '8']);
  const selected = visibleSlackMentions(events, SLACK_PAGE_SIZE, '1');
  assert.deepEqual(selected.map(item => item.id), ['12', '11', '10', '9', '8', '1']);
  const expanded = visibleSlackMentions(events, SLACK_PAGE_SIZE * 2, '1');
  assert.equal(expanded.length, 11);
  assert.equal(expanded.at(-1)?.id, '1');
  const layout = slackMentionLayout(selected.length, true);
  assert.equal(new Set(layout.positions.map(position => position.x)).size, 1);
  for (let index = 1; index < layout.positions.length; index++) assert.equal(layout.positions[index].y - layout.positions[index - 1].y, 78);
  assert.ok(layout.positions.at(-1)!.y + 70 < layout.height - 30, 'last card leaves room for the More button');
  assert.ok(slackMentionLayout(0, false).height >= 190, 'empty state retains usable canvas space');
  assert.equal(slackMentionLayout(1, true, 5).height, slackMentionLayout(5, true, 5).height, 'showing a shorter tab keeps the lane’s size');
});
const followUp = (status: SlackFollowUp['status'], receivedAt: string): SlackFollowUp => ({ ts: receivedAt, user: 'other', text: 'And this?', status, receivedAt });
test('conversations are ordered by their latest activity: a later message they took up moves them to the front', () => {
  const events = Array.from({ length: 12 }, (_, index) => event(String(index + 1)));
  for (const status of ['pending', 'delivering', 'delivered', 'uncertain'] as const) {
    const followed = events.map(item => item.id === '1' ? event('1', 'running', { followUps: [followUp(status, '2026-09-30T00:00:00Z')] }) : item);
    assert.deepEqual(visibleSlackMentions(followed, SLACK_PAGE_SIZE).map(item => item.id), ['1', '12', '11', '10', '9'], status);
    assert.equal(followed[0].activityAt, '2026-09-30T00:00:00Z');
    // More pages continue the same order.
    assert.deepEqual(visibleSlackMentions(followed, SLACK_PAGE_SIZE * 2).map(item => item.id), ['1', '12', '11', '10', '9', '8', '7', '6', '5', '4'], status);
  }
  // Messages it has not taken up leave it where its mention put it.
  for (const status of ['received', 'skipped', 'error'] as const) {
    const ignored = events.map(item => item.id === '1' ? event('1', 'running', { followUps: [followUp(status, '2026-09-30T00:00:00Z')] }) : item);
    assert.equal(ignored[0].activityAt, ignored[0].createdAt, status);
    assert.deepEqual(visibleSlackMentions(ignored, SLACK_PAGE_SIZE).map(item => item.id), ['12', '11', '10', '9', '8'], status);
  }
  // The latest taken-up message counts, not the last one in the list; an older one does not lower the mention's time.
  const mixed = event('5', 'running', { followUps: [followUp('delivered', '2026-09-20T00:00:00Z'), followUp('skipped', '2026-09-29T00:00:00Z'), followUp('delivered', '2026-09-01T00:00:00Z')] });
  assert.equal(mixed.activityAt, '2026-09-20T00:00:00Z');
  assert.equal(event('5', 'running', { followUps: [followUp('delivered', '2026-09-01T00:00:00Z')] }).activityAt, event('5').createdAt);
  // Equal activity is settled by id, whatever order the snapshot sent.
  const same = (id: string) => ({ ...event('3'), id });
  assert.deepEqual(visibleSlackMentions([same('a'), same('c'), same('b')], 3).map(item => item.id), ['c', 'b', 'a']);
  assert.deepEqual(visibleSlackMentions([same('b'), same('a'), same('c')], 3).map(item => item.id), ['c', 'b', 'a']);
  // The card shows the time it is ordered by.
  const markup = node(SlackMentionNode, { event: event('1', 'running', { followUps: [followUp('delivered', '2026-09-30T00:00:00Z')] }), selected: false });
  assert.match(markup, /dateTime="2026-09-30T00:00:00Z"/);
});
test('the trigger monitor offers a draggable header, overview and empty state even with no sessions', () => {
  const markup = node(TriggerMonitorNode, lane());
  assert.match(markup, /slack-monitor-drag-handle/);
  assert.match(markup, /트리거 모니터 열기/);
  assert.match(markup, /slack-monitor-empty/);
  assert.match(markup, /다음 실행을 기다리는 중/);
  assert.doesNotMatch(markup, /agent-activity-border/);
});
test('an active monitor and working mention cards reuse the session activity border', () => {
  assert.match(node(TriggerMonitorNode, lane([event('1')])), /agent-activity-border/);
  for (const status of ['received', 'matching', 'dispatching', 'running', 'composing', 'sending'] as const) assert.match(node(SlackMentionNode, { event: event('1', status), selected: false }), /agent-activity-border/);
  for (const status of ['ignored', 'completed', 'error', 'reply-uncertain'] as const) assert.doesNotMatch(node(SlackMentionNode, { event: event('1', status), selected: false }), /agent-activity-border/);
});

test('a mention answered in Slack is marked beside its title, not by a working-style border', () => {
  const sent = node(SlackMentionNode, { event: event('1', 'completed', { replyTs: '2' }), selected: false });
  assert.match(sent, /agent-card slack-mention-card replied/);
  assert.match(sent, /agent-card-title[^>]*><span>[^<]*<\/span><svg[^>]*slack-replied-mark/);
  assert.doesNotMatch(node(SlackMentionNode, { event: event('1', 'completed'), selected: false }), /slack-replied-mark/);
});

test('with Slack connected, the monitor distinguishes transport failure and reconnecting from healthy waiting', () => {
  const base = { ...lane(), enabledTriggers: 2 };
  const slack = { name: 'Team', enabled: true };
  const failed = node(TriggerMonitorNode, { ...base, slack: { ...slack, status: 'error', error: 'Socket disconnected' } });
  assert.match(failed, /Slack 연결 오류/);
  assert.match(failed, /title="Socket disconnected"/);
  assert.match(failed, /Slack · Team · 트리거 2개 켜짐/);
  assert.doesNotMatch(failed, /멘션을 기다리는 중/);
  const reconnecting = node(TriggerMonitorNode, { ...base, slack: { ...slack, status: 'connecting' } });
  assert.match(reconnecting, /Slack 연결 중/);
  assert.doesNotMatch(reconnecting, /멘션을 기다리는 중/);
  assert.match(node(TriggerMonitorNode, { ...base, slack: { ...slack, status: 'connected' } }), /멘션을 기다리는 중/);
  const activeFailure = node(TriggerMonitorNode, { ...base, ...lane([event('1')]), slack: { ...slack, status: 'error' } });
  assert.match(activeFailure, /1개 작업 중/);
  assert.match(activeFailure, /Slack 연결 오류/);
  const older = lane([], { more: true });
  assert.match(node(TriggerMonitorNode, { ...older, tab: older.tabs[1] }), /더 표시</, 'older runs load from the tabs of runs');
  assert.doesNotMatch(node(TriggerMonitorNode, older), /더 표시/, 'Slack holds all its mentions already');
});
