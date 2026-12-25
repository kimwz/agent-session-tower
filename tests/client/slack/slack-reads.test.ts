import test from 'node:test';
import assert from 'node:assert/strict';
import { slackPost, slackWorkflowPath } from '../../../client/src/slack/slack-reads.js';

test('one conversation is read by its ID, and a change asks for no whole overview back', async t => {
  const calls: { path: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => { calls.push({ path, init }); return new Response('{"ok":true}'); });
  assert.equal(slackWorkflowPath('a b&c'), '/api/slack/event?id=a%20b%26c');
  await slackPost('replies/approve', 'token', { workflowId: 'w' });
  assert.deepEqual([calls[0]!.path, calls[0]!.init.method, calls[0]!.init.body], ['/api/slack/replies/approve?view=none', 'POST', '{"workflowId":"w"}']);
});
