import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h, Fragment } from 'react';
import { mountRoot } from '../../helpers/mini-dom.js';
import type { SessionSearchPage } from '../../../shared/session-search.js';

const screen = await mountRoot();
const { useTextSearch } = await import('../../../client/src/sessions/text-search.js');

interface Sidebar { query: string; days?: number; provider?: 'claude' | 'codex'; elsewhere?: boolean; list?: string }
/** The part of the sidebar the search depends on. */
function Sidebar({ elsewhere = false, list = 'open all', ...wanted }: Sidebar) {
  const { search, state, shown } = useTextSearch(wanted, { elsewhere, list });
  return h(Fragment, null, shown ? `results: ${state.phase} ${state.hits.length}` : 'sessions', h('button', { onClick: () => void search.start(wanted) }, 'find'), h('button', { onClick: () => void search.more() }, 'more'));
}

/** Every request waits until it is answered or given up. */
function asking(t: test.TestContext) {
  const asked: Array<{ query: string; cursor: string | null; signal: AbortSignal; answer(page: SessionSearchPage): Promise<void> }> = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise((resolve, reject) => {
    const { searchParams } = new URL(url, 'http://tower');
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    asked.push({ query: searchParams.get('q')!, cursor: searchParams.get('cursor'), signal: init.signal!, answer: page => act(async () => { resolve(Response.json(page)); await new Promise(done => setImmediate(done)); }) });
  }));
  return asked;
}
const show = (sidebar: Sidebar) => screen.render(h(Sidebar, sidebar));
const shown = () => screen.text().replace(/findmore$/, '');
const nothing: SessionSearchPage = { sessions: [], searched: 5, nextCursor: 'c1' };

test('changing or clearing the words or a filter stops the reading, and coming back goes on from there', async t => {
  const asked = asking(t);
  const wanted = { query: 'webhook', days: 7 };
  for (const other of [{ query: 'webhooks', days: 7 }, { query: '', days: 7 }, { query: 'webhook', days: 1 }, { ...wanted, provider: 'codex' as const }]) {
    asked.length = 0;
    await show(wanted);
    await screen.press('find');
    await asked[0]!.answer(nothing);
    assert.deepEqual([shown(), asked.length], ['results: searching 0', 2], 'it goes on by itself while it is seen');
    await show(other);
    assert.equal(shown(), 'sessions');
    assert.equal(asked[1]!.signal.aborted, true, JSON.stringify(other));
    assert.equal(asked.length, 2);
    await show(wanted);
    assert.deepEqual([shown(), asked.length], ['results: paused 0', 2]);
    await screen.press('more');
    assert.deepEqual([shown(), asked[2]!.cursor], ['results: searching 0', 'c1']);
  }
  await screen.render(null);
  assert.equal(asked.at(-1)!.signal.aborted, true, 'a page that goes away reads no more');
});

test('another computer’s list hides the results of this one, and choosing another list ends them', async t => {
  const asked = asking(t);
  const wanted = { query: 'webhook' };
  await show(wanted);
  await screen.press('find');
  await show({ ...wanted, elsewhere: true });
  assert.deepEqual([shown(), asked[0]!.signal.aborted], ['sessions', true]);
  await show(wanted);
  assert.equal(shown(), 'results: paused 0');
  // The list of closed conversations, or of those in one state.
  await show({ ...wanted, list: 'closed all' });
  assert.equal(shown(), 'sessions');
  await show(wanted);
  assert.equal(shown(), 'sessions');
  await screen.render(null);
});
