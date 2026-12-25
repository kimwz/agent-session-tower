import { existsSync } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Run } from '../../../shared/types.js';
import { readHandoff } from '../../../server/runs/handoff.js';
import { WorkerHandover } from '../../../server/runs/worker-handover.js';
import type { RunnerHostOptions } from '../../../server/runs/worker-host.js';
import type { Exit } from '../../../server/runs/worker-services.js';
import { removeTemporaryFixture, temporaryFixture } from '../../helpers/temporary.js';
import { settle, until } from '../../helpers/until.ts';

/** What a worker that leaves goes through, in order: every step before the record is undone when a later one fails. */
const STEPS = ['hold starts', 'work settles', 'hold tools', 'tools settled', 'pause turns', 'pause services', 'close storage'];
const MINUTE = 60_000;

/** A worker's handover with everything around it written down in `calls`, and as busy as `state` says. */
async function fixture(t: TestContext, options: Partial<RunnerHostOptions> = {}) {
  const directory = await realpath(await temporaryFixture('tower-handover-'));
  const runtime = join(directory, 'runner-runtime');
  await mkdir(runtime, { recursive: true });
  t.after(() => removeTemporaryFixture(directory));
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const reports = t.mock.method(console, 'error', () => {});
  const calls: string[] = [];
  /** `fail`: the step that fails; `during`: what happens while a step runs; `settled`: whether the tool calls under way end in time. */
  const state = { ownsWork: false, busy: [] as Exit[], requests: 0, settled: true, settleMs: 0, pauseMs: 0, routing: false, everyTurn: undefined as boolean | undefined, jobs: [] as { status: string }[], runs: [] as Partial<Run>[],
    dueSoon: false, storage: true, fail: undefined as string | undefined, during: {} as Record<string, () => unknown> };
  const step = async (name: string) => {
    calls.push(name);
    await state.during[name]?.();
    if (state.fail === name) throw new Error(`fixture: ${name} failed`);
  };
  const runs = {
    busy: () => state.ownsWork || state.runs.some(run => run.status === 'running'),
    ownsWork: () => state.ownsWork,
    outlives: () => !state.ownsWork,
    list: () => state.runs,
    hasWorkWithin: () => state.dueSoon,
    beginUpdateDrain: (deadline: number) => { calls.push(deadline > clock ? 'wrap up' : 'hold starts'); state.during['hold starts']?.(); if (state.fail === 'hold starts') throw new Error('fixture: hold starts failed'); },
    endUpdateDrain: () => { calls.push('starts again'); },
    awaitEveryTurn: (awaited: boolean) => { state.everyTurn = awaited; },
    driveUpdateDrain: () => {},
    serveTools: async (port: number | null) => { if (port === null) await step('hold tools'); else calls.push(`tools at ${port}`); },
    pauseTurns: (ms: number) => { state.pauseMs = ms; return step('pause turns'); },
    resumeTurns: () => { calls.push('turns again'); },
    pauseAttachmentCleanup: async () => {},
  };
  let successors = 0, changes = 0;
  const handover = new WorkerHandover({
    stateDir: directory, runs, sessions: {}, autoPrompts: { busy: () => state.routing, list: () => state.jobs, pauseAttachmentCleanup: async () => {} },
    storage: () => ({ admissionOpen: state.storage }),
    busy: (exit: Exit) => state.busy.includes(exit), hold: (reason: string) => { calls.push(`hold ${reason}`); }, release: (reason: string) => { calls.push(`release ${reason}`); },
    settle: () => step('work settles'), quiesce: () => step('pause services'), resume: () => { calls.push('services again'); }, closeStorage: () => step('close storage'),
    startSuccessor: () => { successors++; }, onHandedOff: () => { calls.push('handed off'); }, ...options,
  } as unknown as RunnerHostOptions, {
    instance: 'this-worker', runtime, stateDir: directory, pending: () => state.requests, lastRequest: () => clock, changed: () => { changes++; },
    toolPort: () => 4100, toolsSettled: async ms => { state.settleMs = ms; await step('tools settled'); return state.settled; },
    shut: () => step('shut'),
  });
  const command = { execPath: '/fixture/node', args: ['/fixture/tower.mjs', '--runner-worker', directory] };
  return { handover, state, calls, reports, runtime, command, successors: () => successors,
    ask: (how?: unknown) => handover.request(command, how),
    /** What was called since the last look. */
    taken: () => calls.splice(0),
    /** How often pages were told that something changed. */
    changes: () => changes,
    pass: (ms: number) => { clock += ms; } };
}

test('a worker whose turns go on without it leaves at once: starts, tools, turns, services, storage, successor', async t => {
  const f = await fixture(t);
  f.state.runs = [{ id: 'hosted', status: 'running', approvals: [{ id: 'a' }] as never }, { id: 'over', status: 'completed' }];
  f.state.dueSoon = true;
  f.state.jobs = [{ status: 'queued' }];
  f.ask();
  await f.handover.attempt();
  assert.deepEqual(f.taken(), [...STEPS, 'close storage', 'shut', 'handed off'], 'waiting approvals, queued messages and jobs are the next worker’s');
  assert.equal(f.successors(), 1);
  const record = await readHandoff(f.runtime);
  assert.deepEqual([record?.previous, record?.turns], ['this-worker', ['hosted']], 'the next worker is left the running one');
});

test('it waits for what ends with it, and stops nothing meanwhile', async t => {
  const f = await fixture(t);
  f.ask();
  for (const [name, set, clear] of [
    ['a direct or Codex turn', () => { f.state.ownsWork = true; }, () => { f.state.ownsWork = false; }],
    ['a prompt being routed', () => { f.state.routing = true; }, () => { f.state.routing = false; }],
    ['a command an agent waits for', () => { f.state.busy = ['handoff']; }, () => { f.state.busy = []; }],
    ['a request or tool call being answered', () => { f.state.requests = 1; }, () => { f.state.requests = 0; }],
  ] as const) {
    set();
    await f.handover.attempt();
    assert.deepEqual(f.taken().filter(call => !/^(hold|release) waiting$/.test(call)), [], name);
    clear();
  }
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
});

test('a restore waits for everything, as its worker starts from other settings', async t => {
  const f = await fixture(t);
  f.ask({ patient: true });
  for (const [name, set, clear] of [
    ['a turn that would go on', () => { f.state.runs = [{ id: 'hosted', status: 'running' }]; }, () => { f.state.runs = []; }],
    ['a conversation of a coordinator', () => { f.state.busy = ['ordinary']; }, () => { f.state.busy = []; }],
    ['a queued job', () => { f.state.jobs = [{ status: 'queued' }]; }, () => { f.state.jobs = [{ status: 'completed' }]; }],
    ['work due soon', () => { f.state.dueSoon = true; }, () => { f.state.dueSoon = false; }],
  ] as const) {
    set();
    await f.handover.attempt();
    assert.deepEqual(f.taken(), [], name);
    clear();
  }
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
});

test('what a restore waits for is waited for too when an update is asked for before or after it; only "update now" leaves at once', async t => {
  for (const order of [[{ patient: true }, undefined], [undefined, { patient: true }], [undefined, { patient: true }, undefined]]) {
    const f = await fixture(t);
    f.state.runs = [{ id: 'hosted', status: 'running' }];
    for (const how of order) f.ask(how);
    await f.handover.attempt();
    assert.equal(f.successors(), 0, 'a turn that would go on still goes by the settings from before');
    f.pass(10 * MINUTE);
    await f.handover.attempt();
    assert.deepEqual(f.taken(), [], 'it may need its commands to end');
    f.state.runs = [];
    await f.handover.attempt();
    assert.equal(f.successors(), 1);
  }
  const f = await fixture(t);
  f.state.runs = [{ id: 'hosted', status: 'running' }];
  f.ask({ patient: true });
  f.handover.force(f.command, { deadlineMs: MINUTE });
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
});

test('a restore whose own request never arrived is waited for all the same; "update now" leaves at once', async t => {
  let waits = true;
  const f = await fixture(t, { restoreWaits: () => waits });
  f.state.runs = [{ id: 'hosted', status: 'running' }];
  f.ask();
  await f.handover.attempt();
  assert.equal(f.successors(), 0, 'a turn that would go on still goes by the settings from before');
  waits = false;
  await f.handover.attempt();
  assert.equal(f.successors(), 1, 'the restore was withdrawn');

  const forced = await fixture(t, { restoreWaits: () => true });
  forced.state.runs = [{ id: 'hosted', status: 'running' }];
  forced.handover.force(forced.command, { deadlineMs: MINUTE });
  await forced.handover.attempt();
  assert.equal(forced.successors(), 1);
});

test('the turns are told whether those that would go on are waited for too, as a goal then gives way', async t => {
  const f = await fixture(t), told = async () => { await f.handover.attempt(); return f.state.everyTurn; };
  f.state.runs = [{ id: 'hosted', status: 'running' }];
  f.state.busy = ['handoff'];
  f.ask();
  assert.equal(await told(), false, 'an update leaves them running');
  f.state.storage = false;
  assert.equal(await told(), true, 'with its storage held a worker leaves none');
  f.state.storage = true;
  assert.equal(await told(), false);
  f.ask({ patient: true });
  assert.equal(await told(), true, 'after a restore they go by other settings');
  f.handover.force(f.command, { deadlineMs: MINUTE });
  assert.equal(await told(), false);
});

test('a worker with its storage held stops no starts: it starts nothing', async t => {
  const f = await fixture(t);
  f.state.storage = false;
  f.ask();
  f.state.runs = [{ id: 'one', status: 'running' }];
  await f.handover.attempt();
  assert.deepEqual(f.taken().filter(call => !/^(hold|release) waiting$/.test(call)), []);
  f.state.runs = [];
  await f.handover.attempt();
  assert.deepEqual(f.taken().slice(0, 6), STEPS.slice(1));
  assert.equal((await readHandoff(f.runtime))?.storageTransition, true);
});

/** What goes on again when a step fails: the services, and the rest last stopped first. */
const AGAIN = ['services again', 'turns again', 'tools at 4100', 'starts again'];
const WITHOUT_TOOLS = ['services again', 'tools at 4100', 'starts again'];
const FAILURES: Record<string, string[]> = {
  'hold starts': ['services again', 'starts again'],
  'work settles': ['services again', 'starts again'],
  'hold tools': WITHOUT_TOOLS,
  'tools settled': WITHOUT_TOOLS,
  'pause turns': AGAIN,
  'pause services': AGAIN,
  'the record': AGAIN,
  'close storage': AGAIN,
  // Closing lets the services go on by itself as well, which an idle worker needs.
  shut: ['services again', ...AGAIN],
};
for (const [failing, again] of Object.entries(FAILURES)) test(`a handover that fails at "${failing}" leaves the same worker in service, and is tried again`, async t => {
  const f = await fixture(t);
  f.ask();
  if (failing === 'the record') f.state.during['pause services'] = () => rm(f.runtime, { recursive: true });
  else f.state.fail = failing;
  await f.handover.attempt();
  const calls = f.taken();
  assert.deepEqual(calls.slice(failing === 'the record' ? 6 : calls.lastIndexOf(failing) + 1), again);
  assert.equal(await readHandoff(f.runtime), undefined, 'later refusals are not taken for a change of workers');
  assert.deepEqual([f.handover.draining, f.handover.closing, f.successors()], [false, false, 0], 'requests are taken again');
  assert.equal(f.reports.mock.callCount(), 1, 'said once');
  await f.handover.attempt();
  assert.deepEqual(f.taken(), [], 'not again right away');
  f.state.fail = undefined; f.state.during = {};
  await mkdir(f.runtime, { recursive: true });
  f.pass(MINUTE);
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
  assert.equal(existsSync(join(f.runtime, 'handoff.json')), true);
});

test('a tool call that does not end in time keeps the worker, and the held calls reach it again', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.settled = false;
  await f.handover.attempt();
  assert.deepEqual(f.taken(), [...STEPS.slice(0, 4), ...WITHOUT_TOOLS]);
  assert.equal(f.reports.mock.callCount(), 0, 'nothing failed');
  f.state.settled = true;
  await f.handover.attempt();
  assert.deepEqual(f.taken(), [], 'the turns have their tools for a while');
  f.pass(MINUTE / 2);
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
});

test('a handover that gives up kept the turns without tools for ten seconds at most, whatever it waited for', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  f.ask();
  f.state.during['hold tools'] = () => { clock += 3000; };
  f.state.during['tools settled'] = () => { clock += 6000; f.state.requests = 1; };
  const leaving = f.handover.attempt();
  await settle(() => f.handover.draining);
  assert.equal(f.state.settleMs, 7000, 'what is left of the ten seconds');
  assert.equal(f.calls.includes('tools at 4100'), false);
  clock += 1000;
  await leaving;
  assert.deepEqual(f.taken(), [...STEPS.slice(0, 4), ...WITHOUT_TOOLS]);
});

test('the turns may take only what the tools left of those ten seconds', async t => {
  const f = await fixture(t);
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  f.ask();
  f.state.during['tools settled'] = () => { clock += 8000; };
  await f.handover.attempt();
  assert.deepEqual([f.state.pauseMs, f.successors()], [2000, 1]);
});

test('a review or cleanup that began while the last tool calls ended is not waited for with the turns paused', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.during['tools settled'] = () => { f.state.busy = ['handoff']; };
  await f.handover.attempt();
  assert.deepEqual(f.taken(), [...STEPS.slice(0, 4), ...WITHOUT_TOOLS]);
  assert.equal(f.handover.draining, false);
  f.state.during = {}; f.state.busy = [];
  await f.handover.attempt();
  assert.equal(f.successors(), 1, 'at the next look');
});

test('what may take seconds ends while the turns still have their tools; what began meanwhile keeps the worker, a request does not', async t => {
  const f = await fixture(t);
  f.ask();
  let end!: () => void;
  f.state.during['work settles'] = () => new Promise<void>(resolve => { end = resolve; });
  const leaving = f.handover.attempt();
  await settle();
  assert.deepEqual(f.taken(), STEPS.slice(0, 2), 'no tool call is held, and no turn paused');
  f.state.busy = ['handoff'];
  end();
  await leaving;
  assert.deepEqual(f.taken(), ['services again', 'starts again'], 'the turns were never without their tools');
  f.state.busy = [];
  f.state.during = { 'work settles': () => { f.state.requests = 1; }, 'tools settled': () => { f.state.requests = 0; } };
  await f.handover.attempt();
  assert.equal(f.successors(), 1, 'whoever waited for the same scan is answered as it ends');
});

test('requests are taken until the tool calls are over, since those ask back; then nothing new is, and the accepted ones are answered', async t => {
  const f = await fixture(t);
  f.ask();
  const taken: Record<string, boolean> = {};
  let answer!: () => void;
  for (const step of STEPS) f.state.during[step] = () => { taken[step] = !f.handover.draining; };
  f.state.during['tools settled'] = () => { taken['tools settled'] = !f.handover.draining; f.state.requests = 1; answer = () => { f.state.requests = 0; }; };
  const leaving = f.handover.attempt();
  await until(() => f.handover.draining);
  await settle();
  assert.deepEqual(f.calls, STEPS.slice(0, 4), 'the turns go on while a request is being answered');
  answer();
  await leaving;
  assert.deepEqual(taken, { 'hold starts': true, 'work settles': true, 'hold tools': true, 'tools settled': true, 'pause turns': false, 'pause services': false, 'close storage': false });
  assert.equal(f.successors(), 1);
});

test('work that started while the services paused keeps the worker', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.during['pause services'] = () => { f.state.routing = true; };
  await f.handover.attempt();
  assert.deepEqual(f.taken().slice(6), AGAIN);
  assert.equal(f.successors(), 0);
  f.state.during = {}; f.state.routing = false;
  await f.handover.attempt();
  assert.equal(f.successors(), 1, 'at the next look');
});

test('"update now" said while the worker is about to leave goes on when it stays after all', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.settled = false;
  f.state.during['tools settled'] = () => { f.handover.force(f.command, { deadlineMs: MINUTE }); };
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold starts', 'work settles', 'hold tools', 'tools settled', 'hold intake', 'wrap up', 'services again', 'tools at 4100'], 'its own hold of the starts stays');
  f.state.during = {}; f.state.settled = true;
  f.pass(MINUTE / 2);
  await f.handover.attempt();
  assert.deepEqual(f.taken().slice(0, 3), STEPS.slice(1, 4));
  assert.equal(f.successors(), 1);
});

test('what follows on by itself waits while the worker does, and after ten minutes commands too, unless a turn is what it waits for', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.busy = ['handoff'];
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold waiting']);
  f.pass(10 * MINUTE - 1);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), []);
  f.pass(1);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold overdue']);
  // Holding would not hasten a turn that ends with the worker, and would refuse it its own commands.
  f.state.ownsWork = true; f.state.runs = [{ id: 'codex', status: 'running' }];
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['release waiting', 'release overdue'], 'from its first look on');
  f.state.ownsWork = false; f.state.runs = [];
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold waiting', 'hold overdue']);
  // One that is started to go on without the worker is over with that in seconds; anything longer is waited for as a turn is.
  f.state.ownsWork = true;
  await f.handover.attempt();
  assert.deepEqual(f.taken(), []);
  f.pass(MINUTE);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['release waiting', 'release overdue']);
});

test('a turn that starts before the worker tries again has its commands at once', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.busy = ['handoff'];
  await f.handover.attempt();
  f.pass(10 * MINUTE);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold waiting', 'hold overdue']);
  f.state.busy = []; f.state.settled = false;
  await f.handover.attempt();
  f.taken();
  f.state.ownsWork = true; f.state.runs = [{ id: 'codex', status: 'running' }];
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['release waiting', 'release overdue']);
});

test('an update is told to be held up for a turn that ends with the worker, and for anything else after a minute', async t => {
  const f = await fixture(t);
  f.pass(MINUTE);
  assert.equal(f.handover.heldUp(), false, 'nobody asked');
  f.ask();
  f.state.busy = ['handoff'];
  await f.handover.attempt();
  assert.equal(f.handover.heldUp(), false, 'a change of workers takes seconds');
  f.pass(MINUTE - 1);
  assert.equal(f.handover.heldUp(), false);
  f.pass(1);
  assert.deepEqual([f.handover.heldUp(), f.handover.endingTurns()], [true, 0], 'by a command, though no turn keeps it');
  const turn = await fixture(t);
  turn.ask();
  turn.state.ownsWork = true; turn.state.runs = [{ id: 'codex', status: 'running' }];
  assert.equal(turn.handover.heldUp(), true, 'which may take hours');
});

test('pages are told as an update gets held up, though nothing but time has passed, and as it no longer is', async t => {
  const f = await fixture(t);
  f.ask();
  f.state.busy = ['handoff'];
  await f.handover.attempt();
  f.pass(MINUTE - 1);
  await f.handover.attempt();
  assert.equal(f.changes(), 0);
  f.pass(1);
  await f.handover.attempt();
  assert.equal(f.changes(), 1);
  await f.handover.attempt();
  assert.equal(f.changes(), 1, 'once');
  const turn = await fixture(t);
  turn.ask();
  turn.state.ownsWork = true; turn.state.runs = [{ id: 'codex', status: 'running' }];
  await turn.handover.attempt();
  turn.state.runs = [];
  await turn.handover.attempt();
  assert.equal(turn.changes(), 2);
});

test('a restore holds nothing back, however long it waits', async t => {
  const f = await fixture(t);
  f.ask({ patient: true });
  f.state.busy = ['ordinary'];
  await f.handover.attempt();
  f.pass(7 * 60 * MINUTE);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), []);
});

test('an update asked for now that could not switch lets everything go on, commands too', async t => {
  const f = await fixture(t);
  f.handover.force(f.command, { deadlineMs: 0 });
  f.state.busy = ['forced', 'handoff'];
  await f.handover.attempt();
  f.pass(10 * MINUTE);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['hold intake', 'hold starts', 'hold waiting', 'hold overdue']);
  f.pass(10 * MINUTE);
  await f.handover.attempt();
  assert.deepEqual(f.taken(), ['starts again', 'release intake', 'release overdue']);
});

test('an idle worker does not close while it is about to leave', async t => {
  const f = await fixture(t, { onIdle: () => { throw new Error('closed idle'); }, idleMs: 0 });
  f.ask();
  f.state.during['tools settled'] = () => { f.handover.closeIdle(); };
  await f.handover.attempt();
  assert.equal(f.successors(), 1);
});
