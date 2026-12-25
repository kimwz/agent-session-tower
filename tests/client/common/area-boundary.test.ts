import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h, Suspense, type ComponentProps, type ReactNode } from 'react';
import { APP_VERSION } from '../../../shared/app-identity.js';
import { AreaBoundary, DialogBoundary } from '../../../client/src/common/AreaBoundary.js';
import { lazyPart } from '../../../client/src/common/lazy-part.js';
import { setLanguage } from '../../../client/src/i18n/i18n.js';
import { mountRoot } from '../../helpers/mini-dom.js';
import { sourceFiles } from '../../helpers/source-scan.js';

const page = await mountRoot();
setLanguage('ko');
const area = (props: Omit<ComponentProps<typeof AreaBoundary>, 'children'> & { key?: string }, children: ReactNode) => h(AreaBoundary, { ...props, children });
/** Draws `says`, or fails while `broken`. */
function Part({ says, state }: { says: string; state: { broken: boolean; drawn?: number } }) {
  state.drawn = (state.drawn ?? 0) + 1;
  if (state.broken) throw new Error(`${says} is damaged`);
  return h('p', null, says);
}
/** What the areas logged; Node's own warnings go the same way. */
function logged(t: TestContext) {
  const { mock } = t.mock.method(console, 'error', () => {});
  return () => mock.calls.map(call => call.arguments).filter(([text]) => String(text).startsWith('Tower:'));
}
const answers = (t: TestContext, health: () => Response | Promise<Response>) => t.mock.method(globalThis, 'fetch', async (url: string) => { assert.equal(url, '/api/health'); return health(); });

test('an area that fails says so and leaves the rest of the page alone, and can be tried again', async t => {
  const log = logged(t), state = { broken: true };
  const draw = () => page.render([h('p', { key: 'a' }, '세션들. '), area({ key: 'b', area: '대화창' }, h(Part, { says: 'chat', state }))]);
  await draw();
  assert.match(page.text(), /세션들.*대화창: 화면에 문제가 생겼습니다.*진행 중인 작업도 계속됩니다.*chat is damaged/);
  assert.doesNotMatch(page.text(), /새로 고침/);
  assert.equal(log().length, 1);
  const [said, error] = log()[0];
  assert.match(String(said), /대화창/);
  assert.match((error as Error).message, /chat is damaged/);
  await page.press('다시 시도');
  assert.match(page.text(), /문제가 생겼습니다/);
  state.broken = false;
  await page.press('다시 시도');
  assert.equal(page.text(), '세션들. chat');
});

test('an area recovers by itself when something else is opened in it, and does not try what fails in a loop', async t => {
  logged(t);
  const broken = { broken: true, drawn: 0 }, fine = { broken: false };
  const draw = (showing: string, state: { broken: boolean }) => page.render(area({ area: '대화창', showing }, h(Part, { says: showing, state })));
  /** How often the broken one is drawn while `showing` is opened. */
  const tries = async (showing: string, state = broken) => { const before = broken.drawn; await draw(showing, state); return broken.drawn - before; };
  const once = await tries('claude:1');
  assert.equal(await tries('claude:1'), 0, 'an update of the same conversation does not try it again');
  await draw('claude:2', fine);
  assert.equal(page.text(), 'claude:2');
  assert.equal(await tries('claude:1'), once, 'a broken one opened after a working one is tried once');
  assert.match(page.text(), /claude:1 is damaged/);
  assert.equal(await tries('claude:3'), once, 'so is one opened after a broken one');
  assert.match(page.text(), /claude:3 is damaged/);
});

test('a failure put away stays away until the next one', async t => {
  logged(t);
  const state = { broken: true };
  const draw = (showing: string) => page.render(area({ area: '마스터', showing, dismissible: true }, h(Part, { says: showing, state })));
  await draw('master 1');
  await page.press('닫기'); await draw('master 1');
  assert.equal(page.text(), '');
  await draw('master 2');
  assert.match(page.text(), /master 2 is damaged/);
});

test('the whole page offers to reload', async t => {
  logged(t);
  await page.render(area({ area: 'Tower', whole: true }, h(Part, { says: 'app', state: { broken: true } })));
  assert.match(page.text(), /화면을 그리다가 문제가 생겼습니다.*다시 시도.*새로 고침/);
  setLanguage('en'); t.after(() => setLanguage('ko'));
  await page.render(area({ area: 'Tower', whole: true, showing: 'x' }, h(Part, { says: 'app', state: { broken: true } })));
  assert.match(page.text(), /Something went wrong while drawing the page.*Reload/);
});

test('a failed dialog is shown over the page only while it is open, and can be closed', async t => {
  logged(t);
  const state = { broken: true };
  let open = true;
  const draw = () => page.render(h(DialogBoundary, { area: '설정', open, onClose: () => { open = false; }, children: open && h(Part, { says: 'settings', state }) }));
  await draw();
  assert.match(page.text(), /설정: 화면에 문제가 생겼습니다/);
  await page.press('닫기'); await draw();
  assert.equal(page.text(), '');
  state.broken = false; open = true; await draw();
  assert.equal(page.text(), 'settings');
});

/** A lazily loaded part whose file answers as `load` says, the way a page shows one. */
const lazily = (load: () => Promise<{ default: () => ReactNode }>) => {
  const Lazy = lazyPart(load);
  return (showing = '1') => page.render(area({ area: '할 일', showing }, h(Suspense, { fallback: 'loading' }, h(Lazy))));
};

test('a part that could not load while the network was gone opens when tried again', async t => {
  logged(t);
  answers(t, () => { throw new TypeError('Failed to fetch'); });
  let online = false, loads = 0;
  const draw = lazily(async () => { loads++; if (!online) throw new TypeError('Failed to fetch dynamically imported module'); return { default: () => 'the todos' }; });
  await draw();
  assert.match(page.text(), /할 일: 화면을 불러오지 못했습니다.*연결이 잠시 끊겼을 수 있습니다.*다시 시도.*새로 고침/);
  await draw();
  assert.equal(loads, 1, 'nothing is loaded over and over by itself');
  online = true;
  await page.press('다시 시도');
  assert.deepEqual([page.text(), loads], ['the todos', 2]);
});

test('a part that could not load is loaded anew when the owner opens something else there', async t => {
  logged(t);
  answers(t, () => Response.json({ ok: true, version: APP_VERSION }));
  let online = false;
  const draw = lazily(async () => { if (!online) throw new TypeError('gone'); return { default: () => 'the todos' }; });
  await draw('a');
  assert.match(page.text(), /불러오지 못했습니다/, 'the same version still runs, so the files are there');
  online = true;
  await draw('b');
  assert.equal(page.text(), 'the todos');
});

test('a part that could not load is loaded anew after leaving its page and coming back', async t => {
  logged(t);
  answers(t, () => { throw new TypeError('offline'); });
  let online = false;
  const draw = lazily(async () => { if (!online) throw new TypeError('gone'); return { default: () => 'the todos' }; });
  await draw();
  assert.match(page.text(), /불러오지 못했습니다/);
  await page.render('the canvas');
  online = true;
  await draw();
  assert.equal(page.text(), 'the todos');
});

test('after a deployment the part says that Tower changed, offers a reload and never reloads by itself', async t => {
  logged(t);
  let reloads = 0;
  Object.assign(globalThis, { location: { reload: () => { reloads++; } } });
  // The health answer carries the version also while Tower is not healthy.
  const asked = answers(t, () => Response.json({ ok: false, version: '999.0.0' }, { status: 503 }));
  await lazily(async () => { throw new TypeError('Failed to fetch dynamically imported module'); })('c');
  assert.match(page.text(), /새 버전으로 바뀌어 이 화면을 열 수 없습니다.*첨부한 파일이나 저장하지 않은 내용/);
  assert.doesNotMatch(page.text(), /다시 시도/);
  assert.deepEqual([asked.mock.callCount(), reloads], [1, 0]);
  await page.press('새로 고침');
  assert.equal(reloads, 1);
});

test('two places showing one part share the new load', async t => {
  logged(t);
  answers(t, () => { throw new TypeError('offline'); });
  let online = false, loads = 0;
  const Lazy = lazyPart(async () => { loads++; if (!online) throw new Error('gone'); return { default: () => 'part. ' }; });
  const at = (key: string) => area({ key, area: key, frame: failure => h('div', null, failure) }, h(Suspense, { fallback: null }, h(Lazy)));
  await page.render(h('main', null, at('one'), at('two')));
  online = true;
  await page.press('다시 시도');
  await page.press('다시 시도');
  assert.deepEqual([page.text(), loads], ['part. part. ', 2]);
});

test('every lazily loaded part of the page can be tried again', async () => {
  const direct = [...await sourceFiles(['client/src'])].filter(([path, text]) => path !== 'client/src/common/lazy-part.tsx' && /\blazy\(/.test(text));
  assert.deepEqual(direct.map(([path]) => path), [], 'use lazyPart: React’s own lazy keeps a failed load for good');
});
