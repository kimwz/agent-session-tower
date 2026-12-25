import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { listFirst } from '../../../client/src/app/list-first.js';
import { PageSwitch } from '../../../client/src/todo/PageSwitch.js';
import { isTodoPage } from '../../../client/src/todo/todo-url.js';

/** The start of a page at an address, as the page reads it. */
const starts = (search: string, phone: boolean, monitor = false) => listFirst({ phone, monitor, conversation: new URLSearchParams(search).has('session'), page: isTodoPage(search) ? 'todo' : 'canvas' });

test('a phone starts with the session list unless the address opens something', () => {
  assert.equal(starts('', true), true);
  assert.equal(starts('?layout=board', true), true, 'what the Todo page left behind opens nothing');
  assert.equal(starts('?session=claude%3Aa', true), false);
  assert.equal(starts('?view=todo', true), false);
  assert.equal(starts('?view=todo&session=claude%3Aa', true), false);
  assert.equal(starts('', true, true), false, 'nor over the monitor');
});

test('a wider page never starts with the list over its canvas', () => {
  for (const search of ['', '?session=claude%3Aa', '?view=todo']) assert.equal(starts(search, false), false, search);
});

test('neither page is marked as shown while the list covers the canvas, so the canvas can be chosen', () => {
  assert.doesNotMatch(renderToStaticMarkup(createElement(PageSwitch, { page: null, onChange() {} })), /aria-pressed="true"/);
  assert.equal(renderToStaticMarkup(createElement(PageSwitch, { page: 'canvas', onChange() {} })).match(/aria-pressed="true"/g)?.length, 1);
});
