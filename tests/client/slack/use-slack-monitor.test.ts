import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h } from 'react';
import { summarizeSlackStatus, type SlackPublicStatus, type SlackWorkflow } from '../../../shared/slack.js';
import { slackChatSelection } from '../../../client/src/slack/slack-chat-selection.js';
import { livePage, refused } from '../../helpers/live-page.js';

const page = await livePage();
const [{ useSlackMonitor, useSlackWorkflow }, { slackChanged }] = await Promise.all([import('../../../client/src/slack/use-slack-monitor.js'), import('../../../client/src/slack/slack-reads.js')]);
test.afterEach(() => page.render(null));

let slack!: ReturnType<typeof useSlackMonitor>, open!: ReturnType<typeof useSlackWorkflow>, draws = 0;
function Monitor({ connected, token }: { connected: boolean; token?: string }) { draws++; slack = useSlackMonitor(connected, token); return null; }
const shown = () => open.workflow as SlackWorkflow | null;
function Open({ id, connected = true }: { id?: string; connected?: boolean }) { open = useSlackWorkflow(id, connected); return null; }
const whole: SlackPublicStatus = { connected: false, enabled: false, status: 'off', rules: [], events: [{ id: 'workflow', mode: 'conversation', sessionId: 'coordinator',
  mention: { id: 'mention', teamId: 'test', channel: 'test', user: 'test', ts: '1', threadTs: '1', text: '' }, status: 'completed', createdAt: '', updatedAt: '', rules: [] }] };
const overview = summarizeSlackStatus(whole);
/** The server's 304 with the tag it sent, or a value the first time. */
const tagged = (value: unknown, tag?: string) => tag === '"one"' ? { ok: false, status: 304, json: async () => undefined } as Response : { ok: true, status: 200, headers: new Headers({ ETag: '"one"' }), json: async () => value } as Response;

test('first overview stays missing until its response; language errors do not become visibility errors', async t => {
  let answer: unknown = refused('offline');
  const { asked, pass } = page.serve(t, ({ method }) => method === 'POST' ? refused('language failed') : answer);
  await page.render(h(Monitor, { connected: false }));
  assert.equal(slack.slack, null);
  assert.equal(asked.length, 0);
  await page.render(h(Monitor, { connected: true, token: 'token' })); await page.settle();
  assert.equal(slack.slack, null);
  assert.equal(slack.error, 'language failed');
  assert.equal(slack.loadError, 'offline');
  answer = overview;
  await pass(3000);
  assert.equal(slack.slack, overview, 'disabled Slack is a successful empty-account overview');
  assert.equal(slack.loadError, '');
  assert.deepEqual(asked.map(item => item.path), ['/api/slack/summary', '/api/slack/settings?view=none', '/api/slack/summary']);
});

test('reconnect and failed reload retain coordinator selection and the last successful visibility data', async t => {
  let answer: unknown = overview;
  page.serve(t, () => answer);
  await page.render(h(Monitor, { connected: true })); await page.settle();
  assert.equal(slackChatSelection(slack.slack!.events, undefined, 'coordinator').mentionId, 'workflow');
  await page.render(h(Monitor, { connected: false }));
  assert.equal(slack.slack, overview);
  answer = refused('temporarily offline');
  await page.render(h(Monitor, { connected: true })); await page.settle();
  assert.equal(slack.slack, overview);
  assert.equal(slack.loadError, 'temporarily offline');
  assert.equal(slackChatSelection(slack.slack!.events, undefined, 'coordinator').mentionId, 'workflow');
});

test('a failed first overview can be retried without requesting a session snapshot', async t => {
  let answer: unknown = refused('offline');
  const { asked } = page.serve(t, () => answer);
  await page.render(h(Monitor, { connected: true })); await page.settle();
  assert.equal(slack.slack, null);
  assert.equal(slack.loadError, 'offline');
  answer = overview;
  await page.settle(() => { void slack.refresh(); });
  assert.equal(slack.slack, overview);
  assert.deepEqual(asked.map(item => item.path), ['/api/slack/summary', '/api/slack/summary']);
});

test('an unchanged list draws nothing again', async t => {
  const { asked, pass } = page.serve(t, ({ headers }) => tagged(overview, headers['If-None-Match']));
  await page.render(h(Monitor, { connected: true })); await page.settle();
  assert.equal(slack.slack, overview);
  const before = draws;
  await pass(9000);
  assert.equal(asked.length, 4);
  assert.equal(draws, before);
});

test('an open conversation is read by itself, again after a change made here, and never shown for another one', async t => {
  let fail = false;
  const record = (id: string): SlackWorkflow => ({ ...whole.events[0]!, id });
  const { asked } = page.serve(t, ({ path }) => fail ? refused('offline') : record(path.at(-1)!));
  await page.render(h(Open)); await page.settle();
  assert.equal(shown(), null);
  assert.equal(asked.length, 0, 'with nothing open nothing is read');
  await page.render(h(Open, { id: 'a' })); await page.settle();
  assert.equal(shown()?.id, 'a');
  fail = true;
  await page.settle(() => slackChanged());
  assert.deepEqual(asked.map(item => item.path), ['/api/slack/event?id=a', '/api/slack/event?id=a']);
  assert.equal(shown()?.id, 'a'); assert.equal(open.error, 'offline', 'the last record stays beside the reason');
  await page.render(h(Open, { id: 'a', connected: false }));
  assert.equal(shown()?.id, 'a', 'also across a disconnect');
  fail = false;
  await page.settle(() => { void page.render(h(Open, { id: 'b' })); });
  assert.equal(shown()?.id, 'b'); assert.equal(open.error, '');
  await page.render(h(Open));
  assert.equal(shown(), null);
});
