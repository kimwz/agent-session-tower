import test from 'node:test';
import assert from 'node:assert/strict';
import { conditionalRead, slackPost, slackWorkflowReader } from '../../../client/src/slack/slack-reads.js';

type Call = { path: string; init: RequestInit };
/** Replaces fetch; each request waits until the test answers it. */
function requests(t: import('node:test').TestContext) {
  const calls: Array<Call & { answer(status: number, body?: unknown, etag?: string): void }> = [];
  t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit = {}) => new Promise<Response>(resolve => calls.push({ path, init,
    answer: (status, body, etag) => resolve(new Response(body === undefined ? null : JSON.stringify(body), { status, headers: etag ? { ETag: etag } : {} })) })));
  return calls;
}
const sentTag = (call: Call) => (call.init.headers as Record<string, string>)['If-None-Match'];

test('an unchanged answer gives back the same object; a changed one replaces it', async t => {
  const calls = requests(t), read = conditionalRead<{ n: number }>('/api/x');
  const first = read(); assert.equal(sentTag(calls[0]), undefined);
  calls[0].answer(200, { n: 1 }, '"one"');
  const one = await first; assert.deepEqual(one, { n: 1 });
  const same = read(); assert.equal(sentTag(calls[1]), '"one"');
  calls[1].answer(304);
  assert.equal(await same, one);
  const changed = read(); calls[2].answer(200, { n: 2 }, '"two"');
  assert.deepEqual(await changed, { n: 2 });
  void read(); assert.equal(sentTag(calls[3]), '"two"');
});

test('a 304 belongs to the tag its own request sent, whatever another read brought meanwhile', async t => {
  const calls = requests(t), read = conditionalRead<{ n: number }>('/api/x');
  const first = read(); calls[0].answer(200, { n: 1 }, '"one"'); const one = await first;
  const slow = read(), quick = read();
  calls[2].answer(200, { n: 2 }, '"two"'); await quick;
  calls[1].answer(304);
  assert.equal(await slow, one);
});

test('a failure is reported and forgets nothing; an answer without a tag is asked for whole again', async t => {
  const calls = requests(t), read = conditionalRead<{ n: number }>('/api/x');
  const first = read(); calls[0].answer(200, { n: 1 }, '"one"'); await first;
  const failed = read(); calls[1].answer(503, { error: 'Slack 연동을 사용할 수 없습니다.' });
  await assert.rejects(failed, { name: 'ApiError', status: 503, message: 'Slack 연동을 사용할 수 없습니다.' });
  const untagged = read(); assert.equal(sentTag(calls[2]), '"one"');
  calls[2].answer(200, { n: 3 }); await untagged;
  void read(); assert.equal(sentTag(calls[3]), undefined);
});

test('one conversation is read by its ID, and a change asks for no whole overview back', async t => {
  const calls = requests(t);
  void slackWorkflowReader('a b&c')();
  assert.equal(calls[0].path, '/api/slack/event?id=a%20b%26c');
  const post = slackPost('replies/approve', 'token', { workflowId: 'w' });
  assert.equal(calls[1].path, '/api/slack/replies/approve?view=none');
  assert.equal(calls[1].init.method, 'POST'); assert.equal(calls[1].init.body, '{"workflowId":"w"}');
  calls[1].answer(200, { ok: true });
  await post;
});
