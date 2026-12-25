import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, Fragment, StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { conditionalRead, useRead, renewReads, type Read } from '../../../client/src/common/use-read.js';
import { useChange } from '../../../client/src/common/change.js';
import { later, livePage, refused } from '../../helpers/live-page.js';

const beforePage = renderToStaticMarkup(h(function View() { const { value, loading } = useRead<string>('/api/x'); return h('p', null, `${value ?? 'nothing'} ${loading}`); }));
const page = await livePage();
test.afterEach(() => page.render(null));

test('drawn without a page it waits for its first answer', () => { assert.equal(beforePage, '<p>nothing true</p>'); });

let read!: Read<string>;
function View({ id, on, every, when }: { id?: string; on?: boolean; every?: number; when?: unknown }) {
  read = useRead<string>(id, { on, every, when });
  return h('p', null, `[${id}: ${read.error?.message ?? read.value ?? (read.loading ? 'loading' : 'nothing')}]`);
}

test('another key never shows the last one’s answer, whichever comes first', async t => {
  const slow = later<string>();
  const { asked } = page.serve(t, ({ path }) => path === '/a' ? slow.answer : 'B');
  await page.render(h(View, { id: '/a' }));
  assert.equal(page.text(), '[/a: loading]');
  await page.render(h(View, { id: '/b' }));
  await page.settle();
  assert.equal(page.text(), '[/b: B]');
  assert.equal(asked[0]!.signal!.aborted, true);
  slow.give('A'); await page.settle();
  assert.equal(page.text(), '[/b: B]');
  await page.render(h(View, {}));
  assert.equal(page.text(), '[undefined: nothing]');
  assert.equal(asked.length, 2);
});

test('two parts of the page that show the same thing read it once; what nothing shows is forgotten', async t => {
  let answer = 'one';
  const { asked, pass } = page.serve(t, () => answer);
  await page.render(h(Fragment, null, h(View, { id: '/a', every: 4000, key: 1 }), h(View, { id: '/a', every: 2000, key: 2 })));
  await page.settle();
  assert.equal(page.text(), '[/a: one][/a: one]');
  assert.equal(asked.length, 1);
  answer = 'two';
  await pass(2000);
  assert.equal(page.text(), '[/a: two][/a: two]');
  assert.equal(asked.length, 2);
  await page.render(null);
  await pass(10_000);
  assert.equal(asked.length, 2);
  await page.render(h(View, { id: '/a' }));
  assert.equal(asked.length, 3);
});

test('it is read again when what the page knows changed, and at once when turned on, but not twice when it appears', async t => {
  const { asked } = page.serve(t, () => `answer ${asked.length}`);
  await page.render(h(View, { id: '/a', when: 1 })); await page.settle();
  await page.render(h(View, { id: '/a', when: 1 })); await page.settle();
  assert.equal(asked.length, 1);
  await page.render(h(View, { id: '/a', when: 2 })); await page.settle();
  assert.equal(page.text(), '[/a: answer 2]');
  await page.render(h(View, { id: '/b', when: 3 })); await page.settle();
  assert.equal(asked.length, 3);
  await page.render(h(View, { id: '/b', when: 4, on: false })); await page.settle();
  assert.equal(asked.length, 3);
  assert.equal(page.text(), '[/b: answer 3]');
  await page.render(h(View, { id: '/b', when: 4, on: true })); await page.settle();
  assert.equal(asked.length, 4);
});

test('a change made elsewhere on the page reads again what its addresses start with, and nothing else', async t => {
  const { asked } = page.serve(t, () => 'x');
  await page.render(h(Fragment, null, h(View, { id: '/slack/a', key: 1 }), h(View, { id: '/slack/b', key: 2 }), h(View, { id: '/other', key: 3 })));
  await page.settle();
  asked.length = 0;
  await page.settle(() => renewReads('/slack/'));
  assert.deepEqual(asked.map(item => item.path), ['/slack/a', '/slack/b']);
});

test('mounted twice, as React does while developing, one look stays', async t => {
  const { asked } = page.serve(t, () => 'x');
  await page.render(h(StrictMode, null, h(View, { id: '/a' }))); await page.settle();
  assert.equal(asked.filter(item => !item.signal!.aborted).length, 1);
  assert.equal(page.text(), '[/a: x]');
});

let change!: ReturnType<typeof useChange>;
function Changing({ about }: { about?: string }) { change = useChange(about); return h('p', null, `${change.busy}|${change.error}|${change.notice}`); }

test('one change at a time, with what it is and what it said', async t => {
  page.serve(t, () => 'x');
  await page.render(h(Changing));
  const slow = later<number>();
  let first!: Promise<{ value: number } | undefined>;
  await page.settle(() => { first = change.run(() => slow.answer, value => `saved ${value}`, 'save'); });
  assert.equal(page.text(), 'save||');
  let refusedToo: unknown = 'unset';
  await page.settle(() => { void change.run(async () => 2).then(outcome => { refusedToo = outcome; }); });
  assert.equal(refusedToo, undefined);
  slow.give(1); await page.settle();
  assert.deepEqual(await first, { value: 1 });
  assert.equal(page.text(), '||saved 1');
  await page.settle(() => { void change.run(async () => { throw new Error('no'); }); });
  assert.equal(page.text(), '|no|');
  await page.settle(() => change.say({ notice: 'by hand' }));
  assert.equal(page.text(), '||by hand');
});

test('what a change said belongs to what was shown when it began', async t => {
  page.serve(t, () => 'x');
  await page.render(h(Changing, { about: 'here' }));
  await page.settle(() => { void change.run(async () => { throw new Error('no'); }); });
  assert.equal(page.text(), '|no|');
  await page.render(h(Changing, { about: 'there' }));
  assert.equal(page.text(), '||');
  const slow = later();
  await page.settle(() => { void change.run(() => slow.answer, 'done'); });
  await page.render(h(Changing, { about: 'here' }));
  assert.equal(page.text(), 'change||', 'still one at a time');
  slow.give(1); await page.settle();
  assert.equal(page.text(), '||');
});

test('a change shows what it answered, and one that failed says why while it is read again', async t => {
  let fail = false;
  const { asked } = page.serve(t, ({ method }) => method === 'POST' ? fail ? refused('no') : { now: 'changed' } : `read ${asked.length}`);
  await page.render(h(View, { id: '/a' })); await page.settle();
  const send = () => read.during(async () => { const response = await fetch('/change', { method: 'POST' }); if (!response.ok) throw new Error('no'); return response.json() as Promise<{ now: string }>; }, ({ now }) => now);
  await page.settle(() => { void send(); });
  assert.equal(page.text(), '[/a: changed]');
  assert.equal(asked.length, 2);
  fail = true;
  let error: unknown;
  await page.settle(() => { void send().catch(cause => { error = cause; }); });
  assert.match(String(error), /no/);
  assert.equal(page.text(), '[/a: read 4]');
});

/** One address read by hand; each request waits until the test answers it. */
function requests(t: import('node:test').TestContext) {
  const calls: Array<{ tag?: string; answer(status: number, body?: unknown, etag?: string): void }> = [];
  t.mock.method(globalThis, 'fetch', (_path: string, init: RequestInit = {}) => new Promise<Response>(resolve => calls.push({ tag: (init.headers as Record<string, string>)['If-None-Match'],
    answer: (status, body, etag) => resolve(new Response(body === undefined ? null : JSON.stringify(body), { status, headers: etag ? { ETag: etag } : {} })) })));
  return calls;
}
test('an unchanged answer gives back the same object; a changed one replaces it', async t => {
  const calls = requests(t), again = conditionalRead<{ n: number }>('/api/x');
  const first = again(); assert.equal(calls[0]!.tag, undefined);
  calls[0]!.answer(200, { n: 1 }, '"one"');
  const one = await first; assert.deepEqual(one, { n: 1 });
  const same = again(); assert.equal(calls[1]!.tag, '"one"');
  calls[1]!.answer(304);
  assert.equal(await same, one);
  const changed = again(); calls[2]!.answer(200, { n: 2 }, '"two"');
  assert.deepEqual(await changed, { n: 2 });
  void again(); assert.equal(calls[3]!.tag, '"two"');
});
test('a 304 belongs to the tag its own request sent, whatever another read brought meanwhile', async t => {
  const calls = requests(t), again = conditionalRead<{ n: number }>('/api/x');
  const first = again(); calls[0]!.answer(200, { n: 1 }, '"one"'); const one = await first;
  const slow = again(), quick = again();
  calls[2]!.answer(200, { n: 2 }, '"two"'); await quick;
  calls[1]!.answer(304);
  assert.equal(await slow, one);
});
test('a failure is reported and forgets nothing; an answer without a tag is asked for whole again', async t => {
  const calls = requests(t), again = conditionalRead<{ n: number }>('/api/x');
  const first = again(); calls[0]!.answer(200, { n: 1 }, '"one"'); await first;
  const failed = again(); calls[1]!.answer(503, { error: 'Slack 연동을 사용할 수 없습니다.' });
  await assert.rejects(failed, { name: 'ApiError', status: 503, message: 'Slack 연동을 사용할 수 없습니다.' });
  const untagged = again(); assert.equal(calls[2]!.tag, '"one"');
  calls[2]!.answer(200, { n: 3 }); await untagged;
  void again(); assert.equal(calls[3]!.tag, undefined);
});
