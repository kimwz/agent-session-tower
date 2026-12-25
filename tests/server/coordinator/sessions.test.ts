import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationAdmission, conversationRuns, coordinatorSessionIds, turnAdmission, workflowOfSession } from '../../../server/coordinator/sessions.js';
import { followedRun } from '../../../server/runs/continuations.js';
import type { Run } from '../../../shared/types.js';

const run = (id: string, sessionId: string, more: Partial<Run> = {}): Run => ({ id, sessionId, prompt: '', status: 'completed', output: '', createdAt: '2026-12-01T00:00:00Z', ...more });
const runs = [run('later', 'claude:a', { createdAt: '2026-12-02T00:00:00Z' }), run('first', 'claude:a', { autoPromptId: 'A' }), run('unrecorded', 'claude:b', { autoPromptId: 'B' }), run('other', 'claude:other', { autoPromptId: 'someone-else' })];
// A stand-in may ignore the session it is asked about; the answers must hold anyway.
const followed = (id: string) => followedRun(runs, id);
const sources = { scoped: { list: (id?: string) => runs.filter(item => !id || item.sessionId === id), followed }, unscoped: { list: () => [...runs], followed } };
const coordinator = { workflows: () => [{ id: 'older', sessionId: 'claude:other' }, ...[{ id: 'A', sessionId: 'claude:a' }, { id: 'B' }, { id: 'waiting' }].map(item => ({ ...item, mode: 'conversation' as const }))] };

for (const [kind, source] of Object.entries(sources)) test(`a conversation is found by its session before and after that session is recorded (${kind} runs)`, () => {
  assert.deepEqual(coordinatorSessionIds(coordinator, source), ['claude:a', 'claude:b']);
  assert.deepEqual(['claude:a', 'claude:b', 'claude:other', 'claude:none'].map(id => workflowOfSession(coordinator, source, id)), ['A', 'B', undefined, undefined]);
  const read = conversationRuns(source);
  assert.deepEqual([read.findConversation('B'), read.findConversation('waiting')], [{ sessionId: 'claude:b', runId: 'unrecorded' }, undefined]);
  assert.deepEqual(read.getSessionRuns('claude:a').map(item => item.id), ['first', 'later'], 'oldest first');
  assert.equal(read.getRun('other')?.id, 'other');
});

test('whatever a conversation starts is untrusted input, and its turns never run without the policy they are given', () => {
  const origin = { kind: 'slack', workflowId: 'A' } as const;
  assert.deepEqual(conversationAdmission(origin), { origin, untrustedInput: true });
  assert.deepEqual(turnAdmission(origin, 'request', 'policy'), { autoPromptId: 'request', origin, untrustedInput: true, instructions: { text: 'policy', required: true } });
  assert.deepEqual(turnAdmission(origin, 'request'), { autoPromptId: 'request', origin, untrustedInput: true });
});
