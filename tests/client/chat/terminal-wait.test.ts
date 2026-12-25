import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TerminalWaitNote } from '../../../client/src/chat/TerminalWaitNote.js';
import { sessionState } from '../../../client/src/common/lib.js';
import { setLanguage } from '../../../client/src/i18n/i18n.js';

const since = '2026-12-25T00:00:00.000Z';
const note = (waits: 'approval' | 'answer', machine?: string) => renderToStaticMarkup(createElement(TerminalWaitNote, { waiting: { for: waits, since }, machine }));

test('the chat of a session that waits in a terminal says it is answered there, and on which computer', () => {
  setLanguage('ko');
  assert.match(note('approval'), /role="status".*승인을 기다리고 있습니다. 이 세션을 연 터미널에서 답해야 합니다\./s);
  assert.match(note('answer'), /답변을 기다리고 있습니다. 이 세션을 연 터미널에서 답해야 합니다\./);
  assert.match(note('answer', 'gpu-box'), /답변을 기다리고 있습니다. gpu-box의 터미널에서 답해야 합니다\./);
  setLanguage('en');
  assert.match(note('approval', 'gpu-box'), /Waiting for your approval. Answer it in its terminal on gpu-box\./);
  setLanguage('ko');
});

test('waiting on the owner says more than being at work, and nothing changes for a session that does not', () => {
  assert.deepEqual(sessionState({ status: 'working', waiting: { for: 'approval', since } }), { key: 'waiting', label: '승인 대기' });
  assert.deepEqual(sessionState({ status: 'working', waiting: { for: 'answer', since } }), { key: 'waiting', label: '응답 대기' });
  assert.deepEqual(sessionState({ status: 'working' }), { key: 'working', label: '작업 중' });
});
