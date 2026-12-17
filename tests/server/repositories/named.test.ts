import test from 'node:test';
import assert from 'node:assert/strict';
import { namedRepositories } from '../../../server/repositories/named.js';

const names = (text: string, owners?: ReadonlySet<string>) => namedRepositories(text, owners).map(item => item.address);
const known = new Set(['github.com/planetarium']);

test('a pull request, issue or file link names its repository once, whatever surrounds it', () => {
  assert.deepEqual(namedRepositories('저장소 planetarium/nmoi-presave-landing (Next.js)의 PR #49 (https://github.com/planetarium/nmoi-presave-landing/pull/49, 브랜치 chore/dev-dependency-audit → develop, 변경 파일 package.json / yarn.lock / server/index.ts)', known),
    [{ address: 'github.com/planetarium/nmoi-presave-landing', url: 'https://github.com/planetarium/nmoi-presave-landing' }]);
  assert.deepEqual(names('<https://github.com/a/b/pull/49?utm_source=slack&amp;x=1|#49> https://github.com/A/B/issues/1 https://github.com/a/c를 봐 주세요', known), ['github.com/a/b', 'github.com/a/c']);
  assert.deepEqual(names('see github.com/q/r. and https://github.com/x/y.git', known), ['github.com/q/r', 'github.com/x/y']);
});

test('other hosts name a repository only where its end shows, and ssh addresses are kept as written', () => {
  assert.deepEqual(names('https://gitlab.com/group/sub/app/-/merge_requests/3 https://example.com/team/app.git https://team.slack.com/archives/C1/p2 https://example.com/a/b', known), ['gitlab.com/group/sub/app', 'example.com/team/app']);
  assert.deepEqual(namedRepositories('git@github.com:kimwz/app.git 그리고 ssh://git@host.example:2222/team/app', known), [
    { address: 'github.com/kimwz/app', url: 'git@github.com:kimwz/app.git' }, { address: 'host.example:2222/team/app', url: 'ssh://git@host.example:2222/team/app' }]);
  assert.equal(namedRepositories('https://example.com/team/app.git.')[0].url, 'https://example.com/team/app.git', 'a server may serve only the address as given');
});

test('owner/repo counts for known owners, or for any when none are given; never a piece of a longer path', () => {
  assert.deepEqual(names('planetarium/app#49, chore/audit, /tmp/planetarium/x, planetarium/app/src', known), ['github.com/planetarium/app']);
  assert.deepEqual(names('kimwz/new-thing 리뷰', undefined), ['github.com/kimwz/new-thing']);
});

test('an address that carries a credential names nothing', () => {
  assert.deepEqual(names('https://user:secret@github.com/kimwz/app https://token@github.com/kimwz/app', known), []);
});
