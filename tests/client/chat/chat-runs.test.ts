import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { matchChatRuns } from '../../../client/src/chat/chat-runs.js';
import { ChatTranscript } from '../../../client/src/chat/ChatTranscript.js';
import { controlledRuns, DeliveredSteers, foldDeliveredSteers, isRunGroup, RunControl, withoutResumed } from '../../../client/src/chat/RunControl.js';
import { clockTime } from '../../../client/src/common/lib.js';
import type { Attachment, ChatMessage, Run } from '../../../shared/types.js';

const at = (milliseconds: number) => new Date(Date.UTC(2026, 8, 15) + milliseconds).toISOString();
const file: Attachment = { id: 'text-id', name: '읽을 파일.txt', mimeType: 'text/plain', size: 12 };
const image: Attachment = { id: 'image-id', name: '화면.png', mimeType: 'image/png', size: 1024 };
const row = (id: string, text: string, milliseconds = 10_000, role: ChatMessage['role'] = 'user'): ChatMessage => ({ id, role, text, timestamp: at(milliseconds) });
const run = (id: string, extra: Partial<Run> = {}): Run => ({ id, sessionId: 'session', prompt: '확인해 주세요', status: 'completed', createdAt: at(9000), startedAt: at(10_000), finishedAt: at(20_000), output: 'RUN_OUTPUT_MUST_NOT_RENDER', ...extra });
const path = (attachment: Attachment) => `/private/tmp/state/attachments/${attachment.id}/content/${attachment.name}`;
function wrapped(request: Run) {
  return `${request.prompt || '첨부한 파일을 확인하고 내용을 설명해 주세요.'}\n\n첨부 파일 (사용자가 이번 메시지에 첨부한 로컬 파일):\n${request.attachments!.map(attachment => `- ${JSON.stringify(attachment.name)} (${attachment.mimeType}, ${attachment.size} bytes): ${JSON.stringify(path(attachment))}`).join('\n')}`;
}

test('only exact normalized user prompts in the requested session match; original messages and order are untouched', () => {
  const messages = Object.freeze([
    Object.freeze(row('system', '확인해 주세요', 10_000, 'system')),
    Object.freeze(row('substring', '추가: 확인해 주세요', 10_001)),
    Object.freeze(row('user', '  확인해 주세요\r\n', 10_002)),
    Object.freeze(row('assistant', '확인해 주세요', 10_003, 'assistant')),
  ]);
  const projection = matchChatRuns(messages, [run('foreign', { sessionId: 'other' }), run('right')], 'session');
  assert.deepEqual([...projection.matches.keys()], ['user']);
  assert.deepEqual([...projection.matchedRunIds], ['right']);
  assert.equal(projection.matches.get('user')!.text, '확인해 주세요');
  assert.equal(messages[2].text, '  확인해 주세요\r\n');
  assert.deepEqual(messages.map(message => message.id), ['system', 'substring', 'user', 'assistant']);
});

test('repeated identical prompts match chronologically one-to-one even when runs arrive newest first', () => {
  const first = run('first', { startedAt: at(10_000), finishedAt: at(11_000) });
  const second = run('second', { createdAt: at(19_000), startedAt: at(20_000), finishedAt: at(21_000) });
  const messages = [row('one', first.prompt, 10_010), row('two', second.prompt, 20_010), row('extra', second.prompt, 20_020)];
  const projection = matchChatRuns(messages, [second, first], 'session');
  assert.equal(projection.matches.get('one')?.runId, 'first');
  assert.equal(projection.matches.get('two')?.runId, 'second');
  assert.equal(projection.matches.has('extra'), false);
});

test('a previous run never consumes the next repeated prompt when its own native row is outside the loaded page', () => {
  const first = run('first', { startedAt: at(10_000), finishedAt: at(11_000) });
  const second = run('second', { createdAt: at(11_200), startedAt: at(11_500), finishedAt: at(12_000) });
  const projection = matchChatRuns([row('later-page', second.prompt, 11_499)], [first, second], 'session');
  assert.equal(projection.matches.get('later-page')?.runId, 'second');
  assert.equal(projection.matchedRunIds.has('first'), false);
});

test('a rapid distinct request never removes the earlier native attachment association', () => {
  const first = run('first', { attachments: [file], startedAt: at(10_000), finishedAt: at(10_200) });
  const message = row('first-user', wrapped(first), 10_010);
  const alone = matchChatRuns([message], [first], 'session').matches.get(message.id);
  assert.equal(alone?.runId, 'first');
  for (const second of [
    run('different-prompt', { prompt: '다른 요청', attachments: [file], startedAt: at(10_500), finishedAt: at(10_700) }),
    run('different-file', { attachments: [{ ...file, id: 'different-file-id' }], startedAt: at(10_500), finishedAt: at(10_700) }),
  ]) {
    const together = matchChatRuns([message], [second, first], 'session').matches.get(message.id);
    assert.deepEqual(together, alone);
  }
});

test('rapid repeated attachment requests stay one-to-one and tolerate the later bridge timestamp preceding start', () => {
  const first = run('first', { attachments: [file], startedAt: at(10_000), finishedAt: at(10_200) });
  const second = run('second', { attachments: [file], createdAt: at(10_400), startedAt: at(10_500), finishedAt: at(10_700) });
  const messages = [row('first-user', wrapped(first), 10_010), row('second-user', wrapped(second), 10_499)];
  const projection = matchChatRuns(messages, [second, first], 'session');
  assert.equal(projection.matches.get('first-user')?.runId, 'first');
  assert.equal(projection.matches.get('second-user')?.runId, 'second');
  const laterPage = matchChatRuns([messages[1]], [first, second], 'session');
  assert.equal(laterPage.matches.get('second-user')?.runId, 'second');
  assert.equal(laterPage.matchedRunIds.has('first'), false);
});

test('a repeated request boundary preserves a preceding native row recorded late in its execution', () => {
  const first = run('first', { startedAt: at(10_000), finishedAt: at(10_490) });
  const second = run('second', { createdAt: at(10_495), startedAt: at(10_500), finishedAt: at(10_700) });
  const messages = [row('first-user', first.prompt, 10_480), row('second-user', second.prompt, 10_499)];
  const projection = matchChatRuns(messages, [first, second], 'session');
  assert.equal(projection.matches.get('first-user')?.runId, 'first');
  assert.equal(projection.matches.get('second-user')?.runId, 'second');
});

test('a queued repeat starting at the previous finish timestamp cannot claim that previous native row', () => {
  const first = run('first', { attachments: [file], startedAt: at(10_000), finishedAt: at(10_500) });
  const second = run('second', { attachments: [file], startedAt: at(10_500), finishedAt: at(10_700) });
  const messages = [row('first-user', wrapped(first), 10_480), row('second-user', wrapped(second), 10_501)];
  const projection = matchChatRuns(messages, [first, second], 'session');
  assert.equal(projection.matches.get('first-user')?.runId, 'first');
  assert.equal(projection.matches.get('first-user')?.attachments, first.attachments);
  assert.equal(projection.matches.get('second-user')?.runId, 'second');
});

test('matching tolerates the native timestamp preceding bridge start by milliseconds, but rejects old, late and invalid timestamps', () => {
  const request = run('bridge');
  assert.equal(matchChatRuns([row('bridge-user', request.prompt, 9999)], [request], 'session').matches.size, 1);
  const messages = [row('old', request.prompt, 8000), row('after-finish', request.prompt, 22_000), { ...row('invalid', request.prompt), timestamp: 'invalid' }];
  assert.equal(matchChatRuns(messages, [request], 'session').matches.size, 0);
  assert.equal(matchChatRuns([row('much-later', request.prompt, 200_000)], [run('unfinished', { status: 'running', finishedAt: undefined })], 'session').matches.size, 0);
  assert.equal(matchChatRuns([row('queued-user', request.prompt)], [run('queued', { status: 'queued' })], 'session').matches.size, 0);
  assert.equal(matchChatRuns([row('bad-date', request.prompt)], [run('bad-date', { startedAt: 'invalid' })], 'session').matches.size, 0);
});

test('known Claude and direct Codex image suffixes attach all files and hide only the generated wrapper', () => {
  const request = run('attachments', { attachments: [file, image] });
  for (const suffix of ['', '\n[Image attachment]']) {
    const message = row('native', wrapped(request) + suffix);
    const projection = matchChatRuns([message], [request], 'session');
    assert.equal(projection.matches.get('native')?.text, request.prompt);
    assert.equal(projection.matches.get('native')?.attachments, request.attachments);
    assert.equal(message.text, wrapped(request) + suffix);
  }
});

test('Codex CLI image wrappers are removed only with exactly matching attachment paths and metadata', () => {
  const request = run('cli', { attachments: [file, image] });
  const prefix = `<image name=[Image #1] path="${path(image)}">\n[Image attachment]\n</image>\n`;
  const projection = matchChatRuns([row('cli-user', prefix + wrapped(request))], [request], 'session');
  assert.equal(projection.matches.get('cli-user')?.attachments?.length, 2);
  assert.equal(matchChatRuns([row('bad-path', prefix.replace('/image-id/', '/another-id/') + wrapped(request))], [request], 'session').matches.size, 0);
});

test('unknown native prefixes, suffixes, truncated wrappers and wrong IDs or metadata preserve their original contents without inferred attachments', () => {
  const request = run('attachments', { attachments: [file, image] });
  const original = wrapped(request);
  for (const text of [request.prompt, `unrelated\n${original}`, `${original}\n사용자가 추가한 문장`, `${original}\n[Image attachment]\n[Image attachment]`, original.slice(0, -10), original.replace('/text-id/', '/wrong-id/'), original.replace('text/plain, 12 bytes', 'text/plain, 13 bytes')]) {
    const message = Object.freeze(row('unknown', text));
    assert.equal(matchChatRuns([message], [request], 'session').matches.size, 0, text);
    assert.equal(message.text, text);
  }
});

test('the main native message renders attached links once while completed output has no second transcript', () => {
  const request = run('attached', { attachments: [file, image], prompt: 'UNIQUE_NATIVE_REQUEST' });
  const messages = [row('native-user', wrapped(request) + '\n[Image attachment]'), row('native-assistant', 'UNIQUE_NATIVE_RESPONSE', 15_000, 'assistant')];
  const projection = matchChatRuns(messages, [request], 'session');
  const html = renderToStaticMarkup(createElement(Fragment, null,
    createElement(ChatTranscript, { messages, runMatches: projection.matches }),
    createElement(RunControl, { run: request, onCancel() {}, onRetry() {}, cancelling: false }),
  ));
  assert.equal((html.match(/UNIQUE_NATIVE_REQUEST/g) || []).length, 1);
  assert.equal((html.match(/UNIQUE_NATIVE_RESPONSE/g) || []).length, 1);
  assert.equal((html.match(/href="\/api\/attachments\/text-id"/g) || []).length, 1);
  assert.equal((html.match(/href="\/api\/attachments\/image-id"/g) || []).length, 1);
  assert.doesNotMatch(html, /RUN_OUTPUT_MUST_NOT_RENDER|Monitor에서 보낸 작업|run-card|첨부 파일 \(사용자가|Image attachment/);
});

test('unmatched errors retain a request preview, complete failure reason, retry and dismiss actions', () => {
  const request = run('failed', { status: 'error', error: 'ACTIONABLE_FAILURE_REASON' });
  const props = { run: request, onCancel() {}, onRetry() {}, onDismiss() {}, cancelling: false };
  const html = renderToStaticMarkup(createElement(RunControl, props));
  assert.match(html, /확인해 주세요/);
  assert.match(html, /ACTIONABLE_FAILURE_REASON/);
  assert.match(html, /aria-label="요청 다시 작성"/);
  assert.match(html, /aria-label="실패 내역 지우기"/);
  assert.doesNotMatch(html, /RUN_OUTPUT_MUST_NOT_RENDER|<img /);
  const offline = renderToStaticMarkup(createElement(RunControl, { ...props, disabled: true }));
  assert.equal((offline.match(/disabled=""/g) || []).length, 2);
});

test('matched running requests show only status and stop; pending actions disable while unavailable', () => {
  const props = { run: run('running', { status: 'running' }), onCancel() {}, onRetry() {}, cancelling: false, showPrompt: false };
  const html = renderToStaticMarkup(createElement(RunControl, props));
  assert.match(html, /작업 중/);
  assert.match(html, /중지/);
  assert.doesNotMatch(html, /확인해 주세요|RUN_OUTPUT_MUST_NOT_RENDER/);
  assert.match(renderToStaticMarkup(createElement(RunControl, { ...props, disabled: true })), /disabled=""/);
});

test('a message held back from delegated work says it runs as its own turn; an older worker’s unknown tool reason shows no note', () => {
  const props = { onCancel() {}, onRetry() {}, cancelling: false };
  const queued = renderToStaticMarkup(createElement(RunControl, { ...props, run: run('held', { status: 'queued', canSteer: false, steerBlocked: 'delegation' }) }));
  assert.match(queued, /다른 턴이 맡긴 작업이라 끼워넣지 않습니다. 작업이 끝나면 따로 실행합니다/);
  const owner = (towerTools: string) => renderToStaticMarkup(createElement(RunControl, { ...props, run: run('tools', { status: 'running', origin: { kind: 'owner' }, towerTools: towerTools as Run['towerTools'] }) }));
  assert.match(owner('not-owner-session'), /자동화가 만든 대화라 Tower 도구를 연결하지 않았습니다/);
  // 1.129–1.132 workers marked turns that had only their secret tools; they did have them.
  assert.doesNotMatch(owner('broker-only'), /run-control-note/);
});

test('a joined computer’s attached files are matched by the ids that computer wrote into the conversation', () => {
  const request = run('attachments', { attachments: [file, image] });
  const message = row('native', wrapped(request));
  const node = 'b'.repeat(32);
  const named = { ...request, sessionId: `@${node}/session`, attachments: request.attachments!.map(attachment => ({ ...attachment, id: `@${node}/${attachment.id}` })) };
  const projection = matchChatRuns([message], [named], `@${node}/session`);
  assert.equal(projection.matches.get('native')?.text, request.prompt);
  assert.deepEqual(projection.matches.get('native')?.attachments?.map(attachment => attachment.id), [`@${node}/text-id`, `@${node}/image-id`]);
});

test("the master's requests say they come from the master agent and keep their line breaks; the owner's and older ones stay 나", () => {
  const prompt = '편집기 저장 오류를 고쳐 주세요.\n세션 codex:a의 작업을 이어 갑니다.\n\n- 테스트를 추가합니다\n  단위 테스트부터\n- 배포까지 진행합니다  \n확인까지\n\n`a\nb` 코드는 그대로';
  const messages = [row('master', prompt, 10_000), row('owner', '확인해 주세요', 30_000), row('older', '다시 확인', 50_000)];
  const runs = [run('from-master', { prompt, sender: 'master' }), run('from-owner', { createdAt: at(29_000), startedAt: at(30_000), finishedAt: at(40_000), origin: { kind: 'owner' } }),
    run('older', { prompt: '다시 확인', createdAt: at(49_000), startedAt: at(50_000), finishedAt: at(60_000), origin: { kind: 'agent' } })];
  const { matches } = matchChatRuns(messages, runs, 'session');
  assert.equal(matches.get('master')?.sender, 'master');
  assert.equal(matches.get('owner')?.sender, undefined); assert.equal(matches.get('older')?.sender, undefined);
  const html = renderToStaticMarkup(createElement(ChatTranscript, { messages, runMatches: matches }));
  const [master, owner, older] = html.split('<article').slice(1);
  assert.match(master, /class="chat-message user from-master/); assert.match(master, /마스터 에이전트/); assert.doesNotMatch(master, /<span>나<\/span>/);
  // Single line breaks show as written, in paragraphs and list items; an explicit break stays one break; code is untouched.
  assert.match(master, /편집기 저장 오류를 고쳐 주세요\.<br\/>\n?세션/);
  assert.match(master, /<li>테스트를 추가합니다<br\/>\n?단위 테스트부터<\/li>/);
  assert.match(master, /<li>배포까지 진행합니다<br\/>\n?확인까지<\/li>/); assert.equal(master.match(/<br\/>/g)?.length, 3);
  assert.match(master, /<code>a b<\/code>/);
  for (const plain of [owner, older]) { assert.doesNotMatch(plain, /from-master|마스터 에이전트/); assert.match(plain, /<span>나<\/span>/); }
});

test("another master's message in a master's conversation names that master: the main master, or the issue master with a link to its todo", () => {
  const messages = [row('main', '[From master: the main master · request 11111111]\n\n상태?', 10_000), row('issue', '[From master: the issue master of todo task-a · request 22222222]\n\n빌드 확인', 30_000)];
  const runs = [run('from-main', { prompt: messages[0]!.text, sender: 'master', senderMaster: 'main' }),
    run('from-issue', { prompt: messages[1]!.text, createdAt: at(29_000), startedAt: at(30_000), finishedAt: at(40_000), sender: 'master', senderMaster: 'todo:task-a' })];
  const { matches } = matchChatRuns(messages, runs, 'session');
  assert.equal(matches.get('issue')?.senderMaster, 'todo:task-a');
  const [main, issue] = renderToStaticMarkup(createElement(ChatTranscript, { messages, runMatches: matches })).split('<article').slice(1);
  assert.match(main, /from-master/); assert.match(main, /메인 마스터/); assert.doesNotMatch(main, /마스터 에이전트/);
  assert.match(issue, /<a href="\?view=todo&amp;task=task-a"[^>]*>이슈마스터<\/a>/);
});

test('a master instruction a running turn took minutes later still says it comes from the master agent', () => {
  const late = row('late', '추가 지시입니다', 200_000);
  const steered = run('steered', { prompt: '추가 지시입니다', sender: 'master', createdAt: at(9000), startedAt: at(10_000), finishedAt: undefined, status: 'running',
    steering: { targetRunId: 'target', state: 'delivered', requestedAt: at(10_000), deliveredAt: at(199_500) } });
  assert.equal(matchChatRuns([late], [steered], 'session').matches.get('late')?.sender, 'master');
  // The owner's matching is unchanged.
  const { sender: _sender, ...owner } = steered;
  assert.equal(matchChatRuns([late], [owner], 'session').matches.get('late'), undefined);
});

test('two or more messages delivered into the running turn fold into one line with the newest; opening it lists each', () => {
  const delivered = (id: string, prompt: string, extra: Partial<Run> = {}) => run(id, { prompt, status: 'running', finishedAt: undefined,
    steering: { targetRunId: 'target', state: 'delivered', requestedAt: at(10_000), deliveredAt: at(11_000) }, ...extra });
  const target = run('target', { status: 'running', finishedAt: undefined });
  const asking = delivered('asking', 'APPROVAL', { approvals: [{ id: 'a', kind: 'command', title: 'run', createdAt: at(1) } as never] });
  const failed = run('failed', { status: 'error', error: 'x' });
  const first = delivered('first', 'FIRST_INSERT', { createdAt: at(1000) }), second = delivered('second', 'SECOND_INSERT', { createdAt: at(2000) }), third = delivered('third', 'THIRD_INSERT', { createdAt: at(3000) });
  // A single delivered message, one still being sent and one waiting on an approval stay as they are.
  assert.deepEqual(foldDeliveredSteers([first, target]), [first, target]);
  const sending = delivered('sending', 'SENDING', { steering: { targetRunId: 'target', state: 'sending', requestedAt: at(10_000) } });
  assert.deepEqual(foldDeliveredSteers([asking, first, sending, target]), [asking, first, sending, target]);
  // The group takes the place of the first delivered message in the list and holds them oldest first.
  const folded = foldDeliveredSteers([asking, third, failed, first, second, target]);
  assert.equal(folded.length, 4);
  assert.deepEqual(folded.map(entry => isRunGroup(entry) ? entry.map(run => run.id) : entry.id), ['asking', ['first', 'second', 'third'], 'failed', 'target']);
  const closed = renderToStaticMarkup(createElement(DeliveredSteers, { runs: [first, second, third] }));
  assert.equal((closed.match(/현재 작업에 전달됨/g) || []).length, 1);
  assert.match(closed, /aria-expanded="false"/); assert.match(closed, />3개</); assert.match(closed, /THIRD_INSERT/);
  assert.doesNotMatch(closed, /FIRST_INSERT|SECOND_INSERT/);
  const open = renderToStaticMarkup(createElement(DeliveredSteers, { runs: [first, second, third], initiallyOpen: true }));
  assert.match(open, /aria-expanded="true"/);
  assert.deepEqual([...open.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map(match => match[1]), ['FIRST_INSERT', 'SECOND_INSERT', 'THIRD_INSERT']);
});

test('work a usage limit ended shows when it goes on, with resume now and cancel, in place of its failure', () => {
  const limited = run('limited', { status: 'error', error: 'provider words' });
  const waits = run('next', { status: 'queued', scheduled: { at: new Date(Date.now() + 3_600_000).toISOString(), afterRunId: 'limited', resume: 'limit' } });
  assert.deepEqual(withoutResumed([limited, waits]).map(item => item.id), ['next']);
  assert.deepEqual(withoutResumed([limited, { ...waits, status: 'completed' }]).map(item => item.id), ['next'], 'and once it went on');
  assert.deepEqual(withoutResumed([limited, { ...waits, status: 'cancelled' }]).map(item => item.id), ['limited', 'next'], 'taken back: the failure stands');
  assert.deepEqual(withoutResumed([limited, { ...waits, scheduled: { ...waits.scheduled!, resume: 'update' } }]).length, 2);
  const props = { onCancel: () => {}, onRetry: () => {}, cancelling: false, onResume: () => {} };
  const steering = { targetRunId: 'limited', state: 'delivered' as const, requestedAt: at(0), deliveredAt: at(1) };
  const inserted = run('inserted', { status: 'error', error: 'provider words', steering });
  assert.deepEqual(withoutResumed([limited, inserted, waits]).map(item => item.id), ['next'], 'what was inserted into it goes on with it');
  assert.deepEqual(withoutResumed([{ ...inserted, steering: { ...steering, state: 'uncertain' } }, waits]).map(item => item.id), ['inserted', 'next'], 'a message that may not have arrived does not');
  const [kept] = withoutResumed([{ ...limited, backgroundWait: { since: at(0), tasks: 1 } }, waits]);
  const server = renderToStaticMarkup(createElement(RunControl, { ...props, run: kept }));
  assert.match(server, /백그라운드 작업 실행 중/); assert.match(server, /백그라운드 작업 중지/); assert.doesNotMatch(server, /provider words|요청 실패|다시 작성/);
  const html = renderToStaticMarkup(createElement(RunControl, { ...props, run: waits }));
  assert.match(html, /한도가 풀리면 이어감 · /); assert.match(html, new RegExp(clockTime(waits.scheduled!.at)));
  assert.match(html, /지금 이어가기/); assert.match(html, /예약 취소/); assert.match(html, /확인해 주세요/);
  const notice = renderToStaticMarkup(createElement(RunControl, { ...props, run: { ...waits, prompt: '[Agent Session Tower] The previous turn ended.' } }));
  assert.doesNotMatch(notice, /Agent Session Tower/, 'Tower\'s words to the agent are not the owner\'s request');
  const due = renderToStaticMarkup(createElement(RunControl, { ...props, run: { ...waits, scheduled: { ...waits.scheduled!, at: at(0) } } }));
  assert.doesNotMatch(due, /지금 이어가기|한도가 풀리면/); assert.match(due, /이어서 진행 대기 중/);
  const update = renderToStaticMarkup(createElement(RunControl, { ...props, run: { ...waits, scheduled: { ...waits.scheduled!, resume: 'update' } } }));
  assert.doesNotMatch(update, /지금 이어가기|한도가 풀리면/); assert.match(update, /에 이어서 진행/);
});

test('Tower\'s own line in a failure is in the reader\'s language, the provider\'s stays as written', () => {
  const html = renderToStaticMarkup(createElement(RunControl, { onCancel: () => {}, onRetry: () => {}, cancelling: false,
    run: run('gave-up', { status: 'error', error: 'provider words\nThe usage limit ended this work 5 times in a row without any progress, so Tower does not continue it by itself any more. Send an instruction to continue.' }) }));
  assert.match(html, /provider words\n진행 없이 5번 연속으로 사용 한도에 걸려/);
});

test('above the composer what asks the owner comes first, then the turn at work, then what waits behind it', () => {
  const steering = { targetRunId: 'works', state: 'delivered' as const, requestedAt: at(0) };
  const runs = [run('waits-2', { status: 'queued' }), run('waits-1', { status: 'queued' }), run('inserted', { status: 'running', steering }), run('done'), run('works', { status: 'running' }), run('failed', { status: 'error', error: 'x' })];
  assert.deepEqual(controlledRuns(runs).map(item => item.id), ['works', 'waits-2', 'waits-1', 'inserted', 'failed']);
  const approvals = [{ id: 'a' }] as unknown as Run['approvals'];
  assert.deepEqual(controlledRuns([...runs, run('asks', { status: 'running', approvals })]).map(item => item.id).slice(0, 2), ['asks', 'works']);
  // A finished run is there while its process works on: a joined computer says so only by the tasks.
  const backgroundTasks: Run['backgroundTasks'] = [{ id: 'server', kind: 'command', label: 'npm run dev', startedAt: at(11_000) }];
  assert.deepEqual(controlledRuns([run('done'), run('waited', { backgroundWait: { since: at(20_000), tasks: 1 } }), run('kept', { backgroundTasks })]).map(item => item.id), ['waited', 'kept']);
  assert.deepEqual(controlledRuns([run('waits', { status: 'queued' }), run('kept', { backgroundTasks })]).map(item => item.id), ['kept', 'waits']);
});
