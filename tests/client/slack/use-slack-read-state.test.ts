import test from 'node:test';
import assert from 'node:assert/strict';
import * as shared from '../../../shared/slack.js';
import type { SlackWorkflow } from '../../../shared/slack.js';
import * as readState from '../../../client/src/slack/slack-read-state.js';
import { hookFixture } from './hook-fixture.js';

type Hooks = {
  useSlackReadState(events: shared.SlackWorkflowSummary[], selectedId: string | null, visible?: boolean): { unreadIds: Set<string>; acknowledge(): void };
  useSlackRecordRead(record: SlackWorkflow | null, revision: string, onRead?: () => void): void;
};
const record: SlackWorkflow = { id: 'm1', status: 'completed', runId: 'r1', createdAt: 'first', updatedAt: 'now', rules: [], mention: { id: 'm1', teamId: 't', channel: 'c', user: 'u', ts: '1', threadTs: '1', text: 'hello' } };
const revision = shared.slackCompletionRevision(record);
const fixture = (saved?: string) => {
  const store = new Map<string, string>(saved ? [[readState.SLACK_READ_KEY, saved]] : []);
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const f = hookFixture<Hooks>('use-slack-read-state.ts', { '../../../shared/slack': shared, './slack-read-state': readState },
    { document, window: new EventTarget(), localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } });
  return { ...f, store, document };
};

test('a result read before the list became a summary is still read, and reading a new one saves its revision', () => {
  // The mark as an earlier version of the page saved it, from the whole record.
  const f = fixture(JSON.stringify({ m1: 'r1:600822' }));
  assert.equal(revision, 'r1:600822');
  const unread = (item: SlackWorkflow) => [...f.render(() => f.exports.useSlackReadState([shared.summarizeSlackWorkflow(item)], 'm1')).unreadIds];
  assert.deepEqual(unread(record), []);
  const next = { ...record, runId: 'r2' };
  assert.deepEqual(unread(next), ['m1']);
  f.render(() => f.exports.useSlackReadState([shared.summarizeSlackWorkflow(next)], 'm1')).acknowledge();
  assert.deepEqual(unread(next), []);
  assert.deepEqual(JSON.parse(f.store.get(readState.SLACK_READ_KEY)!), { m1: shared.slackCompletionRevision(next) });
  assert.deepEqual(unread({ ...next, status: 'running' }), [], 'unfinished work is never unread');
});

test('an open conversation counts as read once the listed result is the one on screen, or when the owner comes back to it', () => {
  const f = fixture();
  let reads = 0;
  const onRead = () => { reads++; };
  const show = (shown: SlackWorkflow | null, listed: string) => f.render(() => f.exports.useSlackRecordRead(shown, listed, onRead));
  show(null, revision);
  assert.equal(reads, 0, 'its record is still loading');
  show({ ...record, status: 'running' }, revision);
  assert.equal(reads, 0, 'the list already has a result the panel does not show yet');
  show(record, revision);
  assert.equal(reads, 1);
  show(record, revision);
  assert.equal(reads, 1, 'nothing changed');
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(reads, 2, 'the tab was hidden when it finished, and is looked at again');
  f.dispose();
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(reads, 2);
});

test('a chat that was read reads the Slack result only once the replies proposed with that result are on screen', () => {
  const { slackProposalsShown } = readState;
  const summary = (patch: Partial<SlackWorkflow>) => shared.summarizeSlackWorkflow({ ...record, ...patch });
  const replies: SlackWorkflow['replies'] = [{ requestKey: 'a', text: 'proposal', status: 'proposed' }];
  assert.equal(slackProposalsShown(summary({}), ''), true, 'nothing was proposed');
  const first = summary({ replies }), next = summary({ replies, runId: 'r2' });
  assert.equal(slackProposalsShown(first, ''), false, 'their text has not arrived');
  assert.equal(slackProposalsShown(first, first.revision), true);
  assert.equal(slackProposalsShown(next, first.revision), false, 'a later turn finished; what is shown is from before');
});
