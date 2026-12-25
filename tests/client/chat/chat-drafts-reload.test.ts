import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Run } from '../../../shared/types.js';
import type * as ChatDrafts from '../../../client/src/chat/chat-drafts.js';
import type { restoredNotice } from '../../../client/src/chat/chat-drafts.js';
import { MAX_DRAFT_AGE_MS } from '../../../client/src/common/draft-storage.js';
import { RestoredDraft } from '../../../client/src/chat/RestoredDraft.js';
import { setLanguage } from '../../../client/src/i18n/i18n.js';
import { fakeBrowser } from '../../helpers/browser-tabs.js';

type Page = typeof ChatDrafts;
const open = () => fakeBrowser<Page>("export * from './chat/chat-drafts'");
const B = 'b'.repeat(32), HERE = 'claude:1', THERE = `@${B}/claude:1`;
const at = Date.UTC(2026, 11, 25);
const clock = (t: TestContext) => { t.mock.timers.enable({ apis: ['Date'], now: at }); return (ms: number) => t.mock.timers.tick(ms); };
const time = (seconds: number) => new Date(at + seconds * 1000).toISOString();
const run = (sessionId: string, prompt: string, createdAt: string, extra: Partial<Run> = {}): Run => ({ id: `run-${createdAt}`, sessionId, prompt, status: 'running', createdAt, output: '', ...extra }) as Run;
/** One picked on this device: a reload cannot bring it back. */
const file = { key: 'f', name: 'plan.pdf', mimeType: 'application/pdf', size: 10 };
/** A page showing one conversation. */
const show = (page: Page, id: string) => { page.subscribeComposer(id, () => {}); return page.getComposerState(id); };
/** What the chat panel does up to the moment the request leaves; the page is then gone, or `answer` settles it. */
function send(page: Page, id: string, runs: Run[] = [], answer?: 'accepted' | { status?: number; disposition?: string }) {
  const submitted = page.startComposerSend(id)!;
  const headers = page.sendingHeaders(id, submitted, JSON.stringify({ prompt: submitted.prompt.trim(), model: submitted.model }), runs, {});
  if (answer === 'accepted') page.finishComposerSend(id, submitted);
  else if (answer) page.finishComposerSend(id, submitted, 'failed', answer);
  return headers['X-Tower-Request-Id'];
}

test('the words, model and effort of a conversation are there again after a reload, until sent or emptied', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(HERE, { prompt: 'half a thought', attachments: [], model: 'opus', effort: 'high' });
  page.setComposerDraft('claude:2', { prompt: 'another', attachments: [] });
  const after = tab.load(), state = show(after, HERE);
  assert.deepEqual(state.draft, { prompt: 'half a thought', attachments: [], model: 'opus', effort: 'high' });
  assert.equal(after.restoredNotice(HERE, state), undefined, 'nothing is missing, so nothing is said');
  after.setComposerDraft(HERE, { prompt: '', attachments: [] });
  show(after, 'claude:2');
  send(after, 'claude:2', [], 'accepted');
  const last = tab.load();
  assert.deepEqual([show(last, HERE).draft.prompt, show(last, 'claude:2').draft.prompt], ['', '']);
});

test('attached files are not kept, and the composer names them until the owner closes the note or empties it', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(HERE, { prompt: 'read this', attachments: [file] });
  let after = tab.load(), state = show(after, HERE);
  assert.deepEqual([state.draft.attachments, after.restoredNotice(HERE, state)], [[], { files: ['plan.pdf'] }]);
  after.setComposerDraft(HERE, { ...state.draft, prompt: 'read this now' });
  after = tab.load(); state = show(after, HERE);
  assert.deepEqual(after.restoredNotice(HERE, state)?.files, ['plan.pdf'], 'a second reload still says so');
  after.dismissRestoredNotice(HERE);
  assert.equal(after.restoredNotice(HERE, after.getComposerState(HERE)), undefined);
  after = tab.load();
  assert.equal(after.restoredNotice(HERE, show(after, HERE)), undefined);
  page.setComposerDraft(HERE, { prompt: '', attachments: [file] });
  after = tab.load(); show(after, HERE);
  after.setComposerDraft(HERE, { prompt: 'x', attachments: [] });
  after.setComposerDraft(HERE, { prompt: '', attachments: [] });
  assert.equal(after.restoredNotice(HERE, after.getComposerState(HERE)), undefined);
});

test('a file the computer already has comes back with the words, and a request that went with it is still known', () => {
  const tab = open().tab(), page = tab.load(), saved = { key: 'saved:s', attachmentId: 's', name: 'shot.png', mimeType: 'image/png', size: 5 };
  page.setComposerDraft(HERE, { prompt: 'read these', attachments: [saved, file] });
  send(page, HERE);
  const after = tab.load(), state = show(after, HERE);
  assert.deepEqual(state.draft.attachments, [saved]);
  assert.deepEqual(after.restoredNotice(HERE, state), { files: ['plan.pdf'], sent: 'unknown' });
  after.setComposerDraft(HERE, { prompt: '', attachments: [saved] });
  assert.deepEqual(show(tab.load(), HERE).draft.attachments, [saved], 'also without a word');
});

test('a request to a joined computer cut off by a reload is the same request when sent again unchanged', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [], model: 'opus' });
  const first = send(page, THERE);
  const after = tab.load(), state = show(after, THERE);
  assert.equal(state.stage, undefined, 'it can be sent again');
  assert.deepEqual(after.restoredNotice(THERE, state), { files: [], sent: 'once' });
  assert.equal(send(after, THERE), first);
  const changed = tab.load(); show(changed, THERE);
  changed.setComposerDraft(THERE, { prompt: 'deploy it tomorrow', attachments: [], model: 'opus' });
  assert.equal(changed.restoredNotice(THERE, changed.getComposerState(THERE)), undefined);
  assert.notEqual(send(changed, THERE), first, 'other words are another request');
});

test('an answered request leaves nothing to repeat', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [] });
  const first = send(page, THERE, [], 'accepted');
  const after = tab.load();
  assert.equal(show(after, THERE).draft.prompt, '');
  after.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [] });
  const second = send(after, THERE, [], { status: 429, disposition: 'not-admitted' });
  assert.notEqual(second, first, 'the same words later are a new request');
  const refused = tab.load(), state = show(refused, THERE);
  assert.equal(state.draft.prompt, 'deploy it');
  assert.equal(refused.restoredNotice(THERE, state), undefined, 'refused before anything ran');
  assert.notEqual(send(refused, THERE), second);
});

test('a lost answer keeps the request over a reload, but not once that computer says it cannot tell', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [] });
  const first = send(page, THERE, [], { status: 502, disposition: 'uncertain' });
  const after = tab.load(); show(after, THERE);
  assert.equal(send(after, THERE, [], { status: 409, disposition: 'uncertain' }), first);
  const told = tab.load();
  assert.deepEqual(told.restoredNotice(THERE, show(told, THERE)), { files: [], sent: 'unknown' }, 'the owner is told to look first');
  assert.notEqual(send(told, THERE), first, 'that ID would only be refused again');
});

test('the same words for another model are not promised to run once', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'go on', attachments: [], model: 'opus' });
  send(page, THERE, [], { status: 0 });
  const after = tab.load(), state = show(after, THERE);
  assert.equal(after.restoredNotice(THERE, state)?.sent, 'once');
  after.setComposerDraft(THERE, { ...state.draft, model: 'sonnet' });
  assert.equal(after.restoredNotice(THERE, after.getComposerState(THERE))?.sent, 'unknown');
});

test('a request with files is not promised to run once: the files are attached anew, so it is another request', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'read this', attachments: [file] });
  send(page, THERE);
  const after = tab.load();
  assert.deepEqual(after.restoredNotice(THERE, show(after, THERE)), { files: ['plan.pdf'], sent: 'unknown' });
});

test('on this computer a request cut off by a reload is cleared once the conversation shows it', t => {
  clock(t);
  const tab = open().tab(), page = tab.load(), before = [run(HERE, 'go on', time(-60)), run('claude:2', 'go on', time(-5))];
  page.setComposerDraft(HERE, { prompt: ' go on ', attachments: [], model: 'opus' });
  send(page, HERE, before);
  const after = tab.load(), state = show(after, HERE);
  assert.deepEqual(after.restoredNotice(HERE, state), { files: [], sent: 'unknown' });
  after.confirmSend(HERE, before);
  after.confirmSend(HERE, [...before, run(HERE, 'something else', time(1)), run('claude:2', 'go on', time(1)), run(HERE, 'go on', time(1), { attachments: [{ id: 'f', name: 'f', mimeType: 'text/plain', size: 1 }] })]);
  assert.equal(after.getComposerState(HERE).draft.prompt, ' go on ', 'the same words before it, elsewhere or with a file are not this request');
  after.confirmSend(HERE, [...before, run(HERE, 'go on', time(1), { model: 'sonnet' })]);
  assert.equal(after.getComposerState(HERE).draft.prompt, ' go on ', 'another tab asked another model');
  after.confirmSend(HERE, [...before, run(HERE, 'go on', time(1), { model: 'opus' })]);
  assert.deepEqual(after.getComposerState(HERE).draft, { prompt: '', attachments: [], model: 'opus' });
  assert.equal(show(tab.load(), HERE).draft.prompt, '');
});

test('on this computer the same words sent again after a lost answer are the same request, of which nothing is promised', () => {
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(HERE, { prompt: 'go on', attachments: [] });
  const first = send(page, HERE, [], { status: 0 });
  assert.match(first, /^[0-9a-f-]{36}$/);
  const after = tab.load();
  assert.deepEqual(after.restoredNotice(HERE, show(after, HERE)), { files: [], sent: 'unknown' });
  assert.equal(send(after, HERE, [], { status: 503, disposition: 'not-admitted' }), first, 'a refusal says nothing about the first send');
  assert.equal(send(after, HERE, [], { status: 409, disposition: 'uncertain' }), first);
  const told = send(after, HERE, [], { status: 0 });
  assert.notEqual(told, first, 'told to look first, the owner sends it anew without a reload');
  after.setComposerDraft(HERE, { prompt: 'go on, then stop', attachments: [] });
  assert.notEqual(send(after, HERE, [], 'accepted'), told);
  after.setComposerDraft(HERE, { prompt: 'go on, then stop', attachments: [] });
  const again = send(after, HERE, [], 'accepted');
  after.setComposerDraft(HERE, { prompt: 'go on, then stop', attachments: [] });
  assert.notEqual(send(after, HERE), again, 'the same words after an answer are a new request');
});

test('a composer emptied by hand forgets the message whose answer is missing: the same words later are a new request', () => {
  for (const id of [HERE, THERE]) {
    const page = open().tab().load();
    page.setComposerDraft(id, { prompt: 'go on', attachments: [] });
    const first = send(page, id, [], { status: 0 });
    page.setComposerDraft(id, { prompt: '', attachments: [] });
    page.setComposerDraft(id, { prompt: 'go on', attachments: [] });
    assert.notEqual(send(page, id), first, id);
  }
});

test('writing a failed request again is a new request, on the same page and after a reload', () => {
  for (const id of [HERE, THERE]) {
    const tab = open().tab(), page = tab.load(), failed = run(id, 'read this', time(1), { status: 'error', attachments: [{ id: 'f', name: file.name, mimeType: 'application/pdf', size: 10 }] });
    page.setComposerDraft(id, { prompt: 'read this', attachments: [file] });
    const first = send(page, id, [], { status: 0 });
    page.writeAgain(id, failed);
    assert.deepEqual([page.getComposerState(id).draft.prompt, page.getComposerState(id).draft.attachments.map(item => item.name)], ['read this', [file.name]]);
    const after = tab.load();
    assert.equal(after.restoredNotice(id, show(after, id)), undefined, 'nothing is said to be under way or lost');
    assert.deepEqual(after.getComposerState(id).draft.attachments.map(item => item.name), [file.name], 'its file is on the computer already');
    assert.notEqual(send(after, id), first, id);
    assert.notEqual(send(page, id), first, id);
  }
});

test('words sent without the files a reload lost are cleared like any other once the conversation shows them', t => {
  clock(t);
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(HERE, { prompt: 'read this', attachments: [file] });
  const second = tab.load(); show(second, HERE);
  send(second, HERE);
  const after = tab.load();
  assert.deepEqual(after.restoredNotice(HERE, show(after, HERE)), { files: [], sent: 'unknown' });
  after.confirmSend(HERE, [run(HERE, 'read this', time(1))]);
  assert.equal(after.getComposerState(HERE).draft.prompt, '');
});

test('words changed after the lost request stay when the conversation shows it', t => {
  clock(t);
  const tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'go on', attachments: [] });
  const first = send(page, THERE, [], { status: 0 });
  page.setComposerDraft(THERE, { prompt: 'go on, then stop', attachments: [] });
  page.confirmSend(THERE, [run(THERE, 'go on', time(1))]);
  assert.equal(page.getComposerState(THERE).draft.prompt, 'go on, then stop');
  page.setComposerDraft(THERE, { prompt: 'go on', attachments: [] });
  assert.notEqual(send(page, THERE), first, 'the first one is done, so the same words again are a new request');
});

test('a request older than the joined computer remembers is not offered as the same one', t => {
  const tick = clock(t), tab = open().tab(), page = tab.load();
  page.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [] });
  const first = send(page, THERE);
  tick(MAX_DRAFT_AGE_MS - 1000);
  const late = tab.load(); show(late, THERE);
  late.setComposerDraft(THERE, { prompt: 'deploy it!', attachments: [] });
  late.setComposerDraft(THERE, { prompt: 'deploy it', attachments: [] });
  tick(2000);
  const later = tab.load(), state = show(later, THERE);
  assert.equal(state.draft.prompt, 'deploy it', 'the words themselves were touched since');
  assert.equal(later.restoredNotice(THERE, state), undefined);
  assert.notEqual(send(later, THERE), first);
});

test('two tabs on one conversation keep their own words', () => {
  const browser = open(), one = browser.tab(), two = browser.tab();
  const first = one.load(); show(first, HERE);
  first.setComposerDraft(HERE, { prompt: 'from the first tab', attachments: [] });
  const second = two.load();
  assert.equal(show(second, HERE).draft.prompt, 'from the first tab', 'the new tab starts from it');
  second.setComposerDraft(HERE, { prompt: 'from the second tab', attachments: [] });
  first.setComposerDraft(HERE, { prompt: 'from the first tab, longer', attachments: [] });
  assert.equal(show(two.load(), HERE).draft.prompt, 'from the second tab');
  assert.equal(show(one.load(), HERE).draft.prompt, 'from the first tab, longer');
});

test('text sent from one tab does not come back to it because another tab had it too', () => {
  const browser = open(), one = browser.tab(), two = browser.tab();
  const first = one.load(); show(first, HERE);
  first.setComposerDraft(HERE, { prompt: 'deploy it', attachments: [] });
  assert.equal(show(two.load(), HERE).draft.prompt, 'deploy it');
  send(first, HERE, [], 'accepted');
  assert.equal(show(one.load(), HERE).draft.prompt, '');
  assert.equal(show(browser.tab().load(), HERE).draft.prompt, '', 'nor to a new tab');
});

test('a draft with files stays when the same words appear: they may have come from another tab with other files', t => {
  clock(t);
  const tab = open().tab(), page = tab.load();
  const appeared = [run(HERE, 'read this', time(1), { attachments: [{ id: 'f', name: file.name, mimeType: 'application/pdf', size: 10 }] })];
  page.setComposerDraft(HERE, { prompt: 'read this', attachments: [file] });
  send(page, HERE, [], { status: 0 });
  page.confirmSend(HERE, appeared);
  assert.deepEqual([page.getComposerState(HERE).draft.prompt, page.getComposerState(HERE).draft.attachments.length], ['read this', 1]);
  const after = tab.load(); show(after, HERE);
  after.confirmSend(HERE, appeared);
  assert.deepEqual([after.getComposerState(HERE).draft.prompt, after.restoredNotice(HERE, after.getComposerState(HERE))], ['read this', { files: [file.name], sent: 'unknown' }]);
});

test('signing out leaves no words behind, and the page does not write them back', () => {
  const browser = open(), tab = browser.tab(), page = tab.load();
  show(page, HERE); show(page, 'claude:2');
  page.setComposerDraft(HERE, { prompt: 'private', attachments: [] });
  page.setComposerDraft('claude:2', { prompt: 'on its way', attachments: [] });
  browser.tab().load().setComposerDraft('claude:3', { prompt: 'in another tab', attachments: [] });
  const submitted = page.startComposerSend('claude:2')!;
  page.sendingHeaders('claude:2', submitted, '{}', [], {});
  let told = 0;
  page.subscribeComposer(HERE, () => { told++; });
  page.forgetDrafts();
  assert.equal(told, 1, 'an open composer is emptied');
  page.setComposerError(HERE, 'signed out');
  page.finishComposerSend('claude:2', submitted, 'signed out', { status: 401 });
  assert.deepEqual([browser.local.length, tab.session.length], [0, 0]);
  assert.equal(page.getComposerState(HERE).draft.prompt, '');
});

test('after signing out and in again on the same page, the same words are a new request, here and on a joined computer', () => {
  for (const id of [HERE, THERE]) {
    const page = open().tab().load();
    page.setComposerDraft(id, { prompt: 'go on', attachments: [] });
    const lost = send(page, id, [], { status: 0 });
    page.forgetDrafts();
    page.setComposerDraft(id, { prompt: 'go on', attachments: [] });
    assert.notEqual(send(page, id), lost, id);
  }
});

test('the note above a restored composer says what the owner has to know', t => {
  t.after(() => setLanguage('ko'));
  const note = (notice: NonNullable<ReturnType<typeof restoredNotice>>) => {
    const tab = open().tab(), page = tab.load();
    page.setComposerDraft(notice.sent === 'once' ? THERE : HERE, { prompt: 'x', attachments: notice.files.map(name => ({ ...file, name })) });
    if (notice.sent) send(page, notice.sent === 'once' ? THERE : HERE);
    const after = tab.load(), id = notice.sent === 'once' ? THERE : HERE, state = show(after, id);
    assert.deepEqual(after.restoredNotice(id, state), notice);
    return renderToStaticMarkup(createElement(RestoredDraft, { sessionId: id, state }));
  };
  setLanguage('ko');
  assert.match(note({ files: ['a.png', 'b.pdf'] }), /새로고침하면 남지 않습니다.*a\.png, b\.pdf/);
  assert.match(note({ files: [], sent: 'once' }), /결과를 확인하지 못했습니다.*한 번만 처리됩니다/);
  assert.match(note({ files: [], sent: 'unknown' }), /결과를 확인하지 못했습니다.*대화에 없을 때만 다시 보내세요/);
  setLanguage('en');
  assert.match(note({ files: ['a.png'] }), /not kept when the page reloads.*a\.png/);
  assert.match(note({ files: [], sent: 'once' }), /only once/);
  assert.equal(renderToStaticMarkup(createElement(RestoredDraft, { sessionId: HERE, state: { draft: { prompt: 'x', attachments: [] }, error: '' } })), '');
});
