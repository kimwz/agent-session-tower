import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseMessages } from '../../../server/sessions/parser.js';
import { SessionService } from '../../../server/sessions/service.js';

const id = '11111111-1111-4111-8111-111111111111';
const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 0, 0, second)).toISOString();
const row = (type: string, payload: Record<string, unknown>, second = 0) => ({ type, payload, timestamp: at(second) });
/** A question call as Codex 0.178 records it: an ID of its own, and the call ID its live message goes by. */
const asked = (args: unknown, second = 0) => row('response_item', { type: 'function_call', status: 'completed', id: 'fc_0123', name: 'request_user_input_async',
  arguments: typeof args === 'string' ? args : JSON.stringify(args), call_id: 'call_abc' }, second);

test('a recorded question is a message with its questions, under the ID its live message has', () => {
  assert.deepEqual(parseMessages('codex', asked({ questions: [{ title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Why?' }] })), [{
    id: 'call_abc', callId: 'call_abc', role: 'assistant', text: 'Which colour?\n- Red\n- Blue\n\nWhy?', timestamp: at(0),
    questions: [{ title: 'Which colour?', options: ['Red', 'Blue'] }, { title: 'Why?' }] }]);
});

test('a question call that cannot be read stays a tool call', () => {
  for (const args of ['{"questions":', {}, { questions: [] }, { questions: [{ options: ['Red'] }] }]) {
    const [message] = parseMessages('codex', asked(args));
    assert.equal(message.role, 'tool');
    assert.equal(message.toolName, 'request_user_input_async');
    assert.equal(message.questions, undefined);
  }
});

test('a conversation counts its questions as before and lists what was said last', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tower-codex-questions-'));
  const codexHome = join(directory, 'codex'), claudeHome = join(directory, 'claude');
  await mkdir(join(codexHome, 'sessions'), { recursive: true }); await mkdir(join(claudeHome, 'projects'), { recursive: true });
  const service = new SessionService({ codexHome, claudeHome, inspectProcesses: async () => ({ claude: new Map(), codex: new Set(), providerRunning: { claude: false, codex: false } }) });
  t.after(async () => { service.stop(); await rm(directory, { recursive: true, force: true }); });
  const said = (role: string, text: string, second: number) => row('response_item', { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }, second);
  await writeFile(join(codexHome, 'sessions', `rollout-${id}.jsonl`), [
    row('session_meta', { id, cwd: '/work/project', timestamp: at(0) }), said('user', 'Paint it', 1), said('assistant', 'Starting.', 2),
    asked({ questions: [{ title: 'Which colour?', options: ['Red', 'Blue'] }] }, 3),
    row('response_item', { type: 'function_call_output', id: 'fco_1', call_id: 'call_abc', output: '{"accepted":true}' }, 4),
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  await service.refresh();
  const session = service.get(`codex:${id}`)!;
  assert.equal(session.messageCount, 4);
  assert.equal(session.lastMessage, 'Starting.', 'the session list does not show questions');
  const page = (await service.detail(session.id))!;
  assert.deepEqual(page.messages.map(message => [message.role, message.questions?.length ?? 0]), [['user', 0], ['assistant', 0], ['assistant', 1], ['tool', 0]]);
  assert.equal(page.messages[2].id, 'call_abc');
});
