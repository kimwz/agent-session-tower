import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../shared/types.js';
import type * as ChatDrafts from '../../../client/src/chat/chat-drafts.js';
import { fakeBrowser } from '../../helpers/browser-tabs.js';
import { later } from '../../helpers/live-page.js';

type Page = typeof ChatDrafts;
const open = () => fakeBrowser<Page>("export * from './chat/chat-drafts'").tab();
const HERE = 'claude:1', THERE = `@${'b'.repeat(32)}/claude:1`;
const attachment = (id: string) => ({ id, name: `${id}.png`, mimeType: 'image/png', size: 5 });
const saved = (id: string) => ({ key: `saved:${id}`, attachmentId: id, name: `${id}.png`, mimeType: 'image/png', size: 5 });
const picked = { key: 'p', name: 'plan.pdf', mimeType: 'application/pdf', size: 10, file: new File(['x'], 'plan.pdf') };
const waiting = (extra: Partial<Run> = {}): Run => ({ id: 'run-1', sessionId: HERE, prompt: 'fix the tset', status: 'queued', createdAt: '2026-12-25T00:00:00Z', output: '', editable: true, ...extra });
const show = (page: Page, id = HERE) => { page.subscribeComposer(id, () => {}); return page.getComposerState(id); };
/** An answer to being asked, as the page's `api` gives it. */
const fails = (status?: number, disposition?: string) => async () => { throw Object.assign(new Error(`failed ${status}`), { status, disposition }); };
const accepts = async () => {};
const CONFLICT = fails(409);
/** Sends what the composer holds and hears no answer: it stays there, and may have arrived. Returns the request's ID. */
const lose = (page: Page, id: string, known: Run[] = []) => {
  const submitted = page.startComposerSend(id)!, headers = page.sendingHeaders(id, submitted, JSON.stringify({ prompt: submitted.prompt }), known, {});
  page.finishComposerSend(id, submitted, 'lost', { status: 502, disposition: 'uncertain' });
  return headers['X-Tower-Request-Id'];
};

test('a waiting message joins what the composer holds: its words first, all files, as it was to be sent', async () => {
  const page = open().load();
  page.setComposerDraft(HERE, { prompt: 'and run them', attachments: [picked], model: 'opus' });
  page.startTakeBack(HERE, waiting({ model: 'sonnet', effort: 'high', attachments: [attachment('shot')] }));
  const joined = { prompt: 'fix the tset\n\nand run them', attachments: [saved('shot'), picked], model: 'sonnet', effort: 'high' };
  assert.deepEqual([page.getComposerState(HERE).draft, page.getComposerState(HERE).stage], [joined, 'taking']);
  assert.equal(page.startComposerSend(HERE), undefined, 'it cannot be sent before it is known to be taken back');
  const asked: string[] = [];
  assert.equal(await page.takeBack(HERE, async run => { asked.push(run); }), true);
  const { draft, stage, taking } = page.getComposerState(HERE);
  assert.deepEqual([asked, draft, stage, taking], [['run-1'], joined, undefined, undefined]);
  assert.deepEqual(page.startComposerSend(HERE), joined);
});

test('the words are kept with the browser before the message is asked for', async () => {
  const tab = open(), page = tab.load();
  page.setComposerDraft(HERE, { prompt: 'mine', attachments: [] });
  page.startTakeBack(HERE, waiting({ attachments: [attachment('shot')] }));
  // The page goes while the question is on its way, and again before the next page knows the answer.
  void page.takeBack(HERE, () => new Promise(() => {}));
  for (const after of [tab.load(), tab.load()]) assert.deepEqual([show(after).draft, show(after).stage], [{ prompt: 'fix the tset\n\nmine', attachments: [saved('shot')] }, 'taking']);
  const after = tab.load(); show(after);
  assert.equal(await after.takeBack(HERE, accepts), true);
  const last = tab.load();
  assert.deepEqual([show(last).draft.prompt, show(last).stage, last.restoredNotice(HERE, show(last))], ['fix the tset\n\nmine', undefined, undefined]);
});

test('one that has begun gives the composer back as it was, before a reload and after', async () => {
  const tab = open(), page = tab.load(), before = { prompt: 'mine', attachments: [saved('old'), picked], model: 'opus' };
  page.setComposerDraft(HERE, before);
  page.startTakeBack(HERE, waiting());
  assert.equal(await page.takeBack(HERE, CONFLICT), true);
  assert.deepEqual([page.getComposerState(HERE).draft, page.getComposerState(HERE).stage, page.getComposerState(HERE).error], [before, undefined, 'failed 409']);

  page.startTakeBack(HERE, waiting());
  const after = tab.load(); show(after);
  assert.equal(await after.takeBack(HERE, CONFLICT), true);
  assert.deepEqual(after.getComposerState(HERE).draft, { ...before, attachments: [saved('old')] });
  assert.deepEqual(after.restoredNotice(HERE, after.getComposerState(HERE))?.files, ['plan.pdf']);

  const empty = open().load();
  empty.startTakeBack(HERE, waiting());
  await empty.takeBack(HERE, CONFLICT);
  assert.deepEqual(empty.getComposerState(HERE).draft, { prompt: '', attachments: [] });
});

test('after an answer that was lost only one that tells what became of the message ends it', async () => {
  const lost = [fails(), fails(0), fails(502, 'uncertain'), fails(503), fails(409, 'uncertain')];
  for (const answer of lost) {
    const page = open().load();
    page.setComposerDraft(HERE, { prompt: 'mine', attachments: [] });
    page.startTakeBack(HERE, waiting());
    assert.equal(await page.takeBack(HERE, answer), false);
    // It may have been taken back by the first question, which this refusal says nothing about.
    for (const refusal of [fails(503, 'not-admitted'), fails(429), fails(401)]) assert.equal(await page.takeBack(HERE, refusal), false);
    assert.deepEqual([page.getComposerState(HERE).draft.prompt, page.getComposerState(HERE).stage], ['fix the tset\n\nmine', 'taking']);
    assert.equal(await page.takeBack(HERE, accepts), true);
    assert.deepEqual([page.getComposerState(HERE).draft.prompt, page.getComposerState(HERE).stage, page.getComposerState(HERE).error], ['fix the tset\n\nmine', undefined, '']);
  }
  const tab = open(), page = tab.load();
  page.startTakeBack(HERE, waiting());
  const after = tab.load(); show(after);
  assert.equal(await after.takeBack(HERE, fails(503, 'not-admitted')), false, 'the page before the reload may have asked');
  assert.equal(await after.takeBack(HERE, fails(404)), true);
  assert.equal(after.getComposerState(HERE).draft.prompt, 'fix the tset', 'one that is gone keeps its words here');
});

test('two questions at once: a refusal of one does not undo what the other may do', async () => {
  const page = open().load(), first = later(), second = later();
  page.setComposerDraft(HERE, { prompt: 'mine', attachments: [] });
  page.startTakeBack(HERE, waiting());
  const asked = [page.takeBack(HERE, async () => { await first.answer; await fails(503, 'not-admitted')(); }), page.takeBack(HERE, () => second.answer)];
  first.give(undefined);
  assert.equal(await asked[0], false);
  assert.equal(page.getComposerState(HERE).stage, 'taking');
  second.give(undefined);
  assert.equal(await asked[1], true);
  assert.equal(page.getComposerState(HERE).draft.prompt, 'fix the tset\n\nmine');
});

test('a first question that was refused before it did anything gives the composer back', async () => {
  for (const refusal of [fails(503, 'not-admitted'), fails(404), fails(403)]) {
    const page = open().load();
    page.setComposerDraft(HERE, { prompt: 'mine', attachments: [] });
    page.startTakeBack(HERE, waiting());
    assert.equal(await page.takeBack(HERE, refusal), true);
    assert.equal(page.getComposerState(HERE).draft.prompt, 'mine');
  }
});

test('what does not fit is said before anything is asked, and nothing changes', () => {
  const page = open().load();
  const files = Array.from({ length: 10 }, (_, index) => saved(`f${index}`));
  for (const draft of [{ prompt: 'x'.repeat(31_990), attachments: [] }, { prompt: 'mine', attachments: files }]) {
    page.setComposerDraft(HERE, draft);
    page.startTakeBack(HERE, waiting({ attachments: [attachment('shot')] }));
    const state = page.getComposerState(HERE);
    assert.deepEqual([state.draft, state.stage, state.taking], [draft, undefined, undefined]);
    assert.match(state.error, /자나 파일 10개를 넘습니다/);
  }
  // Exactly as much as fits: the longest words, on both sides of a reload.
  const tab = open(), full = tab.load(), prompt = '\n"'.repeat(15_990);
  full.setComposerDraft(HERE, { prompt, attachments: [] });
  full.startTakeBack(HERE, waiting());
  assert.equal(show(tab.load()).draft.prompt, `fix the tset\n\n${prompt}`);
});

test('a message still in the composer because its answer was lost is not doubled', async () => {
  const page = open().load();
  page.setComposerDraft(HERE, { prompt: 'fix the tset ', attachments: [{ ...picked, name: 'shot.png' }] });
  lose(page, HERE);
  page.startTakeBack(HERE, waiting({ attachments: [attachment('shot')] }));
  assert.deepEqual(page.getComposerState(HERE).draft, { prompt: 'fix the tset', attachments: [saved('shot')] });
  await page.takeBack(HERE, CONFLICT);
  assert.equal(page.getComposerState(HERE).draft.prompt, 'fix the tset ');
  page.setComposerDraft(HERE, { prompt: 'fix the tset', attachments: [saved('other')] });
  page.startTakeBack(HERE, waiting({ attachments: [attachment('shot')] }));
  assert.deepEqual(page.getComposerState(HERE).draft, { prompt: 'fix the tset\n\nfix the tset', attachments: [saved('shot'), saved('other')] }, 'other files are another message');
});

test('a file that is not known to have gone with the waiting message stays, whatever its name and words', () => {
  // A pasted image has the same name each time.
  const pasted = (key: string) => ({ ...picked, key, name: 'shot.png' }), run = (prompt: string) => waiting({ prompt, attachments: [attachment('shot')] });
  const held: Record<string, (page: Page, prompt: string) => void> = {
    'never sent': (page, prompt) => page.setComposerDraft(HERE, { prompt, attachments: [pasted('a')] }),
    'added after the send': (page, prompt) => {
      page.setComposerDraft(HERE, { prompt, attachments: [pasted('a')] });
      lose(page, HERE);
      page.setComposerDraft(HERE, { prompt, attachments: [pasted('a'), pasted('b')] });
    },
    'sent under another name': (page, prompt) => {
      page.setComposerDraft(HERE, { prompt, attachments: [picked] });
      lose(page, HERE);
    },
    'sent when that message already waited': (page, prompt) => {
      page.setComposerDraft(HERE, { prompt, attachments: [pasted('a')] });
      lose(page, HERE, [run(prompt)]);
    },
  };
  for (const [how, hold] of Object.entries(held)) for (const prompt of ['', 'fix the tset']) {
    const page = open().load();
    hold(page, prompt);
    const { attachments } = page.getComposerState(HERE).draft;
    page.startTakeBack(HERE, run(prompt));
    assert.deepEqual(page.getComposerState(HERE).draft.attachments, [saved('shot'), ...attachments], `${how}: "${prompt}"`);
  }
});

test('sent again it is a new request, also on a joined computer that would repeat its answer to the old one', async () => {
  const page = open().load(), prompt = 'fix the tset';
  page.setComposerDraft(THERE, { prompt, attachments: [] });
  const first = lose(page, THERE);
  page.startTakeBack(THERE, waiting({ sessionId: THERE }));
  await page.takeBack(THERE, accepts);
  assert.equal(page.getComposerState(THERE).draft.prompt, prompt);
  assert.notEqual(lose(page, THERE), first);
});

test('while a message is on its way none is taken back', () => {
  const page = open().load();
  page.setComposerDraft(HERE, { prompt: 'mine', attachments: [] });
  page.startComposerSend(HERE);
  page.startTakeBack(HERE, waiting());
  assert.deepEqual([page.getComposerState(HERE).draft.prompt, page.getComposerState(HERE).stage], ['mine', 'sending']);
});
