import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import type { ClaudeAccountsAnswer, ClaudeLoginStatus } from '../../../shared/types.js';
import { later, livePage, refused } from '../../helpers/live-page.js';

const page = await livePage();
const [{ ClaudeAccounts, ClaudeLoginDialog }, { setLanguage }] = await Promise.all([import('../../../client/src/providers/ClaudeAccounts.js'), import('../../../client/src/i18n/i18n.js')]);
setLanguage('ko');
test.afterEach(() => page.render(null));

const target = { token: 'token', base: '/api/accounts/claude' };
const answer = (active: string, login?: ClaudeLoginStatus): ClaudeAccountsAnswer => ({ available: true, accounts: ['one', 'two'].map(id => ({ id, email: `${id}@example.com`, active: id === active })), ...(login ? { login } : {}) } as unknown as ClaudeAccountsAnswer);
const reads = (asked: { method: string }[]) => asked.filter(item => item.method === 'GET').length;

test('the saved accounts are read every 20 seconds, and a switch shows what it answered', async t => {
  const { asked, pass } = page.serve(t, ({ method }) => answer(method === 'POST' ? 'two' : 'one'));
  await page.render(h(ClaudeAccounts, { target, onAddAccount() {} }));
  await page.settle();
  assert.match(page.text(), /one@example.com사용 중/);
  await pass(19_500);
  assert.equal(reads(asked), 1);
  await pass(500);
  assert.equal(reads(asked), 2);
  await page.press('전환');
  await page.settle();
  assert.match(page.text(), /two@example.com사용 중/);
  assert.equal(reads(asked), 2, 'the change itself says how it is now');
});

test('a sign-in is started once, followed every 1.5 seconds while it runs, and cancelled only when it had not ended', async t => {
  let login: ClaudeLoginStatus = { id: 'l', state: 'starting' }, started!: () => void;
  const opened = new Promise<void>(resolve => { started = resolve; });
  const { asked, pass } = page.serve(t, async ({ path, method }) => { if (path.endsWith('login/start')) await opened; return method === 'GET' && login.state === 'starting' ? refused('busy') : answer('one', login); });
  await page.render(h(ClaudeLoginDialog, { target, onClose() {} }));
  await page.settle();
  started(); await page.settle();
  await pass(1_500);
  assert.ok(reads(asked) > 0);
  assert.doesNotMatch(page.text(), /busy/, 'a missed reading is followed by the next one');
  login = { id: 'l', state: 'waiting_code', url: 'https://claude.example/login' };
  await pass(1_500);
  assert.match(page.text(), /Claude 로그인 페이지 열기/);
  login = { id: 'l', state: 'done', account: { email: 'new@example.com' } } as ClaudeLoginStatus;
  await pass(1_500);
  assert.match(page.text(), /new@example.com 계정을 저장했습니다/);
  const followed = reads(asked);
  await pass(10_000);
  assert.equal(reads(asked), followed);
  await page.press('닫기');
  assert.deepEqual(asked.filter(item => item.method === 'POST').map(item => item.path), ['/api/accounts/claude/login/start']);
});

test('a refused code says why; closing a sign-in that runs cancels it', async t => {
  const { asked, pass } = page.serve(t, ({ path }) => path.endsWith('login/code') ? refused('wrong code', 400) : answer('one', { id: 'l', state: 'waiting_code', url: 'https://claude.example/login' }));
  await page.render(h(ClaudeLoginDialog, { target, onClose() {} }));
  await page.settle();
  await page.fire(page.find('input')[0]!, 'onChange', { target: { value: 'code' } });
  await page.fire(page.find('form')[0]!, 'onSubmit', { preventDefault() {} });
  await page.settle();
  assert.match(page.text(), /wrong code/);
  await pass(3_000);
  assert.match(page.text(), /wrong code/);
  await page.fire(page.find('button').find(item => item['aria-label'] === '닫기')!, 'onClick');
  assert.equal(asked.at(-1)!.path, '/api/accounts/claude/login/cancel');
});

test('a look at the accounts that failed says so only until one works', async t => {
  let fail = true;
  const { pass } = page.serve(t, () => fail ? refused('no worker') : answer('one'));
  await page.render(h(ClaudeAccounts, { target, onAddAccount() {} }));
  await page.settle();
  assert.match(page.text(), /no worker/);
  fail = false;
  await pass(20_000);
  assert.match(page.text(), /one@example.com/);
  assert.doesNotMatch(page.text(), /no worker/);
});

test('a look at the accounts asked for before a switch never undoes it on the page', async t => {
  const slow = later();
  let looks = 0;
  const { pass } = page.serve(t, ({ method }) => method === 'POST' ? answer('two') : ++looks === 2 ? slow.answer : answer('one'));
  await page.render(h(ClaudeAccounts, { target, onAddAccount() {} }));
  await page.settle();
  await pass(20_000);
  await page.press('전환');
  await page.settle();
  slow.give(answer('one'));
  await page.settle();
  assert.match(page.text(), /two@example.com사용 중/);
});

for (const [of, element] of [['the accounts', () => h(ClaudeAccounts, { target, onAddAccount() {} })], ['a sign-in', () => h(ClaudeLoginDialog, { target, onClose() {} })]] as const) test(`a page nobody sees asks nothing about ${of}, and asks at once when it is seen again`, async t => {
  const { asked, pass } = page.serve(t, () => answer('one', { id: 'l', state: 'waiting_code', url: 'https://claude.example/login' }));
  await page.render(element());
  await page.settle();
  await page.hide();
  const before = asked.length;
  await pass(60_000);
  assert.equal(asked.length, before);
  await page.show();
  assert.equal(asked.length, before + 1);
});
