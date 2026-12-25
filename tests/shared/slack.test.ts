import test from 'node:test';
import assert from 'node:assert/strict';
import { SLACK_REPLY_EXCERPT, slackActivityAt, slackCompletionRevision, summarizeSlackStatus, summarizeSlackWorkflow, type SlackFollowUp, type SlackPublicStatus, type SlackWorkflow } from '../../shared/slack.js';

const mention = { id: 'T1:C1:1.1', teamId: 'T1', channel: 'C1', user: 'U1', ts: '1.1', threadTs: '1.0', text: '<@U9> 배포 <https://example.test/a|링크> 확인\n부탁드려요' };
const rule = { id: 'rule', name: '리뷰', enabled: true, condition: 'c', instructions: 'SECRET-INSTRUCTIONS', replyInstructions: 'r', provider: 'codex' as const };
const base: SlackWorkflow = { id: 'm1', mention, rules: [], status: 'completed', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z' };
/** As it reaches a page: absent fields are not in the JSON. */
const sent = (workflow: SlackWorkflow) => JSON.parse(JSON.stringify(summarizeSlackWorkflow(workflow))) as Record<string, unknown>;

test('the completion revision keeps the values browsers already saved as read', () => {
  const cases: Array<[Partial<SlackWorkflow>, string]> = [
    [{}, '2026-10-01T00:00:00.000Z:2777615597'],
    [{ runId: 'run-1', reason: '일치하는 지침', reply: '확인했습니다' }, 'run-1:716606324'],
    [{ runId: 'run-1', reply: 'kept only without proposals', replies: [{ requestKey: 'a', text: '첫 번째 "답변"', status: 'proposed' }, { requestKey: 'b', text: 'Second\nline 👍', status: 'sent', ts: '9' }] }, 'run-1:1534690283'],
    [{ status: 'running', runId: 'run-1' }, ''],
  ];
  for (const [patch, revision] of cases) {
    assert.equal(slackCompletionRevision({ ...base, ...patch }), revision);
    assert.equal(summarizeSlackWorkflow({ ...base, ...patch }).revision, revision);
  }
});

test('a summary keeps what lists, read marks and hidden sessions need, and no message bodies', () => {
  const followUp = (status: SlackFollowUp['status'], minute: number): SlackFollowUp => ({ ts: `2.${minute}`, user: 'U2', text: 'BODY-followup', status, receivedAt: `2026-10-01T00:0${minute}:00.000Z` });
  const workflow: SlackWorkflow = { ...base, mode: 'conversation', conversationClaimed: true, rules: [rule], rule, sessionId: 'claude:coordinator', runId: 'run-1', autoPromptId: 'auto-1',
    thread: [{ user: 'U2', text: 'BODY-thread', ts: '1.0' }], prompt: 'BODY-prompt', reason: '판단 이유', error: '오류 내용', followUps: [followUp('delivered', 1), followUp('skipped', 2)],
    reply: '보낸 답글', replyTs: '3.0', replies: [{ requestKey: 'a', text: 'BODY-proposal', status: 'proposed' }, { requestKey: 'b', text: '보낸 답글', status: 'sent', ts: '3.0' }],
    delegatedTasks: [{ requestKey: 'k', requestId: 'q', prompt: 'BODY-task', provider: 'codex', createdSessionId: 'codex:done', delegatedFinished: true }, { requestKey: 'k2', requestId: 'q2', prompt: 'BODY-task', provider: 'codex', createdSessionId: 'codex:busy' }, { requestKey: 'k3', requestId: 'q3', prompt: 'BODY-task', provider: 'codex', delegatedRunId: 'reused', delegatedFinished: true }] };
  assert.deepEqual(sent(workflow), {
    id: 'm1', mode: 'conversation', status: 'completed', sessionId: 'claude:coordinator', runId: 'run-1', revision: slackCompletionRevision(workflow), autoPromptId: 'auto-1',
    createdAt: base.createdAt, activityAt: '2026-10-01T00:01:00.000Z', title: '배포 링크 확인 부탁드려요',
    mention: { teamId: 'T1', channel: 'C1', user: 'U1', ts: '1.1', threadTs: '1.0' }, rule: { name: '리뷰' }, reason: '판단 이유', error: '오류 내용', replied: true, replyCount: 2, reply: '보낸 답글', replyTs: '3.0',
    delegatedTasks: [{ createdSessionId: 'codex:done', delegatedFinished: true }],
  });
  assert.doesNotMatch(JSON.stringify(sent(workflow)), /BODY|SECRET/);
  assert.deepEqual(sent(base), { id: 'm1', status: 'completed', revision: slackCompletionRevision(base), createdAt: base.createdAt, activityAt: base.createdAt, title: '배포 링크 확인 부탁드려요', mention: { teamId: 'T1', channel: 'C1', user: 'U1', ts: '1.1', threadTs: '1.0' } });
});

test('only a sent reply counts as replied', () => {
  const replied = (patch: Partial<SlackWorkflow>) => !!summarizeSlackWorkflow({ ...base, ...patch }).replied;
  assert.equal(replied({ replyTs: '2' }), true);
  assert.equal(replied({ replies: [{ requestKey: 'a', text: 'x', status: 'sent' }] }), true);
  for (const status of ['proposed', 'sending', 'uncertain'] as const) assert.equal(replied({ replies: [{ requestKey: 'a', text: 'x', status }] }), false);
  assert.equal(replied({ reply: 'written, not sent' }), false);
});

test('a long reply is an excerpt that says it was cut; a short one is whole', () => {
  const short = '가'.repeat(SLACK_REPLY_EXCERPT), long = `${short}나`;
  assert.equal(summarizeSlackWorkflow({ ...base, reply: short }).reply, short);
  assert.equal(summarizeSlackWorkflow({ ...base, reply: short }).replyCut, undefined);
  assert.equal(summarizeSlackWorkflow({ ...base, reply: long }).reply, short);
  assert.equal(summarizeSlackWorkflow({ ...base, reply: long }).replyCut, true);
  // An excerpt never ends in half of an emoji, which the page would draw as a broken character.
  const emoji = `${'가'.repeat(SLACK_REPLY_EXCERPT - 1)}👍 끝`;
  assert.equal(summarizeSlackWorkflow({ ...base, reply: emoji }).reply, '가'.repeat(SLACK_REPLY_EXCERPT - 1));
});

test('a title is at most 160 characters of the mention without Slack markup', () => {
  assert.equal(summarizeSlackWorkflow({ ...base, mention: { ...mention, text: `<@U1>  ${'a'.repeat(200)}` } }).title, 'a'.repeat(160));
  assert.equal(summarizeSlackWorkflow({ ...base, mention: { ...mention, text: '<@U1>' } }).title, '');
});

test('activity is the mention or the latest later message the conversation took up', () => {
  const followUp = (status: SlackFollowUp['status'], hour: number): SlackFollowUp => ({ ts: String(hour), user: 'U', text: 't', status, receivedAt: `2026-10-03T0${hour}:00:00.000Z` });
  assert.equal(slackActivityAt(base), base.createdAt);
  assert.equal(slackActivityAt({ ...base, followUps: [followUp('delivered', 1), followUp('skipped', 5), followUp('received', 6), followUp('error', 7)] }), '2026-10-03T01:00:00.000Z');
  for (const status of ['pending', 'delivering', 'uncertain'] as const) assert.equal(slackActivityAt({ ...base, followUps: [followUp(status, 2)] }), '2026-10-03T02:00:00.000Z');
});

test('a status summary keeps the connection, tone and rules as they are', () => {
  const status: SlackPublicStatus = { connected: true, enabled: true, status: 'connected', tone: { guide: 'g', enabled: true, status: 'ready' }, rules: [rule], events: [base] };
  assert.deepEqual(summarizeSlackStatus(status), { ...status, events: [summarizeSlackWorkflow(base)] });
});
