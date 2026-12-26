import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadWorkspaceFile, NO_ROUTE, readWorkspacePath } from '../../../client/src/workspace/workspace-document.js';

const NODE = 'a'.repeat(32);
/** Tower's answers by route; the requests it got are returned. */
function answers(t: test.TestContext, routes: Record<string, () => Response>): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const route = new URL(input, 'http://tower').pathname.replace(/^\/api\/(nodes\/[a-f0-9]+\/)?workspace\//, '');
    asked.push(route);
    const answer = routes[route];
    assert.ok(answer, `unexpected request ${input}`);
    return answer();
  });
  return asked;
}
const refuse = (status: number, error: string) => () => Response.json({ error }, { status });
const NOT_TEXT = 'Only regular text files can be opened.';

test('a path is shown as text or media, and one that is a folder is told apart only after it is no file', async t => {
  const asked = answers(t, { file: () => Response.json({ path: 'a.md', content: '# a', revision: 'r' }) });
  assert.deepEqual(await readWorkspacePath('/w', 'a.md'), { kind: 'text', path: 'a.md', content: '# a', revision: 'r', saved: '# a' });
  assert.deepEqual(asked, ['file'], 'a file costs one request');
  assert.equal((await readWorkspacePath('/w', 'clip.mp4')).kind, 'media');
  assert.deepEqual(asked, ['file'], 'media is loaded from its own address');
});

test('a folder is shown as one, also when it holds too much to list', async t => {
  let tree = () => Response.json({ entries: [] });
  const asked = answers(t, { file: refuse(400, NOT_TEXT), tree: () => tree() });
  assert.deepEqual(await readWorkspacePath('/w', 'src/deep'), { kind: 'folder' });
  assert.deepEqual(asked, ['file', 'tree']);
  tree = refuse(413, 'Directory contains too many entries to display (maximum 2000).');
  assert.deepEqual(await readWorkspacePath('/w', 'generated'), { kind: 'folder' });
  tree = refuse(400, 'Path is not a directory.');
  await assert.rejects(readWorkspacePath('/w', 'socket'), { message: NOT_TEXT }, 'neither: the file’s own reason is told');
});

test('a file the editor cannot show stays available to download, and a missing one is an error', async t => {
  let file = refuse(415, 'Binary files cannot be opened in the text editor.');
  const asked = answers(t, { file: () => file() });
  assert.deepEqual(await readWorkspacePath('/w', 'report.pdf'), { kind: 'other', path: 'report.pdf', reason: 'Binary files cannot be opened in the text editor.' });
  file = refuse(413, 'Text files must be 2 MiB or smaller.');
  assert.equal((await readWorkspacePath('/w', 'huge.log')).kind, 'other');
  file = refuse(404, 'File or directory no longer exists.');
  await assert.rejects(readWorkspacePath('/w', 'gone.md'), { message: 'File or directory no longer exists.' });
  assert.deepEqual(asked, ['file', 'file', 'file']);
});

test('a download that is refused is told, never handed to the browser', async t => {
  let answer = refuse(404, 'File or directory no longer exists.');
  answers(t, { download: () => answer() });
  // Without a page, reaching the browser's own download would throw a ReferenceError instead.
  await assert.rejects(downloadWorkspaceFile('/w', 'gone.zip'), { message: 'File or directory no longer exists.' });
  answer = refuse(404, NO_ROUTE);
  await assert.rejects(downloadWorkspaceFile(`@${NODE}//w`, 'a.zip'), { message: '그 컴퓨터의 Tower를 업데이트하면 파일을 내려받을 수 있습니다.' });
});
