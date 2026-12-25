import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h, type ComponentProps } from 'react';
import type { ProviderHealth, Run, Session, SessionCompaction } from '../../../shared/types.js';
import { FakeStorage } from '../../helpers/browser-tabs.js';
import { mountRoot } from '../../helpers/mini-dom.js';

const page = await mountRoot();
Object.assign(document, { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} });
Object.assign(globalThis, { localStorage: new FakeStorage(), sessionStorage: new FakeStorage(), location: new URL('http://tower.test/') });
const { ChatPanel } = await import('../../../client/src/chat/ChatPanel.js');
const { scopedId } = await import('../../../client/src/remote/scope.js');
const { setLanguage } = await import('../../../client/src/i18n/i18n.js');

const NODE = 'b'.repeat(32);
const provider: ProviderHealth = { provider: 'claude', available: true, sessionCount: 1, models: [], efforts: [] };
const compaction: SessionCompaction = { id: 'job', sessionId: 'claude:s', state: 'summarizing', createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:01Z' };

/** Each panel has its own run: the page remembers which approvals it answered. */
let panels = 0;
/** The panel of a conversation working on a computer whose worker waits for its update, here (`node` absent) or joined. */
async function panel(t: TestContext, node: string | undefined, host?: ComponentProps<typeof ChatPanel>['host']) {
  const sent: string[] = [], id = `run-${++panels}`;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    if (init.method === 'POST') { sent.push(url); return Response.json(url.endsWith('/compaction/cancel') ? { compaction: { ...compaction, state: 'cancelled' } } : { ok: true }); }
    if (url.endsWith('/compaction')) return Response.json({ compaction });
    return Response.json({ session, messages: [], hasMore: false });
  });
  // The page would ask again about a running compaction; the test ends first.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  setLanguage('ko');
  const session: Session = { id: scopedId(node, 'claude:s'), nativeId: 's', provider: 'claude', title: 'T', cwd: '/w', project: 'w', status: 'working', statusReason: '', createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z', lastMessage: '', messageCount: 0, isSubagent: false, resumable: true };
  const run: Run = { id: scopedId(node, id), sessionId: session.id, status: 'running', createdAt: '2026-12-25T00:00:00Z', prompt: 'Continue', output: '',
    approvals: [{ id: 'approval', toolName: 'Bash', description: 'Run it', input: { command: 'true' } }] };
  const waiting: Run = { id: scopedId(node, 'waiting'), sessionId: session.id, status: 'queued', createdAt: '2026-12-25T00:00:01Z', prompt: 'Next', output: '', canSteer: true };
  await page.render(null);
  await page.render(h(ChatPanel, { sessionId: session.id, session, allSessions: [session], provider, host, compactionReady: false, runs: [run, waiting], token: 'token', connected: true, widthProperty: null,
    onClose() {}, onNavigate() {}, onSnapshotRefresh() {}, onSessionUpdate() {}, onSessionClose() {} }));
  const text = (children: unknown): string => Array.isArray(children) ? children.map(text).join('') : typeof children === 'string' ? children : '';
  const button = (label: string) => page.find('button').find(props => props['aria-label'] === label || text(props.children) === label);
  return { id, sent, off: (label: string) => { const found = button(label); assert.ok(found, `no button ${label} in: ${page.text()}`); return Boolean(found.disabled); } };
}
const joined = { name: 'studio', live: true, canWork: false, workspace: true };

test('work on a joined computer whose worker waits for its update can be stopped and answered, and no more is sent there', async t => {
  const f = await panel(t, NODE, joined);
  assert.deepEqual([f.off('중지'), f.off('한 번 허용'), f.off('거절')], [false, false, false]);
  assert.deepEqual([f.off('지금 끼워넣기'), f.off('세션 종료'), f.off('세션 압축')], [true, true, true]);
  assert.equal(page.find('textarea')[0].disabled, true);
  await page.press('중지');
  await page.fire(page.find('form').find(props => props.autoComplete === 'off')!, 'onSubmit', { preventDefault() {} });
  assert.deepEqual(f.sent, [`/api/nodes/${NODE}/runs/${f.id}/cancel`, `/api/nodes/${NODE}/runs/${f.id}/approvals/approval`]);
});

test('nothing is stopped or answered on a joined computer that is out of reach', async t => {
  const f = await panel(t, NODE, { ...joined, live: false });
  assert.deepEqual([f.off('중지'), f.off('한 번 허용')], [true, true]);
});

for (const [where, node, host, path] of [['this computer', undefined, undefined, '/api'], ['a joined computer', NODE, joined, `/api/nodes/${NODE}`]] as const) {
  test(`a compaction under way on ${where} is shown and can be cancelled while its worker waits for the update; none starts`, async t => {
    const f = await panel(t, node, host);
    assert.match(page.text(), /세션 압축 · 요약하는 중/);
    assert.equal(f.off('세션 압축'), true);
    await page.press('취소');
    assert.deepEqual(f.sent, [`${path}/sessions/claude%3As/compaction/cancel`]);
    assert.doesNotMatch(page.text(), /요약하는 중/);
  });
}
