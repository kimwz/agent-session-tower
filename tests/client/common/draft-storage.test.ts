import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type * as Drafts from '../../../client/src/common/draft-storage.js';
import { MAX_DRAFT_AGE_MS, MAX_DRAFT_CHARS, MAX_DRAFTS } from '../../../client/src/common/draft-storage.js';
import { fakeBrowser } from '../../helpers/browser-tabs.js';

const open = () => fakeBrowser<typeof Drafts>("export * from './common/draft-storage'");
const clock = (t: TestContext) => { t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 25) }); return (ms: number) => t.mock.timers.tick(ms); };

test('a draft is there again after the tab reloads, and gone once dropped', () => {
  const tab = open().tab();
  tab.load().saveDraft('chat', { prompt: 'half a thought' });
  assert.deepEqual(tab.load().readDraft('chat'), { prompt: 'half a thought' });
  assert.equal(tab.load().readDraft('other'), undefined);
  tab.load().dropDraft('chat');
  assert.equal(tab.load().readDraft('chat'), undefined);
});

test('two tabs keep their own draft of one conversation, whichever wrote last, also over plain http', () => {
  const browser = open(), first = browser.tab(), second = browser.tab();
  first.load().saveDraft('chat', 'first tab');
  second.load().saveDraft('chat', 'second tab');
  assert.equal(first.load().readDraft('chat'), 'first tab');
  first.load().saveDraft('chat', 'first tab, longer');
  assert.equal(second.load().readDraft('chat'), 'second tab');
  const copy = browser.duplicate(second);
  copy.load().saveDraft('chat', 'the duplicated tab');
  assert.equal(second.load().readDraft('chat'), 'second tab');
  copy.load().dropDraft('chat');
  assert.deepEqual([copy.load().readDraft('chat'), second.load().readDraft('chat')], [undefined, 'second tab']);
});

test('a new tab goes on with the last-written draft and takes it from nobody', () => {
  const browser = open(), writing = browser.tab();
  writing.load().saveDraft('chat', 'being written');
  const next = browser.tab();
  assert.equal(next.load().readDraft('chat'), 'being written');
  next.load().saveDraft('chat', 'changed in the new tab');
  next.load().dropDraft('chat');
  assert.equal(next.load().readDraft('chat'), undefined);
  assert.equal(writing.load().readDraft('chat'), 'being written');
});

test('dropping a draft takes the shared copy with it only while that is this tab’s', () => {
  const browser = open(), one = browser.tab(), two = browser.tab();
  one.load().saveDraft('chat', 'sent from here');
  two.load().readDraft('chat');
  one.load().dropDraft('chat');
  assert.equal(one.load().readDraft('chat'), undefined, 'another tab having read it brings nothing back');
  one.load().saveDraft('chat', 'one');
  two.load().saveDraft('chat', 'two');
  one.load().dropDraft('chat');
  assert.equal(browser.tab().load().readDraft('chat'), 'two', 'another tab’s words stay for a new one');
});

test('the shared drafts end with their age, their number and their size', t => {
  const tick = clock(t), browser = open(), page = browser.tab().load();
  const elsewhere = () => browser.tab().load();
  page.saveDraft('old', 'x'); tick(MAX_DRAFT_AGE_MS + 1);
  assert.equal(elsewhere().readDraft('old'), undefined);
  assert.equal(browser.local.length, 0, 'an expired draft leaves the browser');
  for (let index = 0; index <= MAX_DRAFTS; index++) { page.saveDraft(`chat-${index}`, index); tick(1); }
  assert.equal(browser.local.length, MAX_DRAFTS);
  assert.equal(elsewhere().readDraft('chat-0'), undefined, 'the oldest made room');
  assert.equal(elsewhere().readDraft(`chat-${MAX_DRAFTS}`), MAX_DRAFTS);
  page.saveDraft('chat-5', 'x'.repeat(MAX_DRAFT_CHARS));
  assert.deepEqual([page.readDraft('chat-5'), elsewhere().readDraft('chat-5')], [undefined, undefined], 'too long to keep, so an older state of it is not kept either');
});

test('without room the oldest other shared drafts go first, and nothing is thrown when nothing can be kept', t => {
  const tick = clock(t), browser = open(), tab = browser.tab(), page = tab.load();
  page.saveDraft('a', 'x'.repeat(100)); tick(1);
  page.saveDraft('b', 'x'.repeat(100)); tick(1);
  browser.local.room = [...browser.local.entries].reduce((sum, [key, text]) => sum + key.length + text.length, 0);
  page.saveDraft('c', 'x'.repeat(100));
  assert.deepEqual(['a', 'b', 'c'].map(id => browser.tab().load().readDraft(id)), [undefined, 'x'.repeat(100), 'x'.repeat(100)]);
  const warned = t.mock.method(console, 'warn', () => {});
  browser.local.room = 10;
  page.saveDraft('d', 'text');
  assert.equal(warned.mock.callCount(), 0, 'the tab’s own copy is enough for its reload');
  tab.session.room = 10;
  page.saveDraft('b', 'later words');
  assert.equal(tab.session.getItem('agent-session-tower.draft:b'), null, 'no earlier state is left to pass for the current one');
  assert.equal(warned.mock.callCount(), 1);
});

test('damaged entries count as none, and other keys are left alone', () => {
  const browser = open(), tab = browser.tab(), key = 'agent-session-tower.draft:chat';
  browser.local.setItem('agent-session-tower.language', 'ko');
  for (const damaged of ['{', 'null', '{"value":"no time"}']) {
    tab.session.setItem(key, damaged); browser.local.setItem(key, damaged);
    assert.equal(tab.load().readDraft('chat'), undefined);
    assert.equal(browser.local.getItem(key), null);
  }
  tab.load().saveDraft('chat', 'fine');
  tab.load().clearDrafts();
  assert.deepEqual([[...browser.local.entries.keys()], tab.session.length], [['agent-session-tower.language'], 0]);
});
