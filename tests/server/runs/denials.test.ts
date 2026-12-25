import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeDenials, claudeApprovalReason, codexDenial, guardianDenialEvent, isSavedDenials, plainText, recordDenial } from '../../../server/runs/denials.js';
import { isSavedRun } from '../../../server/runs/saved-state.js';
import { restoreRuns, savedRun } from '../../../server/runs/run-history.js';
import { MAX_RUN_DENIALS } from '../../../shared/run-denials.js';
import type { Run, RunDenial } from '../../../shared/types.js';

const AT = '2026-12-25T00:00:00.000Z';
const run = (fields: Partial<Run> = {}): Run => ({ id: '50000000-0000-4000-8000-000000000001', sessionId: 'claude:x', prompt: 'p', status: 'running', createdAt: AT, output: '', ...fields });
const denial = (id: string, fields: Partial<RunDenial> = {}): RunDenial => ({ id, tool: 'Bash', auto: true, at: AT, ...fields });

test('provider text is bounded, on one line, and free of control and direction characters', () => {
  assert.equal(plainText('a\u0000b\u001b[31m\r\nc\t d\u202eevil\u2066', 500), 'a b [31m c devil');
  assert.equal(plainText('x'.repeat(900), 500)!.length, 500);
  assert.match(plainText('x'.repeat(900), 500)!, /…$/);
  assert.equal(plainText(`${'x'.repeat(498)}😀😀`, 500), `${'x'.repeat(498)}…`, 'no half of a character is kept');
  for (const nothing of [undefined, null, 4, {}, '', ' \n\u0007 ']) assert.equal(plainText(nothing, 500), undefined);
});

test('Claude says why it asks in fields it may leave out', () => {
  assert.deepEqual(claudeApprovalReason({ decision_reason: 'Path is outside\nallowed directories', decision_reason_type: 'workingDir', blocked_path: '/etc/hosts' }),
    { text: 'Path is outside allowed directories', type: 'workingDir', path: '/etc/hosts' });
  assert.deepEqual(claudeApprovalReason({ decision_reason_type: 'subcommandResults' }), { type: 'subcommandResults' });
  assert.equal(claudeApprovalReason({}), undefined);
  assert.equal(claudeApprovalReason({ decision_reason: { nested: true }, decision_reason_type: '<b>', blocked_path: 7 }), undefined);
});

function claude(answered: Record<string, { reason?: string }> = {}) {
  const denials = new ClaudeDenials(id => answered[id], () => AT);
  const served = run();
  const call = (id: string, name: string, input: object, parent: string | null = null) => denials.observe(served, { type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name, input }] } });
  return { served, denials, call, observe: (event: Record<string, unknown>) => denials.observe(served, event) };
}

test('a refusal Claude announces is listed at once with what it would have done, and once only', () => {
  const f = claude();
  assert.equal(f.call('t1', 'Bash', { command: 'curl example.com', description: 'Fetch' }), false);
  assert.equal(f.observe({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't1', decision_reason_type: 'classifier', decision_reason: 'Sends data\noutside', message: 'long text for the model' }), true);
  assert.deepEqual(f.served.denied, [{ id: 't1', tool: 'Bash', detail: 'curl example.com', reason: 'Sends data outside', auto: true, at: AT }]);
  assert.equal(f.observe({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'curl example.com' } }] }), false);
  assert.equal(f.served.denied!.length, 1);
});

test('without a reason of its own, a refusal says what Claude was told', () => {
  const f = claude();
  f.call('t1', 'Write', { file_path: '/etc/hosts', content: 'x'.repeat(9000) });
  f.observe({ type: 'system', subtype: 'permission_denied', tool_name: 'Write', tool_use_id: 't1', decision_reason_type: 'rule', message: 'Permission to use Write has been denied.' });
  assert.deepEqual(f.served.denied, [{ id: 't1', tool: 'Write', detail: '/etc/hosts', reason: 'Permission to use Write has been denied.', auto: true, at: AT }]);
});

test('what the owner or the reviewer refused is not listed, whichever way Claude reports it', () => {
  const f = claude({ mine: {} });
  assert.equal(f.observe({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'mine', message: 'no' }), false);
  assert.equal(f.observe({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_use_id: 'mine', tool_input: { command: 'rm x' } }] }), false);
  assert.equal(f.served.denied, undefined);
});

test('a refusal only the result names has no known source, and one without an identity is left out', () => {
  const f = claude({ large: { reason: 'Too large to show.' } });
  assert.equal(f.observe({ type: 'result', permission_denials: [
    { tool_name: 'Bash', tool_use_id: 'old', tool_input: { command: 'ls' } }, { tool_name: 'Bash' }, null, { tool_use_id: 'nameless' },
    { tool_name: 'Write', tool_use_id: 'large', tool_input: { file_path: '/a' } }] }), true);
  assert.deepEqual(f.served.denied, [{ id: 'old', tool: 'Bash', detail: 'ls', at: AT }, { id: 'large', tool: 'Write', detail: '/a', reason: 'Too large to show.', auto: true, at: AT }]);
  assert.equal(f.observe({ type: 'result', permission_denials: 'x' }), false);
});

test('a result that names every refusal again changes nothing, however many there were and whichever run is served', () => {
  const f = claude();
  const ids = Array.from({ length: MAX_RUN_DENIALS + 5 }, (_, index) => `t${index}`);
  for (const id of ids) f.observe({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: id, decision_reason: `why ${id}` });
  const listed = f.served.denied;
  const result = { type: 'result', permission_denials: ids.map(id => ({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: id } })) };
  assert.equal(f.observe(result), false);
  assert.equal(f.served.denied, listed); assert.equal(listed!.length, MAX_RUN_DENIALS); assert.equal(listed![0]!.reason, 'why t5');
  const next = run();
  assert.equal(f.denials.observe(next, result), false); assert.equal(next.denied, undefined, 'an earlier run of the kept process had them');
});

test('only the latest refusals are kept', () => {
  const served = run();
  for (let index = 0; index < MAX_RUN_DENIALS + 5; index++) recordDenial(served, denial(`t${index}`));
  assert.equal(MAX_RUN_DENIALS, 20);
  assert.equal(served.denied!.length, MAX_RUN_DENIALS);
  assert.equal(served.denied![0]!.id, 't5'); assert.equal(served.denied!.at(-1)!.id, 't24');
});

const review = (action: Record<string, unknown>, fields: Record<string, unknown> = {}) => ({ threadId: 'th', turnId: 'tu', reviewId: 'rev-1', targetItemId: 'item-1', startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent',
  review: { status: 'denied', riskLevel: 'high', userAuthorization: 'low', rationale: 'Not asked for.' }, action, ...fields });

test('a Codex review that refused is listed with its rationale; one that did not finish refused as well', () => {
  assert.deepEqual(codexDenial(review({ type: 'command', source: 'unifiedExec', command: 'touch /x', cwd: '/w' }), AT, '/w'), { id: 'rev-1', tool: 'Codex command', detail: 'touch /x', reason: 'Not asked for.', auto: true, at: AT });
  assert.equal(codexDenial(review({ type: 'command', command: 'x' }, { review: { status: 'approved' } }), AT, '/w'), undefined);
  assert.equal(codexDenial(review({ type: 'command', command: 'x' }, { review: { status: 'aborted' } }), AT, '/w'), undefined);
  assert.equal(codexDenial(review({ type: 'command', command: 'x' }, { review: { status: 'timedOut', rationale: null } }), AT, '/w')?.auto, true);
  assert.equal(codexDenial(review({ type: 'command', command: 'x' }, { reviewId: 5 }), AT, '/w'), undefined);
  assert.equal(codexDenial(review({ type: 'networkAccess', target: 'https://a.example:443', host: 'a.example', protocol: 'https', port: 443 }), AT, '/w')?.detail, 'https://a.example:443');
  assert.equal(codexDenial(review({ type: 'mcpToolCall', server: 'slack', toolName: 'post' }), AT, '/w')?.tool, 'MCP: slack');
  assert.equal(codexDenial(review({ type: 'applyPatch', cwd: '/w', files: ['/w/a', '/w/b'] }), AT, '/w')?.detail, '/w/a, /w/b');
  assert.equal(codexDenial(review({ type: 'execve', source: 'shell', program: '/bin/rm', argv: ['rm', '-rf', 'my files', ''], cwd: '/w' }), AT, '/w')?.detail, 'rm -rf "my files" ""');
  assert.deepEqual(codexDenial(review({ type: 'something new' }), AT, '/w'), { id: 'rev-1', tool: 'Codex', reason: 'Not asked for.', auto: true, at: AT });
});

test('a Codex refusal says which folder it was for, unless it is the conversation\'s own', () => {
  const folder = (cwd: unknown, own = '/w') => codexDenial(review({ type: 'command', source: 'shell', command: 'make clean', cwd }), AT, own)!.cwd;
  assert.equal(folder('/w/other'), '/w/other'); assert.equal(folder('/w\u202e/other'), '/w/other');
  assert.equal(folder('/w'), undefined); assert.equal(folder('/w/'), undefined); assert.equal(folder(undefined), undefined); assert.equal(folder(4), undefined);
  assert.equal(codexDenial(review({ type: 'networkAccess', target: 't' }), AT, '/w')!.cwd, undefined);
});

const retryEvent = (params: ReturnType<typeof review>) => guardianDenialEvent(params, codexDenial(params, AT, '/w')!);
test('the retry sends Codex its own event shape, and only for actions whose shape is known', () => {
  assert.deepEqual(retryEvent(review({ type: 'command', source: 'unifiedExec', command: 'touch /x', cwd: '/w' })), {
    id: 'rev-1', target_item_id: 'item-1', turn_id: 'tu', started_at_ms: 1, completed_at_ms: 2, status: 'denied', risk_level: 'high', user_authorization: 'low', rationale: 'Not asked for.', decision_source: 'agent',
    action: { type: 'command', source: 'unified_exec', command: 'touch /x', cwd: '/w' } });
  assert.deepEqual((retryEvent(review({ type: 'networkAccess', target: 't', host: 'h', protocol: 'socks5Tcp', port: 1 })) as any).action, { type: 'network_access', target: 't', host: 'h', protocol: 'socks5_tcp', port: 1 });
  assert.deepEqual((retryEvent(review({ type: 'mcpToolCall', server: 's', toolName: 'n', connectorId: null, connectorName: 'c', toolTitle: null })) as any).action, { type: 'mcp_tool_call', server: 's', tool_name: 'n', connector_id: null, connector_name: 'c', tool_title: null });
  assert.deepEqual((retryEvent(review({ type: 'execve', source: 'shell', program: '/bin/ls', argv: ['ls'], cwd: '/w' })) as any).action, { type: 'execve', source: 'shell', program: '/bin/ls', argv: ['ls'], cwd: '/w' });
  assert.deepEqual((retryEvent(review({ type: 'applyPatch', cwd: '/w', files: ['/w/a'] })) as any).action, { type: 'apply_patch', cwd: '/w', files: ['/w/a'] });
  for (const action of [{ type: 'requestPermissions', reason: null, permissions: {} }, { type: 'writeStdin', approvalId: 'a', processId: '1', stdin: 'y', cwd: '/w' }, { type: 'new' }, { type: 'command', source: 'other', command: 'x', cwd: '/w' }]) assert.equal(retryEvent(review(action)), undefined, action.type);
  assert.equal(retryEvent(review({ type: 'command', source: 'shell', command: 'x', cwd: '/w' }, { review: { status: 'timedOut' } })), undefined);
});

test('a saved run keeps its refusals; a list that is not one is refused, and an offer to retry is never saved', () => {
  const kept = [denial('t1', { detail: 'ls', cwd: '/w/other', reason: 'why', retry: 'approved' }), denial('t2', { auto: undefined })];
  assert.equal(isSavedRun(run({ denied: kept })), true);
  assert.equal(isSavedRun(run()), true, 'an older worker saved none');
  for (const denied of [{}, [null], [denial('t1'), denial('t1')], [denial('')], [denial('t', { reason: 'x'.repeat(501) })], [denial('t', { cwd: 'x'.repeat(501) })], [denial('t', { at: 'x' })], [denial('t', { auto: false as never })], [denial('t', { retry: 'open' })],
    Array.from({ length: MAX_RUN_DENIALS + 1 }, (_, index) => denial(`t${index}`))]) assert.equal(isSavedDenials(denied), false, JSON.stringify(denied).slice(0, 80));
  assert.equal(isSavedRun(run({ denied: [denial('t', { retry: 'open' })] })), false);
  const saved = JSON.parse(JSON.stringify(savedRun(run({ status: 'completed', finishedAt: AT, denied: kept }), { required: false, carried: false, retained: false })));
  assert.deepEqual(restoreRuns([saved], new Map(), Date.parse(AT)).runs[0]?.denied, JSON.parse(JSON.stringify(kept)));
});
