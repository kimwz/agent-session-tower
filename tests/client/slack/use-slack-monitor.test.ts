import test from 'node:test';
import assert from 'node:assert/strict';
import { startSlackMonitorPoll } from '../../../client/src/slack/slack-monitor-poll.js';
import { slackChatSelection } from '../../../client/src/slack/slack-chat-selection.js';
import { summarizeSlackStatus, type SlackPublicStatus, type SlackStatusSummary, type SlackWorkflow } from '../../../shared/slack.js';
import { hookFixture } from './hook-fixture.js';

type Hooks = {
  SLACK_CHANGED_EVENT: string;
  useSlackMonitor(connected: boolean, token?: string): { slack: SlackStatusSummary | null; error: string; loadError: string; refresh(): Promise<void> };
  useSlackWorkflow(id: string | undefined, connected: boolean): { workflow: SlackWorkflow | null; error: string; refresh(): Promise<void> };
};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** Run the real hooks' effects against deterministic HTTP fixtures, without a browser or native provider. */
function fixture(languageFailure = false) {
  const pending: Array<{ resolve(value: unknown): void; reject(cause: Error): void }> = [];
  const calls: string[] = [];
  const window = new EventTarget();
  const reader = (path: string) => () => { calls.push(path); return new Promise((resolve, reject) => pending.push({ resolve, reject })); };
  const f = hookFixture<Hooks>('use-slack-monitor.ts', {
    './slack-monitor-poll': { startSlackMonitorPoll },
    '../i18n/i18n': { useI18n: () => ({ language: 'ko' }), translate: (value: string) => value },
    './slack-reads': { readSlackSummary: reader('summary'), slackWorkflowReader: (id: string) => reader(id),
      slackPost: (action: string) => { calls.push(action); return languageFailure ? Promise.reject(new Error('language failed')) : Promise.resolve(); } },
  }, { window });
  return {
    calls, pending, draws: f.draws, dispose: f.dispose,
    changed: () => { window.dispatchEvent(new Event(f.exports.SLACK_CHANGED_EVENT)); },
    render: (connected: boolean, token = '') => f.render(() => f.exports.useSlackMonitor(connected, token)),
    open: (id: string | undefined, connected = true) => f.render(() => f.exports.useSlackWorkflow(id, connected)),
  };
}
const whole: SlackPublicStatus = { connected: false, enabled: false, status: 'off', rules: [], events: [{ id: 'workflow', mode: 'conversation', sessionId: 'coordinator',
  mention: { id: 'mention', teamId: 'test', channel: 'test', user: 'test', ts: '1', threadTs: '1', text: '' }, status: 'completed', createdAt: '', updatedAt: '', rules: [] }] };
const overview = summarizeSlackStatus(whole);

test('first overview stays missing until its response; language errors do not become visibility errors', async () => {
  const f = fixture(true);
  try {
    assert.equal(f.render(false).slack, null);
    assert.equal(f.render(true, 'token').slack, null);
    await flush();
    const pending = f.render(true, 'token');
    assert.equal(pending.slack, null);
    assert.equal(pending.error, 'language failed');
    assert.equal(pending.loadError, '');
    f.pending[0].resolve(overview); await flush();
    const loaded = f.render(true, 'token');
    assert.equal(loaded.slack, overview, 'disabled Slack is a successful empty-account overview');
    assert.equal(loaded.loadError, '');
    assert.deepEqual(f.calls, ['summary', 'settings']);
  } finally { f.dispose(); }
});

test('reconnect and failed reload retain coordinator selection and the last successful visibility data', async () => {
  const f = fixture();
  try {
    f.render(true); f.pending[0].resolve(overview); await flush();
    const loaded = f.render(true);
    assert.equal(slackChatSelection(loaded.slack!.events, undefined, 'coordinator').mentionId, 'workflow');
    assert.equal(f.render(false).slack, overview);
    assert.equal(f.render(true).slack, overview);
    f.pending[1].reject(new Error('temporarily offline')); await flush();
    const stale = f.render(true);
    assert.equal(stale.slack, overview);
    assert.equal(stale.loadError, 'temporarily offline');
    assert.equal(slackChatSelection(stale.slack!.events, undefined, 'coordinator').mentionId, 'workflow');
  } finally { f.dispose(); }
});

test('a failed first overview can be retried without requesting a session snapshot', async () => {
  const f = fixture();
  try {
    f.render(true); f.pending[0].reject(new Error('offline')); await flush();
    const failed = f.render(true);
    assert.equal(failed.slack, null);
    assert.equal(failed.loadError, 'offline');
    const retry = failed.refresh();
    f.pending[1].resolve(overview); await retry;
    assert.equal(f.render(true).slack, overview);
    assert.deepEqual(f.calls, ['summary', 'summary']);
  } finally { f.dispose(); }
});

test('an unchanged list draws nothing again', async () => {
  const f = fixture();
  try {
    f.render(true); f.pending[0].resolve(overview); await flush();
    const loaded = f.render(true), draws = f.draws();
    const again = loaded.refresh(); f.pending[1].resolve(overview); await again;
    assert.equal(f.draws(), draws);
    assert.equal(f.render(true).slack, overview);
  } finally { f.dispose(); }
});

test('an open conversation is read by itself, again after a change made here, and never shown for another one', async () => {
  const f = fixture();
  const record = (id: string): SlackWorkflow => ({ ...whole.events[0], id });
  try {
    assert.equal(f.open(undefined).workflow, null);
    assert.deepEqual(f.calls, [], 'with nothing open nothing is read');
    assert.equal(f.open('a').workflow, null);
    f.pending[0].resolve(record('a')); await flush();
    assert.equal(f.open('a').workflow?.id, 'a');
    f.changed();
    assert.deepEqual(f.calls, ['a', 'a']);
    f.pending[1].reject(new Error('offline')); await flush();
    const stale = f.open('a');
    assert.equal(stale.workflow?.id, 'a'); assert.equal(stale.error, 'offline', 'the last record stays beside the reason');
    assert.equal(f.open('a', false).workflow?.id, 'a', 'also across a disconnect');
    const other = f.open('b');
    assert.equal(other.workflow, null); assert.equal(other.error, '');
    f.pending.at(-1)!.resolve(record('b')); await flush();
    assert.equal(f.open('b').workflow?.id, 'b');
    assert.equal(f.open(undefined).workflow, null);
  } finally { f.dispose(); }
});
