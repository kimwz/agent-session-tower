import assert from 'node:assert/strict';
import test from 'node:test';
import { questionStates, sendAnswer, settledQuestions, withAsked } from '../../../client/src/chat/chat-questions.js';
import type { AgentQuestion, ChatMessage, Run } from '../../../shared/types.js';
import { answerText, answersNothing } from '../../../shared/questions.js';

const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 0, 0, second)).toISOString();
const colour: AgentQuestion = { title: 'Which colour?', options: ['Red', 'Blue'] }, size: AgentQuestion = { title: 'Which size?' };
const asking = (id: string, second: number, questions = [colour]): ChatMessage => ({ id, callId: id, role: 'assistant', text: 'Which colour?', timestamp: at(second), questions });
const result = (id: string, text: string, second: number): ChatMessage => ({ id: `fco_${id}:result`, callId: id, role: 'tool', toolName: 'result', text, timestamp: at(second) });
const said = (id: string, role: 'user' | 'assistant', text: string, second: number): ChatMessage => ({ id, role, text, timestamp: at(second) });
const run = (id: string, fields: Partial<Run> = {}): Run => ({ id, sessionId: 's', prompt: 'Paint it', status: 'running', createdAt: at(0), startedAt: at(0), output: '', ...fields });
const none = new Set<string>();
const states = (messages: ChatMessage[], runs: Run[] = [], { delivered = new Set<string>(), sending = new Set<string>(), sent = {} as Record<string, string> } = {}) =>
  Object.fromEntries(questionStates('s', messages, runs, delivered, sending, sent));

test('the receipt of a question is not shown as work, and a refused question is a tool call again', () => {
  const plain = [said('u', 'user', 'Paint it', 0), said('a', 'assistant', 'Yes', 1)];
  assert.equal(settledQuestions(plain), plain);
  const messages = [asking('call_1', 1), result('call_1', '{"accepted":true}', 2), result('other', '{"accepted":true}', 3),
    asking('call_2', 4), result('call_2', 'failed to parse function arguments: unknown field `timeout_s`', 5)];
  assert.deepEqual(settledQuestions(messages).map(message => [message.id, message.role, message.toolName, !!message.questions]), [
    ['call_1', 'assistant', undefined, true], ['fco_other:result', 'tool', 'result', false],
    ['call_2', 'tool', 'request_user_input_async', false], ['fco_call_2:result', 'tool', 'result', false]]);
});

test('a question counts as asked by its receipt alone, whatever words refuse it, and before the receipt is there', () => {
  const asked = (receipt?: string) => settledQuestions([asking('call_1', 1), ...(receipt === undefined ? [] : [result('call_1', receipt, 2)])]);
  for (const receipt of ['{"accepted":true}', '{\n  "accepted": true\n}', undefined]) assert.deepEqual(asked(receipt).map(message => !!message.questions), [true], receipt);
  for (const receipt of ['options must contain at least one non-empty answer', 'request_user_input_async is unavailable in this mode', '{"accepted":false}', '']) {
    const [call, why] = asked(receipt);
    assert.deepEqual([call.role, call.toolName, call.text, call.questions], ['tool', 'request_user_input_async', 'Which colour?', undefined], receipt);
    assert.equal(why.text, receipt, 'and why is shown');
  }
});

test('a question asked just now is shown before the history has it, and once when it does', () => {
  const history = [said('u', 'user', 'Paint it', 0), said('a', 'assistant', 'Starting', 5)];
  const live = run('r', { asked: [{ id: 'call_old', askedAt: at(3), questions: [colour] }, { id: 'call_1', askedAt: at(6), questions: [colour, size] }] });
  const { shown } = withAsked(history, [live], none);
  assert.deepEqual(shown.map(message => message.id), ['u', 'a', 'call_1'], 'one older than the loaded page is left to the history');
  assert.deepEqual(shown[2], { id: 'call_1', role: 'assistant', text: 'Which colour?\n- Red\n- Blue\n\nWhich size?', timestamp: at(6), questions: [colour, size] });
  const recorded = [...history, asking('call_1', 6)];
  assert.deepEqual(withAsked(recorded, [live], none).shown, recorded);
  assert.equal(withAsked(history, [run('r')], none).shown, history);
});

test('a question the latest turn asked before the loaded page stands at the end until it is answered', () => {
  const page = [said('w1', 'assistant', 'Working', 50), said('w2', 'assistant', 'Still working', 60)];
  const turn = run('r', { asked: [{ id: 'call_1', askedAt: at(6), questions: [colour, size] }] });
  const shown = (runs: Run[], history = page, delivered = none) => withAsked(history, runs, delivered).shown.map(message => message.id);
  assert.deepEqual(shown([turn]), ['w1', 'w2', 'call_1']);
  const half = run('a1', { prompt: answerText(colour, 'Red'), createdAt: at(55), steering: { targetRunId: 'r' } as Run['steering'] }), rest = run('a2', { ...half, id: 'a2', prompt: answerText(size, 'Large') });
  assert.deepEqual(shown([turn, half]), ['w1', 'w2', 'call_1'], 'one of its questions is still open');
  assert.deepEqual(states([...withAsked(page, [turn, half], none).asked], [turn, half]), { 'call_1:0': { answer: 'Red' } });
  assert.deepEqual(shown([turn, half, rest]), ['w1', 'w2']);
  assert.deepEqual(shown([turn, half, { ...rest, status: 'cancelled', startedAt: undefined }]), ['w1', 'w2', 'call_1']);
  const answered = [page[0], said('u', 'user', answerText(colour, 'Red'), 55), said('u2', 'user', answerText(size, 'Large'), 56), page[1]];
  assert.deepEqual(shown([turn], answered), ['w1', 'u', 'u2', 'w2'], 'answered in the terminal');
  assert.deepEqual(shown([turn, run('next', { startedAt: at(40) })]), ['w1', 'w2'], 'the conversation went on to another turn');
});

test('an answer to a question of an earlier page leaves the next question of the same title open', () => {
  const page = [said('w1', 'assistant', 'Working', 50), asking('call_2', 51, [{ ...colour, options: ['Green', 'White'] }]), said('u', 'user', answerText(colour, 'Red'), 55)];
  const turn = run('r', { asked: [{ id: 'call_1', askedAt: at(6), questions: [colour] }] });
  const { shown, asked } = withAsked(page, [turn], none);
  assert.deepEqual(shown.map(message => message.id), ['w1', 'call_2', 'u'], 'the answered one is left to the history');
  assert.deepEqual(states([...asked], [turn]), { 'call_1:0': { answer: 'Red' } });
  // The answer became a turn of its own, so the question is no longer the latest turn's.
  const answer = run('a1', { prompt: answerText(colour, 'Red'), createdAt: at(55), startedAt: at(55) }), next = withAsked(page, [turn, answer], new Set(['a1']));
  assert.deepEqual(next.shown.map(message => message.id), ['w1', 'call_2', 'u']);
  assert.deepEqual(states([...next.asked], [turn, answer], { delivered: new Set(['a1']) }), { 'call_1:0': { answer: 'Red' } });
});

test('an answer sent again after a usage limit answers once, on its way and in the history', () => {
  const messages = [asking('call_1', 1), asking('call_2', 2, [{ ...colour, options: ['Green', 'White'] }])], text = answerText(colour, 'Red');
  const first = run('a1', { status: 'error', prompt: text, createdAt: at(3), startedAt: at(3) });
  const again = run('a2', { status: 'queued', prompt: text, createdAt: at(4), startedAt: undefined, scheduled: { at: at(90), afterRunId: 'a1', resume: 'limit' } });
  const answered = { 'call_1:0': { answer: 'Red' } };
  assert.deepEqual(states(messages, [first, again]), answered);
  const both = [...messages, said('u1', 'user', text, 3), said('u2', 'user', text, 91)];
  assert.deepEqual(states(both, [first, { ...again, status: 'running' }], { delivered: new Set(['a1', 'a2']) }), answered);
  // Two answers of the owner's in the same words are two answers.
  assert.deepEqual(states([asking('call_1', 1), asking('call_2', 2), ...both.slice(2)]), { 'call_2:0': { answer: 'Red' }, 'call_1:0': { answer: 'Red' } });
});

test('a question that was not asked still shows where a search found it', () => {
  const history = [asking('call_1', 1), result('call_1', '{"accepted":false}', 2)];
  assert.deepEqual(withAsked(history, [], none).shown.map(message => message.role), ['tool', 'tool']);
  assert.deepEqual(withAsked(history, [], none, 'call_1').shown.map(message => [message.role, message.questions]), [['assistant', undefined], ['tool', undefined]]);
});

test('an answer in the history locks only the question it names', () => {
  const messages = [asking('call_1', 1, [colour, size]), said('u1', 'user', 'Go on', 2), said('u2', 'user', answerText(colour, 'Red'), 3)];
  assert.deepEqual(states(messages), { 'call_1:0': { answer: 'Red' } });
  assert.deepEqual(states([said('u0', 'user', answerText(colour, 'Red'), 0), asking('call_1', 1)]), {}, 'said before it was asked');
});

test('a question asked again is answered by what follows it, and the earlier one stays open', () => {
  const messages = [asking('call_1', 1), asking('call_2', 2), said('u', 'user', answerText(colour, 'Blue'), 3)];
  assert.deepEqual(states(messages), { 'call_2:0': { answer: 'Blue' } });
  // The run of that very message is no second answer.
  assert.deepEqual(states(messages, [run('r', { prompt: answerText(colour, 'Blue'), createdAt: at(3) })], { delivered: new Set(['r']) }), { 'call_2:0': { answer: 'Blue' } });
});

test('of two questions in the same words, choosing an option of the earlier locks that one and leaves the later open', () => {
  const again: AgentQuestion = { title: colour.title, options: ['Green', 'White'] };
  const messages = [asking('call_1', 1), asking('call_2', 2, [again])], reply = run('r', { prompt: answerText(colour, 'Red'), createdAt: at(3) });
  assert.deepEqual(states(messages, [reply]), { 'call_1:0': { answer: 'Red' } });
  assert.deepEqual(states([...messages, said('u', 'user', reply.prompt, 3)], [reply, run('r2', { prompt: answerText(again, 'Green'), createdAt: at(4) })], { delivered: new Set(['r']) }),
    { 'call_1:0': { answer: 'Red' }, 'call_2:0': { answer: 'Green' } });
});

test('an answer still waiting to be delivered locks its question, and one that never went out does not', () => {
  const answer = run('answer', { prompt: answerText(colour, 'Red'), status: 'queued', createdAt: at(4), startedAt: undefined });
  assert.deepEqual(states([asking('call_1', 1)], [answer]), { 'call_1:0': { answer: 'Red' } });
  assert.deepEqual(states([asking('call_1', 5)], [answer]), {}, 'sent before it was asked');
  for (const status of ['cancelled', 'error'] as const) {
    assert.equal(answersNothing({ ...answer, status }), true);
    assert.deepEqual(states([asking('call_1', 1)], [{ ...answer, status }], { sent: { 'call_1:0': 'answer' } }), {});
  }
  assert.equal(answersNothing(answer), false);
  assert.equal(answersNothing({ ...answer, status: 'cancelled', startedAt: at(5) }), false, 'the agent had it before it was stopped');
});

test('an answer on its way locks its question, and one Tower took does until the run list shows its run', () => {
  const messages = [asking('call_1', 1, [colour, size])];
  assert.deepEqual(states(messages, [], { sent: { 'call_1:0': 'answer' }, sending: new Set(['s\ncall_1:1', 'other\ncall_1:0']) }), { 'call_1:0': {}, 'call_1:1': { sending: true } });
  assert.deepEqual(states(messages, [run('answer', { prompt: 'Something else' })], { sent: { 'call_1:0': 'answer' } }), {}, 'the list decides');
});

test('an answer sent again after its answer was lost is the same request, on this computer as on another', async t => {
  const ids: string[] = [];
  let lost = true;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    ids.push((init.headers as Record<string, string>)['X-Tower-Request-Id']);
    if (lost) throw new TypeError('Failed to fetch');
    return Response.json({ run: run('answer') });
  });
  for (const sessionId of ['claude:1', `@${'b'.repeat(32)}/claude:1`]) {
    ids.length = 0; lost = true;
    const send = () => sendAnswer(sessionId, 'call_1#0', colour, 'Red', 'token', () => {});
    await assert.rejects(send());
    lost = false;
    await send();
    await send();
    assert.match(ids[0], /^[0-9a-f-]{36}$/, sessionId);
    assert.deepEqual([ids[1] === ids[0], ids[2] === ids[0]], [true, false], sessionId);
  }
});
