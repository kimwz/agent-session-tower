import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, type ReactElement } from 'react';
import type { PublicAgentOverview } from '../../../shared/public-agents.js';
import type { Trigger, TriggerEvent, TriggerOverview, TriggerSummary } from '../../../shared/triggers.js';
import type { SessionDetail } from '../../../shared/types.js';
import type { TriggerComputer } from '../../../client/src/triggers/TriggerPanel.js';
import { later, livePage, refused } from '../../helpers/live-page.js';

const page = await livePage();
const [{ SettingsFrameContext }, { TriggerPanel }, { PublicAgentsPanel }, { TriggerEventDetail }, { GitHubReplyProposals }, { SessionTail }, { blankTrigger }, { setLanguage }] = await Promise.all([
  import('../../../client/src/settings/SettingsPane.js'), import('../../../client/src/triggers/TriggerPanel.js'), import('../../../client/src/triggers/PublicAgentsPanel.js'), import('../../../client/src/triggers/TriggerMonitorPanel.js'),
  import('../../../client/src/triggers/GitHubReplyProposals.js'), import('../../../client/src/chat/SessionTail.js'), import('../../../client/src/triggers/trigger-helpers.js'), import('../../../client/src/i18n/i18n.js')]);
setLanguage('ko');
test.afterEach(() => page.render(null));

const nothing = () => {};
const frames = { true: { active: true, close: nothing, guard: nothing }, false: { active: false, close: nothing, guard: nothing } };
const NODE = 'c'.repeat(32);
const computer = (ready = true): TriggerComputer => ({ node: NODE, name: 'office', providers: [], ready, connected: ready });
const trigger = (name: string, patch: Partial<Trigger> = {}) => ({ ...blankTrigger(), id: name, name, revision: 1, createdAt: '', updatedAt: '', createdBy: { kind: 'owner' }, updatedBy: { kind: 'owner' }, ...patch }) as Trigger;
const overview = (...triggers: Trigger[]): TriggerOverview => ({ triggers: triggers.map(item => ({ id: item.id, name: item.name, enabled: true, kind: 'schedule', revision: item.revision, updatedBy: { kind: 'owner' }, updatedAt: '' }) as TriggerSummary), recent: [] });
const listed = (...triggers: Trigger[]) => ({ result: { triggers, overview: overview(...triggers) } });
const LIST = '/api/v1/triggers.list', THERE = `/api/nodes/${NODE}/v1/triggers.list`;
const triggers = (own: Trigger[], { active = true, ready = true } = {}) => page.render(h(SettingsFrameContext.Provider, { value: frames[`${active}`] }, h(TriggerPanel, { token: 'token', overview: overview(...own), providers: [], projects: [], computers: [computer(ready)], onOpenSlack: nothing })));
const choose = (node: string) => page.fire(page.find('select')[0]!, 'onChange', { target: { value: node } });

test('this computer’s triggers are read again when the live overview says one changed, never on a clock', async t => {
  let own = [trigger('nightly')];
  const { times, pass } = page.serve(t, () => listed(...own));
  await triggers(own); await page.settle();
  assert.match(page.text(), /nightly/);
  await pass(30_000);
  assert.equal(times(LIST), 1);
  own = [trigger('weekly', { revision: 2 })];
  await triggers(own); await page.settle();
  assert.equal(times(LIST), 2);
  assert.match(page.text(), /weekly/);
  await page.fire(page.find('button').find(item => item.role === 'tab' && item['aria-selected'] === false)!, 'onClick');
  await page.settle();
  assert.equal(times(LIST), 3, 'the archived ones are another list');
  assert.match(page.text(), /보관된 트리거가 없습니다/);
});

test('a joined computer’s triggers are read every 5 seconds while shown and connected', async t => {
  let there = [trigger('office-job')];
  const { times, pass } = page.serve(t, ({ path }) => path === THERE ? listed(...there) : path === LIST ? listed(trigger('local-job')) : refused('not here', 404));
  await triggers([trigger('local-job')]); await page.settle();
  await choose(NODE);
  assert.doesNotMatch(page.text(), /local-job/, 'never this computer’s triggers under another one’s name');
  await page.settle();
  assert.match(page.text(), /office-job/);
  const first = times(THERE);
  there = [trigger('office-job-changed')];
  await pass(5_000);
  assert.equal(times(THERE), first + 1);
  assert.match(page.text(), /office-job-changed/);
  await triggers([trigger('local-job')], { active: false });
  await pass(20_000);
  assert.equal(times(THERE), first + 1, 'a hidden section asks for nothing');
  await triggers([trigger('local-job')], { ready: false }); await page.settle();
  await pass(20_000);
  assert.match(page.text(), /office에 지금 연결되어 있지 않습니다/);
  assert.equal(times(THERE), first + 1, 'nor one whose computer is away');
  await triggers([trigger('local-job')]); await page.settle();
  assert.ok(times(THERE) > first + 1);
});

test('what a change on one computer said is not shown under another', async t => {
  const outcome = later();
  page.serve(t, ({ path }) => path.endsWith('triggers.run') ? outcome.answer : path === THERE ? listed(trigger('office-job')) : path === LIST ? listed(trigger('local-job')) : refused('not here', 404));
  await triggers([trigger('local-job')]); await page.settle();
  await choose(NODE); await page.settle();
  await page.fire(page.find('button').find(item => item['aria-label'] === '지금 실행')!, 'onClick');
  await choose(''); await page.settle();
  outcome.give(refused('that computer said no')); await page.settle();
  assert.doesNotMatch(page.text(), /that computer said no/);
  assert.match(page.text(), /local-job/);
});

const agents = (...names: string[]) => ({ agents: names.map(name => ({ id: name, name, slug: name, cwd: '/w', description: '', scope: '', workInstructions: '', provider: 'claude', intakeProvider: 'claude', conversation: 'visitor', enabled: true, passwordSet: false, createdAt: '', updatedAt: '', conversations: [], requests: [] })), listener: { port: 0, publicUrl: '', listening: false } }) as unknown as PublicAgentOverview;
test('public agents are read every 4 seconds until closed, and a change shows what it answered', async t => {
  const { asked, times, pass } = page.serve(t, ({ method }) => method === 'POST' ? agents('intake', 'answered') : agents('intake'));
  await page.render(h(PublicAgentsPanel, { token: 'token', providers: [], projects: [], onClose: nothing })); await page.settle();
  await pass(4_000);
  assert.equal(times('/api/public-agents'), 2);
  await page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: false } }); await page.settle();
  assert.match(page.text(), /answered/);
  assert.equal(asked.at(-1)!.path, '/api/public-agents/update');
  await page.render(null);
  await pass(20_000);
  assert.equal(asked.length, 3);
});

const run = (status: TriggerEvent['status'], updatedAt = '1'): TriggerEvent => ({ id: 'event', triggerId: 'nightly', triggerName: 'nightly', triggerRevision: 1, kind: 'schedule', dedupKey: '', occurredAt: '', receivedAt: '', updatedAt, status, input: { instructions: 'do it' }, summary: 'ran', requestId: '' }) as unknown as TriggerEvent;
test('a trigger run is followed every 5 seconds until it finishes, and 15 seconds after a failed look', async t => {
  let answer: unknown = { result: { event: run('running') } };
  const updates: string[] = [];
  const { asked, pass } = page.serve(t, () => answer);
  await page.render(h(TriggerEventDetail, { eventId: 'event', token: 'token', onNavigate: nothing, onUpdate: event => updates.push(event.updatedAt) })); await page.settle();
  await pass(5_000);
  assert.equal(asked.length, 2);
  answer = refused('no worker');
  await pass(5_000);
  assert.equal(asked.length, 3);
  assert.match(page.text(), /실행 기록을 불러오지 못했습니다.*no worker/);
  assert.match(page.text(), /ran/);
  answer = { result: { event: run('completed', '2') } };
  await pass(14_500);
  assert.equal(asked.length, 3);
  await pass(500);
  assert.equal(asked.length, 4);
  assert.doesNotMatch(page.text(), /no worker/);
  assert.equal(updates.at(-1), '2');
  await pass(60_000);
  assert.equal(asked.length, 4);
});

const conversation = (text: string, status = 'proposed') => ({ result: { conversation: { id: 'w', status: 'completed', repository: 'o/r', issue: 7, replies: [{ requestKey: 'k', text, status }] } } });
const proposals = (sessionId: string, enabled = true): ReactElement => h(GitHubReplyProposals, { token: 'token', sessionId, enabled });
test('comment proposals are followed every 4 seconds, 8 after a failed look, and never for a chat that has none', async t => {
  let answer: unknown = conversation('first');
  const { asked, pass } = page.serve(t, () => answer);
  await page.render(proposals('a')); await page.settle();
  answer = conversation('second');
  await pass(4_000);
  assert.match(page.text(), /second/);
  answer = refused('no worker');
  await pass(4_000);
  assert.match(page.text(), /second/); assert.doesNotMatch(page.text(), /no worker/);
  assert.equal(asked.length, 3);
  await pass(7_500);
  assert.equal(asked.length, 3);
  answer = refused('not a GitHub coordinator conversation', 404);
  await pass(500);
  assert.equal(asked.length, 4);
  assert.doesNotMatch(page.text(), /second/);
  await pass(60_000);
  assert.equal(asked.length, 4);
  await page.render(proposals('b')); await page.settle();
  assert.equal(asked.length, 5);
  await page.render(proposals('b', false));
  await page.render(proposals('c', false)); await page.settle();
  assert.equal(asked.length, 5);
});

test('a comment that could not be posted says why, can be approved again, and its conversation is read at once', async t => {
  const { asked } = page.serve(t, ({ path }) => path.endsWith('approveReply') ? refused('GitHub said no') : conversation('Fixed'));
  await page.render(proposals('a')); await page.settle();
  await page.press('Fixed'); await page.settle();
  assert.match(page.text(), /GitHub said no/);
  assert.deepEqual(asked.map(item => item.path), ['/api/v1/github.conversation', '/api/v1/github.approveReply', '/api/v1/github.conversation']);
  await page.press('Fixed'); await page.settle();
  assert.equal(asked.filter(item => item.path.endsWith('approveReply')).length, 2);
});

const chat = (id: string, text: string): SessionDetail => ({ session: { id, provider: 'claude', status: 'working', cwd: '/w', title: id } as unknown as SessionDetail['session'], messages: [{ id: text, role: 'assistant', text, timestamp: '2026-12-25T00:00:00Z' }] as SessionDetail['messages'], hasMore: false });
test('the end of an automation’s chat is read every 3 seconds, and never another chat’s', async t => {
  let text = 'working on it';
  const slow = later();
  const { asked, pass } = page.serve(t, ({ path }) => path.includes('slow') ? slow.answer : chat(path.includes('/two?') ? 'two' : 'one', text));
  const tail = (id: string) => page.render(h(SessionTail, { sessionId: id, onNavigate: nothing }));
  await tail('one'); await page.settle();
  assert.match(page.text(), /working on it/);
  text = 'done';
  await pass(3_000);
  assert.equal(asked.length, 2);
  assert.match(page.text(), /done/);
  await tail('slow'); await page.settle();
  assert.doesNotMatch(page.text(), /done/);
  assert.match(page.text(), /대화를 여는 중/);
  await tail('two'); await page.settle();
  assert.equal(asked[2]!.signal?.aborted, true);
  slow.give(chat('slow', 'late')); await page.settle();
  assert.match(page.text(), /done/); assert.doesNotMatch(page.text(), /late/);
});

test('a trigger change on a joined computer that failed says why, whatever is read after it', async t => {
  const { pass } = page.serve(t, ({ path }) => path.endsWith('triggers.run') ? refused('no worker there') : path === THERE ? listed(trigger('office-job')) : path === LIST ? listed(trigger('local-job')) : refused('not here', 404));
  await triggers([trigger('local-job')]); await page.settle();
  await choose(NODE); await page.settle();
  await page.fire(page.find('button').find(item => item['aria-label'] === '지금 실행')!, 'onClick'); await page.settle();
  assert.match(page.text(), /no worker there/);
  await pass(10_000);
  assert.match(page.text(), /no worker there/);
});

test('a public agent change that failed says why, whatever is read after it', async t => {
  const { pass } = page.serve(t, ({ method }) => method === 'POST' ? refused('port is taken') : agents('intake'));
  await page.render(h(PublicAgentsPanel, { token: 'token', providers: [], projects: [], onClose: nothing })); await page.settle();
  await page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: false } }); await page.settle();
  assert.match(page.text(), /port is taken/);
  await pass(8_000);
  assert.match(page.text(), /port is taken/);
});

test('a look at the public agents asked for before a change never undoes it on the page', async t => {
  const slow = later();
  let looks = 0;
  const { pass } = page.serve(t, ({ method }) => method === 'POST' ? agents('answered') : ++looks === 2 ? slow.answer : agents('intake'));
  await page.render(h(PublicAgentsPanel, { token: 'token', providers: [], projects: [], onClose: nothing })); await page.settle();
  await pass(4_000);
  await page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: false } }); await page.settle();
  slow.give(agents('intake')); await page.settle();
  assert.match(page.text(), /answered/);
  assert.doesNotMatch(page.text(), /intake/);
});

for (const [of, show, answer] of [
  ['another computer’s triggers', async () => { await triggers([trigger('local-job')]); await page.settle(); await choose(NODE); }, listed(trigger('office-job'))],
  ['the public agents', () => page.render(h(PublicAgentsPanel, { token: 'token', providers: [], projects: [], onClose: nothing })), agents('intake')],
  ['a trigger run', () => page.render(h(TriggerEventDetail, { eventId: 'event', token: 'token', onNavigate: nothing })), { result: { event: run('running') } }],
  ['comment proposals', () => page.render(proposals('a')), conversation('Fixed')],
  ['an automation’s chat', () => page.render(h(SessionTail, { sessionId: 'one', onNavigate: nothing })), chat('one', 'done')],
] as const) test(`a page nobody sees asks nothing about ${of}, and asks at once when it is seen again`, async t => {
  const { asked, pass } = page.serve(t, ({ path }) => path.endsWith('models.get') ? refused('not here', 404) : answer);
  await show(); await page.settle();
  await page.hide();
  const before = asked.length;
  await pass(60_000);
  assert.equal(asked.length, before);
  await page.show();
  assert.equal(asked.length, before + 1);
});
