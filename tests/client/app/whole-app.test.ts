import assert from 'node:assert/strict';
import test from 'node:test';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity.js';
import type { SlackStatusSummary } from '../../../shared/slack.js';
import type { TodoAgent } from '../../../shared/todo/types.js';
import type { ProjectGroup } from '../../../shared/types.js';
import { appPage, MASTER, session } from '../../helpers/app-page.js';
import { later, refused } from '../../helpers/live-page.js';
import { overview, task } from '../todo/fixtures.js';

const page = await appPage();
const text = (selector: string) => page.all(selector).map(item => item.text).join(' ');
const titles = () => page.all('.session-row strong').map(item => item.text);
/** What stands beside the canvas: a conversation by its title, or the monitor. */
const panel = () => text('.chat-panel h2');
const named = (name: string) => { const found = page.all('[aria-label]').find(item => item.props['aria-label'] === name); assert.ok(found, `nothing named ${name} in: ${page.text()}`); return found.props; };
const click = async (name: string) => { await page.fire(named(name), 'onClick'); await page.settle(); };
const choose = async (name: string, value: string) => { await page.fire(named(name), 'onChange', { target: { value } }); await page.settle(); };
/** Opens a conversation from the list. */
const pick = async (title: string) => { await page.fire(page.all('.session-row').find(item => item.text.includes(title))!.props, 'onClick'); await page.settle(); };

/** Opens the Slack mention on the canvas. */
const ask = async () => { await page.fire(page.all('.slack-mention-card')[0]!.props, 'onClick'); await page.settle(); };
const MONITOR = '트리거 모니터';
const NODE = 'c'.repeat(32);
const DAY = 86_400_000;
const ago = (ms: number) => { const at = new Date(Date.now() - ms).toISOString(); return { createdAt: at, updatedAt: at, lastRequestAt: at }; };
const canvasHidden = () => page.all('main')[0]!.props.inert as boolean;
const listShown = () => !page.all('#session-sidebar')[0]!.props.hidden;
const value = (name: string) => named(name).value as string;
const mention = { id: 'm1', mode: 'agent', status: 'completed', createdAt: '2026-12-25T00:00:00Z', activityAt: '2026-12-25T00:00:00Z', revision: '', title: 'Deploy question', mention: { workspaceId: 'W', channelId: 'C', userId: 'U', ts: '1' } } as unknown as SlackStatusSummary['events'][number];

// What the live connection carries.

for (const [address, scope] of [['/', 'days=7'], ['/?session=claude%3Aone', 'days=7&focus=claude%3Aone'], [`/?session=%40${NODE}%2Fclaude%3Aone`, 'days=7'], ['/?view=todo', 'days=7&masters=1']] as const) {
  test(`the page at ${address} connects once, for what it shows`, async t => {
    const app = await page.open(t, { address, sessions: [session('one')], slack: { connected: true, events: [mention] }, master: true });
    await app.pass(4000);
    assert.deepEqual(app.streams().map(stream => stream.url), [`/api/events?patch=1&nodes=1&scoped=1&${scope}`]);
    assert.deepEqual(app.scopes(), []);
  });
}

test('opening a conversation, another period and the closed list only tell the open connection', async t => {
  const app = await page.open(t, { sessions: [session('one'), session('two')] });
  await pick('Title one'); await app.pass(500);
  await pick('Title two'); await choose('세션 조회 기간', '30'); await app.pass(500);
  await click('대화 닫기'); await page.fire(page.all('.closed-sessions-toggle')[0]!.props, 'onClick'); await app.pass(500);
  await page.press('할 일'); await app.pass(500);
  const stream = 'stream-1';
  assert.deepEqual(app.scopes(), [{ stream, scope: { days: 7, closed: false, focus: 'claude:one' } }, { stream, scope: { days: 30, closed: false, focus: 'claude:two' } }, { stream, scope: { days: 30, closed: true } }, { stream, scope: { days: 30, closed: true, masters: true } }]);
  assert.equal(app.asked.find(item => item.path === '/api/events/scope')!.headers[REQUEST_TOKEN_HEADER], 'token');
  assert.equal(app.streams().length, 1);
});

test('a page left in the background lets its connection go, and comes back for what it shows then', async t => {
  const app = await page.open(t, { sessions: [session('one')] });
  await pick('Title one');
  await page.hide(); await app.pass(15_000);
  assert.equal(app.streams()[0]!.readyState, 2);
  await page.show(); await app.pass(500);
  assert.deepEqual(app.streams().map(stream => stream.url).slice(1), ['/api/events?patch=1&nodes=1&scoped=1&days=7&focus=claude%3Aone']);
});

test('a lost connection says so and keeps what was shown; asking again reads the page’s part', async t => {
  let answer: unknown = refused('No worker');
  const app = await page.open(t, { sessions: [session('one')], answer: ({ path }) => path.startsWith('/api/snapshot') ? answer : undefined });
  await page.settle(() => app.streams()[0]!.onerror!());
  assert.match(text('.connection-banner'), /연결이 끊겼습니다/);
  assert.deepEqual(titles(), ['Title one']);
  assert.equal(named('새 세션').disabled, true);
  await page.press('다시 확인'); await page.settle();
  assert.equal(app.asked.filter(item => item.path.startsWith('/api/snapshot')).at(-1)!.path, '/api/snapshot?scoped=1&days=7');
  assert.match(text('.canvas-error'), /No worker/);
  answer = { sessions: [session('two')], runs: [], providers: [], groups: [] };
  await page.press('다시 시도'); await page.settle();
  assert.equal(text('.canvas-error'), '');
  assert.deepEqual(titles(), ['Title two']);
});

// Where the owner is.

test('the back button returns to what the address named, and closes what it did not', async t => {
  const app = await page.open(t, { sessions: [session('one'), session('two')], slack: { connected: true, events: [mention] } });
  await pick('Title one'); await pick('Title two');
  assert.equal(page.address(), '/?session=claude%3Atwo');
  await page.press('할 일');
  assert.equal(page.address(), '/?session=claude%3Atwo&view=todo&todo=all');
  assert.equal(page.all('.todo-workspace').length, 1);
  await app.back();
  assert.equal(page.all('.todo-workspace').length, 0);
  assert.equal(panel(), 'Title two');
  await app.back(); assert.equal(panel(), 'Title one');
  await app.back(); assert.equal(panel(), '');
  await ask(); assert.equal(panel(), MONITOR);
  await app.back(); assert.equal(panel(), '');
});

test('a mention and a conversation take each other’s place', async t => {
  const app = await page.open(t, { sessions: [session('one')], slack: { connected: true, events: [mention] } });
  await pick('Title one');
  await ask(); assert.equal(page.address(), '/'); assert.equal(panel(), MONITOR);
  await pick('Title one'); assert.equal(panel(), 'Title one');
  await ask(); await app.key('Escape'); assert.equal(panel(), '');
});

test('a conversation held in Slack is opened by its mention, or its address, and is not in the list', async t => {
  const held = { ...mention, mode: 'conversation' as const, sessionId: 'claude:two' };
  const app = await page.open(t, { address: '/?session=claude%3Atwo', sessions: [session('one'), session('two')], slack: { connected: true, events: [held] } });
  assert.deepEqual(titles(), ['Title one']); assert.equal(panel(), 'Title two');
  await app.key('Escape'); assert.equal(panel(), ''); await app.pass(500);
  await ask(); assert.equal(panel(), 'Title two'); await app.pass(500);
  assert.deepEqual(app.scopes().map(item => item.scope.focus), [undefined, 'claude:two']);
});

test('1 and 2 switch the page where nothing is typed; the canvas stays as it was, and the todos where they were', async t => {
  const app = await page.open(t, { sessions: [session('one')] });
  await pick('Title one');
  await click('사용 안내');
  page.element('.search-wrap input').focus(); await app.key('2');
  assert.equal(page.all('.todo-workspace').length, 0);
  page.element('main').focus(); await app.key('2');
  assert.equal(page.all('.todo-workspace').length, 1);
  assert.equal(page.all('.help-popover').length, 0);
  assert.equal(page.all('.workspace').at(-1)!.props.hidden, true);
  assert.equal(panel(), 'Title one');
  history.pushState({}, '', '/?session=claude%3Aone&view=todo&todo=today');
  await app.key('1');
  assert.equal(page.address(), '/?session=claude%3Aone');
  assert.equal(page.all('.workspace').at(-1)!.props.hidden, false);
  await app.key('2');
  assert.match(page.address(), /todo=today/);
});

test('a clicked notification opens its conversation here, from the todos too; another site’s address opens nothing', async t => {
  const app = await page.open(t, { address: '/?view=todo', sessions: [session('one'), session('two')] });
  await app.notified('https://elsewhere.test/?session=claude%3Aone');
  assert.equal(page.address(), '/?view=todo&todo=all');
  await app.notified('/?session=claude%3Atwo');
  assert.equal(page.address(), '/?session=claude%3Atwo');
  assert.equal(panel(), 'Title two');
  assert.equal(page.all('.todo-workspace').length, 0);
});

test('Esc closes one thing at a time: the help, the list over the page, then the conversation', async t => {
  const app = await page.open(t, { wide: 800, sessions: [session('one')] });
  await pick('Title one');
  assert.equal(listShown(), false, 'beside a conversation a narrow page has no room for the list');
  await click('세션 목록 열기'); await click('사용 안내');
  assert.equal(await app.key('Escape'), true);
  assert.equal(page.all('.help-popover').length, 0); assert.equal(listShown(), true);
  await app.key('Escape'); assert.equal(listShown(), false); assert.equal(panel(), 'Title one');
  await click('새 세션');
  await app.key('Escape'); assert.equal(panel(), 'Title one', 'an open dialog has its own Esc');
  await click('새 세션 창 닫기');
  await app.key('Escape'); assert.equal(panel(), ''); assert.equal(page.address(), '/');
  assert.equal(await app.key('Escape'), false);
});

test('on the todos Esc closes the help, then the master’s conversation over them, and leaves the canvas’s', async t => {
  const app = await page.open(t, { sessions: [session('one'), session('master', { master: true })], master: true });
  await pick('Title one'); await page.press('할 일');
  await click('마스터 에이전트'); await page.settle();
  assert.equal(page.all('.todo-master-chat').length, 1);
  await app.pass(500);
  assert.equal(app.scopes().at(-1)!.scope.focus, MASTER);
  await click('사용 안내');
  await app.key('Escape'); assert.equal(page.all('.help-popover').length, 0); assert.equal(page.all('.todo-master-chat').length, 1);
  await app.key('Escape'); assert.equal(page.all('.todo-master-chat').length, 0);
  await page.press('캔버스'); assert.equal(panel(), 'Title one');
});

test('the canvas’s keys: a new session, Auto Prompt, hidden folders and the search', async t => {
  const app = await page.open(t, { sessions: [session('one')], state: { groups: [{ cwd: '/work/app', title: '', pinned: false, hidden: true }] as unknown as ProjectGroup[] } });
  assert.match(text('main'), /폴더가 숨겨져 있습니다/);
  await app.key('A', { shiftKey: true });
  assert.match(text('main'), /Title one/);
  await app.key('/'); assert.equal(document.activeElement, page.element('.search-wrap input'));
  await app.key('N', { shiftKey: true }); assert.equal(page.all('.new-session-form').length, 0, 'while the search has the focus');
  page.element('main').focus();
  await app.key('N', { shiftKey: true }); assert.equal(page.all('.new-session-form').length, 1);
  await click('새 세션 창 닫기');
  page.element('main').focus();
  assert.equal(page.all('.auto-prompt-dialog[open]').length, 0);
  await app.key('P', { shiftKey: true });
  assert.deepEqual(page.all('dialog[open]').map(item => item.text), page.all('.auto-prompt-dialog[open]').map(item => item.text));
  assert.equal(page.all('.auto-prompt-dialog[open]').length, 1);
});

// A phone shows one thing at a time.

test('a phone starts with the list, which is the page: no canvas behind it to reach, and no page marked', async t => {
  const app = await page.open(t, { wide: 390, sessions: [session('one')] });
  assert.equal(listShown(), true); assert.equal(canvasHidden(), true);
  assert.deepEqual(page.all('.page-switch button').map(item => item.props['aria-pressed']), [false, false]);
  await pick('Title one');
  assert.equal(listShown(), false); assert.equal(panel(), 'Title one'); assert.equal(canvasHidden(), false);
  await click('세션 목록 열기'); assert.equal(listShown(), true);
  await app.key('Escape'); assert.equal(listShown(), false); assert.equal(panel(), 'Title one');
  await app.key('Escape'); assert.equal(panel(), ''); assert.equal(listShown(), true, 'closing a conversation leads back to the list');
  await app.key('1'); assert.equal(listShown(), false); assert.equal(canvasHidden(), false);
  await app.key('2'); await app.back(); assert.equal(listShown(), true);
});

test('a width that changes starts from the rule again', async t => {
  const app = await page.open(t, { sessions: [session('one')] });
  await click('세션 목록 접기'); assert.equal(listShown(), false);
  assert.equal(localStorage.getItem('agent-monitor.sidebar-collapsed'), 'true');
  await app.resize(390); assert.equal(listShown(), true);
  await click('세션 목록 접기'); assert.equal(listShown(), false);
  await app.resize(1440); assert.equal(listShown(), false, 'as it was folded there');
  await app.resize(390); assert.equal(listShown(), true);
});

// What the owner changes, shown before the server says it on the stream.

test('a closed session leaves the list at once with its conversation, and is back when the stream does not agree', async t => {
  const answer = later();
  const app = await page.open(t, { sessions: [session('one'), session('two')], answer: ({ path }) => path.endsWith('/close') ? answer.answer : undefined });
  await pick('Title one');
  await click('세션 종료');
  assert.equal(named('세션 종료').disabled, true);
  answer.give({ ok: true }); await page.settle();
  assert.equal(app.asked.some(item => item.method === 'POST' && item.path === '/api/sessions/claude%3Aone/close'), true);
  assert.deepEqual(titles(), ['Title two']); assert.equal(panel(), ''); assert.equal(page.address(), '/');
  assert.equal(app.asked.some(item => item.path.startsWith('/api/snapshot?')), true);
  await app.pass(3000);
  assert.deepEqual(titles().sort(), ['Title one', 'Title two']);
});

test('a result the owner has seen is done at once', async t => {
  const app = await page.open(t, { sessions: [session('one', { outcome: 'needsOwner' })] });
  await pick('Title one');
  const badge = page.all('.chat-panel button').find(item => /outcome/.test(item.props.className ?? ''))!;
  await page.fire(badge.props, 'onClick'); await page.settle();
  assert.equal(app.asked.some(item => item.method === 'POST' && item.path === '/api/sessions/claude%3Aone/acknowledge'), true);
  assert.equal(page.all('.chat-panel button').some(item => /outcome/.test(item.props.className ?? '') && item.text === badge.text), false);
});

test('a folder is saved one change at a time, shown at once, and says why it was not', async t => {
  let answer = later<unknown>();
  const app = await page.open(t, { sessions: [session('one')], answer: ({ path }) => path === '/api/groups' ? answer.answer : undefined });
  await click('app 그룹 고정');
  assert.equal(named('app 그룹 고정').disabled, true);
  answer.give(refused('Disk is full')); await page.settle();
  assert.match(text('.project-group-error'), /Disk is full/);
  answer = later(); await click('app 그룹 고정');
  assert.equal(text('.project-group-error'), '');
  answer.give({ group: { cwd: '/work/app', title: 'Shop', pinned: true, hidden: false } }); await page.settle();
  assert.match(text('main'), /Shop/); named('Shop 그룹 고정 해제');
  assert.deepEqual(app.asked.filter(item => item.path === '/api/groups').map(item => item.body), [{ cwd: '/work/app', pinned: true }, { cwd: '/work/app', pinned: true }]);
});

test('a new session is shown and opened before the stream has it, with the filters that would hide it cleared', async t => {
  const made = session('new', { cwd: '/work/site' });
  const app = await page.open(t, { sessions: [session('one')], answer: ({ path }) => path === '/api/sessions' ? { session: made, run: { id: 'run', sessionId: made.id, status: 'queued', createdAt: made.createdAt, prompt: 'Go', output: '' } }
    : path.startsWith('/api/sessions/claude%3Anew?') ? { session: made, messages: [], hasMore: false } : undefined });
  await choose('세션 검색', 'nothing'); await choose('세션 조회 기간', 'all');
  await page.fire(page.all('.closed-sessions-toggle')[0]!.props, 'onClick');
  assert.deepEqual(titles(), []);
  await click('새 세션');
  await page.fire(page.all('.new-session-form textarea')[0]!.props, 'onChange', { target: { value: 'Go' } });
  await page.fire(page.all('.new-session-form')[0]!.props, 'onSubmit', { preventDefault() {} }); await page.settle();
  assert.deepEqual(titles().sort(), ['Title new', 'Title one']);
  assert.equal(page.address(), '/?session=claude%3Anew'); assert.equal(panel(), 'Title new');
  assert.deepEqual([value('세션 검색'), value('세션 조회 기간')], ['', '7']);
  assert.equal(page.all('.new-session-form').length, 0);
  await app.pass(500);
  assert.equal(app.scopes().at(-1)!.scope.focus, 'claude:new');
});

// The list.

test('the list is what the filters leave, read marks last, and what grows old leaves by itself', async t => {
  const app = await page.open(t, { sessions: [session('one', { status: 'working' }), session('two', { provider: 'codex', cwd: '/work/site', project: 'site' }), session('old', ago(7 * DAY - 20_000))] });
  assert.equal(titles().length, 3);
  await app.pass(30_000);
  assert.deepEqual(titles().sort(), ['Title one', 'Title two'], 'a week old while the page was open');
  await page.press('Codex'); assert.deepEqual(titles(), ['Title two']);
  await choose('프로젝트 필터', '/work/app'); assert.deepEqual(titles(), []);
  await page.press('전체 기록 보기'); assert.equal(titles().length, 3);
  assert.equal(value('세션 조회 기간'), 'all');
  assert.equal(page.all('.session-row.unread').length, 3);
  await pick('Title two'); await app.pass(2000);
  assert.equal(page.all('.session-row.unread').length, 2);
  assert.ok(JSON.parse(localStorage.getItem('agent-monitor.read-sessions.v1')!)['claude:two']);
});

test('what a conversation says while something else covers it stays unread until it is seen', async t => {
  const app = await page.open(t, { sessions: [session('one')] });
  await pick('Title one'); await app.pass(1000);
  assert.equal(page.all('.session-row.unread').length, 0);
  await page.press('할 일');
  await app.show([session('one', { readRevision: 'more' })]); await app.pass(1000);
  assert.equal(page.all('.session-row.unread').length, 1);
  await page.press('캔버스'); await app.pass(1000);
  assert.equal(page.all('.session-row.unread').length, 0);
  await app.resize(800); await click('세션 목록 열기');
  await app.show([session('one', { readRevision: 'again' })]); await app.pass(1000);
  assert.equal(page.all('.session-row.unread').length, 1, 'behind the list');
  await app.key('Escape'); await app.pass(1000);
  assert.equal(page.all('.session-row.unread').length, 0);
});

test('a long list grows by 80, and starts over with another filter', async t => {
  await page.open(t, { sessions: Array.from({ length: 200 }, (_, index) => session(`s${index}`)) });
  assert.equal(titles().length, 80);
  await page.fire(page.all('.load-more-sessions')[0]!.props, 'onClick');
  assert.equal(titles().length, 160);
  await choose('세션 검색', 'Title'); assert.equal(titles().length, 80);
});

// Joined computers.

test('a joined computer’s sessions stand beside this one’s; its folder is named there, pinned here', async t => {
  const app = await page.open(t, { sessions: [session('one')], state: { nodes: [{ id: NODE, name: 'studio', status: 'connected', features: ['read', 'work'], streaming: true }] } });
  await app.share(NODE, [session('far', { cwd: '/srv/shop', project: 'shop' })]);
  assert.deepEqual(titles().sort(), ['Title far', 'Title one']);
  await choose('프로젝트 필터', '/work/app'); assert.deepEqual(titles(), ['Title one']);
  await choose('컴퓨터 필터', NODE); assert.deepEqual(titles(), ['Title far'], 'another computer has other folders');
  await pick('Title far'); await app.pass(500);
  assert.equal(page.address(), `/?session=%40${NODE}%2Fclaude%3Afar`);
  assert.equal(app.scopes().length, 0, 'its conversation is not this computer’s to send');
  await click('shop 그룹 고정');
  await click('shop 폴더 설정'); await page.press('그룹 제목 편집');
  await page.fire(page.all('.group-title-dialog input')[0]!.props, 'onChange', { target: { value: 'Shop' } });
  await page.fire(page.all('.group-title-dialog form')[0]!.props, 'onSubmit', { preventDefault() {} }); await page.settle();
  assert.deepEqual(app.asked.filter(item => [`/api/nodes/${NODE}/view`, `/api/nodes/${NODE}/groups`].includes(item.path)).map(item => [item.path.split('/').at(-1), item.body]),
    [['view', { cwd: '/srv/shop', pinned: true }], ['groups', { cwd: '/srv/shop', title: 'Shop' }]]);
  await app.share(NODE, []);
  assert.deepEqual(titles(), []);
});

// The other windows and what they start from.

test('a folder’s Git is worked on from its badge, its issue window opens for it, and what is refused is said', async t => {
  const repository = { cwd: '/work/app', root: '/work/app', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 2, changes: 0, checkedAt: '2026-12-25T00:00:00Z' };
  let answer: unknown = refused('No network');
  const app = await page.open(t, { sessions: [session('one')], state: { repositories: [repository] }, answer: ({ path }) => path === '/api/repositories' ? answer : undefined });
  await page.fire(page.all('.repository-sync')[0]!.props, 'onClick');
  await page.press('받기'); await page.settle();
  assert.deepEqual(app.asked.find(item => item.path === '/api/repositories')!.body, { cwd: '/work/app', action: 'pull' });
  assert.match(page.text(), /No network/);
  answer = { repository: { ...repository, behind: 0 } };
  await page.press('받기'); await page.settle();
  assert.equal(page.all('.repository-sync.out-of-sync').length, 0);
  await click('app 저장소에 이슈 등록');
  assert.equal(text('dialog[open] .issue-dialog-folder'), '/work/app');
});

test('a found message opens its conversation there; opened any other way it shows its latest', async t => {
  const match = { messageId: 'u1', timestamp: '2026-12-25T00:00:00Z', cursor: 'c1', excerpt: 'the word' };
  const hit = { id: 'claude:one', provider: 'claude', title: 'Title one', cwd: '/work/app', project: 'app', at: match.timestamp, matchCount: 1, matches: [match] };
  const app = await page.open(t, { sessions: [session('one')], state: { sessionSearch: true }, answer: ({ path }) => path.startsWith('/api/session-search') ? { sessions: [hit], searched: 1, terms: ['word'] } : undefined });
  const read = () => app.asked.filter(item => item.path.startsWith('/api/sessions/claude%3Aone?')).map(item => item.path.split('?')[1]);
  await choose('세션 검색', 'word');
  await page.fire(page.all('.text-search-start')[0]!.props, 'onClick'); await page.settle();
  assert.match(app.asked.find(item => item.path.startsWith('/api/session-search'))!.path, /q=word&days=7/);
  await page.fire(page.all('.text-search-match')[0]!.props, 'onClick'); await app.pass(500);
  assert.deepEqual(read(), ['limit=50&before=c1', 'limit=50&after=c1']);
  await choose('세션 검색', ''); await pick('Title one'); await app.pass(1000);
  assert.equal(read().at(-1), 'limit=100');
});

test('the todos’ own list is folded apart from the sessions’, and covers a phone only when opened there', async t => {
  const app = await page.open(t, { address: '/?view=todo' });
  await click('할 일 목록 접기');
  assert.equal(localStorage.getItem('agent-session-tower.todo-sidebar-collapsed'), 'true');
  assert.equal(localStorage.getItem('agent-monitor.sidebar-collapsed'), 'false');
  await app.resize(390); await click('할 일 목록 열기'); named('할 일 목록 접기');
  await page.press('캔버스'); await page.press('할 일'); named('할 일 목록 열기');
});

// The master on the owner’s screen.

test('the master’s filter sets what the owner’s own controls do, on the canvas', async t => {
  const app = await page.open(t, { address: '/?view=todo', master: true, sessions: [session('one', { status: 'working' }), session('two', { closed: true })], state: { nodes: [{ id: NODE, name: 'studio', status: 'offline', features: [], streaming: false }] } });
  assert.equal(await app.command({ kind: 'filter', filter: { query: 'title', provider: 'claude', status: 'working', period: '30', project: '/work/app' } }), 'done');
  assert.equal(page.address(), '/');
  assert.deepEqual([value('세션 검색'), value('프로젝트 필터'), value('세션 조회 기간')], ['title', '/work/app', '30']);
  assert.deepEqual(titles(), ['Title one']);
  await app.command({ kind: 'filter', filter: { closed: true, project: '' } });
  assert.deepEqual([titles(), value('프로젝트 필터')], [['Title two'], 'all']);
  await app.command({ kind: 'filter', filter: { computer: NODE } });
  assert.deepEqual([titles(), value('컴퓨터 필터')], [[], NODE]);
  await app.command({ kind: 'filter', filter: { reset: true, closed: false } });
  assert.deepEqual([value('세션 검색'), value('컴퓨터 필터'), value('세션 조회 기간')], ['', 'all', '30']);
  assert.deepEqual(titles(), ['Title one']);
  await app.pass(500);
  assert.deepEqual(app.scopes().at(-1)!.scope, { days: 30, closed: false });
});

test('a todo’s chat with its issue master is what the todos need of the sessions, and the master’s close leaves it', async t => {
  const agent = { taskId: 'a', sessionId: 'claude:issue', provider: 'claude', state: 'running', createdAt: '', updatedAt: '' };
  const app = await page.open(t, { address: '/?view=todo&task=a', master: true, sessions: [session('one'), session('issue', { master: true }), session('master', { master: true })], answer: ({ path }) => path === '/api/todos' ? overview([task('a')], { agents: { a: agent as TodoAgent } }) : path === '/api/todos/tasks/a' ? { task: task('a'), subtasks: [], comments: [], files: [], completions: [], events: [], previous: [], next: [] } : undefined });
  await page.fire(page.all('.todo-detail-tabs button')[1]!.props, 'onClick'); await app.pass(500);
  assert.equal(text('.todo-detail-chat h2'), 'Title issue');
  assert.deepEqual(app.scopes().map(item => item.scope), [{ days: 7, closed: false, focus: 'claude:issue', masters: true }]);
  await click('마스터 에이전트'); await app.pass(500);
  assert.equal(app.scopes().at(-1)!.scope.focus, MASTER, 'the master’s conversation over it comes first');
  await app.command({ kind: 'close' }); assert.equal(page.all('.todo-master-chat').length, 0); assert.equal(page.all('.todo-detail-chat').length, 1);
  await app.command({ kind: 'close' }); await app.pass(500);
  assert.equal(page.all('.todo-detail-chat').length, 0);
  assert.deepEqual(app.scopes().at(-1)!.scope, { days: 7, closed: false, masters: true });
});

test('the master opens and closes what the owner sees: a conversation, the list, the help and the dialogs', async t => {
  const app = await page.open(t, { address: '/?view=todo', master: true, sessions: [session('one'), session('master', { master: true })] });
  await click('마스터 에이전트'); assert.equal(page.all('.todo-master-chat').length, 1);
  await app.command({ kind: 'close' }); assert.equal(page.all('.todo-master-chat').length, 0); assert.equal(page.address(), '/?view=todo&todo=all');
  await app.command({ kind: 'openSession', sessionId: 'claude:one' });
  assert.equal(page.address(), '/?session=claude%3Aone');
  await app.command({ kind: 'close' }); assert.equal(panel(), '');
  await click('세션 목록 접기'); await app.command({ kind: 'openPanel', panel: 'sessions' }); assert.equal(listShown(), true);
  await app.command({ kind: 'openPanel', panel: 'help' }); assert.equal(page.all('.help-popover').length, 1);
  await app.command({ kind: 'openPanel', panel: 'newSession', cwd: '/work/app', prompt: 'Fix it' });
  assert.equal(page.all('.new-session-form textarea')[0]!.props.value, 'Fix it');
  await app.resize(390); await app.command({ kind: 'openSession', sessionId: 'claude:one' });
  assert.equal(listShown(), false);
  await app.command({ kind: 'openPanel', panel: 'sessions' });
  assert.equal(listShown(), true); assert.equal(panel(), '', 'on a phone the list is a screen of its own');
});
