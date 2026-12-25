import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h, type ComponentProps } from 'react';
import type { ProviderHealth } from '../../../shared/types.js';
import type { Host } from '../../../client/src/remote/hosts.js';
import type * as Dialog from '../../../client/src/sessions/NewSessionDialog.js';
import { MAX_DRAFT_AGE_MS } from '../../../client/src/common/draft-storage.js';
import { fakeBrowser } from '../../helpers/browser-tabs.js';
import { mountRoot, type ElementProps } from '../../helpers/mini-dom.js';

const B = 'b'.repeat(32), DAY = 86_400_000;
const screen = await mountRoot();
const providers: ProviderHealth[] = (['claude', 'codex'] as const).map(provider => ({ provider, available: true, sessionCount: 0, defaultModel: `${provider}-big`,
  models: [{ id: `${provider}-big`, label: 'Big' }, { id: `${provider}-small`, label: 'Small' }], efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] }));
const host = (node: string | undefined, name: string): Host => ({ ...(node ? { node } : {}), name, status: node ? 'connected' : 'local', live: true, canWork: true, workspace: true, known: true, providers });
type Answer = 'accepted' | 'lost' | { status: number; disposition: string };

/** The owner's page with the new-session dialog: what it shows, what they do in it and what is sent. */
function owner(t: TestContext) {
  const sent: Array<{ url: string; id?: string; body: Record<string, unknown> }> = [];
  let answer: Answer = 'accepted';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    if (!url.endsWith('/sessions')) return Response.json({ error: 'not here' }, { status: 404 });
    sent.push({ url, id: (init.headers as Record<string, string>)['X-Tower-Request-Id'], body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (answer === 'lost') throw new TypeError('Failed to fetch');
    if (answer !== 'accepted') return Response.json({ error: 'refused', disposition: answer.disposition }, { status: answer.status });
    return Response.json({ session: { id: 'claude:new', cwd: '/work' }, run: { id: 'run', sessionId: 'claude:new' } });
  });
  const tab = fakeBrowser<typeof Dialog>("export * from './sessions/NewSessionDialog'").tab();
  let page = tab.load();
  const field = (kind: string, suffix: string) => screen.find(kind).find(props => String(props.id).endsWith(suffix))!;
  const select = (name: string) => screen.find('select').find(props => props.className === name);
  const change = (element: ElementProps, value: string) => screen.fire(element, 'onChange', { target: { value } });
  return {
    sent,
    /** Opens it with the general button beside a conversation in `/work/open`, or with a folder's own button. */
    async open(folder?: string, props: Partial<ComponentProps<typeof Dialog.NewSessionDialog>> = {}) {
      await screen.render(null);
      await screen.render(h(page.NewSessionDialog, { providers, hosts: [host(undefined, 'here'), host(B, 'studio')], projects: [['/work/open', 'open']], initialCwd: '/work/open', folder,
        token: 'token', connected: true, onClose: () => {}, onCreated: () => {}, ...props }));
    },
    async reload() { await screen.render(null); page = tab.load(); },
    shown: () => ({ computer: select('new-session-machine')!.value as string, folder: field('input', '-folder').value as string, tool: screen.find('input').find(props => props.type === 'radio' && props.checked)!.value as string,
      model: select('model-picker')!.value as string, effort: select('model-picker effort-picker')!.value as string, title: field('input', '-title').value as string, prompt: field('textarea', '-prompt').value as string }),
    write: (prompt: string) => change(field('textarea', '-prompt'), prompt),
    async aim(at: { computer?: string; folder?: string; tool?: string; model?: string; effort?: string }) {
      if (at.computer !== undefined) await change(select('new-session-machine')!, at.computer);
      if (at.tool) await screen.fire(screen.find('input').find(props => props.type === 'radio' && props.value === at.tool)!, 'onChange');
      if (at.folder) await change(field('input', '-folder'), at.folder);
      if (at.model) await change(select('model-picker')!, at.model);
      if (at.effort) await change(select('model-picker effort-picker')!, at.effort);
    },
    async start(how: Answer = 'accepted') { answer = how; await screen.fire(screen.find('form')[0], 'onSubmit', { preventDefault() {} }); return sent.at(-1)!; },
  };
}
const THERE = { computer: B, folder: '/srv/shop', tool: 'codex', model: 'codex-small', effort: 'high' };
const FRESH = { computer: '', folder: '/work/open', tool: 'claude', model: '', effort: '', title: '', prompt: '' };

test('words come back with the computer, folder, tool, model and effort they were written for', async t => {
  const page = owner(t);
  await page.open();
  await page.aim(THERE);
  await page.write('fix the shop');
  await page.reload();
  await page.open(undefined, { initialCwd: '/work/another' });
  assert.deepEqual(page.shown(), { ...THERE, title: '', prompt: 'fix the shop' });
  assert.match(screen.text(), /쓰던 내용을 불러왔습니다/);
});

test('a folder’s own button opens neither another folder’s draft nor the general one', async t => {
  const page = owner(t);
  await page.open('/work/a');
  await page.write('for a');
  await page.reload();
  await page.open('/work/b');
  assert.deepEqual(page.shown(), { ...FRESH, folder: '/work/b' });
  await page.write('for b');
  await page.open();
  assert.deepEqual(page.shown(), FRESH);
  await page.write('anywhere');
  await page.reload();
  for (const [folder, prompt] of [['/work/a', 'for a'], ['/work/b', 'for b'], [undefined, 'anywhere']] as const) {
    await page.open(folder);
    assert.deepEqual([page.shown().folder, page.shown().prompt], [folder ?? '/work/open', prompt]);
  }
});

test('a start whose answer was lost stays the same request over an edit that changes nothing', async t => {
  const page = owner(t);
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  assert.match(first.id!, /^[0-9a-f-]{36}$/);
  await page.write('fix the shop ');
  await page.reload();
  await page.open();
  assert.match(screen.text(), /결과를 확인하지 못했습니다.*한 번만 시작됩니다/);
  assert.doesNotMatch(screen.text(), /화면이 닫/);
  assert.equal((await page.start('lost')).id, first.id);
  await page.write('fix the shop tomorrow');
  assert.doesNotMatch(screen.text(), /한 번만/, 'changed words are another request, so nothing is promised about them');
  await page.write('fix the shop');
  assert.match(screen.text(), /한 번만/);
  await page.write('fix the shop tomorrow');
  assert.notEqual((await page.start()).id, first.id);
  await page.reload(); await page.open();
  assert.deepEqual(page.shown(), FRESH, 'a started session leaves nothing behind');
});

test('on this computer a start whose answer was lost is the same request too, but the owner still looks first', async t => {
  const page = owner(t);
  await page.open(); await page.write('fix the shop');
  const first = await page.start('lost');
  await page.reload(); await page.open();
  assert.match(screen.text(), /세션 목록에 없을 때만/);
  assert.equal((await page.start({ status: 409, disposition: 'uncertain' })).id, first.id);
  assert.notEqual((await page.start()).id, first.id, 'told to look first, they start it anew');
});

test('a changed start that is refused does not take the place of the one that may have run', async t => {
  const page = owner(t);
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  await page.write('fix the shop!');
  assert.notEqual((await page.start({ status: 400, disposition: 'not-admitted' })).id, first.id);
  await page.write('fix the shop');
  assert.equal((await page.start({ status: 409, disposition: 'uncertain' })).id, first.id);
  await page.reload(); await page.open();
  assert.match(screen.text(), /세션 목록에 없을 때만/, 'that computer cannot tell, so the owner looks first');
  assert.notEqual((await page.start()).id, first.id);
});

test('the same session started with another button, on the same page, is the same request', async t => {
  const page = owner(t);
  await page.open('/work/open'); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  assert.equal((await page.start('lost')).id, first.id);
  await page.write('another thing');
  assert.notEqual((await page.start('lost')).id, first.id);
  await page.open('/work/open');
  assert.equal((await page.start()).id, first.id, 'what was started in between does not take its place');
});

test('starting over on the same page makes the same words a new session', async t => {
  const page = owner(t);
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  await page.open();
  await screen.press('비우고 새로 쓰기');
  await page.aim(THERE); await page.write('fix the shop');
  assert.notEqual((await page.start()).id, first.id);
});

test('starting over leaves nothing of the earlier request, its target included', async t => {
  const page = owner(t);
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  await page.reload();
  await page.open(undefined, { initialCwd: '/work/another' });
  await screen.press('비우고 새로 쓰기');
  assert.deepEqual(page.shown(), { ...FRESH, folder: '/work/another' });
  assert.doesNotMatch(screen.text(), /비우고 새로 쓰기/);
  await page.aim(THERE); await page.write('fix the shop');
  assert.notEqual((await page.start()).id, first.id);
});

test('a start older than the joined computer remembers is not offered as the same one, however often the dialog was opened', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 25) });
  const page = owner(t);
  await page.open(); await page.aim(THERE); await page.write('fix the shop');
  const first = await page.start('lost');
  t.mock.timers.tick(MAX_DRAFT_AGE_MS - DAY);
  await page.reload(); await page.open();
  assert.match(screen.text(), /한 번만/);
  assert.equal((await page.start('lost')).id, first.id, 'sent again, but no younger for it');
  t.mock.timers.tick(2 * DAY);
  await page.reload(); await page.open();
  assert.equal(page.shown().prompt, 'fix the shop');
  assert.doesNotMatch(screen.text(), /한 번만/);
  assert.notEqual((await page.start()).id, first.id);
});

test('on this computer the owner is told to look first, and a prepared request neither shows nor replaces the draft', async t => {
  const page = owner(t);
  await page.open(); await page.write('look around');
  await page.start('lost');
  await page.open(undefined, { draft: { title: 'Prepared', prompt: 'prepared words' } });
  assert.deepEqual([page.shown().title, page.shown().prompt], ['Prepared', 'prepared words']);
  await page.write('prepared words, changed');
  await page.open();
  assert.equal(page.shown().prompt, 'look around');
  assert.match(screen.text(), /결과를 확인하지 못했습니다.*세션 목록에 없을 때만/);
});
