import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeniedActions, refusedTurn } from '../../../client/src/chat/DeniedActions.js';
import { setLanguage } from '../../../client/src/i18n/i18n.js';
import { MAX_RUN_DENIALS } from '../../../shared/run-denials.js';
import type { Run, RunDenial } from '../../../shared/types.js';

const at = '2026-12-25T00:00:00.000Z';
const denial = (id: string, fields: Partial<RunDenial> = {}): RunDenial => ({ id, tool: 'Bash', detail: `run <b>${id}</b>`, reason: 'Sends **data** outside', auto: true, at, ...fields });
const run = (id: string, fields: Partial<Run> = {}): Run => ({ id, sessionId: 's', status: 'completed', createdAt: at, startedAt: at, prompt: 'p', output: '', ...fields });
const render = (denied: RunDenial[], props: { token?: string; disabled?: boolean } = {}) => renderToStaticMarkup(createElement(DeniedActions, { runId: 'r', denied, token: 'token', onSnapshotRefresh: () => {}, ...props }));
afterEach(() => setLanguage('ko'));

test('refused actions are one closed line that opens to what each was and why, as plain text', () => {
  const html = render([denial('one'), denial('two', { detail: undefined, reason: undefined }), denial('three')]);
  assert.match(html, /<details(?![^>]*open)[^>]*><summary[^>]*>.*자동으로 거부된 동작 3개/s);
  assert.match(html, /run &lt;b&gt;one&lt;\/b&gt;/); assert.match(html, /Sends \*\*data\*\* outside/);
  assert.doesNotMatch(html, /<button/, 'nothing can be retried without an offer');
  setLanguage('en');
  assert.match(render([denial('one')]), /Automatically refused actions: 1/);
});

test('a refusal whose source is not known says only that it was refused', () => {
  const html = render([denial('one'), denial('two', { auto: undefined, reason: undefined })]);
  assert.match(html, /거부된 동작 2개/); assert.doesNotMatch(html, /자동으로 거부된 동작/);
  assert.equal(html.match(/>거부됨</g)?.length, 1); assert.equal(html.match(/>자동 거부</g)?.length, 1);
});

test('a retry is offered only where the turn still can, and says when it was given', () => {
  const html = render([denial('one', { retry: 'open' }), denial('two', { retry: 'approved' }), denial('three')]);
  assert.equal(html.match(/한 번 재시도 승인</g)?.length, 1); assert.match(html, /재시도를 한 번 승인했습니다/); assert.match(html, /재시도 승인 가능/);
  assert.doesNotMatch(html, /disabled=""/);
  assert.match(render([denial('one', { retry: 'open' })], { disabled: true }), /disabled=""/);
  assert.match(render([denial('one', { retry: 'open' })], { token: '' }), /disabled=""/);
});

test('the same command refused in two folders can be told apart', () => {
  const html = render([denial('one', { detail: 'make clean', retry: 'open' }), denial('two', { detail: 'make clean', cwd: '/w/<other>', retry: 'open' })]);
  assert.equal(html.match(/실행 폴더/g)?.length, 1, 'only the one outside the conversation’s own folder says where');
  assert.match(html, /<code>\/w\/&lt;other&gt;<\/code>/);
});

test('a full list says it holds only the latest', () => {
  assert.match(render(Array.from({ length: MAX_RUN_DENIALS }, (_, index) => denial(`d${index}`))), /최근 것만 표시/);
  assert.doesNotMatch(render([denial('one')]), /최근 것만 표시/);
});

test('the chat shows the refusals of its latest turn: not a queued message, an inserted one, one that never started, or a run of an older worker', () => {
  const older = run('older', { denied: [denial('x')] });
  const latest = run('latest', { startedAt: '2026-12-25T01:00:00.000Z', status: 'running', denied: [denial('y')] });
  const inserted = run('inserted', { startedAt: '2026-12-25T02:00:00.000Z', status: 'running', steering: { targetRunId: 'latest', state: 'delivered', requestedAt: at, deliveredAt: at } });
  const queued = run('queued', { startedAt: undefined, createdAt: '2026-12-25T03:00:00.000Z', status: 'queued' });
  assert.equal(refusedTurn([latest, queued, older, inserted])?.id, 'latest');
  // A waiting message the owner took back, a permission notice nobody needed, a launch that failed: no turn of theirs ran.
  for (const status of ['cancelled', 'error', 'running'] as const) assert.equal(refusedTurn([latest, run('never', { startedAt: undefined, createdAt: '2026-12-25T03:00:00.000Z', status })])?.id, 'latest', status);
  assert.equal(refusedTurn([older, run('new', { startedAt: '2026-12-25T01:00:00.000Z' })]), undefined, 'the next turn had none');
  assert.equal(refusedTurn([run('old')]), undefined); assert.equal(refusedTurn([]), undefined);
});
