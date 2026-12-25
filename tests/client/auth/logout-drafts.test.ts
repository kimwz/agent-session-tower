import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { FakeStorage } from '../../helpers/browser-tabs.js';
import { mountRoot } from '../../helpers/mini-dom.js';

const page = await mountRoot();
Object.assign(globalThis, { localStorage: new FakeStorage(), sessionStorage: new FakeStorage(), location: new URL('http://tower.test/') });
const { AuthGate } = await import('../../../client/src/auth/AuthGate.js');
const { AccountSection } = await import('../../../client/src/auth/AccountPanel.js');
const { setLanguage } = await import('../../../client/src/i18n/i18n.js');
const { saveDraft, readDraft } = await import('../../../client/src/common/draft-storage.js');

test('signing out of this browser removes the drafts kept in it, once the server took it', async t => {
  let authenticated = true, reachable = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/auth/logout') { if (!reachable) return Response.json({ error: 'try again' }, { status: 503 }); authenticated = false; return Response.json({}); }
    return Response.json({ local: false, authenticated, configured: true, token: 'token' });
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  setLanguage('ko');
  saveDraft('claude:1', 'private words');
  await page.render(h(AuthGate, { children: h(AccountSection) }));
  await page.press('로그아웃');
  assert.equal(readDraft('claude:1'), 'private words', 'still signed in, so nothing is lost');
  reachable = true;
  await page.press('로그아웃');
  assert.equal(readDraft('claude:1'), undefined);
  assert.match(page.text(), /로그인/);
});
