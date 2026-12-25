import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, Fragment } from 'react';
import { summarizeSlackStatus, type SlackPublicStatus, type SlackRule, type SlackWorkflow } from '../../../shared/slack.js';
import { later, livePage, refused } from '../../helpers/live-page.js';

const page = await livePage();
const [{ SlackPanel }, { SlackConversationBanner }, { SlackTonePanel }, { useSlackMonitor }, { setLanguage }] = await Promise.all([import('../../../client/src/slack/SlackPanel.js'), import('../../../client/src/slack/SlackReplyProposals.js'),
  import('../../../client/src/slack/SlackTonePanel.js'), import('../../../client/src/slack/use-slack-monitor.js'), import('../../../client/src/i18n/i18n.js')]);
setLanguage('ko');
test.afterEach(() => page.render(null));

const SUMMARY = '/api/slack/summary', EVENT = '/api/slack/event';
const rule = (name: string): SlackRule => ({ id: name, name, enabled: true, condition: 'any', instructions: 'do', replyInstructions: 'say', provider: 'codex' });
const conversation = (status: 'proposed' | 'sent' = 'proposed'): SlackWorkflow => ({ id: 'workflow', mode: 'conversation', sessionId: 'coordinator', status: 'completed', createdAt: '', updatedAt: '', rules: [],
  mention: { id: 'mention', teamId: 'team', channel: 'channel', user: 'user', ts: '1', threadTs: '1', text: 'help' }, replies: [{ requestKey: 'reply', text: 'It is fixed', status }] } as unknown as SlackWorkflow);
const slack = (names: string[], patch: Partial<SlackPublicStatus> = {}) => summarizeSlackStatus({ connected: true, enabled: true, status: 'connected', rules: names.map(rule), events: [], ...patch });
const panel = () => h(SlackPanel, { token: 'token', onClose() {} });
const submit = { preventDefault() {} };
const form = (id: string) => page.find('form').find(item => item.id === id)!;

test('the Slack settings are read when opened and every 5 seconds until closed', async t => {
  let answer = slack(['bugs']);
  const { times, pass } = page.serve(t, () => answer);
  await page.render(panel());
  await page.settle();
  assert.match(page.text(), /bugs/);
  answer = slack(['bugs', 'questions']);
  await pass(4_500);
  assert.equal(times(SUMMARY), 1);
  await pass(500);
  assert.equal(times(SUMMARY), 2);
  assert.match(page.text(), /questions/);
  await page.render(null);
  await pass(20_000);
  assert.equal(times(SUMMARY), 2);
});

test('rules being edited are never overwritten; saving them asks again and a discard goes back to what is saved', async t => {
  let answer = slack(['bugs']);
  const { asked, pass } = page.serve(t, ({ method, body }) => { if (method === 'POST') { answer = slack(body.rules.map((item: SlackRule) => item.name)); return {}; } return answer; });
  await page.render(panel());
  await page.settle();
  const edit = async (value: string) => { await page.fire(page.find('input').find(item => item.required && item.type === undefined)!, 'onChange', { target: { value } }); };
  await page.fire(page.find('button').find(item => item['aria-expanded'] === false)!, 'onClick');
  await edit('typed');
  answer = slack(['changed elsewhere']);
  await pass(5_000);
  assert.match(page.text(), /typed/);
  assert.doesNotMatch(page.text(), /changed elsewhere/);
  await page.press('되돌리기');
  assert.match(page.text(), /changed elsewhere/);
  await page.fire(page.find('button').find(item => item['aria-expanded'] === false)!, 'onClick');
  await edit('mine');
  await page.fire(form('slack-rules-form'), 'onSubmit', submit);
  await page.settle();
  assert.deepEqual(asked.slice(-2).map(item => item.path), ['/api/slack/rules?view=none', SUMMARY]);
  assert.match(page.text(), /지침을 저장했습니다/);
  assert.match(page.text(), /mine/);
  assert.doesNotMatch(page.text(), /저장하지 않은 변경 사항/);
});

test('rules that were saved stay on the page when what is read after them fails, and the next change adds to them', async t => {
  let answer: unknown = slack(['bugs']);
  const saved: [string, boolean][][] = [];
  const { pass } = page.serve(t, ({ method, body }) => { if (method === 'POST') { saved.push(body.rules.map((item: SlackRule) => [item.name, item.enabled])); answer = refused('no worker'); return {}; } return answer; });
  await page.render(panel()); await page.settle();
  const save = async () => { await page.fire(form('slack-rules-form'), 'onSubmit', submit); await page.settle(); };
  await page.fire(page.find('button').find(item => item['aria-expanded'] === false)!, 'onClick');
  await page.fire(page.find('input').find(item => item.required && item.type === undefined)!, 'onChange', { target: { value: 'mine' } });
  await save();
  assert.match(page.text(), /no worker/);
  assert.match(page.text(), /mine/);
  assert.doesNotMatch(page.text(), /저장하지 않은 변경 사항/);
  await page.fire(page.find('input').find(item => item['aria-label'] === '활성')!, 'onChange', { target: { checked: false } });
  await save();
  assert.deepEqual(saved, [[['mine', true]], [['mine', false]]]);
  answer = slack(['mine', 'added elsewhere']);
  await pass(5_000);
  assert.match(page.text(), /added elsewhere/, 'what the server says follows');
});

test('while Slack is being connected its tokens are not typed over', async t => {
  const slow = later();
  page.serve(t, ({ method }) => method === 'POST' ? slow.answer : slack([], { connected: false }));
  await page.render(panel()); await page.settle();
  assert.equal(page.usable('input').length, 2);
  await page.fire(page.find('form')[0]!, 'onSubmit', submit);
  assert.equal(page.usable('input').length, 0);
  slow.give(refused('Slack said no')); await page.settle();
  assert.equal(page.usable('input').length, 2);
});

test('a Slack change that failed says why and keeps what was typed', async t => {
  const { pass } = page.serve(t, ({ method }) => method === 'POST' ? refused('Slack said no') : slack(['bugs']));
  await page.render(panel());
  await page.settle();
  await page.fire(page.find('button').find(item => item['aria-expanded'] === false)!, 'onClick');
  await page.fire(page.find('input').find(item => item.required && item.type === undefined)!, 'onChange', { target: { value: 'typed' } });
  await page.fire(form('slack-rules-form'), 'onSubmit', submit);
  await page.settle();
  assert.match(page.text(), /Slack said no/);
  await pass(10_000);
  assert.match(page.text(), /Slack said no/);
  assert.match(page.text(), /typed/);
});

function Page() {
  const { slack: status } = useSlackMonitor(true);
  return h(Fragment, null, status && h(SlackTonePanel, { slack: status, token: 'token' }), h(SlackConversationBanner, { workflow: status?.events[0], token: 'token', connected: true, onShown() {} }));
}
for (const [outcome, fails] of [['sent', false], ['refused', true]] as const) test(`a reply that was ${outcome} has the list and its conversation read again at once`, async t => {
  let status: 'proposed' | 'sent' = 'proposed';
  const { times } = page.serve(t, ({ path, method }) => {
    if (method === 'POST') { if (fails) return refused('Slack said no'); status = 'sent'; return {}; }
    return path === SUMMARY ? slack([], { events: [conversation(status)] }) : conversation(status);
  });
  await page.render(h(Page));
  await page.settle();
  assert.deepEqual([times(SUMMARY), times(EVENT)], [1, 1]);
  await page.press('It is fixed');
  await page.settle();
  assert.deepEqual([times(SUMMARY), times(EVENT)], [2, 2]);
  assert.match(page.text(), fails ? /Slack said no/ : /Slack에 전송됨/);
});

test('a saved writing style is read again at once, one that failed is not', async t => {
  let fail = true;
  const { times } = page.serve(t, ({ method }) => method === 'POST' ? fail ? refused('no') : {} : slack([], { tone: { guide: 'short', enabled: true, status: 'ready' } }));
  await page.render(h(Page));
  await page.settle();
  await page.press('초기화');
  await page.settle();
  assert.equal(times(SUMMARY), 1);
  assert.match(page.text(), /설정을 저장하지 못했습니다/);
  fail = false;
  await page.press('초기화');
  await page.settle();
  assert.equal(times(SUMMARY), 2);
});

test('a look at Slack that failed says so only until one works', async t => {
  let fail = false;
  const { pass } = page.serve(t, () => fail ? refused('no worker') : slack(['bugs']));
  await page.render(panel());
  await page.settle();
  fail = true;
  await pass(5_000);
  assert.match(page.text(), /no worker/);
  fail = false;
  await pass(5_000);
  assert.doesNotMatch(page.text(), /no worker/);
});

for (const [of, element] of [['the Slack settings', panel], ['Slack and an open conversation', () => h(Page)]] as const) test(`a page nobody sees asks nothing about ${of}, and asks at once when it is seen again`, async t => {
  const { asked, pass } = page.serve(t, ({ path }) => path === SUMMARY ? slack([], { events: [conversation()] }) : conversation());
  await page.render(element());
  await page.settle();
  await page.hide();
  const before = asked.length;
  await pass(60_000);
  assert.equal(asked.length, before);
  await page.show();
  assert.equal(asked.length, before * 2);
});
