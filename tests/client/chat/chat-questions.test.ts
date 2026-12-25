import assert from 'node:assert/strict';
import test from 'node:test';
import { questionStates, settledQuestions, withAsked } from '../../../client/src/chat/chat-questions.js';
import type { AgentQuestion, ChatMessage, Run } from '../../../shared/types.js';
import { answerText, unsentAnswer } from '../../../shared/questions.js';

const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 0, 0, second)).toISOString();
const colour: AgentQuestion = { title: 'Which colour?', options: ['Red', 'Blue'] }, size: AgentQuestion = { title: 'Which size?' };
const asking = (id: string, second: number, questions = [colour]): ChatMessage => ({ id, callId: id, role: 'assistant', text: 'Which colour?', timestamp: at(second), questions });
const result = (id: string, text: string, second: number): ChatMessage => ({ id: `fco_${id}:result`, callId: id, role: 'tool', toolName: 'result', text, timestamp: at(second) });
const said = (id: string, role: 'user' | 'assistant', text: string, second: number): ChatMessage => ({ id, role, text, timestamp: at(second) });
const run = (id: string, fields: Partial<Run> = {}): Run => ({ id, sessionId: 's', prompt: 'Paint it', status: 'running', createdAt: at(0), startedAt: at(0), output: '', ...fields });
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
  const shown = withAsked(history, [live]);
  assert.deepEqual(shown.map(message => message.id), ['u', 'a', 'call_1'], 'one older than the loaded page is left to the history');
  assert.deepEqual(shown[2], { id: 'call_1', role: 'assistant', text: 'Which colour?\n- Red\n- Blue\n\nWhich size?', timestamp: at(6), questions: [colour, size] });
  const recorded = [...history, asking('call_1', 6)];
  assert.equal(withAsked(recorded, [live]), recorded);
  assert.equal(withAsked(history, [run('r')]), history);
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

test('an answer still waiting to be delivered locks its question, and one that never went out does not', () => {
  const answer = run('answer', { prompt: answerText(colour, 'Red'), status: 'queued', createdAt: at(4), startedAt: undefined });
  assert.deepEqual(states([asking('call_1', 1)], [answer]), { 'call_1:0': { answer: 'Red' } });
  assert.deepEqual(states([asking('call_1', 5)], [answer]), {}, 'sent before it was asked');
  for (const status of ['cancelled', 'error'] as const) {
    assert.equal(unsentAnswer({ ...answer, status }), true);
    assert.deepEqual(states([asking('call_1', 1)], [{ ...answer, status }], { sent: { 'call_1:0': 'answer' } }), {});
  }
  assert.equal(unsentAnswer(answer), false);
  assert.equal(unsentAnswer({ ...answer, status: 'cancelled', startedAt: at(5) }), false, 'the agent had it before it was stopped');
});

test('an answer on its way locks its question, and one Tower took does until the run list shows its run', () => {
  const messages = [asking('call_1', 1, [colour, size])];
  assert.deepEqual(states(messages, [], { sent: { 'call_1:0': 'answer' }, sending: new Set(['s\ncall_1:1', 'other\ncall_1:0']) }), { 'call_1:0': {}, 'call_1:1': { sending: true } });
  assert.deepEqual(states(messages, [run('answer', { prompt: 'Something else' })], { sent: { 'call_1:0': 'answer' } }), {}, 'the list decides');
});
