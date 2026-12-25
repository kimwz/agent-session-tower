import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity.js';
import type { SecretSessionView } from '../../../shared/secrets.js';
import { later, livePage, refused, type Asked } from '../../helpers/live-page.js';

const page = await livePage();
const [{ SecretChips, SecretComposer, SecretComposerProvider }, { setLanguage }] = await Promise.all([import('../../../client/src/secrets/SecretChatDialog.js'), import('../../../client/src/i18n/i18n.js')]);
setLanguage('ko');
test.afterEach(() => page.render(null));

const node = 'c'.repeat(32);
/** One session's secrets, by the names of those it may use; each was used here, so its chip is shown. */
const secrets = (names: string[] = [], patch: Partial<SecretSessionView> = {}): SecretSessionView => ({
  status: { initialized: true, locked: false }, connectable: [{ id: 'spare', name: 'SPARE', groupId: 'g', kind: 'scalar', version: 1, reference: 'r' }], unavailableSources: [], updatePendingSources: [],
  available: names.map(name => ({ id: name, name, groupId: 'g', kind: 'scalar', version: 1, reference: 'r', basis: ['session'], operations: ['env'] })),
  usage: names.map((name, at) => ({ at, secretId: name, name, operation: 'env', outcome: 'delivered', review: 'exempt' })), ...patch,
});
const locked = secrets([], { status: { initialized: true, locked: true }, error: 'locked' });
/** The composer as the chat has it: another session is another composer. */
const chat = (sessionId = 'claude:one', token = 'token') => page.render(h(SecretComposerProvider, { key: sessionId, token, sessionId, children: [h(SecretChips, { key: 1 }), h(SecretComposer, { key: 2 })] }));
const reads = (asked: Asked[]) => asked.filter(item => item.method === 'GET').length;
const changes = (asked: Asked[]) => asked.filter(item => item.method === 'POST').map(item => [item.path.replace('/api/secrets/', ''), item.body]);
const button = (name: string) => page.find('button').find(item => item['aria-label'] === name || item.title === name)!;
const open = async () => { await page.fire(button('시크릿'), 'onClick'); await page.settle(); };
const close = () => page.fire(button('닫기'), 'onClick');
const available = async () => { await page.fire(page.find('button').filter(item => item.role === 'tab')[1]!, 'onClick'); await page.settle(); };
const focus = () => page.settle(() => { dispatchEvent(new Event('focus')); });
const paste = async (value: string) => page.fire(page.find('textarea')[0]!, 'onChange', { target: { value } });
const submit = async () => { await page.fire(page.find('form')[0]!, 'onSubmit', { preventDefault() {}, stopPropagation() {} }); await page.settle(); };

test('a session’s secrets are read once a minute, every ten seconds while the window is open, and at once when it opens', async t => {
  const { asked, pass } = page.serve(t, () => secrets(['KEY']));
  await chat(`@${node}/claude:one`); await page.settle();
  assert.deepEqual(asked.map(item => [item.method, item.path]), [['GET', `/api/secrets/session?sessionId=claude%3Aone&nodeId=${node}`]]);
  assert.match(page.text(), /^KEY/, 'the chip of a secret used here needs no window');
  await pass(59_000); assert.equal(reads(asked), 1);
  await pass(1_000); assert.equal(reads(asked), 2);
  await pass(30_000); await open(); assert.equal(reads(asked), 3, 'once, though it was due by the window’s own clock too');
  await pass(10_000); assert.equal(reads(asked), 4);
  await pass(10_000); assert.equal(reads(asked), 5);
  await close(); await page.settle(); assert.equal(reads(asked), 5, 'closing asks for nothing');
  await pass(50_000); assert.equal(reads(asked), 5);
  await pass(10_000); assert.equal(reads(asked), 6);
});

test('a session that can never have secrets is read again only when the window opens or the page gets the focus', async t => {
  let answer = secrets([], { error: 'session-closed', permanent: true });
  const { asked, pass } = page.serve(t, () => answer);
  await chat(); await page.settle();
  await pass(120_000); assert.equal(reads(asked), 1);
  await open(); assert.equal(reads(asked), 2);
  assert.match(page.text(), /종료된 세션/);
  await pass(30_000); assert.equal(reads(asked), 2);
  await focus(); assert.equal(reads(asked), 3);
  answer = secrets([], { error: 'locked' });
  await focus(); assert.equal(reads(asked), 4);
  await pass(10_000); assert.equal(reads(asked), 5, 'a state that passes is looked at again');
});

test('what could not be read says so until it can, and trying again asks at once', async t => {
  let answer: unknown = refused('');
  const { asked, pass } = page.serve(t, () => answer);
  await chat(); await page.settle();
  await open(); await available();
  assert.match(page.text(), /시크릿 보관함을 불러오지 못했습니다/);
  const slow = later(); answer = slow.answer;
  const before = reads(asked);
  await page.press('다시 시도'); await page.settle();
  assert.equal(reads(asked), before + 1);
  assert.doesNotMatch(page.text(), /불러오지 못했습니다/);
  slow.give(refused('')); await page.settle();
  assert.match(page.text(), /불러오지 못했습니다/);
  answer = secrets(['KEY']);
  await pass(10_000);
  assert.doesNotMatch(page.text(), /불러오지 못했습니다/);
  assert.match(page.text(), /KEY/);
});

test('a change is sent once with the page’s token, and what it answers is shown over any look asked for before it', async t => {
  const stale = later(), changed = later(); let answer: unknown = secrets();
  const { asked } = page.serve(t, ({ method }) => method === 'POST' ? changed.answer : answer);
  await chat(`@${node}/claude:one`); await page.settle();
  await open(); await available();
  await page.press('기존 시크릿 연결');
  answer = stale.answer; await focus();
  const before = reads(asked);
  await page.press('연결하기'); await page.settle();
  assert.deepEqual(changes(asked), [['session-connect', { secretIds: ['spare'], sessionId: 'claude:one', nodeId: node }]]);
  assert.equal(asked.at(-1)!.headers[REQUEST_TOKEN_HEADER], 'token');
  assert.equal(page.usable('button').some(item => item['aria-label'] === 'SPARE 이 세션에 연결'), false, 'one change at a time');
  stale.give(secrets(['OLD'])); await page.settle();
  assert.doesNotMatch(page.text(), /OLD/);
  assert.equal(reads(asked), before);
  changed.give(secrets(['NEW'])); await page.settle();
  assert.match(page.text(), /NEW/);
  assert.equal(page.usable('button').some(item => item['aria-label'] === 'NEW 이 세션에서 끊기'), true);
});

test('a look asked for during a change waits for its end', async t => {
  const changed = later();
  const { asked } = page.serve(t, ({ method }) => method === 'POST' ? changed.answer : secrets(['KEY']));
  await chat(); await page.settle();
  await open(); await available();
  const before = reads(asked);
  await page.press('이 세션에서 끊기');
  await focus(); await close(); await open();
  assert.equal(reads(asked), before);
  changed.give(refused('no', 400)); await page.settle();
  assert.equal(reads(asked), before + 1);
});

test('what a change answered ends it, whatever is looked at after it', async t => {
  const created = later();
  let answer: unknown = secrets();
  const { asked } = page.serve(t, ({ method }) => method === 'POST' ? created.answer : answer);
  await chat(); await page.settle();
  await open(); await paste('FAKE_VALUE'); await submit();
  answer = later().answer; await focus();
  const before = reads(asked);
  created.give(secrets(['PASTED'])); await page.settle();
  assert.equal(reads(asked), before + 1, 'the look the focus asked for');
  assert.match(page.text(), /이 세션에 연결했습니다/);
  assert.equal(page.usable('button').some(item => item['aria-label'] === 'PASTED 이 세션에서 끊기'), true);
});

test('a refused change says why and leaves what was shown', async t => {
  const { asked, pass } = page.serve(t, ({ method }) => method === 'POST' ? refused('이 폴더에는 공유할 수 없습니다', 400) : secrets(['KEY']));
  await chat(); await page.settle();
  await open(); await available();
  await page.press('이 세션에서 끊기'); await page.settle();
  assert.match(page.text(), /이 폴더에는 공유할 수 없습니다/);
  assert.match(page.text(), /최근 사용/);
  assert.deepEqual(changes(asked), [['session-disconnect', { secretIds: ['KEY'], sessionId: 'claude:one' }]]);
  await pass(20_000);
  assert.match(page.text(), /이 폴더에는 공유할 수 없습니다/, 'a look that works says nothing of the change');
  await close(); await open(); await available();
  assert.doesNotMatch(page.text(), /이 폴더에는 공유할 수 없습니다/);
});

test('a value pasted over a locked vault goes out after the unlock, and the list it is in is shown', async t => {
  const { asked } = page.serve(t, ({ method, path }) => method === 'GET' ? locked : path.endsWith('create') ? secrets(['PASTED']) : { ok: true });
  await chat(); await page.settle();
  await open();
  await paste('FAKE_VALUE');
  await page.fire(page.find('input').find(item => item.type === 'password')!, 'onChange', { target: { value: 'FAKE_PASSWORD' } });
  await submit();
  assert.deepEqual(changes(asked), [['unlock', { password: 'FAKE_PASSWORD' }], ['create', { name: 'SESSION_SECRET', kind: 'scalar', value: 'FAKE_VALUE', connect: 'session', temporary: true, sessionId: 'claude:one' }]]);
  assert.match(page.text(), /이 세션에 연결했습니다/);
  assert.match(page.text(), /PASTED/);
});

test('nothing is looked at while the vault is being unlocked, and the value goes out without waiting for the look after it', async t => {
  const unlocked = later(); let answer: unknown = locked;
  const { asked } = page.serve(t, ({ method, path }) => method === 'GET' ? answer : path.endsWith('create') ? secrets(['PASTED']) : unlocked.answer);
  await chat(); await page.settle();
  await open(); await paste('FAKE_VALUE');
  await page.fire(page.find('input').find(item => item.type === 'password')!, 'onChange', { target: { value: 'FAKE_PASSWORD' } });
  await submit();
  const before = reads(asked);
  answer = secrets(); await focus();
  assert.equal(reads(asked), before);
  assert.equal(page.find('input').some(item => item.type === 'password'), true, 'the form being sent is still there');
  answer = later().answer;
  unlocked.give({ ok: true }); await page.settle();
  assert.deepEqual(changes(asked).map(([action]) => action), ['unlock', 'create']);
  assert.match(page.text(), /이 세션에 연결했습니다/);
});

test('why a change failed is not said after the page signed in again', async t => {
  const slow = later(); let answer: unknown = refused('이 폴더에는 공유할 수 없습니다', 400);
  page.serve(t, ({ method }) => method === 'POST' ? answer : secrets(['KEY']));
  await chat(); await page.settle();
  await open(); await available();
  await page.press('이 세션에서 끊기'); await page.settle();
  assert.match(page.text(), /이 폴더에는 공유할 수 없습니다/);
  await chat('claude:one', 'second'); await page.settle();
  assert.match(page.text(), /최근 사용/);
  assert.doesNotMatch(page.text(), /이 폴더에는 공유할 수 없습니다/);
  answer = slow.answer;
  await page.press('이 세션에서 끊기');
  await chat('claude:one', 'third'); await page.settle();
  slow.give(refused('이 폴더에는 공유할 수 없습니다', 400)); await page.settle();
  assert.doesNotMatch(page.text(), /이 폴더에는 공유할 수 없습니다/);
});

test('the password the server still misses is asked for without a word of failure', async t => {
  page.serve(t, ({ method }) => method === 'GET' ? secrets([], { status: { initialized: true, locked: true, towerPassword: 'ready' } as SecretSessionView['status'], error: 'locked' }) : refused('needs recovery', 409, { code: 'needs-recovery' }));
  await chat(); await page.settle();
  await open();
  await page.fire(page.find('input').find(item => item.type === 'password')!, 'onChange', { target: { value: 'FAKE_PASSWORD' } });
  await submit();
  assert.deepEqual(page.find('input').filter(item => item.type === 'password').map(item => item.value), ['FAKE_PASSWORD', '']);
  assert.equal(page.find('p').some(item => item.className === 'secret-error'), false);
});

for (const [name, leave] of [['another session is opened', () => chat('claude:two')], ['the page signs in again', () => chat('claude:one', 'other')], ['the page signs out', () => chat('claude:one', '')], ['the chat is closed', () => page.render(null)]] as const) {
  test(`a pasted value never leaves the page once ${name} while the vault is being unlocked`, async t => {
    const unlocked = later(), slow = later(); let after = false;
    const { asked } = page.serve(t, ({ method }) => method === 'POST' ? unlocked.answer : after ? slow.answer : locked);
    await chat(); await page.settle();
    await open();
    await paste('FAKE_VALUE');
    await page.fire(page.find('input').find(item => item.type === 'password')!, 'onChange', { target: { value: 'FAKE_PASSWORD' } });
    await submit();
    after = true;
    await leave(); await page.settle();
    unlocked.give({ ok: true }); await page.settle();
    slow.give(locked); await page.settle();
    assert.deepEqual(changes(asked).map(([action]) => action), ['unlock']);
  });
}

test('a value that arrives after the page signed in again is not called connected there', async t => {
  const created = later();
  const { asked } = page.serve(t, ({ method }) => method === 'POST' ? created.answer : secrets());
  await chat(); await page.settle();
  await open(); await paste('FAKE_VALUE'); await submit();
  await chat('claude:one', 'other'); await page.settle();
  created.give(secrets(['PASTED'])); await page.settle();
  assert.deepEqual(changes(asked).map(([action]) => action), ['create']);
  assert.doesNotMatch(page.text(), /이 세션에 연결했습니다|PASTED/);
});

test('closing the window forgets a value typed into it, and another session or sign-in never shows this one’s secrets', async t => {
  const slow = later(); let answer: unknown = secrets(['FIRST']);
  const { asked, pass } = page.serve(t, () => answer);
  await chat(); await page.settle();
  await open(); await paste('FAKE_VALUE'); await close(); await open();
  assert.equal(page.find('textarea')[0]!.value, '');
  await close();
  answer = slow.answer;
  await chat('claude:two');
  assert.doesNotMatch(page.text(), /FIRST/);
  await focus();
  await chat('claude:two', '');
  slow.give(secrets(['SECOND'])); await page.settle();
  assert.doesNotMatch(page.text(), /SECOND/, 'signed out, a late answer shows nothing');
  const before = asked.length;
  assert.equal(button('시크릿').disabled, true);
  await focus(); await pass(120_000);
  assert.equal(asked.length, before);
});
