import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { afterEach, type TestContext } from 'node:test';
import { createElement as h, type ReactElement } from 'react';
import type { WorkspaceChanges, WorkspaceFileChange } from '../../../shared/workspace-changes.js';
import { mountRoot } from '../../helpers/mini-dom.js';
import { until } from '../../helpers/until.js';

// The terminal's own files load only in a browser or a bundle, and nothing here opens a terminal.
registerHooks({ resolve: (name, context, next) => name.startsWith('@xterm/') ? { url: 'data:text/javascript,export class Terminal {} export class FitAddon {}', format: 'module', shortCircuit: true } : next(name, context) });
const page = await mountRoot();
// What the workspace's frame measures itself with.
class Observer { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, { ResizeObserver: Observer, MutationObserver: Observer, innerWidth: 1440, matchMedia: () => ({ matches: false }) });
Object.assign(document, { querySelector: () => null });
Object.assign(document.body, { classList: { toggle() {}, remove() {} } });
const [{ WorkspaceContext, WorkspaceOverlayProvider, useOpenWorkspace }, { ChatPanel }, { ProjectGroupMenu }, { setLanguage }] = await Promise.all([
  import('../../../client/src/workspace/WorkspaceOverlay.js'), import('../../../client/src/chat/ChatPanel.js'), import('../../../client/src/project-groups/ProjectGroupHeader.js'), import('../../../client/src/i18n/i18n.js')]);
setLanguage('ko');
afterEach(() => page.render(null));

const commit = (letter: string) => letter.repeat(40);
/** A Tower whose folder /repo has changed `files` since `base`, and which conversation edited what; returns what it is asked. */
function tower(t: TestContext, answers: { base: string; files: string[]; edited?: Record<string, string[] | Response>; change?: (base: string | null) => Partial<WorkspaceFileChange> | Response }) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (address: string) => {
    const { pathname, searchParams: query } = new URL(address, 'http://tower.test');
    // The chat goes on loading: only which conversation it is matters here.
    if (pathname.startsWith('/api/sessions/')) return new Promise<Response>(() => {});
    if (pathname === '/api/workspace/changes') {
      asked.push('list');
      return Response.json({ repository: true, base: { kind: 'commit', commit: answers.base }, files: answers.files.map(path => ({ path, status: 'modified', added: 1, removed: 0 })) } satisfies WorkspaceChanges);
    }
    if (pathname === '/api/workspace/changes/edited') { const paths = answers.edited?.[query.get('session')!] ?? []; return paths instanceof Response ? paths : Response.json({ paths, outside: 1 }); }
    if (pathname === '/api/workspace/changes/file') {
      asked.push(`${query.get('path')} since ${query.get('base')?.[0]}`);
      const answer = answers.change!(query.get('base'));
      return answer instanceof Response ? answer : Response.json({ path: query.get('path')!, status: 'modified', diff: '', ...answer });
    }
    return Response.json(pathname === '/api/bootstrap' ? { token: 'token' } : { entries: [] });
  });
  return asked;
}
const nothing = () => {};
/** The chat itself, and a button that opens the folder's changes. */
function Chat({ session }: { session: string }) {
  const open = useOpenWorkspace()!;
  return [h('button', { key: 'open', onClick: () => open('/repo', 'changes') }, `open from ${session}`),
    h(ChatPanel, { key: 'chat', sessionId: session, allSessions: [], runs: [], token: 'token', connected: true, onClose: nothing, onNavigate: nothing, onSnapshotRefresh: nothing, onSessionUpdate: nothing })];
}
let shown: ReactElement;
const show = (...sessions: string[]) => page.render(shown = h(WorkspaceOverlayProvider, null, sessions.map(session => h(Chat, { key: session, session }))));
/** Waits until the page, with every answer so far drawn, says `what`. */
const says = (what: RegExp) => until(async () => { await page.render(shown); return what.test(page.text()); });
/** The files marked as edited by the conversation, in the page's order. */
const marked = () => [...page.text().matchAll(/(\w\.ts)이 대화/g)].map(match => match[1]);

test('“this chat” is the conversation open next to the changes, not the one they were opened from', async t => {
  tower(t, { base: commit('a'), files: ['a.ts', 'b.ts'], edited: { 'claude:a': ['a.ts'], 'claude:b': ['b.ts'] } });
  await show('claude:a');
  await page.press('open from claude:a');
  await says(/a\.ts이 대화/);
  assert.deepEqual(marked(), ['a.ts']);
  await show('claude:b');
  assert.doesNotMatch(page.text(), /a\.ts이 대화/, 'the earlier mark is gone at once');
  await says(/b\.ts이 대화/);
  assert.deepEqual(marked(), ['b.ts']);
  await show('claude:b', 'claude:a');
  await says(/a\.ts이 대화/);
  assert.deepEqual(marked(), ['a.ts'], 'of two open conversations, the later one lies on top');
  await show('claude:b');
  await says(/b\.ts이 대화/);
  await show();
  assert.match(page.text(), /b\.ts/, 'the changes stay open without a conversation');
  assert.doesNotMatch(page.text(), /이 대화/);
});

test('what this chat edited that cannot be read again is not told of as before', async t => {
  const answers = { base: commit('a'), files: ['a.ts', 'b.ts'], edited: { 'claude:a': ['a.ts'] as string[] | Response } };
  tower(t, answers);
  await show('claude:a');
  await page.press('open from claude:a');
  await says(/a\.ts이 대화/);
  assert.match(page.text(), /이 폴더 밖/);
  answers.edited['claude:a'] = Response.json({ error: 'no transcript' }, { status: 500 });
  answers.files = ['a.ts', 'c.ts'];
  await page.fire(page.find('button').filter(button => button['aria-label'] === '새로고침').at(-1)!, 'onClick');
  await says(/c\.ts/);
  await until(async () => { await page.render(shown); return !marked().length && !/이 폴더 밖/.test(page.text()); });
});

const openFirst = () => page.fire(page.find('button').find(button => button.className === 'workspace-change-row')!, 'onClick', { currentTarget: {} });
const added = (text: string) => ({ diff: `@@ -0,0 +1 @@\n+${text}\n` });
const gone = () => Response.json({ error: '비교 기준이던 커밋이 더는 없습니다. 목록을 새로고침하세요.' }, { status: 410 });

test('a file’s diff is asked against the commit its list was compared with, and the list is read again when that is gone', async t => {
  const answers = { base: commit('a'), files: ['a.ts'], change: (base: string | null): Partial<WorkspaceFileChange> | Response => base === answers.base ? added(`since ${base[0]}`) : gone() };
  const asked = tower(t, answers);
  await show('claude:a');
  await page.press('open from claude:a');
  await says(/수정됨/);
  // The branch was moved, and the commit the open list names went with it.
  answers.base = commit('b');
  await openFirst();
  await says(/since b/);
  assert.deepEqual(asked, ['list', 'a.ts since a', 'list', 'a.ts since b']);
  assert.doesNotMatch(page.text(), /더는 없습니다/);
});

test('a list that keeps naming a commit that is gone is read again once, and the reason stays', async t => {
  const asked = tower(t, { base: commit('c'), files: ['a.ts'], change: gone });
  await show('claude:a');
  await page.press('open from claude:a');
  await says(/수정됨/);
  await openFirst();
  await until(() => asked.length >= 4);
  for (let round = 0; round < 20; round++) { await new Promise(resolve => setImmediate(resolve)); await page.render(shown); }
  assert.deepEqual(asked, ['list', 'a.ts since c', 'list', 'a.ts since c']);
  assert.match(page.text(), /커밋이 더는 없습니다/);
});

test('a folder’s menu on the canvas opens its changes', async () => {
  const opened: unknown[][] = [];
  const data = { token: 'token', name: 'repo', title: '', path: '/repo', count: 1, active: 0, pinned: false, hidden: false, columns: 1, onColumnsChange() {}, disabled: false, saving: false, onUpdate: async () => true, onCreate() {}, machine: 'studio' };
  await page.render(h(WorkspaceContext.Provider, { value: (...folder) => { opened.push(folder); } }, h(ProjectGroupMenu, { data, onEditTitle() {}, onDone() {} })));
  await page.press('변경 내용 보기');
  assert.deepEqual(opened, [['/repo', 'changes', 'studio']]);
});
