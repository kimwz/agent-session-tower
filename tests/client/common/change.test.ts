import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { sendAction, sendChange } from '../../../client/src/common/change.js';

const NODE = 'a'.repeat(32), ID = 'X-Tower-Request-Id';
interface Failure { status: number; disposition?: string }
/** What the server answers, one send after another; `ids` are the request IDs it got. */
function server(t: TestContext) {
  const sent: { path: string; init: RequestInit }[] = [], answers: Array<Failure | 'ok'> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    sent.push({ path, init });
    const answer = answers.shift() ?? 'ok';
    return answer === 'ok' ? new Response('{"ok":true}') : new Response(JSON.stringify({ error: 'no', ...(answer.disposition ? { disposition: answer.disposition } : {}) }), { status: answer.status });
  });
  return { sent, answers, ids: () => sent.map(item => (item.init.headers as Record<string, string>)[ID]) };
}

test('a change goes where it is meant for, with the page’s token, and names no request here', async t => {
  const { sent, ids } = server(t);
  assert.deepEqual(await sendChange('/api/x', 'token', { a: 1 }, { once: 'x' }), { ok: true });
  await sendChange('/api/x', 'token', undefined, { node: NODE });
  assert.deepEqual(sent.map(item => [item.path, item.init.method, item.init.body, (item.init.headers as Record<string, string>)['X-Agent-Monitor-Token']]),
    [['/api/x', 'POST', '{"a":1}', 'token'], [`/api/nodes/${NODE}/x`, 'POST', '{}', 'token']]);
  assert.deepEqual(ids(), [undefined, undefined]);
});

const uncertain = { status: 502, disposition: 'uncertain' }, refused = { status: 503, disposition: 'not-admitted' }, unknownThere = { status: 409, disposition: 'uncertain' };
for (const [name, failures, keeps] of [
  ['refused before it ran', [refused], false],
  ['refused as wrong', [{ status: 400 }], false],
  ['lost on the way', [uncertain], true],
  ['failed without a word', [{ status: 500 }], true],
  ['one that computer cannot tell about', [unknownThere], false],
  ['lost, then refused', [uncertain, refused], true],
  ['lost, then one that computer cannot tell about', [uncertain, unknownThere], false],
] as const) test(`a change on another computer that was ${name} is sent again as ${keeps ? 'the same request' : 'a new one'}`, async t => {
  const { answers, ids } = server(t), body = { name }, once = `x:${name}`;
  answers.push(...failures);
  for (const { status } of failures) await assert.rejects(sendChange('/api/x', 'token', body, { node: NODE, once }), { status });
  await sendChange('/api/x', 'token', body, { node: NODE, once });
  const sent = ids();
  assert.ok(sent.every(Boolean));
  assert.equal(sent.at(-1) === sent[0], keeps);
  await sendChange('/api/x', 'token', body, { node: NODE, once });
  assert.notEqual(ids().at(-1), sent.at(-1), 'once it went through, the next is a new one');
});

test('a changed body is a new request, and what is asked of two computers never shares one', async t => {
  const { answers, ids } = server(t);
  answers.push(uncertain, uncertain, uncertain);
  for (const [node, body] of [[NODE, { a: 1 }], [NODE, { a: 2 }], ['b'.repeat(32), { a: 2 }]] as const) await assert.rejects(sendChange('/api/x', 'token', body, { node, once: 'same' }));
  assert.equal(new Set(ids()).size, 3);
});

test('an action goes to the computer its conversation or run is on, by the path both computers match, and names a request there only when it starts work', async t => {
  const { sent, ids } = server(t);
  await sendAction('sessions.setTitle', 'codex:a/b', 'token', { title: 'x' });
  await sendAction('runs.answerApproval', `@${NODE}/run-1`, 'token', { decision: 'allow' }, 'item/1');
  await sendAction('sessions.compact', 'codex:a', 'token');
  await sendAction('sessions.cancelCompaction', `@${NODE}/codex:a`, 'token');
  for (let press = 0; press < 2; press++) await sendAction('sessions.compact', `@${NODE}/codex:a`, 'token');
  assert.deepEqual(sent.map(item => [item.path, item.init.method, item.init.body]), [['/api/sessions/codex%3Aa%2Fb/title', 'POST', '{"title":"x"}'], [`/api/nodes/${NODE}/runs/run-1/approvals/item%2F1`, 'POST', '{"decision":"allow"}'],
    ['/api/sessions/codex%3Aa/compaction', 'POST', '{}'], [`/api/nodes/${NODE}/sessions/codex%3Aa/compaction/cancel`, 'POST', '{}'], ...Array(2).fill([`/api/nodes/${NODE}/sessions/codex%3Aa/compaction`, 'POST', '{}'])]);
  assert.ok(sent.every(item => (item.init.headers as Record<string, string>)['X-Agent-Monitor-Token'] === 'token'));
  assert.deepEqual(ids().slice(0, 4), [undefined, undefined, undefined, undefined]);
  const [first, second] = ids().slice(4);
  assert.ok(first && second && first !== second, 'each press is a request of its own');
});
