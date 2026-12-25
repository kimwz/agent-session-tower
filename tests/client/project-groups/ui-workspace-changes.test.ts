import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChangesList, FileChange } from '../../../client/src/workspace/WorkspaceChanges.js';
import { diffLines, shownPath } from '../../../client/src/workspace/unified-diff.js';
import { setLanguage } from '../../../client/src/i18n/i18n.js';
import type { ConversationEdits, WorkspaceChanges, WorkspaceFileChange } from '../../../shared/workspace-changes.js';

setLanguage('ko');
const text = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const list = (changes: Partial<WorkspaceChanges>, edits?: ConversationEdits) => renderToStaticMarkup(createElement(ChangesList, { changes: { repository: true, base: { kind: 'branch', name: 'origin/main', commit: 'abcdef0123' }, files: [], ...changes }, ...(edits ? { edits } : {}), opened: new Set(['src/a.ts']), onToggle: () => {}, detail: change => `detail of ${change.path}` }));
const file = (change: Partial<WorkspaceFileChange>) => renderToStaticMarkup(createElement(FileChange, { change: { path: 'a', status: 'modified', diff: '', ...change } }));

test('a diff is read by its counts, so lines that look like headers stay lines', () => {
  const diff = ['diff --git a/a b/a', 'index 1..2 100644', '--- a/a', '+++ b/a', '@@ -3,3 +3,3 @@ function a()', ' same', '--- x', '+++ y', ' end', '\\ No newline at end of file', '@@ -9 +9 @@', '-@@ -1 +1 @@', '+', ''].join('\n');
  assert.deepEqual(diffLines(diff), [
    { kind: 'hunk', text: 'function a()' }, { kind: 'same', number: 3, text: 'same' }, { kind: 'removed', number: 4, text: '-- x' }, { kind: 'added', number: 4, text: '++ y' }, { kind: 'same', number: 5, text: 'end' },
    { kind: 'note', text: 'No newline at end of file' }, { kind: 'hunk', text: '' }, { kind: 'removed', number: 9, text: '@@ -1 +1 @@' }, { kind: 'added', number: 9, text: '' },
  ]);
  assert.deepEqual(diffLines('diff --git a/a b/b\nsimilarity index 100%\n'), []);
  assert.equal(shownPath('a\nb\t한글.txt'), 'a\\nb\\t한글.txt');
});

test('the list says whose changes these are, marks what this conversation edited, and opens a file in place', () => {
  const files: WorkspaceChanges['files'] = [{ path: 'src/a.ts', status: 'modified', added: 3, removed: 1 }, { path: 'src/\u1112\u1161\u11ab.ts', status: 'untracked', added: 0, removed: 0 }, { path: 'b.ts', from: 'old.ts', status: 'renamed' }, { path: 'c.png', status: 'deleted', note: 'binary' }];
  const plain = text(list({ files }));
  assert.match(plain, /origin\/main에서 갈라진 뒤\(abcdef0\)/);
  assert.match(plain, /다른 대화의 변경도 들어 있을 수 있습니다/);
  assert.match(plain, /a\.ts src\/ 수정됨 \+3 −1 detail of src\/a\.ts/);
  assert.match(plain, /b\.ts ← old\.ts 이름 바뀜 줄 수 생략/, 'an uncounted file does not look like one without changed lines');
  assert.match(plain, /c\.png 삭제됨 바이너리/);
  assert.doesNotMatch(plain, /이 대화/, 'nothing is marked before it is known');
  const marked = list({ files }, { paths: ['src/한.ts', 'old.ts', 'gone.ts'], outside: 2, cut: true });
  assert.equal(marked.match(/workspace-change-mine/g)?.length, 2, 'a decomposed name and a renamed file are the same files');
  assert.match(text(marked), /편집 도구로 고친 파일입니다\. 대화가 길어, 이 대화가 고친 파일은 최근 부분에서만 찾았습니다/);
  assert.match(text(marked), /파일 2개는 이 폴더 밖/);
  const unmarked = text(list({ files }, { paths: [], outside: 0, cut: true }));
  assert.match(unmarked, /대화가 길어, 이 대화가 고친 파일은 최근 부분에서만 찾았습니다/, 'no mark does not mean that this conversation edited nothing');
  assert.doesNotMatch(unmarked, /편집 도구로 고친 파일입니다/);
});

test('a folder with nothing to show, and an answer that was cut, say so plainly', () => {
  assert.match(text(list({ repository: false })), /^ Git 저장소가 아닌 폴더라/);
  assert.match(text(list({})), /바뀐 파일이 없습니다/);
  assert.match(text(list({ base: { kind: 'commit', commit: 'abcdef0123' } })), /기준 브랜치가 없어, 마지막 커밋\(abcdef0\)/);
  assert.match(text(list({ base: { kind: 'empty' } })), /아직 커밋이 없는 저장소/);
  const cut = text(list({ files: [{ path: 'a', status: 'added' }], cut: true, uncounted: true }));
  assert.match(cut, /1개까지만 보여 줍니다/);
  assert.match(cut, /계산하지 못했습니다\. 내용이 그대로인 파일도 들어 있을 수 있습니다/);
});

test('a file’s change shows its lines, or why there are none', () => {
  const lines = file({ diff: '@@ -1,2 +1,2 @@\n a\n-<b>\n+c\n' });
  assert.match(lines, /is-removed"><span>2<\/span><i>−<\/i>\s*<code>&lt;b&gt;<\/code>/);
  assert.match(lines, /is-added"><span>2<\/span><i>\+<\/i>\s*<code>c<\/code>/);
  assert.match(text(file({ status: 'unchanged' })), /지금은 기준과 같습니다/);
  assert.match(text(file({ note: 'filtered' })), /Git LFS/);
  assert.match(text(file({ note: 'mode', diff: 'old mode 100644\nnew mode 100755\n' })), /실행 권한만/);
  assert.match(text(file({ status: 'renamed', diff: 'similarity index 100%\n' })), /이름만/);
  assert.match(text(file({ status: 'added', diff: 'new file mode 100644\n' })), /빈 파일/);
  const module = text(file({ note: 'repository', diff: '@@ -1 +1 @@\n-Subproject commit a\n+Subproject commit b\n' }));
  assert.match(module, /다른 Git 저장소.*Subproject commit b/);
  const long = file({ diff: `@@ -0,0 +1,2000 @@\n${'+x\n'.repeat(2000)}`, cut: true });
  assert.equal(long.match(/is-added/g)?.length, 1499);
  assert.match(text(long), /나머지 501줄 더 보기/);
  assert.doesNotMatch(text(long), /400KB/, 'the cut is told where the shown part ends');
  assert.match(text(file({ diff: '@@ -0,0 +1 @@\n+x\n', cut: true })), /앞부분 400KB까지만/);
  assert.match(text(file({ diff: `@@ -0,0 +1 @@\n+${'y'.repeat(5000)}\n` })), /줄이 길어 잘렸습니다/);
});
