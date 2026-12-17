import test from 'node:test';
import assert from 'node:assert/strict';
import { namedRepositories, repositoryOwner } from '../../../server/repositories/named.js';
import { sameRepository } from '../../../server/repositories/remote-url.js';

const names = (text: string) => namedRepositories(text).filter(item => !item.guess).map(item => item.address);
const guesses = (text: string) => namedRepositories(text).filter(item => item.guess).map(item => item.address);

test('a pull request, issue or file link names its repository once, whatever surrounds it', () => {
  const incident = namedRepositories('저장소 planetarium/nmoi-presave-landing (Next.js)의 PR #49 (https://github.com/planetarium/nmoi-presave-landing/pull/49, 브랜치 chore/dev-dependency-audit → develop, 변경 파일 package.json / yarn.lock / server/index.ts)');
  assert.deepEqual(incident.filter(item => !item.guess), [{ address: 'github.com/planetarium/nmoi-presave-landing', url: 'https://github.com/planetarium/nmoi-presave-landing' }]);
  assert.deepEqual(names('<https://github.com/a/b/pull/49?utm_source=slack&amp;x=1|#49> https://github.com/A/B/issues/1 https://github.com/a/c를 봐 주세요'), ['github.com/a/b', 'github.com/a/c']);
  assert.deepEqual(names('see github.com/q/r. and https://github.com/x/y.git'), ['github.com/q/r', 'github.com/x/y']);
});

test('other hosts name a repository only where its end shows, and ssh addresses are kept as written', () => {
  assert.deepEqual(names('https://gitlab.com/group/sub/app/-/merge_requests/3 https://example.com/team/app.git https://team.slack.com/archives/C1/p2 https://example.com/a/b'), ['gitlab.com/group/sub/app', 'example.com/team/app']);
  assert.deepEqual(namedRepositories('git@github.com:kimwz/app.git 그리고 ssh://git@host.example:2222/team/app'), [
    { address: 'github.com/kimwz/app', url: 'git@github.com:kimwz/app.git' }, { address: 'host.example:2222/team/app', url: 'ssh://git@host.example:2222/team/app' }]);
  assert.equal(namedRepositories('https://example.com/team/app.git.')[0].url, 'https://example.com/team/app.git', 'a server may serve only the address as given');
  assert.deepEqual(namedRepositories('https://github.com/kimwz/app/pull/3 (git@github.com:kimwz/app.git)'), [{ address: 'github.com/kimwz/app', url: 'git@github.com:kimwz/app.git' }],
    'the address to clone from, when it is written, is used rather than the one a link implies');
});

test('a bare owner/repo is a guess, and never a piece of a longer path', () => {
  assert.deepEqual(guesses('planetarium/app#49, CI/CD, /tmp/planetarium/x, planetarium/app/src'), ['github.com/planetarium/app', 'github.com/CI/CD']);
  assert.deepEqual(names('planetarium/app#49, CI/CD'), []);
});

test('case says nothing on GitHub, and may tell two repositories apart on another host', () => {
  assert.equal(sameRepository('github.com/Kimwz/App', 'github.com/kimwz/app'), true);
  assert.equal(repositoryOwner('github.com/Kimwz/App'), 'github.com/kimwz');
  assert.equal(sameRepository('git.example/team/API', 'git.example/team/api'), false);
  assert.deepEqual(names('https://git.example/team/API.git https://git.example/team/api.git'), ['git.example/team/API', 'git.example/team/api']);
});

test('a path a host shares between its accounts is no account', () => {
  const owner = (text: string) => repositoryOwner(namedRepositories(text)[0].address);
  assert.equal(owner('https://gitlab.com/group/sub/app.git'), 'gitlab.com/group');
  assert.notEqual(owner('https://git.example/scm/alpha/app.git'), owner('https://git.example/scm/beta/app.git'));
  assert.notEqual(owner('git@ssh.dev.azure.com:v3/Alpha/Project/App'), owner('git@ssh.dev.azure.com:v3/Beta/Project/App'));
  assert.equal(owner('https://git.example/scm/alpha/app.git'), owner('https://git.example/scm/alpha/other.git'));
});

test('an address that carries a credential names nothing', () => {
  assert.deepEqual(namedRepositories('https://user:secret@github.com/kimwz/app https://token@github.com/kimwz/app'), []);
});
