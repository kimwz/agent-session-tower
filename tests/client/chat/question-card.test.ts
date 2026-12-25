import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h } from 'react';
import { FakeStorage } from '../../helpers/browser-tabs.js';
import { mountRoot } from '../../helpers/mini-dom.js';
import { until } from '../../helpers/until.js';
import type { AgentQuestion, ChatMessage, Run } from '../../../shared/types.js';

const page = await mountRoot();
Object.assign(globalThis, { localStorage: new FakeStorage(), sessionStorage: new FakeStorage(), location: new URL('http://tower.test/') });
const { ChatTranscript } = await import('../../../client/src/chat/ChatTranscript.js');
const { QuestionAnswers } = await import('../../../client/src/chat/QuestionCard.js');
const { setComposerDraft, getComposerState } = await import('../../../client/src/chat/chat-drafts.js');
const { setLanguage } = await import('../../../client/src/i18n/i18n.js');
setLanguage('ko');

const colour: AgentQuestion = { title: 'Which <b>colour</b>?', options: ['Red', 'Blue'] }, size: AgentQuestion = { title: 'Which size?' };
const asking = (id: string): ChatMessage => ({ id, callId: id, role: 'assistant', text: 'unused', timestamp: '2026-12-20T00:00:01.000Z', questions: [colour, size] });

function chat(t: TestContext, sessionId: string, messages: ChatMessage[], respond: () => Response | Promise<Response>) {
  const requests: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [], errors: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return respond();
  });
  const show = (options: { runs?: Run[]; disabled?: boolean } = {}) => page.render(h(QuestionAnswers, { key: sessionId, sessionId, token: 'token', disabled: options.disabled ?? false, messages, runs: options.runs ?? [],
    delivered: new Set<string>(), onError: (error: string) => { errors.push(error); }, onSent: () => {}, children: h(ChatTranscript, { messages, provider: 'codex' }) }));
  return { requests, errors, show };
}
const button = (label: string) => page.find('button').find(item => [item.children].flat(3).some(child => child?.props?.children === label));
const accepted = (id: string) => Response.json({ run: { id } }, { status: 202 });
const sentOnce = (show: () => Promise<void>) => until(async () => { await show(); return /답을 보냈습니다/.test(page.text()); });

test('one tap sends the answer as an ordinary message with the composer\'s choices, and locks only that question', async t => {
  const id = 'codex:tap';
  setComposerDraft(id, { prompt: 'unsent words', attachments: [], model: 'gpt-x', effort: 'high' });
  let release!: () => void;
  const answered = new Promise<Response>(resolve => { release = () => resolve(accepted('run-1')); });
  const f = chat(t, id, [asking('call_1')], () => answered);
  await f.show();
  assert.match(page.text(), /Which <b>colour<\/b>\?/, 'plain text');
  const red = button('Red')!;
  await page.fire(red, 'onClick'); await page.fire(red, 'onClick');
  assert.equal(button('Blue')!.disabled, true, 'locked while it is sent');
  assert.equal(page.find('input').length, 1);
  assert.ok(!page.find('input')[0].disabled, 'the other question stays open');
  release();
  await sentOnce(f.show);
  assert.equal(f.requests[0].url, `/api/sessions/${encodeURIComponent(id)}/messages`);
  assert.deepEqual(f.requests[0].body, { prompt: '"Which <b>colour</b>?" → "Red"', model: 'gpt-x', effort: 'high' });
  assert.equal(f.requests.length, 1, 'tapped twice, sent once');
  assert.equal(getComposerState(id).draft.prompt, 'unsent words');
  assert.deepEqual([button('Red')!.disabled, button('Blue')!.disabled], [true, true]);
});

test('a question shows its links, and a written answer goes out as it was written', async t => {
  const linked: AgentQuestion = { title: 'Did you approve it on [the **device** page](https://device.test/auth?code=QW)?' };
  const f = chat(t, 'codex:linked', [{ ...asking('call_1'), questions: [linked] }], () => accepted('run-1'));
  await f.show();
  assert.equal(page.find('a')[0].href, 'https://device.test/auth?code=QW');
  await page.fire(page.find('input')[0], 'onChange', { target: { value: '  Report  Final.pdf ' } });
  await page.fire(page.find('form')[0], 'onSubmit', { preventDefault() {} });
  await until(() => f.requests.length === 1);
  assert.deepEqual(f.requests[0].body, { prompt: `"${linked.title}" → "Report  Final.pdf"` });
});

test('a question without options takes a written answer', async t => {
  const f = chat(t, 'codex:write', [{ ...asking('call_1'), questions: [size] }], () => accepted('run-1'));
  await f.show();
  await page.fire(page.find('input')[0], 'onChange', { target: { value: '  Large ' } });
  await page.fire(page.find('form')[0], 'onSubmit', { preventDefault() {} });
  await until(() => f.requests.length === 1);
  assert.deepEqual(f.requests[0].body, { prompt: '"Which size?" → "Large"' });
});

test('an answer that was refused says why and can be tried again; one whose run never started opens the question again', async t => {
  let refuse = true;
  const f = chat(t, 'codex:retry', [asking('call_1')], () => refuse ? Response.json({ error: 'The queue is full.' }, { status: 409 }) : accepted('run-2'));
  await f.show();
  await page.fire(button('Red')!, 'onClick');
  await until(() => f.errors.includes('The queue is full.'));
  assert.equal(button('Red')!.disabled, false);
  refuse = false;
  await page.fire(button('Red')!, 'onClick');
  await sentOnce(f.show);
  const stopped: Run = { id: 'run-2', sessionId: 'codex:retry', prompt: '"Which <b>colour</b>?" → "Red"', status: 'cancelled', createdAt: '2026-12-20T00:00:02.000Z', output: '' };
  await f.show({ runs: [stopped] });
  assert.equal(button('Red')!.disabled, false);
  await f.show();
  assert.equal(button('Red')!.disabled, false, 'also once that run is listed no more');
});

test('an answer stopped before it went out while its conversation was closed leaves the question open', async t => {
  const f = chat(t, 'codex:closed', [asking('call_1')], () => accepted('run-3'));
  await f.show();
  await page.fire(button('Blue')!, 'onClick');
  await sentOnce(f.show);
  await page.render(null);
  await f.show();
  assert.equal(button('Blue')!.disabled, false);
  assert.deepEqual([...(localStorage as unknown as FakeStorage).entries.values()].filter(value => value.includes('call_1')), [], 'and nothing of it is kept in the browser');
});

test('an answer still on its way is known where its conversation is opened again', async t => {
  let release!: () => void;
  const answered = new Promise<Response>(resolve => { release = () => resolve(accepted('run-4')); });
  const f = chat(t, 'codex:reopened', [asking('call_1')], () => answered);
  await f.show();
  await page.fire(button('Blue')!, 'onClick');
  await page.render(null);
  await f.show();
  assert.equal(button('Blue')!.disabled, true);
  assert.match(page.text(), /답을 보내는 중/);
  release();
  await until(async () => { await f.show(); return !/답을 보내는 중/.test(page.text()); });
});

test('an answer that fails leaves another that was sent meanwhile as it is', async t => {
  let fail!: () => void;
  const failed = new Promise<Response>(resolve => { fail = () => resolve(Response.json({ error: 'The queue is full.' }, { status: 409 })); });
  const f = chat(t, 'codex:two', [asking('call_1')], () => f.requests.length === 1 ? failed : accepted('run-5'));
  await f.show();
  await page.fire(button('Red')!, 'onClick');
  await page.fire(page.find('input')[0], 'onChange', { target: { value: 'Large' } });
  await page.fire(page.find('form')[0], 'onSubmit', { preventDefault() {} });
  await sentOnce(f.show);
  fail();
  await until(() => f.errors.includes('The queue is full.'));
  await f.show();
  assert.equal(button('Red')!.disabled, false, 'the failed one can be answered again');
  assert.equal(page.find('input').length, 0, 'the other one stays answered');
});

test('a conversation that takes no message shows its questions only', async t => {
  const f = chat(t, 'codex:closed-to-messages', [asking('call_1')], () => accepted('run-6'));
  await f.show();
  assert.equal(button('Red')!.disabled, false);
  await f.show({ disabled: true });
  assert.equal(button('Red')!.disabled, true);
  assert.equal(page.find('input').length, 0);
});
