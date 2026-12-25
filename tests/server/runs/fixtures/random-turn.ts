import type { TestContext } from 'node:test';
import { ClaudeTurn } from '../../../../server/runs/claude-turn.js';
import { addOutput, FINISHED } from '../../../../server/runs/run-records.js';
import type { TurnHost } from '../../../../server/runs/turn-host.js';
import type { Step } from '../../../../server/turns/journal.js';
import type { OpenPipe, PipeReader } from '../../../../server/turns/pipe.js';
import type { Run } from '../../../../shared/types.js';
import { recorded, type Recording } from './recorded-turn.js';

const NATIVE = '40000000-0000-4000-8000-000000000001', SESSION = { id: `claude:${NATIVE}`, nativeId: NATIVE };
type Frame = Record<string, unknown>;
export type Random = (count: number) => number;
export const seeded = (seed: number): Random => count => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % count; };
export const settled = async (): Promise<void> => { for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve)); };
const timersOf = (turn: ClaudeTurn) => (turn as unknown as { timers: Map<string, { due: number }> }).timers;
/** The mocked clock goes on until `at`, and each timer of the turn runs out at its own time. Says whether two had the same one, so that either could be first. */
export async function passUntil(t: TestContext, turn: ClaudeTurn, at: number): Promise<boolean> {
  let tied = false;
  for (;;) {
    const dues = [...timersOf(turn).values()].map(({ due }) => due), next = Math.min(...dues);
    if (next > at) break;
    tied ||= dues.filter(due => due === next).length > 1;
    t.mock.timers.tick(Math.max(0, next - Date.now())); await settled();
  }
  t.mock.timers.tick(Math.max(0, at - Date.now()));
  return tied;
}

/**
 * One random order of what Claude writes, the owner does, the disk answers and the pipe carries, on the turn itself in
 * a made-up world. What comes of it is not judged here (see claude-turn-state.test.ts): it only leaves a journal behind.
 */
export async function randomTurn(t: TestContext, random: Random): Promise<Recording> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  try {
    let ids = 0;
    const id = (of: string): string => `${of}-${++ids}`, one = <T>(of: readonly T[]): T => of[random(of.length)], chance = (one: number): boolean => !random(one);
    const origin: Run['origin'] = chance(4) ? { kind: 'trigger', triggerId: 'daily' } : { kind: 'owner' }, master = chance(4);
    const newRun = (): Run => ({ id: id('run'), sessionId: SESSION.id, origin, ...(origin.kind === 'trigger' ? { unattended: true } : chance(3) ? { sender: 'master' as const } : {}),
      prompt: 'Do the work', status: 'running', createdAt: '', output: '' });
    let run = newRun();

    // What was sent and waits for something.
    let reader!: PipeReader, gone = false, over = false, stopping = false;
    const saves: { yes(saved: boolean): void; no(error: Error): void }[] = [], onTheWay: { step: Step; arrives(): void }[] = [];
    const heard: Record<'initialize' | 'message' | 'task', { id: string; subtype?: string }[]> = { initialize: [], message: [], task: [] };
    const calls: string[] = [], tasks: string[] = [], asked: string[] = [];
    const arrive = ({ key, step }: Step): void => {
      for (const [line, part] of step.entries()) {
        if ('stop' in part) stopping = true;
        if (!('in' in part)) continue;
        if (over) return;
        if (chance(40)) { reader.take({ n: 0, at: Date.now(), failed: { key, line } }); continue; }
        const { type, uuid, request_id, request } = JSON.parse(part.in);
        if (type === 'user' && uuid) heard.message.push({ id: uuid });
        else if (request?.subtype === 'initialize') heard.initialize.push({ id: request_id });
        else if (request?.task_id) heard.task.push({ id: request_id, subtype: request.subtype });
      }
      if (step.some(part => 'in' in part)) reader.take({ n: 0, at: Date.now(), sent: key });
    };
    const pipe: OpenPipe = to => {
      reader = to;
      return { start: async () => 1, step: step => {
        const arrives = (): void => arrive(step);
        if (onTheWay.length || chance(8)) onTheWay.push({ step, arrives }); else queueMicrotask(arrives);
      } };
    };
    // Whoever is told of a change may do the next thing at once, in the middle of what is being handled.
    let atOnce: (() => void) | undefined;
    const host = { append: addOutput, changed: () => { const act = chance(12) ? atOnce : undefined; atOnce = undefined; act?.(); }, notifyOutput: () => {}, registry: { confirm: () => {} }, exited: () => {},
      runSaved: () => new Promise<boolean>((yes, no) => saves.push({ yes, no })),
      answered: (of: Run, error?: string) => { if (!FINISHED.has(of.status)) of.status = error ? 'error' : 'completed'; } } as unknown as TurnHost;

    const recordings: Recording[] = [], turn = new ClaudeTurn({ run, session: SESSION, creating: chance(4), master }, { claudeFinishRecheckMs: 250 });
    turn.start(host, recorded(pipe, recordings), { command: 'claude', args: [], env: {}, cwd: '/' }, { type: 'user', session_id: NATIVE, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'Do the work' }] } });

    // What Claude writes.
    const says = (content: Frame[], extra: Frame = {}): Frame => ({ type: 'assistant', parent_tool_use_id: null, ...extra,
      message: { id: id('message'), model: 'claude-fixture-1', content, usage: { input_tokens: 1000 + random(5000), cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } } });
    const part = (event: Frame): Frame => ({ type: 'stream_event', parent_tool_use_id: null, event });
    const system = (subtype: string, extra: Frame): Frame => ({ type: 'system', subtype, ...extra });
    const answer = (to: string, response: Frame | undefined): Frame => ({ type: 'control_response', response: { subtype: response ? 'success' : 'error', request_id: to, response } });
    const asks = (request: Frame): Frame => { const request_id = id('ask'); asked.push(request_id); return { type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_use_id: id('tool'), ...request } }; };
    const replay = (uuid: string, text: string): Frame => ({ type: 'user', isReplay: true, uuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
    const call = (name: string, input: Frame): Frame => { const of = id('call'); calls.push(of); return says([{ type: 'tool_use', id: of, name, input }]); };
    const starts = (extra: Frame = {}): Frame => { const task_id = id('task'); tasks.push(task_id);
      return system('task_started', { task_id, description: 'Work', ...(calls.length && chance(2) ? { task_type: 'local_bash', tool_use_id: calls.at(-1) } : { task_type: 'local_agent' }), ...extra }); };
    const result = (extra: Frame = {}): Frame => ({ type: 'result', subtype: 'success', is_error: false, result: chance(3) ? 'The result.' : '', modelUsage: { 'claude-fixture-1': { contextWindow: 200_000 } }, ...extra });
    const writes: (() => Frame | string | undefined | Frame[])[] = [
      // What often comes together: something is left running, and the turn is over.
      () => [call('Bash', { command: 'npm run dev' }), starts({ task_type: 'local_bash', tool_use_id: calls.at(-1) }), result()], () => [starts({ task_type: 'local_agent' }), result()],
      () => [says([{ type: 'text', text: 'Done.' }]), result()],
      () => says([{ type: 'text', text: 'Some words.' }]), () => says([{ type: 'text', text: 'A subagent.' }], { parent_tool_use_id: 'call-0' }),
      () => call('Bash', { command: one(['npm run dev', 'npm test', 'codex exec review']) }), () => call('Monitor', { persistent: chance(2) }), () => call('ScheduleWakeup', { delaySeconds: 600, prompt: one(['Look again.', '<<loop>>']) }),
      () => calls.length ? { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: one(calls), content: 'Next wakeup scheduled (in 660s)' }] } } : undefined,
      () => part({ type: 'message_start', message: { id: id('message') } }), () => part({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      () => part({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'part ' } }), () => part({ type: 'content_block_stop', index: 0 }), () => part({ type: 'message_stop' }),
      () => starts(), () => starts(), () => starts({ is_backgrounded: false }), () => starts({ owned_by_subagent: true }),
      () => tasks.length ? system('task_updated', { task_id: one(tasks), patch: one([{ is_backgrounded: true }, { status: 'completed' }, { status: 'killed' }]) }) : undefined,
      () => system('task_notification', { task_id: tasks.length ? one(tasks) : 'earlier', status: one(['completed', 'failed', 'stopped']), summary: 'It ended.', output_file: '/tmp/out' }),
      () => system('task_notification', { task_id: tasks.length ? one(tasks) : 'earlier', status: 'completed' }),
      () => system('compact_boundary', {}), () => system('permission_denied', { tool_name: 'Bash', tool_use_id: calls.length ? one(calls) : 'call-0', decision_reason: 'A rule.' }),
      () => result(), () => result(), () => result(), () => result({ is_error: true, errors: ['It failed.'] }),
      () => result({ is_error: true, permission_denials: [{ tool_name: 'Bash', tool_use_id: id('call'), tool_input: { command: 'git push' } }] }),
      () => ({ type: 'rate_limit_event', rate_limit_info: { status: one(['rejected', 'allowed']), rateLimitType: 'five_hour', resetsAt: 1_800_010_000 } }),
      () => asks({ tool_name: 'Bash', input: { command: 'git push' } }), () => asks({ tool_name: 'Bash', input: { command: 'git push' } }),
      () => asks({ tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'Which', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] } }),
      () => chance(4) ? asks({ tool_name: 'Write', input: { content: 'x'.repeat(65_000) } }) : asks({ subtype: one(['request_user_dialog', 'hook_callback']) }),
      () => asked.length ? { type: 'control_cancel_request', request_id: one(asked) } : undefined,
      () => { const message = heard.message.shift(); return message && replay(message.id, 'Message'); }, () => { const message = heard.message.shift(); return message && replay(message.id, 'Message'); },
      () => { const request = heard.task.shift(); return request && answer(request.id, one([{}, { output: 'log', truncated: false }, undefined])); },
      () => heard.initialize.length ? answer(heard.initialize.shift()!.id, chance(20) ? undefined : {}) : undefined,
      () => replay(id('prompt'), 'Do the work'), () => system('init', { permissionMode: chance(20) ? 'default' : 'auto' }), () => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: '<task-notification>\n<task-id>task-1</task-id>\n</task-notification>' }, isReplay: true, uuid: id('notice') }),
      () => 'Not JSON.', () => '', () => chance(30) ? '[1]' : undefined, () => chance(30) ? system('init', { session_id: '50000000-0000-4000-8000-000000000001' }) : undefined,
    ];
    const write = (): void => {
      if (over) return;
      for (let lines = 1 + random(4); lines; lines--) {
        for (const line of [one(writes)()].flat()) if (line !== undefined) reader.take({ n: 0, at: Date.now(), out: typeof line === 'string' ? line : JSON.stringify({ session_id: NATIVE, ...line }) });
      }
    };

    // What the owner does, as the run manager passes it on.
    const cancel = (): void => { if (!FINISHED.has(run.status)) run.status = 'cancelled'; void turn.stop(); };
    const settles = (delivery: Promise<unknown>): void => { void delivery.catch(() => {}).then(() => turn.finishInput()); };
    const insert = (): void => { if (turn.canSteer() && run.status === 'running') settles(turn.steer({ id: id('insert'), prompt: 'And this', ...(chance(3) ? { notice: true } : { background: true }) })); };
    const respond = (): void => { const request = run.approvals?.[0]; if (request) void turn.answer(request.id, request.interaction ? { answers: { 0: { answers: ['A'] } } } : one(['allow', 'deny'])).catch(() => {}); };
    const next = (): void => {
      const previous = run, run2 = newRun(), delivery = FINISHED.has(previous.status) ? turn.adopt(run2, []) : undefined;
      if (!delivery) return;
      run = run2;
      void delivery.catch(() => { if (turn.disown(run2)) run = previous; if (!FINISHED.has(run2.status)) run2.status = 'error'; });
    };
    const actions: (() => void)[] = [insert, insert, respond, respond, respond, next, next, next, () => { if (chance(8)) cancel(); }, () => { if (tasks.length) void turn.tasks.stop(one(tasks)).catch(() => {}); },
      () => { if (tasks.length) void turn.tasks.output(one(tasks)).catch(() => {}); }, () => turn.finishInput()];

    // And everything else.
    const exit = (): void => {
      if (over) return;
      const code = stopping || chance(3) ? null : one([0, 0, 1]), signal = code === null ? 'SIGTERM' as const : null;
      if (!gone) reader.take({ n: 0, at: Date.now(), left: { code, signal } });
      gone = true;
      if (chance(3)) return;
      for (const { step: { key, step } } of onTheWay.splice(0)) {
        const lines = step.flatMap((part, line) => 'in' in part ? [line] : []);
        for (const line of lines) reader.take({ n: 0, at: Date.now(), failed: { key, line } });
        if (lines.length) reader.take({ n: 0, at: Date.now(), sent: key });
      }
      over = true;
      reader.take({ n: 0, at: Date.now(), exit: { code, signal, stderr: 'Some error output' } });
    };
    const timer = (): Promise<unknown> | undefined => { const due = [...timersOf(turn).values()].map(({ due }) => due); return due.length ? passUntil(t, turn, Math.min(...due)) : undefined; };
    const quick = [insert, respond, respond, () => { if (chance(8)) void turn.stop(); }, () => { if (tasks.length) void turn.tasks.output(one(tasks)).catch(() => {}); }, () => turn.finishInput()];
    const world: (() => unknown)[] = [write, write, write, write, write, timer, timer, timer, () => one(actions)(), () => one(actions)(), () => one(actions)(),
      () => { const save = saves.shift(); if (chance(8)) save?.no(new Error('disk is full')); else save?.yes(!chance(10)); }, () => { if (FINISHED.has(run.status)) next(); }, () => saves.shift()?.yes(true), () => onTheWay.shift()?.arrives(), () => onTheWay.shift()?.arrives(),
      () => passUntil(t, turn, Date.now() + random(30_000)), () => { if (stopping || chance(15)) exit(); }, () => { if (!over && chance(40)) reader.broke('write ECONNRESET'); }];
    // The way most turns begin; the rest is chance.
    if (random(16)) {
      saves.shift()?.yes(true); await settled();
      if (heard.initialize.length) reader.take({ n: 0, at: Date.now(), out: JSON.stringify(answer(heard.initialize.shift()!.id, {})) });
      for (const frame of [system('init', { permissionMode: 'auto' }), replay(id('prompt'), 'Do the work')]) reader.take({ n: 0, at: Date.now(), out: JSON.stringify({ session_id: NATIVE, ...frame }) });
    }
    for (let events = 10 + random(60); events; events--) { atOnce = one(quick); await one(world)(); if (random(3)) await settled(); }
    await settled();
    return recordings[0];
  } finally { t.mock.timers.reset(); }
}
