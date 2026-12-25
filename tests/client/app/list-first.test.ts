import test from 'node:test';
import assert from 'node:assert/strict';
import { listAfterPage, listFirst, pageInView } from '../../../client/src/app/list-first.js';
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

test('only a phone\'s open list covers the canvas, which is then not the page in view', () => {
  assert.equal(pageInView({ phone: true, listOpen: true, page: 'canvas' }), null);
  assert.equal(pageInView({ phone: true, listOpen: false, page: 'canvas' }), 'canvas');
  assert.equal(pageInView({ phone: false, listOpen: true, page: 'canvas' }), 'canvas', 'beside its list the canvas shows');
  for (const listOpen of [true, false]) assert.equal(pageInView({ phone: true, listOpen, page: 'todo' }), 'todo', 'the Todo page has no session list');
});

test('choosing the canvas on a phone takes the list off it, however it was opened', () => {
  for (const list of [undefined, true, false]) {
    assert.equal(listAfterPage('canvas', true, list), false);
    assert.equal(listAfterPage('todo', true, list), list, 'the todos leave the list as it was');
    assert.equal(listAfterPage('canvas', false, list), list, 'a wider page keeps its own list');
  }
});
