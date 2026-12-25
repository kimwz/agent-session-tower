import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h, type ComponentProps } from 'react';
import type { ProviderHealth, Run, Session } from '../../../shared/types.js';
import { FakeStorage } from '../../helpers/browser-tabs.js';
import { later, livePage, refused, type Asked } from '../../helpers/live-page.js';

const page = await livePage();
Object.assign(document, { visibilityState: 'visible' });
Object.assign(globalThis, { innerWidth: 1440, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, localStorage: new FakeStorage(), sessionStorage: new FakeStorage(), location: new URL('http://tower.test/') });
const { ChatPanel } = await import('../../../client/src/chat/ChatPanel.js');
const { readDraft, saveDraft } = await import('../../../client/src/common/draft-storage.js');
const { setComposerDraft } = await import('../../../client/src/chat/chat-drafts.js');
const { setLanguage } = await import('../../../client/src/i18n/i18n.js');
setLanguage('ko');

const provider: ProviderHealth = { provider: 'claude', available: true, sessionCount: 1, models: [], efforts: [] };
const at = '2026-12-25T00:00:00Z', NODE = 'b'.repeat(32);
let conversations = 0;
/** A conversation with a turn under way and one message waiting behind it; each test has its own, as the page keeps the drafts. */
async function panel(t: TestContext, answer: (asked: Asked) => unknown, { node, draft, kept, connected = true, editable = true }: { node?: string; draft?: string; kept?: object; connected?: boolean; editable?: boolean } = {}) {
  const scope = (id: string) => node ? `@${node}/${id}` : id, id = scope(`claude:s${++conversations}`);
  const session: Session = { id, nativeId: 's', provider: 'claude', title: 'T', cwd: '/w', project: 'w', status: 'working', statusReason: '', createdAt: at, updatedAt: at, lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const run = (name: string, status: Run['status'], more: Partial<Run> = {}): Run => ({ id: scope(name), sessionId: id, status, createdAt: at, prompt: name, output: '', ...more });
  const waiting = run('waiting', 'queued', { prompt: 'fix the tset', canSteer: true, ...(editable ? { editable: true } : {}) });
  const server = page.serve(t, asked => asked.method === 'POST' ? answer(asked) : asked.path.endsWith('/compaction') ? { compaction: null } : { session, messages: [], hasMore: false });
  if (kept) saveDraft(id, kept);
  if (draft) setComposerDraft(id, { prompt: draft, attachments: [] });
  let refreshed = 0;
  const show = async (props: Partial<ComponentProps<typeof ChatPanel>> = {}) => {
    await page.render(h(ChatPanel, { sessionId: id, session, allSessions: [session], provider, runs: [run('running', 'running'), waiting], token: 'token', connected, widthProperty: null, compactionReady: false,
      ...(node ? { host: { name: 'studio', live: true, canWork: true, workspace: true } } : {}), onClose() {}, onNavigate() {}, onSnapshotRefresh, onSessionUpdate() {}, ...props }));
    await page.settle();
  };
  const onSnapshotRefresh = () => { refreshed++; };
  await page.render(null);
  await show();
  const button = (label: string) => page.find('button').find(props => [props.children].flat(9).includes(label));
  return { id, server, show, button, run, asks: () => server.asked.filter(item => item.method === 'POST').map(item => item.path), refreshed: () => refreshed, composer: () => page.find('textarea')[0] as { value: string; disabled: boolean } };
}

test('수정 puts the waiting message into the composer, kept before it is asked for, and leaves the turn alone', async t => {
  const answer = later(), kept: unknown[] = [];
  const f = await panel(t, () => { kept.push(readDraft(f.id)); return answer.answer; }, { draft: 'and run them' });
  await page.press('수정');
  assert.deepEqual(f.asks(), ['/api/runs/waiting/take-back']);
  assert.deepEqual(kept, [{ prompt: 'fix the tset\n\nand run them', taking: { run: 'waiting', before: { prompt: 'and run them' } } }]);
  assert.deepEqual([f.composer().value, f.composer().disabled, f.button('수정')!.disabled], ['fix the tset\n\nand run them', true, true]);
  assert.match(page.text(), /가져오는 중/);
  answer.give({ run: {} });
  await page.settle();
  assert.deepEqual([f.composer().value, f.composer().disabled, f.refreshed()], ['fix the tset\n\nand run them', false, 1]);
  await f.show({ runs: [f.run('running', 'running'), f.run('waiting', 'cancelled')] });
  await f.server.pass(10_000);
  assert.deepEqual(f.asks(), ['/api/runs/waiting/take-back'], 'asked once');
  assert.equal(f.button('수정'), undefined);
});

test('when its turn has begun the composer is as it was, and the page says why', async t => {
  const f = await panel(t, () => refused('이미 시작했거나 취소된 메시지라 고칠 수 없습니다.', 409), { draft: 'mine' });
  await page.press('수정');
  await page.settle();
  assert.deepEqual([f.composer().value, f.composer().disabled], ['mine', false]);
  assert.match(page.text(), /이미 시작했거나 취소된 메시지라 고칠 수 없습니다/);
  await f.server.pass(10_000);
  assert.equal(f.asks().length, 1);
});

test('an answer that was lost is asked for again until there is one, less and less often, on a joined computer too', async t => {
  let answers = 0;
  const f = await panel(t, () => { if (++answers < 8) throw new TypeError('Failed to fetch'); return { run: {} }; }, { node: NODE });
  await page.press('수정');
  await page.settle();
  assert.deepEqual([f.composer().value, f.composer().disabled, f.asks().length], ['fix the tset', true, 1]);
  for (const [index, seconds] of [2, 4, 8, 16, 30, 30, 30].entries()) {
    await f.server.pass(seconds * 1000 - 100);
    assert.deepEqual([f.composer().disabled, f.asks().length], [true, index + 1], `not before ${seconds} s`);
    await f.server.pass(100);
    assert.equal(f.asks().length, index + 2, `after ${seconds} s`);
  }
  assert.deepEqual([f.composer().value, f.composer().disabled], ['fix the tset', false]);
  assert.deepEqual(new Set(f.asks()), new Set([`/api/nodes/${NODE}/runs/waiting/take-back`]));
});

test('a page opened again goes on where the last one was closed, once the computer can be reached', async t => {
  const f = await panel(t, () => ({ run: {} }), { connected: false, kept: { prompt: 'fix the tset\n\nmine', taking: { run: 'waiting', before: { prompt: 'mine' } } } });
  await f.server.pass(5000);
  assert.deepEqual([f.asks(), f.composer().value, f.composer().disabled], [[], 'fix the tset\n\nmine', true]);
  await f.show({ connected: true });
  assert.deepEqual([f.asks(), f.composer().value, f.composer().disabled], [['/api/runs/waiting/take-back'], 'fix the tset\n\nmine', false]);
});

test('there is no button for a message that cannot be taken back', async t => {
  const f = await panel(t, () => ({}), { editable: false });
  assert.deepEqual([f.button('수정'), Boolean(f.button('대기 취소')), Boolean(f.button('지금 끼워넣기'))], [undefined, true, true], 'an older worker or computer says nothing about it');
});

test('while the computer is out of reach the button does nothing', async t => {
  const f = await panel(t, () => ({}), { connected: false });
  assert.equal(f.button('수정')!.disabled, true);
});
