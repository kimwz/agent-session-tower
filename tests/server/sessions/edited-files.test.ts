import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, Session, SessionDetail } from '../../../shared/types.js';
import { conversationEdits, editedFiles, withSubagents } from '../../../server/sessions/edited-files.js';
import { parseMessages } from '../../../server/sessions/parser.js';

const at = '2026-01-01T00:00:00.000Z';
const session = (id: string, extra: Partial<Session> = {}): Session => ({ id, nativeId: id, provider: 'claude', title: id, cwd: '/work', project: 'work', status: 'idle', statusReason: '',
  createdAt: at, updatedAt: at, lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...extra });
const edit = (id: string, path: string, callId?: string): ChatMessage => ({ id, role: 'tool', toolName: 'Edit', text: JSON.stringify({ file_path: path }, null, 2), timestamp: at, ...(callId ? { callId } : {}) });

test('the files an agent’s edit tools name are found in both transcripts as Tower reads them', () => {
  const claude = (name: string, input: unknown) => parseMessages('claude', { type: 'assistant', uuid: 'u', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] } }, 0, at).flatMap(message => editedFiles(message, '/work').map(file => file.path));
  assert.deepEqual(claude('Edit', { replace_all: false, file_path: '/work/a "b".ts', old_string: '"file_path": "/no"', new_string: '' }), ['/work/a "b".ts']);
  assert.deepEqual(claude('Write', { file_path: '/work/한글.md', content: 'x'.repeat(200_000) }), ['/work/한글.md'], 'an input cut in the middle still names its file');
  assert.deepEqual(claude('NotebookEdit', { notebook_path: '/work/n.ipynb', new_source: '' }), ['/work/n.ipynb']);
  assert.deepEqual(claude('Read', { file_path: '/work/a.ts' }), []);
  assert.deepEqual(claude('Bash', { command: 'cat > a.ts' }), []);

  const patch = '*** Begin Patch\n*** Update File: src/a b.ts\n*** Move to: src/c.ts\n@@\n-1\n+2\n*** Add File: /work/new.ts\n+x\n*** Delete File: old.ts\n*** End Patch';
  const codex = (payload: object) => parseMessages('codex', { type: 'response_item', timestamp: at, payload }, 0, at).flatMap(message => editedFiles(message, '/work').map(file => file.path));
  const files = ['src/a b.ts', 'src/c.ts', '/work/new.ts', 'old.ts'];
  assert.deepEqual(codex({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'c', input: patch }), files);
  assert.deepEqual(codex({ type: 'custom_tool_call', name: 'exec', call_id: 'c', input: `text(await tools.apply_patch(\`${patch}\`))` }), files, 'inside a script');
  assert.deepEqual(codex({ type: 'function_call', name: 'exec_command', call_id: 'c', arguments: JSON.stringify({ cmd: `apply_patch <<'EOF'\n${patch}\nEOF` }) }), files, 'as a shell command');
  assert.deepEqual(codex({ type: 'custom_tool_call_output', call_id: 'c', output: patch }), [], 'what a tool answered is not an edit');
});

test('a patch a command applied in a folder of its own is that folder’s edit', () => {
  const codex = (payload: object) => parseMessages('codex', { type: 'response_item', timestamp: at, payload }, 0, at).flatMap(message => editedFiles(message, '/work/main'));
  const patch = (path: string) => `*** Begin Patch\n*** Update File: ${path}\n@@\n-1\n+2\n*** End Patch`;
  const command = (path: string) => `apply_patch <<'EOF'\n${patch(path)}\nEOF`;
  const call = (args: object) => codex({ type: 'function_call', name: 'exec_command', call_id: 'c', arguments: JSON.stringify(args) });
  const inTree = [{ cwd: '/work/feature', path: 'src/a.ts' }];
  assert.deepEqual(call({ cmd: command('src/a.ts'), workdir: '/work/feature' }), inTree);
  assert.deepEqual(call({ cmd: command('src/a.ts'), workdir: '../feature' }), inTree);
  assert.deepEqual(call({ command: ['apply_patch', patch('src/a.ts')], workdir: '/work/feature' }), inTree);
  assert.deepEqual(call({ cmd: command('src/a.ts') }), [{ cwd: '/work/main', path: 'src/a.ts' }]);
  assert.deepEqual(codex({ type: 'local_shell_call', call_id: 'c', action: { type: 'exec', command: ['bash', '-lc', command('src/a.ts')], working_directory: '/work/feature' } }), inTree);
  const script = (source: string) => codex({ type: 'custom_tool_call', name: 'exec', call_id: 'c', input: source });
  assert.deepEqual(script(`await tools.apply_patch(${JSON.stringify(patch('b.ts'))});\nawait tools.exec_command({cmd: ${JSON.stringify(command('src/a.ts'))}, workdir: "/work/feature"});`), [...inTree, { cwd: '/work/main', path: 'b.ts' }]);

  // Where the folder is not readable, a file named by its whole path is still known; another would be a guess.
  const cut = call({ cmd: `${command('src/a.ts')} ${command('/work/feature/b.ts')} ${'x'.repeat(200_000)}`, workdir: '/work/feature' });
  assert.deepEqual(cut.map(file => file.path), ['/work/feature/b.ts']);
  assert.deepEqual(script(`const folder = pick();\nawait tools.exec_command({cmd: ${JSON.stringify(command('src/a.ts'))}, workdir: folder});`), []);
});

test('an edit that failed is not the conversation’s, wherever its result was read', async () => {
  const result = (callId: string, isError?: boolean): ChatMessage => ({ id: `${callId}:result`, role: 'tool', toolName: 'result', text: '', timestamp: at, callId, ...(isError === undefined ? {} : { isError }) });
  const pages = [[edit('1', '/work/refused.ts', 'c1'), edit('2', '/work/kept.ts', 'c2')],
    [result('c1', true), result('c2', false), edit('3', '/work/mismatch.ts', 'c3'), result('c3', true), edit('4', '/work/running.ts', 'c4'), edit('5', '/work/codex.ts', 'c5'), result('c5'), edit('6', '/work/retried.ts', 'c6'), result('c6', true), edit('7', '/work/retried.ts', 'c7'), result('c7', false)]];
  const read = async (id: string, before = 1): Promise<SessionDetail> => ({ session: session(id), messages: pages[before]!, hasMore: before > 0, ...(before > 0 ? { nextBefore: before - 1 } : {}) });
  assert.deepEqual((await conversationEdits([session('main')], read)).files.map(file => file.path), ['/work/running.ts', '/work/codex.ts', '/work/retried.ts', '/work/kept.ts']);
});

test('a conversation is read from its end with its subagents, as far as the budget goes', async () => {
  const sessions = [session('main'), session('child', { isSubagent: true, parentId: 'main', cwd: '/work/tree' }), session('grandchild', { isSubagent: true, parentId: 'child' }), session('fork', { parentId: 'main' }), session('other')];
  assert.deepEqual(withSubagents(sessions, 'main').map(item => item.id), ['main', 'child', 'grandchild']);
  assert.deepEqual(withSubagents(sessions, 'missing'), []);
  const pages: Record<string, ChatMessage[][]> = { main: [[edit('1', '/work/old.ts')], [edit('2', '/work/new.ts'), edit('3', '/work/new.ts')]], child: [[edit('4', 'inner.ts')]], grandchild: [[]] };
  const asked: string[] = [];
  const read = async (id: string, before?: number): Promise<SessionDetail> => {
    const page = before ?? pages[id]!.length - 1;
    asked.push(`${id}:${page}`);
    return { session: session(id), messages: pages[id]![page]!, hasMore: page > 0, ...(page > 0 ? { nextBefore: page - 1 } : {}) };
  };
  assert.deepEqual(await conversationEdits(withSubagents(sessions, 'main'), read), { cut: false, files: [{ cwd: '/work', path: '/work/new.ts' }, { cwd: '/work', path: '/work/old.ts' }, { cwd: '/work/tree', path: 'inner.ts' }] });
  assert.deepEqual(asked, ['main:1', 'main:0', 'child:0', 'grandchild:0']);
  assert.deepEqual(await conversationEdits(withSubagents(sessions, 'main'), read, { pages: 1 }), { cut: true, files: [{ cwd: '/work', path: '/work/new.ts' }] });
  let clock = 0;
  assert.equal((await conversationEdits(withSubagents(sessions, 'main'), read, { now: () => (clock += 3000) })).cut, true, 'a conversation that takes too long to read is cut too');
  const gone = new AbortController();
  asked.length = 0;
  await conversationEdits(withSubagents(sessions, 'main'), (id, before) => { gone.abort(); return read(id, before); }, { signal: gone.signal });
  assert.deepEqual(asked, ['main:1'], 'nothing more is read once nobody waits for it');
});
