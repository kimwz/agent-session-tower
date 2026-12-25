import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fixtureDocuments, fixtureReplaceRuns, RunManager } from './sql-fixture.js';
import { carriesOn, continuedRun, continuedRunById, followedRun, heartbeatRunLineage, noticeTiming } from '../../../server/runs/continuations.js';
import { ClaudeLimitWatch, codexResetTime, codexUsageLimit, continuedForLimit, LimitContinuations, limitedBefore, readCodexLimit, waitsForLimit } from '../../../server/runs/limit-resume.js';
import { restoreRuns, savedRun } from '../../../server/runs/run-history.js';
import { MAX_LIMITS } from '../../../server/runs/run-records.js';
import { isSavedRun } from '../../../server/runs/saved-state.js';
import type { AttachmentStore } from '../../../server/stores/attachments.js';
import type { Run, Session } from '../../../shared/types.js';
import { until } from '../../helpers/until.ts';

const NATIVE = '30000000-0000-4000-8000-000000000001';
const SESSION = `claude:${NATIVE}`;
const RUN = '30000000-0000-4000-8000-0000000000a1', NEXT = '30000000-0000-4000-8000-0000000000a2', LAST = '30000000-0000-4000-8000-0000000000a3';
const owner = { kind: 'owner' as const };
const slack = { kind: 'slack' as const, workflowId: '30000000-0000-4000-8000-0000000000f1' };
const NOW = Date.parse('2026-12-25T03:00:00.000Z');
const HOUR = 3_600_000;

// ---- What the providers say ------------------------------------------------------------------------------------------

const refusal = (extra: Record<string, unknown> = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: NOW / 1000, rateLimitType: 'five_hour', ...extra } });
const failure = (extra: Record<string, unknown> = {}) => ({ type: 'result', is_error: true, result: 'fixture limit text', ...extra });

test('Claude: a refused limit and the turn\'s own error result together mean the limit ended it', () => {
  const watch = new ClaudeLimitWatch();
  watch.observe(refusal());
  assert.equal(watch.ended({ type: 'result', is_error: false }), undefined, 'a turn that finished is not ended by a limit');
  assert.deepEqual(watch.ended(failure()), { resetsAt: NOW, progressed: false });
  watch.observe({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'the notice Claude shows' }] } });
  assert.equal(watch.ended(failure())?.progressed, false, 'Claude\'s own notice is no progress');
  watch.observe({ type: 'assistant', message: { model: 'claude-fixture', content: [{ type: 'tool_use', name: 'Bash' }] } });
  assert.equal(watch.ended(failure())?.progressed, true);
  watch.begin();
  assert.deepEqual(watch.ended(failure()), { resetsAt: NOW, progressed: false }, 'the next run in the process meets the same limit, untold');
  watch.observe({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } });
  assert.equal(watch.ended(failure()), undefined, 'the account may go on again');
});

test('Claude: the words of an error, another failure, and a limit money lifts never count as the usage limit', () => {
  const words = new ClaudeLimitWatch();
  assert.equal(words.ended({ type: 'result', is_error: true, result: 'You have hit your usage limit, resets 7pm' }), undefined);
  const other = new ClaudeLimitWatch(); other.observe(refusal());
  assert.equal(other.ended(failure({ api_error_status: 529 })), undefined);
  assert.ok(other.ended(failure({ api_error_status: 429 })));
  for (const extra of [{ rateLimitType: 'overage' }, { overageStatus: 'allowed' }, { overageStatus: 'allowed_warning', isUsingOverage: true }]) {
    const watch = new ClaudeLimitWatch(); watch.observe(refusal(extra));
    assert.equal(watch.ended(failure()), undefined, JSON.stringify(extra));
  }
  const spent = new ClaudeLimitWatch(); spent.observe(refusal({ overageStatus: 'rejected', isUsingOverage: true }));
  assert.ok(spent.ended(failure()), 'extra usage that ran out leaves the plan\'s own limit, which resets');
  const untimed = new ClaudeLimitWatch(); untimed.observe(refusal({ resetsAt: undefined }));
  assert.equal(untimed.ended(failure())?.resetsAt, undefined);
});

test('Codex: only its named usage limit counts, and the latest used-up window says when it resets', () => {
  const failed = (codexErrorInfo: unknown) => ({ status: 'failed', error: { message: 'usage limit', codexErrorInfo } });
  assert.equal(codexUsageLimit(failed('usageLimitExceeded')), true);
  for (const info of ['rateLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded', 'sessionBudgetExceeded', { httpConnectionFailed: {} }, null, undefined]) assert.equal(codexUsageLimit(failed(info)), false, JSON.stringify(info));
  assert.equal(codexUsageLimit({ status: 'completed', error: { codexErrorInfo: 'usageLimitExceeded' } }), false);
  const window = (usedPercent: number, resetsAt: number | null) => ({ usedPercent, windowDurationMins: 300, resetsAt });
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), secondary: window(40, 9000) } }), 1_000_000);
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), secondary: window(100, 9000) } }), 9_000_000, 'both used up: the later one');
  assert.equal(codexResetTime({ rateLimits: { primary: window(99, 1000), secondary: null } }), undefined, 'no used-up window');
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), secondary: window(100, null) } }), undefined, 'the later one has no time');
  assert.equal(codexResetTime({ rateLimits: { primary: window(20, 1000) }, rateLimitsByLimitId: { codex: { primary: window(20, 1000) }, model: { primary: window(100, 7000) } } }), 7_000_000, 'a model with limits of its own');
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), spendControlReached: true } }), undefined);
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), rateLimitReachedType: 'workspace_owner_credits_depleted' } }), undefined);
  const others = { codex: { primary: window(100, 1000) }, model: { primary: window(100, 7000) } };
  for (const money of [{ spendControlReached: true }, { rateLimitReachedType: 'workspace_owner_credits_depleted' }, { rateLimitReachedType: 'workspace_member_usage_limit_reached' }]) {
    assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), ...money }, rateLimitsByLimitId: others }), undefined, `no other window lifts it: ${JSON.stringify(money)}`);
    assert.equal(codexResetTime({ rateLimits: null, rateLimitsByLimitId: { ...others, codex: { primary: window(100, 1000), ...money } } }), undefined);
  }
  assert.equal(codexResetTime({ rateLimits: { primary: window(100, 1000), rateLimitReachedType: 'rate_limit_reached' } }), 1_000_000);
  for (const answer of [undefined, null, 'x', {}, { rateLimits: null }]) assert.equal(codexResetTime(answer), undefined);
});

test('Codex: no answer about the limits, or a refusal, leaves the time unknown', async () => {
  assert.deepEqual(await readCodexLimit(async () => ({ rateLimits: { primary: { usedPercent: 100, resetsAt: 5 } } }), true), { resetsAt: 5000, progressed: true });
  assert.deepEqual(await readCodexLimit(() => new Promise(() => {}), false, 1), { progressed: false });
  assert.deepEqual(await readCodexLimit(async () => { throw new Error('method not found'); }, false), { progressed: false });
});

// ---- What is scheduled -----------------------------------------------------------------------------------------------

const record = (extra: Partial<Run> = {}): Run => ({ id: RUN, sessionId: SESSION, origin: owner, prompt: 'fix the build', status: 'running', createdAt: new Date(NOW - HOUR).toISOString(), output: '', ...extra });
const FILE = { id: '30000000-0000-4000-8000-0000000000e1', name: 'log.txt', mimeType: 'text/plain', size: 8 };
function limits(...given: Run[]) {
  const runs = new Map(given.map(run => [run.id, run]));
  const calls: string[] = [];
  const continuations = new LimitContinuations({ runs, touch: (...ids) => { calls.push(...ids.map(id => `touch ${id}`)); }, changed: () => { calls.push('changed'); }, pump: () => { calls.push('pump'); }, mergePermission: () => false });
  return { runs, calls, continuations, added: () => [...runs.values()].filter(run => !given.includes(run)) };
}

test('the work goes on a minute to three after the reset, at one fixed time per conversation, with the same authority', () => {
  const run = record({ unattended: true, model: 'claude-fixture', effort: 'high', delegation: { parentRunId: LAST, rootRunId: LAST } });
  const f = limits(run);
  assert.equal(f.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: true }, NOW), undefined);
  const [next] = f.added();
  assert.equal(next.scheduled?.resume, 'limit'); assert.equal(next.scheduled?.afterRunId, RUN); assert.equal(next.scheduled?.limits, undefined);
  const wait = Date.parse(next.scheduled!.at) - NOW - HOUR;
  assert.ok(wait >= 60_000 && wait < 180_000, String(wait));
  assert.deepEqual([next.status, next.origin, next.unattended, next.model, next.effort, next.delegation], ['queued', owner, true, 'claude-fixture', 'high', { parentRunId: LAST, rootRunId: LAST }]);
  assert.match(next.prompt, /^\[Agent Session Tower\] .*usage limit/);
  assert.deepEqual(f.calls, [`touch ${next.id}`], 'told together with the run\'s own end, by whoever ends it');
  const again = limits(record({ id: NEXT })); again.continuations.schedule(again.runs.get(NEXT)!, { resetsAt: NOW + HOUR, progressed: true }, NOW);
  assert.equal(again.added()[0].scheduled!.at, next.scheduled!.at, 'two requests of one conversation keep their order');
  const past = limits(run); past.continuations.schedule(run, { resetsAt: NOW - HOUR, progressed: true }, NOW);
  assert.ok(Date.parse(past.added()[0].scheduled!.at) >= NOW + 60_000);
});

test('a request the provider never got to is sent again as it was, with its files', () => {
  const run = record({ attachments: [FILE] });
  const f = limits(run); f.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: false }, NOW);
  const [next] = f.added();
  assert.equal(next.prompt, 'fix the build'); assert.deepEqual(next.attachments, [FILE]); assert.equal(next.scheduled?.limits, 1);
  const begun = limits(run); begun.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: true }, NOW);
  assert.equal(begun.added()[0].attachments, undefined, 'work under way is not started again');
  const inserted = record({ id: NEXT, prompt: 'also the docs', steering: { targetRunId: RUN, state: 'delivered', requestedAt: new Date(NOW).toISOString(), deliveredAt: new Date(NOW).toISOString() } });
  const joined = limits(run, inserted); joined.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: false }, NOW);
  assert.match(joined.added()[0].prompt, /Continue the unfinished work/, 'repeating it alone would leave the inserted instruction out');
});

test('nothing is scheduled without a time, or for one too far away', () => {
  const run = record();
  for (const limit of [undefined, { progressed: true }, { resetsAt: NOW + 9 * 24 * HOUR, progressed: true }]) {
    const f = limits(run); assert.equal(f.continuations.schedule(run, limit, NOW), undefined); assert.deepEqual(f.added(), []);
  }
});

test('every conversation a limit stopped gets its continuation, however many there are', () => {
  const waiting = Array.from({ length: 40 }, (_, index) => record({ id: `31000000-0000-4000-8000-${String(index).padStart(12, '0')}`, sessionId: `claude:${index}`, status: 'queued', scheduled: { at: new Date(NOW + HOUR).toISOString(), afterRunId: LAST, resume: 'limit' } }));
  const run = record(), f = limits(run, ...waiting);
  f.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: true }, NOW);
  assert.equal(f.added().length, 1);
});

test('the fifth limit in a row without any progress stops, and says so; any progress starts the count again', () => {
  let run = record(), last: string | undefined, continued = 0;
  for (let turn = 1; turn <= MAX_LIMITS; turn++) {
    const f = limits(run); last = f.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: false }, NOW);
    const [next] = f.added(); if (!next) break;
    continued++; run = next;
    assert.equal(isSavedRun(savedRun(next, { required: false, carried: false, retained: false })), true);
  }
  assert.equal(continued, MAX_LIMITS - 1); assert.match(last!, /5 times in a row without any progress/);
  const f = limits(run); assert.equal(f.continuations.schedule(run, { resetsAt: NOW + HOUR, progressed: true }, NOW), undefined);
  assert.equal(f.added()[0].scheduled?.limits, undefined);
});

test('bringing a continuation forward starts it now with a new count, and leaves other work alone', () => {
  const waiting = record({ status: 'queued', scheduled: { at: new Date(Date.now() + HOUR).toISOString(), afterRunId: LAST, resume: 'limit', limits: 4 } });
  const wakeup = record({ id: NEXT, status: 'queued', scheduled: { at: new Date(Date.now() + HOUR).toISOString(), afterRunId: LAST } });
  const f = limits(waiting, wakeup);
  assert.equal(f.continuations.bringForward(() => true), 1);
  assert.equal(waitsForLimit(waiting), false); assert.equal(waiting.scheduled?.limits, undefined); assert.equal(waiting.scheduled?.afterRunId, LAST);
  assert.ok(Date.parse(wakeup.scheduled!.at) > Date.now());
  assert.deepEqual(f.calls, ['changed', 'pump']);
  assert.equal(f.continuations.bringForward(() => true), 0);
});

// ---- Who it belongs to -----------------------------------------------------------------------------------------------

test('every follower goes on into the continuation, as after a forced update', () => {
  const first = record({ status: 'error', error: 'limit', output: 'half done', autoPromptId: LAST });
  const next = record({ id: NEXT, status: 'queued', output: 'waits', scheduled: { at: new Date(NOW).toISOString(), afterRunId: RUN, resume: 'limit' } });
  const last = record({ id: LAST, status: 'completed', output: 'all done', scheduled: { at: new Date(NOW).toISOString(), afterRunId: NEXT, resume: 'update' } });
  for (const [resume, expected] of [['update', true], ['permission', true], ['limit', true], [undefined, false]] as const) assert.equal(carriesOn({ at: '', afterRunId: RUN, ...(resume ? { resume } : {}) }), expected);
  assert.equal(carriesOn(undefined), false);
  assert.equal(continuedRun([first, next], first)?.id, NEXT);
  const over: Run = { ...next, status: 'error', error: 'limit' };
  assert.equal(continuedRunById([over, last], RUN)?.id, LAST, 'the first record may have left the history');
  assert.deepEqual(heartbeatRunLineage([first, next], next)?.map(run => run.id), [NEXT, RUN]);
  const waiting = followedRun([first, next], RUN)!;
  assert.deepEqual([waiting.id, waiting.status, waiting.error, waiting.autoPromptId], [RUN, 'queued', undefined, LAST], 'the work is not over, under the identity it was started with');
  const done = followedRun([first, over, last], RUN)!;
  assert.deepEqual([done.id, done.status, done.error, done.output, done.autoPromptId], [RUN, 'completed', undefined, 'all done', LAST]);
  assert.equal(followedRun([first], RUN), first);
  assert.equal(followedRun([first], NEXT), undefined);
});

test('a continuation is followed once the run before it is over, and not when it was taken back before it started', () => {
  const after = (extra: Partial<Run>) => record({ id: NEXT, status: 'queued', output: '', scheduled: { at: new Date(NOW).toISOString(), afterRunId: RUN, resume: 'permission' }, ...extra });
  const outcome = (...runs: Run[]) => { const run = followedRun(runs, RUN)!; return [run.id, run.status, run.output]; };
  const running = record({ output: 'half way' }), failed = record({ status: 'error', error: 'real error', output: 'half done' });
  assert.deepEqual(outcome(running, after({})), [RUN, 'running', 'half way'], 'its approval waits for it to end');
  const takenBack = after({ status: 'cancelled' });
  assert.deepEqual(outcome(running, takenBack), [RUN, 'running', 'half way'], 'a newer message took its place while the turn goes on');
  assert.deepEqual(outcome(failed, takenBack), [RUN, 'error', 'half done']);
  assert.equal(followedRun([failed, takenBack], RUN)?.error, 'real error', 'what the turn itself ended with is told');
  assert.deepEqual(outcome(record({ status: 'completed', output: 'done' }), takenBack), [RUN, 'completed', 'done'], 'nothing was left to continue');
  const limited = record({ id: LAST, status: 'queued', output: 'waits', scheduled: { at: new Date(NOW).toISOString(), afterRunId: RUN, resume: 'limit' } });
  assert.deepEqual(outcome(failed, takenBack, limited), [RUN, 'queued', 'waits'], 'the one that stands, whichever came first');
  assert.deepEqual(outcome(failed, after({ status: 'cancelled', startedAt: new Date(NOW).toISOString(), output: 'stopped' })), [RUN, 'cancelled', 'stopped'], 'one that ran and was stopped is the outcome');
  assert.equal(continuedRunById([takenBack], RUN)?.id, NEXT, 'with the run itself gone it is all that is known');
  const inserted = record({ id: LAST, prompt: 'also this', steering: { targetRunId: RUN, state: 'delivered', requestedAt: new Date(NOW).toISOString(), deliveredAt: new Date(NOW).toISOString() } });
  assert.equal(continuedRun([running, inserted, after({})], inserted)?.id, LAST, 'an inserted instruction follows its turn the same way');
  assert.equal(continuedRun([failed, inserted, after({})], inserted)?.id, NEXT);
});

test('a notice with a result waits for the continuation as for a running turn; only an agent\'s own wakeup reads it by itself', () => {
  const queued = (resume?: 'limit') => record({ status: 'queued', scheduled: { at: new Date(NOW).toISOString(), afterRunId: NEXT, ...(resume ? { resume } : {}) } });
  assert.equal(noticeTiming([]), 'now');
  assert.equal(noticeTiming([record({ status: 'error' })]), 'now');
  assert.equal(noticeTiming([record()]), 'later'); assert.equal(noticeTiming([record({ status: 'queued' })]), 'later');
  assert.equal(noticeTiming([queued()]), 'unneeded');
  assert.equal(noticeTiming([queued('limit')]), 'later', 'the limit would end the notice\'s turn, and nothing else tells of the result');
});

test('a saved continuation keeps its files and count, and waits however long this computer was off', () => {
  const waiting = record({ status: 'queued', attachments: [FILE], scheduled: { at: new Date(NOW - 72 * HOUR).toISOString(), afterRunId: NEXT, resume: 'limit', limits: 2 } });
  const saved = savedRun(waiting, { required: false, carried: false, retained: false });
  assert.equal(isSavedRun(saved), true);
  // An earlier version refuses every saved run over one `resume` or file it does not expect; it reads this as an agent's wakeup.
  assert.deepEqual([saved.attachments, (saved.scheduled as Run['scheduled'])?.resume], [undefined, undefined]);
  // It knows nothing of the files either, so it is to end this one as missed rather than send the request without them.
  const { usageLimit: _, ...known } = saved.scheduled as Record<string, unknown>;
  const before = restoreRuns([{ ...saved, scheduled: known }], new Map(), NOW - 72 * HOUR).runs[0];
  assert.equal(before.status, 'cancelled'); assert.match(before.error!, /not started/);
  const schedule = (usageLimit: unknown, extra = {}) => ({ ...saved, scheduled: { at: waiting.scheduled!.at, afterRunId: NEXT, ...extra, usageLimit } });
  assert.equal(isSavedRun(schedule({})), true);
  for (const wrong of [null, 1, [], { limits: 0 }, { limits: MAX_LIMITS }, { limits: 1.5 }, { files: null }, { files: { attachments: [FILE] } },
    ...[{}, [{ id: 'x' }], Array(11).fill(FILE), undefined].map(attachments => ({ files: { at: waiting.scheduled!.at, attachments } }))]) assert.equal(isSavedRun(schedule(wrong)), false, JSON.stringify(wrong));
  assert.equal(isSavedRun(schedule({}, { resume: 'update' })), false);
  assert.equal(isSavedRun({ ...schedule(undefined), attachments: [FILE] }), false, 'an agent\'s own wakeup brings no files');
  const [back] = restoreRuns([saved], new Map(), NOW).runs;
  assert.equal(back.status, 'queued'); assert.deepEqual(back.scheduled, waiting.scheduled); assert.deepEqual(back.attachments, [FILE]);
});

test('every waiting continuation comes back after a restart, however many a long limit gathered', () => {
  const id = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
  const saved = Array.from({ length: 600 }, (_, index) => [record({ id: id(7, index), status: 'error', finishedAt: new Date(NOW).toISOString() }),
    record({ id: id(8, index), status: 'queued', scheduled: { at: new Date(NOW + HOUR).toISOString(), afterRunId: id(7, index), resume: 'limit' } })]).flat();
  const back = restoreRuns(saved.map(run => savedRun(run, { required: false, carried: false, retained: false })), new Map(), NOW).runs;
  assert.equal(back.filter(run => run.status === 'queued').length, 600);
});

test('a continuation whose start is uncertain keeps the rule against a second start', () => {
  const waiting = record({ status: 'queued', scheduled: { at: new Date(NOW).toISOString(), afterRunId: NEXT, resume: 'limit' } });
  const restored = (run: Run, options = {}) => restoreRuns([savedRun(run, { required: false, carried: false, retained: false })], new Map(), NOW, options).runs[0];
  assert.equal(restored({ ...waiting, handedToApp: true }).status, 'cancelled');
  assert.equal(restored({ ...waiting, ownerStopped: true }).status, 'cancelled');
  assert.equal(restored({ ...waiting, status: 'running' }).status, 'error');
  assert.equal(restored(waiting, { afterRetiredStage: true }).status, 'cancelled');
});

// ---- In the run manager ----------------------------------------------------------------------------------------------

type Frames = Record<string, unknown>[];
const says = (text: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture', content: [{ type: 'text', text }] } });
/** The account's limit as Claude Code reports it, and the result of the turn it ended. */
const stopped = (inMs = HOUR): Frames => [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.round((Date.now() + inMs) / 1000), rateLimitType: 'five_hour' } }, failure()];
const finished: Frames = [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, says('done'), { type: 'result', is_error: false, result: 'done' }];
/** A development server the turn leaves running: the owner's run ends, its process is kept. */
const server: Frames = [{ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-fixture', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'cd sample && python3 serve.py', run_in_background: true } }] } },
  { type: 'system', subtype: 'task_started', task_id: 'server', task_type: 'local_bash', tool_use_id: 'tool-1', description: 'serve' }];

/** One Claude conversation; `answers` are the frames each request in turn is answered with, across processes. */
async function fixture(t: TestContext, answers: (Frames | undefined)[], options: { after?: { directory: string; managers: RunManager[] }; session?: Partial<Session> } = {}) {
  const directory = options.after?.directory ?? await mkdtemp(join(tmpdir(), 'tower-limit-')), managers = options.after?.managers ?? [];
  const session: Session = { id: SESSION, nativeId: NATIVE, provider: 'claude', title: 'Fixture', cwd: directory, project: 'fixture', status: 'completed', statusReason: '',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastMessage: '', messageCount: 1, isSubagent: false, resumable: true, ...options.session };
  const asked: { text: string; launch: number }[] = [];
  let launches = 0, say: (frames: Frames) => void = () => {};
  const spawnProcess = () => {
    const launch = ++launches;
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    const emit = (frames: Frames) => { child.stdout.push(frames.map(frame => JSON.stringify({ session_id: NATIVE, ...frame }) + '\n').join('')); };
    const exit = (code = 0) => { if (child.exitCode !== null) return; Object.assign(child, { exitCode: code }); child.emit('close', code, null); };
    let first = true; say = emit;
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, pid: undefined, kill: () => { exit(1); return true; } });
    Object.assign(child, { stdin: new Writable({ write(chunk, _encoding, done) {
      const input = JSON.parse(String(chunk));
      if (input.type === 'control_request') setImmediate(() => emit([{ type: 'control_response', response: { subtype: 'success', request_id: input.request_id } }]));
      else if (input.type === 'user') {
        asked.push({ text: input.message.content.map((block: { text?: string }) => block.text ?? '').join('\n'), launch });
        const answer = answers[asked.length - 1];
        const init = first ? [{ type: 'system', subtype: 'init', permissionMode: 'auto' }] : []; first = false;
        if (answer) setImmediate(() => emit([...init, { type: 'user', isReplay: true, uuid: input.uuid, parent_tool_use_id: null, message: input.message }, ...answer]));
        else setImmediate(() => emit(init));
      }
      done();
    } }) });
    child.stdin.on('finish', () => setImmediate(() => exit()));
    return child;
  };
  const manager = new RunManager({ stateDir: directory, getSession: id => id === SESSION ? session : undefined, refreshSessions: async () => {}, findExecutable: async () => '/fixture/claude',
    pollMs: 10, claudeFinishRecheckMs: 1, spawnProcess });
  managers.push(manager);
  // The folder goes once every manager that used it has closed.
  if (!options.after) t.after(async () => { for (const item of managers) await item.close(); await rm(directory, { recursive: true, force: true }); });
  await manager.start();
  const run = (id: string) => manager.list().find(item => item.id === id);
  const waiting = () => manager.list().filter(item => item.status === 'queued' && item.scheduled?.resume === 'limit');
  return { directory, managers, session, manager, asked, run, waiting, launches: () => launches, /** More from the process started last. */ say: (frames: Frames) => say(frames) };
}

test('a turn the limit ends is an error whose continuation waits, and no watcher sees one without the other', async t => {
  const f = await fixture(t, [stopped(), finished]);
  let orphaned = false;
  f.manager.on('change', () => { const runs = f.manager.list(); if (runs.some(run => run.status === 'error') && !runs.some(run => run.scheduled?.resume === 'limit')) orphaned = true; });
  const first = await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  await until(() => f.run(first.id)?.status === 'error');
  assert.match(f.run(first.id)!.error!, /fixture limit text/);
  const [next] = f.waiting();
  assert.equal(next.prompt, 'fix the build'); assert.equal(next.scheduled?.afterRunId, first.id);
  assert.equal(f.manager.getSession(SESSION)?.scheduledAt, next.scheduled?.at);
  assert.equal(orphaned, false);
  assert.equal(f.manager.hasWorkWithin(5 * 60_000), false, 'a new worker may take over meanwhile');
  const brought = await f.manager.resumeLimited(next.id);
  assert.equal(brought.id, next.id);
  await until(() => f.run(next.id)?.status === 'completed');
  assert.deepEqual(f.asked.map(item => item.text), ['fix the build', 'fix the build']);
  await assert.rejects(f.manager.resumeLimited(next.id), /does not wait for a usage limit/);
  assert.deepEqual(f.waiting(), []);
});

test('the files of a repeated request reach the provider after the wait, through a cleanup and a restart', async t => {
  const f = await fixture(t, [stopped(-HOUR)]);
  await f.manager.enqueue(SESSION, 'read this', { attachments: [{ name: 'log.txt', mimeType: 'text/plain', data: Buffer.from('contents').toString('base64') }] }, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  assert.equal(next.attachments?.length, 1);
  // The reset is past, so only the margin keeps it: the next worker starts after its time.
  await f.manager.close();
  const { runs } = await fixtureDocuments(f.manager);
  assert.equal(runs.length, 2);
  // Its row keeps the time with the files (see `savedLimit`).
  const kept = runs.find(run => run.id === next.id)!.scheduled as unknown as { usageLimit: { files: { at: string } } };
  assert.equal(kept.usageLimit.files.at, next.scheduled!.at);
  kept.usageLimit.files.at = new Date(Date.now() - 48 * HOUR).toISOString();
  await fixtureReplaceRuns(f.manager, runs);
  const later = await fixture(t, [finished], { after: f });
  const store = (later.manager as unknown as { attachments: AttachmentStore; cleanupAttachments(): Promise<void> });
  await store.cleanupAttachments();
  await until(() => later.run(next.id)?.status === 'completed');
  assert.match(later.asked[0].text, /read this/); assert.match(later.asked[0].text, /log\.txt/);
  const path = /(\/\S+log\.txt)/.exec(later.asked[0].text)?.[1];
  assert.equal(await readFile(path!, 'utf8'), 'contents');
});

test('a request the limit ends before it was even answered as accepted keeps its own continuation', async t => {
  const f = await fixture(t, [stopped()]);
  // The request's files are still being kept while its turn already starts and ends.
  const inner = f.manager as unknown as { retainAttachments(run: Run): Promise<void>; pump(): void };
  const retain = inner.retainAttachments.bind(f.manager);
  inner.retainAttachments = async run => { inner.pump(); await until(() => f.waiting()[0]); await retain(run); };
  await f.manager.enqueue(SESSION, 'read this', {}, { origin: owner });
  assert.equal(f.waiting().length, 1);
});

test('a message accepted before the limit leaves the continuation the limit then brings', async t => {
  const f = await fixture(t, [undefined, finished]);
  const first = await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  await until(() => f.asked.length === 1);
  // The next message is saved and its files are still being kept when the running turn meets the limit.
  const inner = f.manager as unknown as { retainAttachments(run: Run): Promise<void> };
  const retain = inner.retainAttachments.bind(f.manager);
  inner.retainAttachments = async run => { f.say(stopped()); await until(() => f.waiting()[0]); await retain(run); };
  const second = await f.manager.enqueue(SESSION, 'and the docs', {}, { origin: owner });
  assert.deepEqual(f.waiting().map(run => run.scheduled?.afterRunId), [first.id], 'both were asked for');
  await until(() => f.run(second.id)?.status === 'completed');
  assert.equal(f.waiting().length, 1);
});

test('the owner\'s next message takes the place of the waiting continuation; work that came by itself does not', async t => {
  const f = await fixture(t, [[says('looking'), ...stopped()], finished, finished]);
  await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  assert.match(next.prompt, /Continue the unfinished work/);
  const other = await f.manager.enqueue(SESSION, 'a thread message', {}, { origin: slack });
  await until(() => f.run(other.id)?.status === 'completed');
  assert.equal(f.run(next.id)?.status, 'queued');
  const message = await f.manager.enqueue(SESSION, 'never mind, do this', {}, { origin: owner });
  assert.equal(f.run(next.id)?.status, 'cancelled');
  await until(() => f.run(message.id)?.status === 'completed');
  assert.equal(f.asked.length, 3);
});

test('a continuation the Codex app already has is under way: a new message goes behind it', async t => {
  const f = await fixture(t, [[says('looking'), ...stopped()], finished]);
  await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  const inner = f.manager as unknown as { runs: Map<string, Run> };
  inner.runs.get(next.id)!.handedToApp = true;
  await f.manager.enqueue(SESSION, 'and the docs', {}, { origin: owner });
  assert.equal(f.run(next.id)?.status, 'queued');
  // The app writes it down as the conversation's latest request, which is no one going on elsewhere.
  f.session.lastRequestAt = new Date(Date.now() + HOUR).toISOString();
  assert.equal((f.manager as unknown as { continuedOutside(run: Run): boolean }).continuedOutside(inner.runs.get(next.id)!), false);
});

test('Tower\'s own turn in between does not count as the owner going on elsewhere; a message outside Tower does', async t => {
  const f = await fixture(t, [stopped(), finished, finished, stopped(), finished]);
  await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  const other = await f.manager.enqueue(SESSION, 'a thread message', {}, { origin: slack });
  await until(() => f.run(other.id)?.status === 'completed');
  f.session.lastRequestAt = f.run(other.id)!.startedAt!;
  await f.manager.resumeLimited(next.id);
  await until(() => f.run(next.id)?.status === 'completed');
  await f.manager.enqueue(SESSION, 'and the docs', {}, { origin: owner });
  const second = await until(() => f.waiting()[0]);
  f.session.lastRequestAt = new Date(Date.now() + 1000).toISOString();
  await f.manager.resumeLimited(second.id);
  await until(() => f.run(second.id)?.status === 'cancelled');
  assert.match(f.run(second.id)!.output, /continued before the scheduled time/);
});

test('another account on this computer starts what waited for the last one\'s limit, for that provider only', async t => {
  const f = await fixture(t, [stopped(), finished]);
  await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  assert.equal(await f.manager.resumeProviderLimits('codex'), 0);
  assert.equal(await f.manager.resumeProviderLimits('claude'), 1);
  await until(() => f.run(next.id)?.status === 'completed');
});

test('a run the owner stops, and the waiting continuation they take back, bring nothing back', async t => {
  const f = await fixture(t, [stopped(), []]);
  const first = await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  await f.manager.cancel(next.id);
  assert.deepEqual([f.run(first.id)?.status, f.run(next.id)?.status, f.run(next.id)?.ownerStopped], ['error', 'cancelled', true]);
  assert.equal(continuedRun(f.manager.list(), f.run(first.id))?.id, first.id, 'the limit is what the work ended with');
  assert.equal(f.launches(), 1);
  const second = await f.manager.enqueue(SESSION, 'and the docs', {}, { origin: owner });
  await until(() => f.asked.length === 2);
  const cancelled = f.manager.cancel(second.id); f.say(stopped()); await cancelled;
  await until(() => f.run(second.id)?.status === 'cancelled');
  await f.manager.enqueue(SESSION, 'something else', {}, { origin: slack }); // Saved after the stopped turn's end.
  assert.deepEqual(f.waiting(), []);
});

test('a process kept for a server takes the continuation as a turn of its own, and only once it is due', async t => {
  const f = await fixture(t, [[...server, ...stopped()], finished]);
  const first = await f.manager.enqueue(SESSION, 'start the server and fix it', {}, { origin: owner });
  await until(() => f.run(first.id)?.status === 'error');
  const [next] = f.waiting();
  assert.ok(next); assert.ok(f.run(first.id)?.backgroundWait, 'its process is kept');
  assert.equal(next.canSteer, false);
  await f.manager.resumeLimited(next.id);
  await until(() => f.run(next.id)?.status === 'completed');
  assert.deepEqual(f.asked.map(item => item.launch), [1, 1], 'no second Claude beside the first');
  assert.equal(f.run(next.id)?.steering, undefined);
});

test('another account leaves a continuation at its time while the process the last account started is kept', async t => {
  const f = await fixture(t, [[...server, ...stopped()], finished]);
  const first = await f.manager.enqueue(SESSION, 'start the server and fix it', {}, { origin: owner });
  const next = await until(() => f.run(first.id)?.status === 'error' && f.waiting()[0]);
  assert.equal(await f.manager.resumeProviderLimits('claude'), 0);
  assert.deepEqual(f.waiting().map(run => [run.id, run.scheduled?.at]), [[next.id, next.scheduled?.at]]);
});

test('a continuation that cannot go into the kept process says what it waits for', async t => {
  const f = await fixture(t, [[...server, ...stopped()]]);
  const first = await f.manager.enqueue(SESSION, 'start the server and fix it', {}, { origin: owner });
  const next = await until(() => f.run(first.id)?.status === 'error' && f.waiting()[0]);
  const owned = (f.manager as unknown as { owned: Map<string, { canAdopt?: () => boolean }> }).owned.get(first.id)!;
  owned.canAdopt = () => false;
  await f.manager.resumeLimited(next.id);
  await until(() => /still runs background work/.test(f.run(next.id)?.output ?? ''));
  assert.equal(f.launches(), 1);
});

test('a permission the owner approves while the limit is waited for goes on with that continuation: the work is carried on once', async t => {
  const f = await fixture(t, [[says('asking'), ...stopped()], finished, finished]);
  const first = await f.manager.enqueue(SESSION, 'deploy it', {}, { origin: owner });
  // Asked for by the turn, so before it ended and its continuation was made.
  const request = { id: NEXT, sessionId: SESSION, runId: first.id, status: 'approved', createdAt: first.createdAt, rule: { kind: 'command' } } as never;
  const next = await until(() => f.waiting()[0]);
  // A thread message is the conversation's latest request since; nothing the owner said replaces the work.
  const other = await f.manager.enqueue(SESSION, 'a thread message', {}, { origin: slack });
  await until(() => f.run(other.id)?.status === 'completed');
  f.session.lastRequestAt = f.run(other.id)!.startedAt!;
  await f.manager.permissionDecision(request, 'The rule was approved.');
  const waiting = f.waiting();
  assert.deepEqual(waiting.map(run => run.id), [next.id]);
  assert.deepEqual(waiting[0].permissionRequestIds, [NEXT]); assert.match(waiting[0].prompt, /usage limit[\s\S]*The rule was approved/);
  assert.equal(waiting[0].scheduled?.at, next.scheduled?.at);
  await f.manager.resumeLimited(next.id);
  await until(() => f.run(next.id)?.status === 'completed');
});

test('while an approved turn still runs, or after it failed, its work is told by the turn itself', async t => {
  const f = await fixture(t, [[], [], [], []]);
  const followed = (id: string) => { const run = f.manager.followed(id)!; assert.deepEqual(run, followedRun(f.manager.list(), id)); return [run.status, run.error?.split('\n')[0]]; };
  const first = await f.manager.enqueue(SESSION, 'deploy it', {}, { origin: owner });
  await until(() => f.asked.length === 1);
  const approve = async (id: string, run: Run) => {
    await f.manager.permissionDecision({ id, sessionId: SESSION, runId: run.id, status: 'approved', createdAt: run.createdAt, rule: { kind: 'command' } } as never, 'The rule was approved.');
    await until(() => f.manager.list().some(item => item.permissionNotice?.targetRunId === run.id && item.steering?.state === 'delivered'));
  };
  await approve(NEXT, first);
  assert.equal(f.run(NEXT)?.status, 'queued');
  assert.deepEqual(followed(first.id), ['running', undefined]);
  const second = await f.manager.enqueue(SESSION, 'and then this', {}, { origin: owner });
  assert.equal(f.run(NEXT)?.status, 'cancelled', 'the newer message takes the continuation\'s place');
  assert.deepEqual(followed(first.id), ['running', undefined]);
  f.say(finished);
  await until(() => f.run(second.id)?.status === 'running');
  assert.deepEqual(followed(first.id), ['completed', undefined]);
  await approve(LAST, second);
  f.say([failure({ result: 'the real failure' })]);
  await until(() => f.run(second.id)?.status === 'error' && f.run(LAST)?.status === 'cancelled');
  assert.deepEqual(followed(second.id), ['error', 'the real failure']);
});

test('the run a continuation waits for stays in the history while newer runs push others out', async t => {
  const f = await fixture(t, [stopped()]);
  const first = await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  await until(() => f.waiting()[0]);
  await crowd(f.manager);
  assert.ok(f.run(first.id), 'its watchers know the work by this record');
  assert.ok(f.manager.list().length <= 102);
});

/** More finished runs of other conversations than the history keeps. */
async function crowd(manager: RunManager): Promise<void> {
  const { runs, owned } = manager as unknown as { runs: Map<string, Run>; owned: Map<string, unknown> };
  await until(() => !owned.size); // A run whose process still closes is kept for that.
  for (let index = 0; index < 120; index++) { const id = `31000000-0000-4000-8000-${String(index).padStart(12, '0')}`; runs.set(id, record({ id, sessionId: 'claude:other', status: 'completed', finishedAt: new Date(Date.now() + index).toISOString() })); }
  (manager as unknown as { changed(): void }).changed();
}

test('whoever still has to report a run keeps what carried its work on as well', async t => {
  const f = await fixture(t, [stopped(), stopped(), finished]);
  const first = await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  f.manager.setRetained(() => [first.id]);
  const next = await until(() => f.waiting()[0]); await f.manager.resumeLimited(next.id);
  const last = await until(() => f.waiting().find(run => run.id !== next.id)); await f.manager.resumeLimited(last.id);
  await until(() => f.run(last.id)?.status === 'completed');
  await crowd(f.manager);
  assert.deepEqual([first, next, last].map(run => f.run(run.id)?.status), ['error', 'error', 'completed']);
  assert.equal(followedRun(f.manager.list(), first.id)?.status, 'completed');
});

test('a message inserted into a turn the limit ended is kept while its work waits, through one limit after another', () => {
  const [first, second, waiting, inserted] = [1, 2, 3, 4].map(index => `90000000-0000-4000-8000-00000000000${index}`) as [string, string, string, string];
  const limit = (afterRunId: string) => ({ at: new Date(NOW + HOUR).toISOString(), afterRunId, resume: 'limit' as const }), at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const runs = [record({ id: first, status: 'error', startedAt: at(0) }), record({ id: inserted, status: 'error', startedAt: at(1), steering: { targetRunId: first, state: 'delivered', requestedAt: at(1), deliveredAt: at(1) } }),
    record({ id: second, status: 'error', startedAt: at(2), scheduled: limit(first) }), record({ id: waiting, status: 'queued', scheduled: limit(second) })];
  assert.deepEqual(continuedForLimit(new Map(runs.map(run => [run.id, run]))).sort(), [first, second, inserted]);
});

test('Tower\'s own turn in between is still known as its own after many other runs', async t => {
  const f = await fixture(t, [stopped(), finished, []]);
  await f.manager.enqueue(SESSION, 'fix the build', {}, { origin: owner });
  const next = await until(() => f.waiting()[0]);
  const other = await f.manager.enqueue(SESSION, 'a thread message', {}, { origin: slack });
  await until(() => f.run(other.id)?.status === 'completed');
  f.session.lastRequestAt = f.run(other.id)!.startedAt!;
  await crowd(f.manager);
  await f.manager.resumeLimited(next.id);
  await until(() => f.run(next.id)?.status !== 'queued');
  assert.equal(f.run(next.id)?.status, 'running');
});

test('dismissing what a chain of limits ended in takes the turns before it along, and nothing else', () => {
  const first = record({ status: 'error' });
  const second = record({ id: NEXT, status: 'error', scheduled: { at: '', afterRunId: RUN, resume: 'limit' } });
  const third = record({ id: LAST, status: 'error', scheduled: { at: '', afterRunId: NEXT, resume: 'limit', limits: 4 } });
  assert.deepEqual(limitedBefore([first, second, third], third).map(run => run.id), [NEXT, RUN]);
  const inserted = record({ id: '30000000-0000-4000-8000-0000000000a4', status: 'error', steering: { targetRunId: RUN, state: 'delivered', requestedAt: '', deliveredAt: '' } });
  assert.deepEqual(limitedBefore([first, inserted, second], second).map(run => run.id), [RUN, inserted.id], 'with what was inserted into them');
  assert.deepEqual(limitedBefore([first, second], first), []);
  assert.deepEqual(limitedBefore([third], third), []);
  assert.deepEqual(limitedBefore([first], record({ id: NEXT, status: 'error', scheduled: { at: '', afterRunId: RUN, resume: 'update' } })), []);
});
