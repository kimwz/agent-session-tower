import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Message } from '../../../client/src/chat/Message.js';
import { BEFORE_PAGE, pinnedMessageId } from '../../../client/src/chat/PinnedPrompt.js';
import { ChatTranscript } from '../../../client/src/chat/ChatTranscript.js';
import { getLanguage, setLanguage } from '../../../client/src/i18n/i18n.js';
import type { ChatMessage } from '../../../shared/types.js';

/** A chat whose messages, and buttons to load more, sit at given offsets below its top while it is scrolled by `scroll`. */
function chat(messages: Array<{ id: string; top: number; height: number }>, scroll: number, buttons: Array<{ top: number; height: number }> = []) {
  const box = (top: number, height: number) => ({ top: top - scroll, bottom: top - scroll + height });
  return {
    getBoundingClientRect: () => box(scroll, 600),
    querySelectorAll: (selector: string) => selector === '.load-older' ? buttons.map(button => ({ getBoundingClientRect: () => box(button.top, button.height) }))
      : messages.map(message => ({ dataset: { userMessage: message.id }, getBoundingClientRect: () => box(message.top, message.height) })),
  } as unknown as HTMLElement;
}

test('the message pinned at the top is your last one that has gone out of sight above what you are reading', () => {
  const messages = [{ id: 'first', top: 0, height: 80 }, { id: 'second', top: 2000, height: 80 }];
  assert.equal(pinnedMessageId(chat(messages, 0)), undefined, 'nothing is pinned while the message itself shows');
  assert.equal(pinnedMessageId(chat(messages, 30)), undefined, 'a message still readable below the pinned strip is not pinned');
  assert.equal(pinnedMessageId(chat(messages, 60)), 'first', 'one showing only under the strip is');
  assert.equal(pinnedMessageId(chat(messages, 500)), 'first');
  assert.equal(pinnedMessageId(chat(messages, 1950)), 'first', 'until the next message reaches the strip');
  assert.equal(pinnedMessageId(chat(messages, 1970)), undefined, 'the next message in the strip is never covered by the one before it');
  assert.equal(pinnedMessageId(chat(messages, 1988)), undefined, 'where going back to a message puts it, the bar gives way');
  assert.equal(pinnedMessageId(chat(messages, 5000)), 'second');
  assert.equal(pinnedMessageId(chat([], 5000)), undefined);
});

test('what the loaded page starts with is pinned to your message from before the page', () => {
  const messages = [{ id: 'later', top: 3000, height: 80 }];
  assert.equal(pinnedMessageId(chat(messages, 500), true), BEFORE_PAGE);
  assert.equal(pinnedMessageId(chat([], 500), true), BEFORE_PAGE, 'a page of work alone still has its message');
  assert.equal(pinnedMessageId(chat(messages, 2990), true), undefined, 'not over a message of yours on the page');
  assert.equal(pinnedMessageId(chat(messages, 500), false), undefined, 'nothing when the page starts the conversation');
});

test('given how far the opened message reaches, the bar gives way while a button that loads more of the conversation is that near', () => {
  const messages = [{ id: 'later', top: 3000, height: 80 }], older = [{ top: 48, height: 40 }, { top: 5000, height: 40 }], reach = 400;
  for (const scroll of [0, 30, 87]) assert.equal(pinnedMessageId(chat(messages, scroll, older), true, reach), undefined, `scrolled by ${scroll}`);
  assert.equal(pinnedMessageId(chat(messages, 88, older), true, reach), BEFORE_PAGE, 'back once the button is out of sight');
  assert.equal(pinnedMessageId(chat(messages, 4600, older), true, reach), 'later', 'one below the opened message is left free');
  assert.equal(pinnedMessageId(chat(messages, 4601, older), true, reach), undefined, 'one it would lie over is not');
  assert.equal(pinnedMessageId(chat(messages, 30, older), true), BEFORE_PAGE, 'a wider page keeps its bar');
});

test('your messages are marked for pinning, and a background task notice is labelled as one', () => {
  const language = getLanguage();
  try {
    setLanguage('ko');
    const user: ChatMessage = { id: 'u1', role: 'user', text: 'Fix the build', timestamp: '2026-09-24T00:00:00.000Z' };
    assert.match(renderToStaticMarkup(createElement(Message, { message: user })), /data-user-message="u1"/);
    const agent: ChatMessage = { ...user, id: 'a1', role: 'assistant' };
    assert.doesNotMatch(renderToStaticMarkup(createElement(Message, { message: agent })), /data-user-message/);
    const notice: ChatMessage = { id: 'n1', role: 'system', toolName: 'Background task', text: '**completed** · Checks finished', timestamp: user.timestamp };
    assert.match(renderToStaticMarkup(createElement(Message, { message: notice })), /백그라운드 작업/);
    // Native tool names stay exactly as the agent's tools are called.
    for (const toolName of ['Edit', 'Agent', 'Cron']) {
      assert.match(renderToStaticMarkup(createElement(Message, { message: { ...notice, id: toolName, role: 'tool', toolName } })), new RegExp(`<strong>${toolName}</strong>`));
    }
  } finally { setLanguage(language); }
});

test('a notice an older worker still sends as your message reads as a notice, and notices alone are labelled as such', () => {
  const language = getLanguage();
  try {
    setLanguage('ko');
    const at = '2026-09-24T00:00:00.000Z';
    const raw = '<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command "deploy" failed</summary>\n</task-notification>';
    const html = renderToStaticMarkup(createElement(ChatTranscript, { provider: 'claude', messages: [
      { id: 'a1', role: 'assistant', text: 'Working on it', timestamp: at },
      { id: 'n1', role: 'user', text: raw, timestamp: at },
      { id: 'a2', role: 'assistant', text: 'Done', timestamp: at },
    ] }));
    assert.doesNotMatch(html, /data-user-message/);
    assert.doesNotMatch(html, /task-notification/);
    assert.match(html, /<strong>백그라운드 작업<\/strong>/, 'a group of notices alone is named for them');
    const codex = renderToStaticMarkup(createElement(ChatTranscript, { provider: 'codex', messages: [{ id: 'c1', role: 'user', text: `${raw}\n\nWhy did this fail?`, timestamp: at }] }));
    assert.match(codex, /data-user-message="c1"/, 'a Codex message is what you wrote, however it starts');
    assert.match(codex, /Why did this fail/);
  } finally { setLanguage(language); }
});
