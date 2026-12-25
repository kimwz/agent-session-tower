import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement as h, type ReactElement } from 'react';
import type { AuthOverview } from '../../../shared/auth.js';
import { DEFAULT_BACKUP_SETTINGS, type BackupOverview, type RestoreReport } from '../../../shared/backup.js';
import type { LinkOverview } from '../../../shared/link.js';
import type { PermissionOverview, PermissionRequest } from '../../../shared/permissions.js';
import type { SkillOverview } from '../../../shared/skills.js';
import type { TriggerComputer } from '../../../client/src/triggers/TriggerPanel.js';
import { english } from '../../../client/src/i18n/messages.js';
import { later, livePage, refused, type Asked } from '../../helpers/live-page.js';

const page = await livePage();
const [{ SettingsFrameContext }, { PermissionsPanel }, { SkillsPanel }, { BackupPanel }, { RemotePanel, RemoteChanges }, { useSettingsAttention }, { useSkillSummary }, { setLanguage }, { AccountPanel }] = await Promise.all([
  import('../../../client/src/settings/SettingsPane.js'), import('../../../client/src/permissions/PermissionsPanel.js'), import('../../../client/src/skills/SkillsPanel.js'), import('../../../client/src/backup/BackupPanel.js'),
  import('../../../client/src/remote/RemotePanel.js'), import('../../../client/src/settings/use-settings-attention.js'), import('../../../client/src/skills/skills-open.js'), import('../../../client/src/i18n/i18n.js'), import('../../../client/src/auth/AccountPanel.js')]);
setLanguage('ko');
test.afterEach(() => page.render(null));

const nothing = () => {};
const frames = { true: { active: true, close: nothing, guard: nothing }, false: { active: false, close: nothing, guard: nothing } };
/** A section of the settings, the one on screen or one opened before and now hidden. */
const section = (panel: ReactElement, active = true) => page.render(h(SettingsFrameContext.Provider, { value: frames[`${active}`] }, panel));
const link: LinkOverview = { identity: { name: 'studio', fingerprint: 'ff', version: '1.0.0' }, hub: { enabled: false, listening: false, port: 8001, addresses: [] } as unknown as LinkOverview['hub'], nodes: [], controllers: [], exclusions: { folders: [], revision: 1 } };
/** The server of one section; whose settings this computer follows is asked by every section and is nobody's. */
const serve = (t: TestContext, reply: (asked: Asked) => unknown) => page.serve(t, asked => asked.path === '/api/link' ? link : reply(asked));

const NODE = 'c'.repeat(32), OTHER = 'd'.repeat(32);
const computers = [NODE, OTHER].map((node): TriggerComputer => ({ node, name: `computer ${node[0]}`, providers: [], ready: true, connected: true, permissions: true }));
const rules = (...values: string[]): PermissionOverview => ({ rules: values.map(value => ({ id: value, kind: 'command', value, providers: ['claude'], scope: 'global', source: 'owner', createdAt: '', updatedAt: '' })), requests: [], targets: [], pending: 0 });
const request = (patch: Partial<PermissionRequest> = {}): PermissionRequest => ({ id: 'request', status: 'pending', rule: { kind: 'command', value: 'make deploy', providers: ['claude'], scope: 'global' }, reason: 'to deploy', sessionId: 'claude:s', cwd: '/w', createdAt: '2026-12-25T00:00:00Z', ...patch });
const OVERVIEW = '/api/v1/permissions.overview';
const permissions = (props: Partial<Parameters<typeof PermissionsPanel>[0]> = {}) => h(PermissionsPanel, { token: 'token', projects: [], pending: 0, onClearFolder: nothing, onChanged: nothing, onOpenSession: nothing, ...props });

test('permissions are looked at every 15 seconds while shown, and at once when the number of waiting requests changes', async t => {
  let answer = rules('make lint');
  const { times, pass } = serve(t, () => ({ result: answer }));
  await section(permissions());
  await page.settle();
  assert.match(page.text(), /make lint/);
  await pass(14_000);
  assert.equal(times(OVERVIEW), 1);
  answer = rules('make test');
  await pass(1_000);
  assert.equal(times(OVERVIEW), 2);
  assert.match(page.text(), /make test/);
  await section(permissions({ pending: 1 }));
  assert.equal(times(OVERVIEW), 3);
  await section(permissions({ pending: 1 }), false);
  await pass(60_000);
  assert.equal(times(OVERVIEW), 3, 'a hidden section asks for nothing');
  await section(permissions({ pending: 1 }));
  assert.equal(times(OVERVIEW), 4, 'shown again it asks at once');
});

test('permissions are followed every 4 seconds while a request is being reviewed', async t => {
  let answer: PermissionOverview = { ...rules(), pending: 1, requests: [request({ review: { status: 'running' } as PermissionRequest['review'] })] };
  const { times, pass } = serve(t, () => ({ result: answer }));
  await section(permissions({ pending: 1 }));
  await page.settle();
  assert.match(page.text(), /make deploy/, 'opened on the requests, since some wait');
  await pass(4_000);
  assert.equal(times(OVERVIEW), 2);
  answer = { ...rules('make deploy'), pending: 1, requests: [request()] };
  await pass(4_000);
  assert.equal(times(OVERVIEW), 3);
  await pass(14_000);
  assert.equal(times(OVERVIEW), 3);
  await page.press('규칙 1');
  await pass(1_000);
  assert.equal(times(OVERVIEW), 4);
  assert.match(page.text(), /전체 프로젝트|모든 프로젝트/);
  assert.doesNotMatch(page.text(), /to deploy/, 'where the owner went stays, though a request waits');
});

test('a permission poll that fails says nothing; a first look that fails does, and is tried again', async t => {
  let fail = true;
  const { pass } = serve(t, () => fail ? refused('no worker') : { result: rules('make lint') });
  await section(permissions());
  await page.settle();
  assert.match(page.text(), /no worker/);
  fail = false;
  await pass(15_000);
  assert.match(page.text(), /make lint/);
  fail = true;
  await pass(15_000);
  assert.match(page.text(), /make lint/);
});

test('each computer’s permissions are its own, and a change it only confirms is read again', async t => {
  const calls: string[] = [];
  const { pass } = serve(t, ({ path, body }) => {
    calls.push(path.split('/').at(-1)!);
    if (path.endsWith('permissions.delete')) return { result: { ok: true } };
    return path.includes(NODE) ? { result: rules(calls.includes('permissions.delete') ? 'npm publish' : 'npm run ship') } : { result: rules('make lint') };
  });
  await section(permissions({ computers }));
  await page.settle();
  assert.match(page.text(), /make lint/);
  await page.fire(page.find('select')[0]!, 'onChange', { target: { value: NODE } });
  assert.doesNotMatch(page.text(), /make lint/, 'never this computer’s rules under another one’s name');
  await page.settle();
  assert.match(page.text(), /npm run ship/);
  Object.assign(globalThis, { confirm: () => true });
  calls.length = 0;
  await page.fire(page.find('button').find(button => button['aria-label'] === 'npm run ship 삭제')!, 'onClick');
  await page.settle();
  assert.deepEqual(calls, ['permissions.delete', 'permissions.overview']);
  assert.match(page.text(), /npm publish/);
  assert.match(page.text(), /규칙을 삭제했습니다/);
  await pass(1_000);
});

const skills = (patch: Partial<SkillOverview> = {}, ...names: string[]): SkillOverview => ({ skills: [], stored: names.map(name => ({ dir: `/s/${name}`, name, description: '', scope: 'global', providers: ['claude'], pinned: true, external: false, managed: true, revision: 'r', targets: { all: true, projects: [] } })),
  guidance: { tower: '', owner: '', revision: '', installed: true }, proposals: [], notes: [], settings: { enabled: true, provider: 'claude' }, advisor: { running: false }, ...patch });
const skillsPanel = (cwd?: string) => h(SkillsPanel, { token: 'token', cwd, projects: [], onClearFolder: nothing, onChanged: nothing, onOpenSession: nothing });

test('skills are read when shown, and followed only while the 7-day analysis runs', async t => {
  let answer = skills({ advisor: { running: false, backfill: { running: true } } as SkillOverview['advisor'] }, 'review');
  const { times, pass } = serve(t, () => answer);
  await section(skillsPanel());
  await page.settle();
  assert.match(page.text(), /review/);
  await pass(4_000);
  assert.equal(times('/api/skills'), 2);
  answer = skills({}, 'review', 'release');
  await pass(4_000);
  assert.match(page.text(), /release/);
  assert.equal(times('/api/skills'), 3);
  await pass(60_000);
  assert.equal(times('/api/skills'), 3);
  await section(skillsPanel(), false);
  await section(skillsPanel());
  assert.equal(times('/api/skills'), 4, 'shown again it asks at once');
});

const report = (status: RestoreReport['status']): RestoreReport => ({ id: 'r', status, requestedAt: '2026-12-25T00:00:00Z', from: 'studio', createdAt: '2026-12-25T00:00:00Z', applied: [], worker: ['triggers'], errors: [] });
const backup = (bucket: string, restore?: RestoreReport): BackupOverview => ({ settings: { ...DEFAULT_BACKUP_SETTINGS, remote: { ...DEFAULT_BACKUP_SETTINGS.remote, bucket, secretSet: true }, passphraseSet: true }, status: {} as BackupOverview['status'], ...(restore ? { restore } : {}) });
const input = (value: string) => page.find('input').find(item => item.value === value);

test('a restore that waits is looked at every 5 seconds, and what is being typed stays', async t => {
  let answer = backup('bucket-1', report('waiting-worker'));
  const { times, pass } = serve(t, ({ path }) => path === '/api/backup' ? answer : new Promise(() => {}));
  await section(h(BackupPanel, { token: 'token' }));
  await page.settle();
  await page.fire(input('bucket-1')!, 'onChange', { target: { value: 'typed' } });
  await pass(5_000);
  assert.equal(times('/api/backup'), 2);
  answer = backup('bucket-2', report('applied'));
  await pass(5_000);
  assert.equal(times('/api/backup'), 3);
  assert.ok(input('typed'), 'a poll never fills the form');
  await pass(30_000);
  assert.equal(times('/api/backup'), 3, 'nothing waits any more');
});

test('a saved backup setting and a restore fill the form again; a restore also lets the list of stored backups go', async t => {
  let answer = backup('bucket-1');
  serve(t, ({ path }) => path === '/api/backup' ? answer : path === '/api/backup/settings' ? answer = backup('bucket-saved')
    : path === '/api/backup/remote' ? { backups: [{ key: 'tower/stored-one', size: 1, modifiedAt: '2026-12-25T00:00:00Z' }] }
    : path === '/api/backup/restore/check' ? { id: 'p', from: 'studio', createdAt: '2026-12-25T00:00:00Z', towerVersion: '1.0.0', parts: ['triggers'], skills: 0 }
    : path === '/api/backup/restore/apply' ? (answer = backup('bucket-restored'), report('applied')) : new Promise(() => {}));
  await section(h(BackupPanel, { token: 'token' }));
  await page.settle();
  await page.fire(input('bucket-1')!, 'onChange', { target: { value: 'typed' } });
  await page.fire(page.find('form')[2]!, 'onSubmit', { preventDefault: nothing });
  await page.settle();
  assert.ok(input('bucket-saved'));
  assert.match(page.text(), /자동 백업 설정을 저장했습니다/);
  await page.fire(page.find('button').find(button => button['aria-label'] === '새로고침')!, 'onClick');
  await page.settle();
  assert.match(page.text(), /stored-one/);
  await page.fire(page.find('input').find(item => item.type === 'file')!, 'onChange', { target: { files: [{ text: async () => 'file' }] } });
  await page.fire(page.find('input').find(item => item.autoComplete === 'off')!, 'onChange', { target: { value: 'passphrase' } });
  await page.fire(page.find('form')[1]!, 'onSubmit', { preventDefault: nothing });
  await page.settle();
  await page.press('이 백업으로 복원');
  await page.settle();
  assert.ok(input('bucket-restored'));
  assert.doesNotMatch(page.text(), /stored-one/);
});

test('the remote computers are followed every 2 seconds while their section is shown, and a failed look says so until one works', async t => {
  let fail = false, name = 'studio';
  const { times, pass } = page.serve(t, () => fail ? refused('link is down') : { ...link, identity: { ...link.identity, fingerprint: name } });
  const panel = h(RemotePanel, { token: 'token', projects: [] });
  await section(panel);
  await page.settle();
  name = 'changed';
  await pass(2_000);
  assert.equal(times('/api/link'), 2);
  assert.match(page.text(), /changed/);
  fail = true;
  await pass(2_000);
  assert.match(page.text(), /link is down/);
  assert.match(page.text(), /changed/, 'what was read stays');
  fail = false;
  await pass(2_000);
  assert.doesNotMatch(page.text(), /link is down/);
  await section(panel, false);
  const asked = times('/api/link');
  await pass(10_000);
  assert.equal(times('/api/link'), asked);
});

test('a change to the remote computers that failed says why, whatever is read after it', async t => {
  const { pass } = page.serve(t, ({ method }) => method === 'POST' ? refused('port is taken') : link);
  await section(h(RemotePanel, { token: 'token', projects: [] }));
  await page.settle();
  await page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: true } });
  await page.settle();
  assert.match(page.text(), /port is taken/);
  await pass(4_000);
  assert.match(page.text(), /port is taken/);
});

test('saving the account says what became of the secret vault: a locked one needs the recovery password once at its next unlock', async t => {
  const overview: AuthOverview = { configured: true, username: 'owner', attempts: [], blockedIps: [], attemptLimit: 5, historyLimit: 1000 };
  let vault: string | undefined, changed = 0;
  const { asked } = serve(t, ({ method }) => method === 'POST' && vault ? { ...overview, vault } : overview);
  await section(h(AccountPanel, { token: 'token', onChanged: async () => { changed++; } }));
  await page.settle();
  for (const [outcome, notice] of [['locked', /시크릿 보관함이 잠겨 있어 새 비밀번호를 연결하지 못했습니다\. 다음 잠금 해제 때 복구\(보관함\) 비밀번호를 한 번 입력하세요\./],
    ['rewrapped', /시크릿 보관함도 새 비밀번호로 열 수 있습니다/], ['unavailable', undefined], [undefined, undefined]] as const) {
    vault = outcome; asked.length = 0; changed = 0;
    for (const field of page.find('input').filter(item => item.type === 'password')) await page.fire(field, 'onChange', { target: { value: 'FAKE_NEW_PASSWORD' } });
    await page.fire(page.find('form')[0]!, 'onSubmit', { preventDefault: nothing });
    await page.settle();
    assert.deepEqual(asked.map(item => [item.path, item.body]), [['/api/auth/credentials', { username: 'owner', password: 'FAKE_NEW_PASSWORD' }]]);
    assert.equal(changed, 1);
    const lines = page.find('p').filter(item => item.role === 'status');
    assert.match(page.text(), /계정을 저장했습니다/, String(outcome));
    assert.equal(lines.length, notice ? 2 : 1, `${outcome}: only what there is to say about the vault`);
    if (notice) { const said = page.text().match(notice)?.[0]; assert.ok(said); assert.match(Object.entries(english).find(([korean]) => korean.startsWith(said))?.[1] ?? '', /secret vault/, 'translated'); }
    assert.equal(lines.some(item => item.className === 'auth-warning'), outcome === 'locked');
    assert.ok(page.find('input').filter(item => item.type === 'password').every(item => !item.value), 'the password is not kept');
  }
});

test('what other computers changed here is read again every 5 seconds', async t => {
  let changes: object[] = [];
  const { times, pass } = page.serve(t, () => ({ changes }));
  await section(h(RemoteChanges));
  await page.settle();
  changes = [{ at: '2026-12-25T00:00:00Z', controllerId: 'c', controller: 'office', action: 'close', name: 'a chat' }];
  await pass(5_000);
  assert.equal(times('/api/link/changes'), 2);
  assert.match(page.text(), /office/);
});

function Marks() {
  const { attention } = useSettingsAttention('token', undefined, undefined, computers), { proposals } = useSkillSummary();
  return h('p', null, `permissions ${attention.permissions} ${JSON.stringify(attention.permissionsOn)} skills ${attention.skills} published ${proposals}`);
}

test('the settings marks: skill proposals every minute, none when they cannot be read, and permissions computer by computer', async t => {
  let fail = false, away = false;
  const { times, pass } = page.serve(t, ({ path }) => path === '/api/skills/summary' ? fail ? refused('no') : { proposals: 3, projects: [] }
    : path.includes(NODE) ? away ? refused('offline', 503) : { result: { ...rules(), pending: 2 } } : { result: { ...rules(), pending: 1 } });
  await page.render(h(Marks));
  await page.settle();
  assert.match(page.text(), /permissions 4 .* skills 3 published 3/);
  away = true;
  await pass(20_000);
  assert.match(page.text(), /permissions 4 /, 'a computer that cannot answer keeps its last count');
  await pass(39_000);
  assert.equal(times('/api/skills/summary'), 1);
  fail = true;
  await pass(1_000);
  assert.equal(times('/api/skills/summary'), 2);
  assert.match(page.text(), /skills 0 published 0/);
});

const waitingBackup = () => backup('bucket-1', report('waiting-worker')), analysing = { advisor: { running: false, backfill: { running: true } } as SkillOverview['advisor'] };
const named = (fingerprint: string) => ({ ...link, identity: { ...link.identity, fingerprint } });
const overtaken: { of: string; panel: () => ReactElement; path: string; every: number; before: unknown; change: () => Promise<unknown>; answer: unknown; after?: unknown; shows: RegExp; never: RegExp }[] = [
  { of: 'permission rules', panel: () => permissions(), path: OVERVIEW, every: 15_000, before: { result: rules('make lint') }, answer: { result: rules('make test') }, shows: /make test/, never: /make lint/,
    change: () => page.fire(page.find('button').find(button => button['aria-label'] === 'make lint 삭제')!, 'onClick') },
  { of: 'skills', panel: () => skillsPanel('/w'), path: '/api/skills?', every: 4_000, before: skills(analysing, 'review'), answer: skills({}, 'release'), shows: /release설명/, never: /review설명/,
    change: () => page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: false } }) },
  { of: 'the backup', panel: () => h(BackupPanel, { token: 'token' }), path: '/api/backup', every: 5_000, before: waitingBackup(), answer: backup('bucket-1', report('applied')), shows: /복원을 적용했습니다/, never: /실행 워커 교대를 기다립니다/,
    change: () => page.fire(page.find('form')[2]!, 'onSubmit', { preventDefault: nothing }) },
  { of: 'the remote computers', panel: () => h(RemotePanel, { token: 'token', projects: [] }), path: '/api/link', every: 2_000, before: named('before'), answer: {}, after: named('after'), shows: /after/, never: /before/,
    change: () => page.fire(page.find('input').find(item => item.type === 'checkbox')!, 'onChange', { target: { checked: true } }) },
];
for (const { of, panel, path, every, before, change, answer, after, shows, never } of overtaken) test(`a look at ${of} asked for before a change never undoes it on the page`, async t => {
  Object.assign(globalThis, { confirm: () => true });
  const slow = later();
  let looks = 0;
  const { pass } = page.serve(t, asked => asked.path !== path && !asked.path.startsWith(`${path}cwd`) ? asked.path === '/api/link' ? link : asked.method === 'POST' ? answer : new Promise(() => {}) : ++looks === 1 ? before : looks === 2 ? slow.answer : after ?? before);
  await section(panel());
  await page.settle();
  assert.match(page.text(), never);
  await pass(every);
  assert.equal(looks, 2);
  await change();
  await page.settle();
  slow.give(before);
  await page.settle();
  assert.match(page.text(), shows);
  assert.doesNotMatch(page.text(), never);
});

for (const [of, panel, path, answer] of [
  ['skills', (cwd: string) => skillsPanel(cwd), '/api/skills?', (name: string) => skills({}, name)],
  ['permission rules', (cwd: string) => permissions({ cwd }), OVERVIEW, (name: string) => ({ result: rules(name) })],
] as const) test(`the ${of} of a folder no longer shown never take the place of the one that is`, async t => {
  const slow = later();
  serve(t, asked => !asked.path.startsWith(path) ? new Promise(() => {}) : `${asked.path}${JSON.stringify(asked.body)}`.includes('first') ? slow.answer : answer('second-one'));
  await section(panel('/w/first'));
  await section(panel('/w/second'));
  await page.settle();
  assert.match(page.text(), /second-one/);
  slow.give(answer('first-one'));
  await page.settle();
  assert.match(page.text(), /second-one/);
  assert.doesNotMatch(page.text(), /first-one/);
});

for (const [of, panel, path, answer] of [
  ['permissions', () => permissions(), OVERVIEW, { result: rules('make lint') }], ['skills', () => skillsPanel(), '/api/skills', skills(analysing)], ['the backup', () => h(BackupPanel, { token: 'token' }), '/api/backup', waitingBackup()],
  ['the remote computers', () => h(RemotePanel, { token: 'token', projects: [] }), '/api/link', link], ['the remote changes', () => h(RemoteChanges), '/api/link/changes', { changes: [] }], ['the skill proposals', () => h(Marks), '/api/skills/summary', { proposals: 0, projects: [] }],
] as const) test(`a page nobody sees asks nothing about ${of}, and asks at once when it is seen again`, async t => {
  const { asked, pass } = serve(t, item => item.path === path ? answer : item.path === OVERVIEW ? { result: rules() } : new Promise(() => {}));
  const times = () => asked.filter(item => item.path === path).length;
  await section(panel());
  await page.settle();
  await page.hide();
  const before = times();
  await pass(61_000);
  assert.equal(times(), before);
  await page.show();
  assert.equal(times(), before + 1);
});
