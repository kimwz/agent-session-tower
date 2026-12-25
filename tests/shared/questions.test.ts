import assert from 'node:assert/strict';
import test from 'node:test';
import { agentQuestions, answerText, answerTo, MAX_OPTIONS, MAX_QUESTIONS, MAX_TEXT_CHARS, questionId, questionsText, takeAnswered } from '../../shared/questions.js';

test('questions are read from untrusted values, and only whole ones are kept', () => {
  assert.deepEqual(agentQuestions([{ title: 'Which\r\ncolour?', options: ['Red', 'Blue'] }, { title: 'Anything else?', options: null }]),
    [{ title: 'Which\ncolour?', options: ['Red', 'Blue'] }, { title: 'Anything else?' }]);
  assert.deepEqual(agentQuestions([{ title: ' ' }, { options: ['Red'] }, null, 'text', { title: 'Kept\u0007?', options: ['', 3, 'Red', 'Red'] }]), [{ title: 'Kept?', options: ['Red'] }]);
  for (const nothing of [undefined, null, {}, 'Which?', [], [{ title: '' }]]) assert.equal(agentQuestions(nothing), undefined);
});

test('the number of questions and options and the length of their text are limited', () => {
  const questions = agentQuestions(Array.from({ length: MAX_QUESTIONS + 5 }, (_, index) => ({ title: `${index} ${'t'.repeat(MAX_TEXT_CHARS)}`,
    options: Array.from({ length: MAX_OPTIONS + 5 }, (_, option) => `${option} ${'o'.repeat(MAX_TEXT_CHARS)}`) })))!;
  assert.equal(questions.length, MAX_QUESTIONS);
  for (const question of questions) {
    assert.equal(question.title.length, MAX_TEXT_CHARS);
    assert.ok(question.title.endsWith('…'));
    assert.equal(question.options!.length, MAX_OPTIONS);
    assert.ok(question.options!.every(option => option.length === MAX_TEXT_CHARS && option.endsWith('…')));
  }
});

test('long options that differ only at the end stay as they were written', () => {
  const folder = `/work/${'nested/'.repeat(100)}`, options = [`${folder}a.ts`, `${folder}b.ts`];
  assert.deepEqual(agentQuestions([{ title: 'Which file?', options: [...options, options[0]] }]), [{ title: 'Which file?', options }]);
});

test('questions read as text the way Codex writes them, and each has an ID of its own', () => {
  assert.equal(questionsText([{ title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Anything else?' }]), 'Which colour?\n- Red\n- Blue\n\nAnything else?');
  assert.equal(questionId('call_1', 1), 'call_1:1');
});

test('an answer names its question, and only that question finds it', () => {
  const colour = { title: 'Which "main"\ncolour?', options: ['Red'] }, size = { title: 'Which size?' };
  const text = answerText(colour, 'Red');
  assert.equal(text, '"Which "main"\ncolour?" → "Red"');
  assert.equal(answerTo(colour, text), 'Red');
  assert.equal(answerTo(size, text), undefined);
  assert.equal(answerTo(colour, 'I like red.'), undefined);
  const both = `${answerText(colour, 'the "warm" one')}\r\n${answerText(size, 'Large')}`;
  assert.equal(answerTo(colour, both), 'the "warm" one');
  assert.equal(answerTo(size, both), 'Large');
});

test('of questions in the same words, an answer is for the latest that offers it, else for the latest', () => {
  const item = (id: string, title: string, options?: string[]) => ({ id, question: { title, ...(options ? { options } : {}) } });
  const branch = 'Which branch?', asked = () => [item('first', branch, ['main', 'dev']), item('second', branch, ['release', 'main']), item('third', branch, ['staging']), item('other', 'Which size?')];
  const taken = (answer: string) => { const open = asked(); return [takeAnswered(open, answerText({ title: branch }, answer)).map(({ item, answer }) => [item.id, answer]), open.map(item => item.id)]; };
  assert.deepEqual(taken('dev'), [[['first', 'dev']], ['second', 'third', 'other']]);
  assert.deepEqual(taken('main'), [[['second', 'main']], ['first', 'third', 'other']]);
  assert.deepEqual(taken('my own'), [[['third', 'my own']], ['first', 'second', 'other']]);
  const open = asked();
  assert.deepEqual(takeAnswered(open, 'dev'), []); assert.equal(open.length, 4);
});
