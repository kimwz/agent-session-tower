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

test('a patch applied after a cd is an edit of that folder, and of no folder when it cannot be told which', () => {
  const read = (payload: object) => parseMessages('codex', { type: 'response_item', timestamp: at, payload }, 0, at).flatMap(message => editedFiles(message, '/work/main')).map(file => `${file.cwd}: ${file.path}`);
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-it\'s 1\n+2 && cd /elsewhere\n*** End Patch', here = `<<'EOF'\n${patch}\nEOF`;
  const run = (cmd: string, args: object = {}) => read({ type: 'function_call', name: 'exec_command', call_id: 'c', arguments: JSON.stringify({ cmd, ...args }) });
  const script = (source: string) => read({ type: 'custom_tool_call', name: 'exec', call_id: 'c', input: source });
  const feature = ['/work/feature: src/a.ts'], main = ['/work/main: src/a.ts'];
  for (const [command, files] of [
    [`cd ../feature && apply_patch ${here}`, feature],
    [`cd /work/feature && git status && apply_patch ${here}\ngit diff`, feature],
    [`cd ../feature && cat a.ts && printf x > b && applypatch ${here}`, feature],
    [`git -C ../feature status\napply_patch ${here}`, main],
    [`cat <<'EOF' | apply_patch\n${patch}\nEOF`, main],
    [`apply_patch ${here}\napply_patch ${here}`, [...main, ...main]],
    // The shell decides at run time, or the last folder is not certain.
    [`cd "$TREE" && apply_patch ${here}`, []],
    [`cd feature && apply_patch ${here}`, []],
    [`cd ../feature; apply_patch ${here}`, []],
    [`cd ../feature || apply_patch ${here}`, []],
    [`(cd ../feature && apply_patch ${here}\n)`, []],
    [`if true; then apply_patch ${here}\nfi`, []],
    [`apply_patch ${here}\ncd ../feature && apply_patch ${here}`, []],
    [`cat > later.patch ${here}`, []],
  ] as const) {
    assert.deepEqual(run(command), files, command);
    assert.deepEqual(script(`text(await tools.exec_command({cmd: ${JSON.stringify(command)}}))`), files, `in a script: ${command}`);
  }
  assert.deepEqual(run(`cd ../feature && apply_patch ${here}`, { workdir: '/other/main' }), ['/other/feature: src/a.ts']);
  assert.deepEqual(run(`cd "$TREE" && apply_patch ${here.replace('src/a.ts', '/work/feature/a.ts')}`), ['/work/main: /work/feature/a.ts'], 'a whole path needs no folder');
  assert.deepEqual(run(`cat > later.patch ${here.replace('src/a.ts', '/work/main/src/a.ts')}`), [], 'a patch that is only written down');
  assert.deepEqual(read({ type: 'function_call', name: 'shell', call_id: 'c', arguments: JSON.stringify({ command: ['bash', '-lc', `cd ../feature && apply_patch ${here}`] }) }), feature);
  // A command that is not written out in the call may start with a cd; a patch the script applies itself does not.
  assert.deepEqual(script(`tools.exec_command({cmd: \`cd ../feature && apply_patch ${here}\`})`), []);
  assert.deepEqual(script(`const patch = \`${patch}\`;\nawait tools.apply_patch(patch); await tools.exec_command({cmd: "cd ../feature && npm test"})`), main);
  assert.deepEqual(script(`await eval(load("patch"))(\`${patch}\`)`), main);
});

test('a patch that Codex says it did not apply is not the conversation’s edit', async () => {
  const patch = '*** Begin Patch\n*** Update File: a.ts\n@@\n-1\n+2\n*** End Patch', wall = 'Wall time 0.1 seconds\nOutput:\n';
  const kept = async (call: object, output: unknown) => {
    const type = (call as { type: string }).type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output';
    const messages = [{ call_id: 'c', ...call }, { type, call_id: 'c', output }].flatMap((payload, index) => parseMessages('codex', { type: 'response_item', timestamp: at, payload }, index, at));
    return (await conversationEdits([session('main')], async id => ({ session: session(id), messages, hasMore: false }))).files.length === 1;
  };
  const parts = (...texts: string[]) => texts.map(text => ({ type: 'input_text', text }));
  const script = { type: 'custom_tool_call', name: 'exec', input: `text(await tools.apply_patch(\`${patch}\`))` };
  const tool = { type: 'custom_tool_call', name: 'apply_patch', input: patch };
  const command = { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `apply_patch <<'EOF'\n${patch}\nEOF` }) };
  const mismatch = 'Failed to find expected lines in /work/a.ts:\n1', refused = `apply_patch verification failed: ${mismatch}`, applied = 'Success. Updated the following files:\nM a.ts\n';
  for (const [call, output] of [
    [script, parts(`Script failed\n${wall}`, `Script error:\n${refused}`)],
    [script, parts(`Script completed\n${wall}`, `Error: ${refused}`)],
    [script, parts(`Script failed\n${wall}`, 'Script error:\nTypeError: x is not a function')],
    [script, parts(`Script completed\n${wall}`, JSON.stringify({ chunk_id: '1', exit_code: 1, output: `${mismatch}\n` }))],
    [tool, refused], [tool, 'patch rejected by user'], [tool, 'aborted by user after 2.1s'],
    [tool, JSON.stringify({ output: refused, metadata: { exit_code: 1, duration_seconds: 0 } })],
    [tool, JSON.stringify({ output: 'cannot write', metadata: { exit_code: 1, duration_seconds: 0 } })],
    [tool, `Exit code: 1\nWall time: 0 seconds\nOutput:\nInvalid patch hunk on line 2: 'x'`],
    [command, `Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 1\nOriginal token count: 9\nOutput:\nno such command`],
    [command, refused], [command, 'Process exited with code 127\nOutput:\nzsh:1: command not found: apply_patch'],
    // The script ends well; the command it sent the patch with did not.
    [script, parts(`Script completed\n${wall}`, JSON.stringify({ exit_code: 127, output: 'bash: line 1: apply_patch: command not found\n' }))],
  ] as const) assert.equal(await kept(call, output), false, JSON.stringify(output));
  for (const [call, output] of [
    [script, parts(`Script completed\n${wall}`, '{}')],
    // What the script ran after its patch failed, not the patch.
    [script, parts(`Script completed\n${wall}`, '{}', JSON.stringify({ chunk_id: '1', exit_code: 1, output: 'Process exited with code 1\nExit code: 1\naborted by user' }))],
    [script, parts(`Script completed\n${wall}`, '{}', 'src/x.ts:3: // apply_patch verification failed')],
    [script, parts(`Script running with cell ID 3\n${wall}`)],
    [tool, applied], [tool, JSON.stringify({ output: applied, metadata: { exit_code: 0, duration_seconds: 0 } })],
    [tool, `Exit code: 0\nWall time: 0 seconds\nOutput:\n${applied}`],
    [command, `Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n${applied}`],
    [command, `Chunk ID: 1\nWall time: 9 seconds\nProcess exited with code 1\nOutput:\n${applied}\n1 test failed`],
    [command, `Chunk ID: 1\nWall time: 10 seconds\nProcess running with session ID 4\nOutput:\n`],
  ] as const) assert.equal(await kept(call, output), true, JSON.stringify(output));
});

test('of a call whose later patch failed, the files Codex lists as updated are still the conversation’s', async () => {
  const patch = (path: string) => `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${path}\n@@\n-1\n+2\n*** End Patch\nEOF`;
  const messages = [{ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `${patch('a.ts')}\n${patch('b.ts')}` }) },
    { type: 'function_call_output', output: 'Process exited with code 1\nOutput:\nSuccess. Updated the following files:\nM a.ts\nFailed to find expected lines in /work/b.ts:\n1' }]
    .flatMap((payload, index) => parseMessages('codex', { type: 'response_item', timestamp: at, payload: { call_id: 'c', ...payload } }, index, at));
  const { files } = await conversationEdits([session('main')], async id => ({ session: session(id), messages, hasMore: false }));
  assert.deepEqual(files.map(file => file.path), ['a.ts']);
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
