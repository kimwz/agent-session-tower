import assert from 'node:assert/strict';
import { until } from '../../helpers/until.js';
import test from 'node:test';
import { ClaudeControl } from '../../../server/runs/claude-control.js';
import type { RunApproval } from '../../../shared/types.js';

function fixture(timeout = 5000, steerTimeout = 5000) {
  const written: Record<string, any>[] = [];
  const approvals: RunApproval[] = [];
  const cancelled: string[] = [];
  const errors: Error[] = [];
  let failWrites = false;
  const control = new ClaudeControl({
    write: async message => { if (failWrites) throw new Error('private transport error'); written.push(message); },
    onApproval: approval => approvals.push(approval), onCancelled: id => cancelled.push(id), onError: error => errors.push(error), initializeTimeoutMs: timeout, steerTimeoutMs: steerTimeout,
  });
  const input = { type: 'user', session_id: 'native-session', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'literal $(not a command)' }] } };
  control.start(input); control.allowPrompt();
  const initialize = () => control.handle({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id, response: { account: { private: true } } } });
  const ask = (id = 'permission-1', input: object = { command: 'gh --version' }) => control.handle({ type: 'control_request', request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-1', input, description: 'Read the CLI version' } });
  return { control, written, approvals, cancelled, errors, initialize, input, ask, failWrites: () => { failWrites = true; } };
}

test('the prompt waits for allowPrompt, and nothing can be inserted before it', async t => {
  const written: Record<string, any>[] = [];
  let ready = 0;
  const control = new ClaudeControl({ write: async message => { written.push(message); }, onApproval: () => {}, onCancelled: () => {}, onError: error => assert.fail(error), onReady: () => { ready++; } });
  t.after(() => control.close());
  const input = { type: 'user', session_id: 'native-session', parent_tool_use_id: null, message: { role: 'user', content: 'hi' } };
  control.start(input);
  control.handle({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id } });
  assert.equal(written.length, 1); assert.equal(control.canSteer(), false); assert.equal(ready, 0);
  await assert.rejects(control.steer({ ...input, uuid: 'early' }), { disposition: 'rejected' });
  control.allowPrompt(); control.allowPrompt();
  assert.deepEqual(written.slice(1), [input]); assert.equal(control.canSteer(), true); assert.equal(ready, 1);
});

test('Claude initializes its control channel before submitting the user input exactly once', t => {
  const f = fixture(); t.after(() => f.control.close());
  assert.equal(f.written.length, 1);
  assert.deepEqual(f.written[0].request, { subtype: 'initialize' });
  f.initialize(); f.initialize();
  assert.deepEqual(f.written.slice(1), [f.input]);
  assert.equal(f.written.some(message => JSON.stringify(message).includes('permission_mode')), false);
});

test('a pending permission waits for an explicit response and retains the exact original input', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  f.ask();
  assert.equal(f.written.length, 2); assert.equal(f.approvals.length, 1);
  f.approvals[0].input.command = 'browser must not replace the command';
  await assert.rejects(f.control.respond('permission-1', 'invalid' as 'allow'), { kind: 'invalid' });
  await f.control.respond('permission-1', 'allow');
  assert.deepEqual(f.written[2], { type: 'control_response', response: { subtype: 'success', request_id: 'permission-1',
    response: { behavior: 'allow', updatedInput: { command: 'gh --version' }, toolUseID: 'tool-1' } } });
  assert.deepEqual(f.cancelled, ['permission-1']);
  await assert.rejects(f.control.respond('permission-1', 'allow'), { kind: 'conflict' });
  assert.equal(f.written.length, 3);
});

test('denial is one-shot and does not change persisted permission rules', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); f.ask();
  await f.control.respond('permission-1', 'deny');
  const response = f.written.at(-1)!.response.response;
  assert.equal(response.behavior, 'deny'); assert.match(response.message, /user denied/);
  assert.equal(response.updatedPermissions, undefined); assert.equal(response.interrupt, undefined);
  await assert.rejects(f.control.respond('unknown', 'deny'), { kind: 'conflict' });
});

test('native cancellation and process closure retire pending requests without answering them', async () => {
  const f = fixture(); f.initialize(); f.ask();
  f.control.handle({ type: 'control_cancel_request', request_id: 'permission-1' });
  await assert.rejects(f.control.respond('permission-1', 'allow'), { kind: 'conflict' });
  f.ask('permission-2'); f.control.close();
  await assert.rejects(f.control.respond('permission-2', 'allow'), { kind: 'conflict' });
  assert.deepEqual(f.cancelled, ['permission-1', 'permission-2']); assert.equal(f.written.length, 2);
});

test('duplicate pending frames are idempotent but changed input cannot reuse approval', t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); f.ask(); f.ask();
  assert.equal(f.approvals.length, 1);
  f.ask('permission-1', { command: 'changed command' });
  assert.match(f.errors[0].message, /changed a pending permission/); assert.equal(f.written.length, 2);
});

test('a request too large to show is refused by itself: the turn goes on, and nothing is approved', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  f.ask('large', { text: 'x'.repeat(64_001) });
  assert.equal(f.errors.length, 0); assert.equal(f.approvals.length, 0);
  const { request_id, response } = f.written.at(-1)!.response;
  assert.equal(request_id, 'large'); assert.equal(response.behavior, 'deny'); assert.equal(response.toolUseID, 'tool-1'); assert.match(response.message, /smaller steps/);
  f.ask('small'); await f.control.respond('small', 'allow');
  assert.equal(f.written.at(-1)!.response.response.behavior, 'allow');
  f.ask('large', { text: 'x'.repeat(64_001) });
  assert.match(f.errors[0].message, /already settled/);
});

test('more requests than the owner can be shown at once wait in order and lose nothing', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  const ids = Array.from({ length: 20 }, (_, index) => `ask-${index}`);
  for (const id of ids) f.ask(id, { command: id });
  const shown = () => f.approvals.map(approval => approval.id);
  assert.deepEqual(f.errors, []); assert.deepEqual(shown(), ids.slice(0, 8));
  await assert.rejects(f.control.respond('ask-8', 'allow'), { kind: 'conflict' }, 'one the owner was not shown is not answered');
  f.ask('ask-9', { command: 'ask-9' });
  assert.equal(shown().length, 8, 'a repeated waiting request is still one');
  // Claude takes one back that was shown, and one that still waited: the page hears only of the first.
  for (const id of ['ask-0', 'ask-10']) f.control.handle({ type: 'control_cancel_request', request_id: id });
  assert.deepEqual(f.cancelled, ['ask-0']); assert.deepEqual(shown(), ids.slice(0, 9));
  for (const id of ids.filter(id => id !== 'ask-0' && id !== 'ask-10')) await f.control.respond(id, 'allow');
  assert.deepEqual(shown(), ids.filter(id => id !== 'ask-10'));
  assert.deepEqual(f.written.filter(message => message.type === 'control_response').map(message => message.response.request_id), ids.filter(id => id !== 'ask-0' && id !== 'ask-10'));
});

test('large requests wait by size, a changed waiting request approves nothing, and closing tells only of shown ones', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  for (let index = 0; index < 6; index++) f.ask(`ask-${index}`, { text: 'x'.repeat(60_000) });
  assert.equal(f.approvals.length, 4);
  await f.control.respond('ask-0', 'deny');
  assert.equal(f.approvals.length, 5);
  f.ask('ask-5', { text: 'changed' });
  assert.match(f.errors[0].message, /changed a pending permission/);
  assert.deepEqual(f.cancelled, ['ask-0', 'ask-1', 'ask-2', 'ask-3', 'ask-4']);
});

test('past the waiting limit only the newest request is refused', t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  for (let index = 0; index < 257; index++) f.ask(`ask-${index}`, { command: String(index) });
  assert.deepEqual(f.errors, []);
  const { request_id, response } = f.written.at(-1)!.response;
  assert.equal(request_id, 'ask-256'); assert.equal(response.behavior, 'deny'); assert.match(response.message, /already waiting/);
});

test('a failed initialization never submits an instruction and unknown controls are not permissions', t => {
  const f = fixture(); t.after(() => f.control.close());
  f.control.handle({ type: 'control_response', response: { subtype: 'error', request_id: f.written[0].request_id, error: 'private SDK error' } });
  assert.equal(f.written.length, 1); assert.equal(f.errors.length, 1); assert.doesNotMatch(f.errors[0].message, /private/);
  const g = fixture(); t.after(() => g.control.close()); g.initialize();
  g.control.handle({ type: 'control_request', request_id: 'unsupported', request: { subtype: 'hook_callback' } });
  assert.equal(g.written.at(-1)!.response.subtype, 'error'); assert.equal(g.approvals.length, 0);
  g.control.handle({ type: 'control_request', request_id: 'dialog', request: { subtype: 'request_user_dialog' } });
  assert.equal(g.written.at(-1)!.response.response.behavior, 'cancelled');
});

test('a lost approval response is not retried or silently reported as sent', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); f.ask(); f.failWrites();
  await assert.rejects(f.control.respond('permission-1', 'allow'), /not sent again/);
  await assert.rejects(f.control.respond('permission-1', 'allow'), { kind: 'conflict' });
  assert.equal(f.errors.length, 1); assert.equal(f.written.length, 2);
});

test('an unresponsive initialization times out before the first user message', async t => {
  const f = fixture(10); t.after(() => f.control.close());
  // Waits on a real (ref'd) timer for the initialization's own unref'd one.
  await until(() => f.errors.length > 0);
  assert.equal(f.errors.length, 1); assert.equal(f.written.length, 1);
});

test('what Tower asks Claude is answered by its ID, whatever the order, and only once', async t => {
  const f = fixture(); t.after(() => f.control.close());
  assert.deepEqual(await f.control.request({ subtype: 'stop_task' }, 5000), { kind: 'closed' }, 'nothing is asked before the connection stands');
  f.initialize();
  const heard: string[] = [], answers = ['one', 'two', 'three'].map(id => f.control.request({ subtype: 'get_task_output', task_id: id }, 5000, ({ kind }) => heard.push(`${id} ${kind}`)));
  const asked = f.written.slice(2);
  assert.deepEqual(asked.map(message => [message.type, message.request]), ['one', 'two', 'three'].map(id => ['control_request', { subtype: 'get_task_output', task_id: id }]));
  assert.equal(new Set(asked.map(message => message.request_id)).size, 3);
  const answer = (index: number, response: object) => f.control.handle({ type: 'control_response', response: { request_id: asked[index].request_id, ...response } });
  answer(2, { subtype: 'error', error: 'Unsupported control request subtype: get_task_output' });
  answer(0, { subtype: 'success', response: { output: 'first' } });
  answer(0, { subtype: 'error', error: 'again' });
  answer(1, { subtype: 'success' });
  assert.equal(f.control.handle({ type: 'control_response', response: { subtype: 'success', request_id: 'nobody asked' } }), true);
  assert.deepEqual(heard, ['three refused', 'one answered', 'two answered'], 'each heard as its line was read');
  assert.deepEqual(await Promise.all(answers), [{ kind: 'answered', response: { output: 'first' } }, { kind: 'answered', response: {} }, { kind: 'refused' }]);
  assert.deepEqual(f.errors, []);
});

test('a request Claude never answers, cannot be sent, or outlives its process ends by itself and breaks nothing', async () => {
  const f = fixture(); f.initialize();
  let silent: object | undefined;
  void f.control.request({ subtype: 'stop_task' }, 10).then(answer => { silent = answer; });
  assert.deepEqual(await until(() => silent), { kind: 'silent' });
  const waiting = f.control.request({ subtype: 'stop_task' }, 5000);
  f.failWrites();
  assert.deepEqual(await f.control.request({ subtype: 'stop_task' }, 5000), { kind: 'closed' });
  assert.equal(f.control.canSteer(), true, 'the turn goes on');
  f.control.close();
  assert.deepEqual(await waiting, { kind: 'closed' });
  assert.deepEqual(f.errors, []);
});

test('steering sends once at next priority and waits for the matching conversation replay', async t => {
  const f = fixture(); t.after(() => f.control.close());
  const input = { ...f.input, uuid: 'steer-1', priority: 'now' };
  assert.equal(f.control.canSteer(), false);
  await assert.rejects(f.control.steer(input), { disposition: 'rejected' });
  f.initialize(); assert.equal(f.control.canSteer(), true);
  const sent = f.control.steer(input);
  assert.equal(f.control.hasPendingSteers(), true);
  assert.deepEqual(f.written.at(-1), { ...input, priority: 'next' });
  await assert.rejects(f.control.steer(input), { disposition: 'uncertain' });
  const replay = { ...input, isReplay: true };
  for (const mismatch of [{ uuid: 'other' }, { session_id: 'other' }, { isReplay: false }, { parent_tool_use_id: 'subagent' }]) {
    assert.equal(f.control.handle({ ...replay, ...mismatch }), false);
    assert.equal(f.control.hasPendingSteers(), true);
  }
  assert.equal(f.control.handle(replay), true);
  assert.equal(f.control.hasPendingSteers(), false);
  await sent;
  await assert.rejects(f.control.steer(input), { disposition: 'uncertain' });
  assert.equal(f.written.length, 3); assert.deepEqual(f.errors, []);
});

test('an instruction sent now moves the running turn\'s foreground work to the background right after it', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  void f.control.steer({ ...f.input, uuid: 'steer-now' }, { background: true }).catch(() => {});
  await until(() => f.written.length === 4);
  assert.deepEqual(f.written[2], { ...f.input, uuid: 'steer-now', priority: 'next' });
  assert.deepEqual(f.written[3].request, { subtype: 'background_tasks' });
  assert.equal(f.written[3].type, 'control_request');
  assert.match(f.written[3].request_id, /^tower-steer-background-/);
  // Claude's answer to it is not a permission request and changes nothing.
  assert.equal(f.control.handle({ type: 'control_response', response: { subtype: 'success', request_id: f.written[3].request_id, response: {} } }), true);
  assert.equal(f.control.handle({ ...f.input, uuid: 'steer-now', isReplay: true }), true);
  assert.deepEqual(f.errors, []);
});

test('the background request goes only once the instruction is written, and its failure never fails the instruction', async t => {
  for (const failure of ['reject', 'throw'] as const) {
    const written: Record<string, any>[] = [];
    let release!: () => void;
    const control = new ClaudeControl({
      write: (message: Record<string, any>) => {
        if (message.request?.subtype === 'background_tasks') { written.push(message); if (failure === 'throw') throw new Error('sync'); return Promise.reject(new Error('async')); }
        written.push(message);
        return message.uuid === 'steer-held' ? new Promise<void>(resolve => { release = resolve; }) : Promise.resolve();
      },
      onApproval: () => {}, onCancelled: () => {}, onError: error => assert.fail(error), initializeTimeoutMs: 5000, steerTimeoutMs: 5000,
    });
    t.after(() => control.close());
    control.start({ type: 'user', session_id: 'native-session', parent_tool_use_id: null, message: { role: 'user', content: 'hi' } }); control.allowPrompt();
    control.handle({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id } });
    const input = { type: 'user', session_id: 'native-session', parent_tool_use_id: null, uuid: 'steer-held', message: { role: 'user', content: 'now' } };
    const sent = control.steer(input, { background: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(written.some(message => message.request?.subtype === 'background_tasks'), false, 'not before the instruction is written');
    release();
    await until(() => written.some(message => message.request?.subtype === 'background_tasks'));
    assert.equal(control.handle({ ...input, isReplay: true }), true);
    await sent;
    assert.equal(control.canSteer(), true);
  }
});

test('nothing is moved to the background for an instruction that waits for the step underway, or between turns', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  void f.control.steer({ ...f.input, uuid: 'steer-next' }).catch(() => {});
  await until(() => f.written.length === 3);
  await new Promise(resolve => setImmediate(resolve));
  // The turn is still running here: only the missing option keeps the request back.
  f.control.foregroundStarted();
  assert.deepEqual(f.written.slice(2).map(message => message.uuid), ['steer-next']);
  f.control.setTurnIdle(true);
  void f.control.steer({ ...f.input, uuid: 'steer-idle' }, { background: true }).catch(() => {});
  await until(() => f.written.length === 4);
  await new Promise(resolve => setImmediate(resolve));
  f.control.foregroundStarted();
  assert.deepEqual(f.written.slice(2).map(message => message.uuid), ['steer-next', 'steer-idle']);
});

test('foreground work started before Claude takes the instruction is moved aside too, and none after it took it', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  // Sent while Claude was still writing: nothing ran in the foreground yet.
  const sent = f.control.steer({ ...f.input, uuid: 'steer-early' }, { background: true });
  await until(() => f.written.length === 4);
  f.control.foregroundStarted();
  await until(() => f.written.length === 5);
  assert.deepEqual(f.written[4].request, { subtype: 'background_tasks' });
  assert.equal(f.control.handle({ ...f.input, uuid: 'steer-early', isReplay: true }), true);
  await sent;
  f.control.foregroundStarted();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.written.length, 5, 'Claude took it: later work stays in the foreground');
});

test('an answer is on its way until it is written, though its request is gone at once; one Claude takes back is settled at once', async t => {
  const written: Record<string, any>[] = [], happened: string[] = [];
  let arrives: (() => void) | undefined;
  const control = new ClaudeControl({ write: message => { written.push(message); return message.type === 'control_response' ? new Promise(resolve => { arrives = resolve; }) : Promise.resolve(); },
    onApproval: () => {}, onCancelled: id => happened.push(`${id} gone, sending: ${control.sending()}`), onSettled: () => happened.push(`settled, sending: ${control.sending()}`), onError: error => assert.fail(error) });
  t.after(() => control.close());
  control.start({ type: 'user', session_id: 'native-session', parent_tool_use_id: null, message: { role: 'user', content: 'hi' } }); control.allowPrompt();
  control.handle({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id } });
  for (const id of ['one', 'two']) control.handle({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
  const answered = control.respond('one', 'allow');
  assert.deepEqual(happened, ['one gone, sending: true'], 'nothing may end the process before the answer is out');
  arrives!(); await answered;
  control.handle({ type: 'control_cancel_request', request_id: 'two' });
  assert.deepEqual(happened.slice(1), ['settled, sending: false', 'two gone, sending: false', 'settled, sending: false']);
});

test('steering rejects a different session without writing', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  await assert.rejects(f.control.steer({ ...f.input, uuid: 'steer-1', session_id: 'other' }), { disposition: 'rejected' });
  assert.equal(f.written.length, 2); assert.equal(f.control.hasPendingSteers(), false);
});

test('a steering write failure is uncertain and does not kill the running permission channel', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); f.failWrites();
  await assert.rejects(f.control.steer({ ...f.input, uuid: 'steer-1' }), { disposition: 'uncertain' });
  assert.equal(f.control.hasPendingSteers(), false);
  assert.equal(f.control.canSteer(), true); assert.deepEqual(f.errors, []);
});

test('an instruction waits for its replay as long as the turn runs, since Claude takes it only at its next step', async t => {
  const f = fixture(5000, 10); t.after(() => f.control.close()); f.initialize();
  let settled = false;
  const sent = f.control.steer({ ...f.input, uuid: 'steer-1' }).finally(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(settled, false, 'a long reply is not a lost instruction');
  f.control.setTurnIdle(true); f.control.setTurnIdle(false);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(settled, false, 'a turn that starts again takes it at its next step');
  assert.equal(f.control.handle({ ...f.input, uuid: 'steer-1', isReplay: true }), true);
  await sent;
  assert.deepEqual(f.errors, []);
});

test('steering timeout after the turn ended remains uncertain without cancelling the running process', async t => {
  const f = fixture(5000, 10); t.after(() => f.control.close()); f.initialize();
  const rejection = assert.rejects(f.control.steer({ ...f.input, uuid: 'steer-1' }), { disposition: 'uncertain' });
  f.control.setTurnIdle(true);
  // The steer's timer is unref'd: the test's own (real, ref'd) wait keeps the process alive until it has fired.
  await until(() => !f.control.hasPendingSteers()); await rejection;
  assert.equal(f.control.hasPendingSteers(), false);
  assert.equal(f.control.canSteer(), true); assert.deepEqual(f.errors, []);
  f.ask(); assert.equal(f.approvals.length, 1);
});

test('closing the process rejects every pending steering request as uncertain', async () => {
  const f = fixture(); f.initialize();
  const first = assert.rejects(f.control.steer({ ...f.input, uuid: 'steer-1' }), { disposition: 'uncertain' });
  const second = assert.rejects(f.control.steer({ ...f.input, uuid: 'steer-2' }), { disposition: 'uncertain' });
  f.control.close(); await Promise.all([first, second]);
  assert.equal(f.control.canSteer(), false); assert.equal(f.control.hasPendingSteers(), false);
  assert.deepEqual(f.errors, []);
});

test('steering registers its replay handler before transport write returns', async t => {
  let control: ClaudeControl;
  const written: Record<string, any>[] = [];
  control = new ClaudeControl({
    write: async message => {
      written.push(message);
      if (message.uuid) control.handle({ ...message, isReplay: true });
    }, onApproval: () => {}, onCancelled: () => {}, onError: error => { throw error; },
  });
  t.after(() => control.close());
  const input = { type: 'user', session_id: 'native-session', parent_tool_use_id: null, message: { role: 'user', content: 'hello' } };
  control.start(input); control.allowPrompt();
  control.handle({ type: 'control_response', response: { subtype: 'success', request_id: written[0].request_id } });
  await control.steer({ ...input, uuid: 'steer-1' });
  assert.equal(control.hasPendingSteers(), false);
});

const questionInput = { questions: [
  { header: 'Game code', question: 'How should we get the code?', multiSelect: false, options: [{ label: 'Clone', description: 'Read source' }, { label: 'Bundle', description: 'Read build' }] },
  { header: 'Scope', question: 'Which checks?', multiSelect: true, options: [{ label: 'Source', description: '' }, { label: 'Build', description: '' }] },
] };
function askQuestions(f: ReturnType<typeof fixture>, input: object = questionInput) {
  f.control.handle({ type: 'control_request', request_id: 'questions', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'question-tool', input } });
}
test('Claude questions require complete answers and return native question-text keys exactly once', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); askQuestions(f);
  assert.equal(f.approvals[0].interaction?.type, 'questions');
  for (const answer of ['allow', { answers: {} }, { answers: { '0': { answers: ['Clone', 'Bundle'] }, '1': { answers: ['Source'] } } }]) {
    await assert.rejects(f.control.respond('questions', answer as any), { kind: 'invalid' });
  }
  assert.equal(f.written.length, 2);
  await f.control.respond('questions', { answers: { '0': { answers: ['Get it from admin'] }, '1': { answers: ['Source', 'Build'] } } });
  assert.deepEqual(f.written.at(-1)!.response.response, { behavior: 'allow', toolUseID: 'question-tool', updatedInput: {
    ...questionInput, answers: { 'How should we get the code?': 'Get it from admin', 'Which checks?': 'Source, Build' },
  } });
  await assert.rejects(f.control.respond('questions', 'deny'), { kind: 'conflict' });
});
test('question cancellation denies without inventing an answer', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize(); askQuestions(f);
  await f.control.respond('questions', 'deny');
  assert.equal(f.written.at(-1)!.response.response.behavior, 'deny');
  assert.equal(f.written.at(-1)!.response.response.updatedInput, undefined);
});
test('malformed or ambiguous questions cannot fall back to a generic allow button', t => {
  for (const input of [{ questions: [] }, { questions: [{ ...questionInput.questions[0], multiSelect: true, options: [] }] }, { questions: [questionInput.questions[0], questionInput.questions[0]] }, { questions: [{ ...questionInput.questions[0], options: [questionInput.questions[0].options[0], questionInput.questions[0].options[0]] }] }]) {
    const f = fixture(); t.after(() => f.control.close()); f.initialize(); askQuestions(f, input);
    assert.equal(f.approvals.length, 0); assert.equal(f.errors.length, 1); assert.equal(f.written.length, 2);
  }
});

test('an approval carries why Claude asks when it says so, and is as before when it does not', t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  f.ask();
  assert.equal('reason' in f.approvals[0], false);
  f.control.handle({ type: 'control_request', request_id: 'permission-2', request: { subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: 'tool-2', input: { file_path: '/etc/hosts' },
    decision_reason: `Path is outside\u001b[2J ${'x'.repeat(900)}`, decision_reason_type: 'workingDir', blocked_path: '/etc/hosts' } });
  assert.equal(f.approvals[1].reason!.type, 'workingDir'); assert.equal(f.approvals[1].reason!.path, '/etc/hosts');
  assert.match(f.approvals[1].reason!.text!, /^Path is outside \[2J x+…$/); assert.equal(f.approvals[1].reason!.text!.length, 500);
});

test('Tower remembers which tool calls were refused through it, and says why only for its own refusals', async t => {
  const f = fixture(); t.after(() => f.control.close()); f.initialize();
  f.ask(); await f.control.respond('permission-1', 'deny');
  f.control.handle({ type: 'control_request', request_id: 'large', request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-large', input: { text: 'x'.repeat(64_001) } } });
  f.control.handle({ type: 'control_request', request_id: 'allowed', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-allowed', input: { command: 'ls' } } });
  await f.control.respond('allowed', 'allow');
  assert.deepEqual(f.control.refused('tool-1'), {});
  assert.match(f.control.refused('tool-large')!.reason!, /cannot show the owner a request larger/);
  assert.equal(f.control.refused('tool-allowed'), undefined); assert.equal(f.control.refused('other'), undefined);
});
