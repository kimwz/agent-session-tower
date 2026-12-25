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
  assert.deepEqual(tab.load().takeDraft('chat'), { prompt: 'half a thought' });
  assert.equal(tab.load().takeDraft('other'), undefined);
  tab.load().dropDraft('chat');
  assert.equal(tab.load().takeDraft('chat'), undefined);
});

test('two tabs keep their own draft of one conversation, whichever wrote last', t => {
  const tick = clock(t), browser = open(), first = browser.tab(), second = browser.tab();
  const one = first.load(), two = second.load();
  one.saveDraft('chat', 'first tab'); tick(1000);
  two.saveDraft('chat', 'second tab'); tick(1000);
  one.saveDraft('chat', 'first tab, longer');
  assert.equal(first.load().takeDraft('chat'), 'first tab, longer');
  assert.equal(second.load().takeDraft('chat'), 'second tab');
});

test('a new tab goes on with the newest draft a closed one left', t => {
  const tick = clock(t), browser = open(), older = browser.tab(), newer = browser.tab();
  older.load().saveDraft('chat', 'older'); tick(1000);
  newer.load().saveDraft('chat', 'newer');
  older.close(); newer.close();
  const next = browser.tab();
  assert.equal(next.load().takeDraft('chat'), 'newer');
  next.load().dropDraft('chat');
  assert.equal(next.load().takeDraft('chat'), undefined, 'and does not turn to the other once that is sent');
  assert.equal(browser.tab().load().takeDraft('chat'), 'older', 'which waits for another tab until its age ends it');
});

test('a tab that is still open puts its draft back when a new tab takes it', () => {
  const browser = open(), writing = browser.tab(), looking = browser.tab();
  const page = writing.load();
  page.onDraftTaken(id => page.returnDraft(id, 'still being written'));
  page.saveDraft('chat', 'still being written');
  const other = looking.load();
  assert.equal(other.takeDraft('chat'), 'still being written');
  other.saveDraft('chat', 'changed in the new tab');
  other.dropDraft('chat');
  assert.equal(looking.load().takeDraft('chat'), undefined, 'text sent from the new tab does not come back to it from the first');
  assert.equal(writing.load().takeDraft('chat'), 'still being written');
});

test('drafts end with their age, their number and their size', t => {
  const tick = clock(t), browser = open(), tab = browser.tab(), page = tab.load();
  page.saveDraft('old', 'x'); tick(MAX_DRAFT_AGE_MS + 1);
  assert.equal(tab.load().takeDraft('old'), undefined);
  assert.equal(browser.local.length, 0, 'an expired draft leaves the browser');
  for (let index = 0; index <= MAX_DRAFTS; index++) { page.saveDraft(`chat-${index}`, index); tick(1); }
  assert.equal(browser.local.length, MAX_DRAFTS);
  assert.equal(page.takeDraft('chat-0'), undefined, 'the oldest made room');
  assert.equal(page.takeDraft(`chat-${MAX_DRAFTS}`), MAX_DRAFTS);
  page.saveDraft('chat-5', 'x'.repeat(MAX_DRAFT_CHARS));
  assert.equal(page.takeDraft('chat-5'), undefined, 'too long to keep, so an older state of it is not kept either');
});

test('without room the oldest other drafts go first, and nothing is thrown when that is not enough', t => {
  const tick = clock(t), browser = open(), page = browser.tab().load();
  page.saveDraft('a', 'x'.repeat(100)); tick(1);
  page.saveDraft('b', 'x'.repeat(100)); tick(1);
  browser.local.room = [...browser.local.entries].reduce((sum, [key, text]) => sum + key.length + text.length, 0);
  page.saveDraft('c', 'x'.repeat(100));
  assert.equal(page.takeDraft('a'), undefined);
  assert.equal(page.takeDraft('b'), 'x'.repeat(100));
  assert.equal(page.takeDraft('c'), 'x'.repeat(100));
  const warned = t.mock.method(console, 'warn', () => {});
  browser.local.room = 10;
  page.saveDraft('d', 'text');
  assert.equal(warned.mock.callCount(), 1);
});

test('damaged entries are cleared, other keys are left alone', () => {
  const browser = open(), tab = browser.tab();
  tab.load().saveDraft('chat', 'fine');
  const [key] = browser.local.entries.keys();
  for (const damaged of ['{', 'null', '{"value":"no time"}']) {
    browser.local.setItem(key!, damaged);
    assert.equal(tab.load().takeDraft('chat'), undefined);
    assert.equal(browser.local.getItem(key!), null);
  }
  browser.local.setItem('agent-session-tower.language', 'ko');
  tab.load().takeDraft('chat');
  assert.equal(browser.local.getItem('agent-session-tower.language'), 'ko');
});
