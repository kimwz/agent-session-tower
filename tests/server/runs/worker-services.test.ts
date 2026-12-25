import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { leaving, SERVICE_NAMES, WorkerServices, type Exit, type HoldReason, type ServiceName } from '../../../server/runs/worker-services.js';

type Calls = string[];
/** Stands in for any service: writes down what is called on it, at any depth (`automation.transient`). */
function recorder(calls: Calls, answers: Record<string, () => unknown> = {}, path = ''): never {
  return new Proxy(() => undefined, {
    get: (_, key) => key === 'then' ? undefined : recorder(calls, answers, path ? `${path}.${String(key)}` : String(key)),
    apply: (_target, _this, args: unknown[]) => { calls.push(args.length ? `${path}(${args.join()})` : path); return answers[path]?.(); },
  }) as never;
}
const settled = () => new Promise(resolve => setImmediate(resolve));

interface Row {
  /** `reason: hold / release`; a service that lists no reason goes on while it holds. */
  startup?: string; storage?: string; waiting?: string; overdue?: string; intake?: string; settling?: string; leaving?: string;
  /** What each exit asks: `ordinary / handoff / forced / storage`, or one question for all four. */
  busy?: string; flush?: string; close?: string;
}
/**
 * What the worker does with every service when it starts, loses its storage, hands over or closes: the table of the
 * lists worker.ts once held by hand. A new service states here which of them concern it. Why one differs from its
 * neighbours is said beside its declaration (worker-services.ts).
 */
const TABLE: Record<ServiceName, Row> = {
  runs: { startup: 'holdStorage / releaseStorage', storage: 'holdStorage pauseAttachmentCleanup / releaseStorage resumeAttachmentCleanup', intake: 'holdGoalFollowing(true) / holdGoalFollowing(false)', settling: 'pauseAttachmentCleanup / resumeAttachmentCleanup', leaving: 'pauseAttachmentCleanup / resumeAttachmentCleanup', flush: 'flushState' },
  autoPrompts: { startup: 'holdStorage / releaseStorage', storage: 'holdStorage pauseAttachmentCleanup / releaseStorage resumeAttachmentCleanup', settling: 'pauseAttachmentCleanup / resumeAttachmentCleanup', leaving: 'pauseAttachmentCleanup / resumeAttachmentCleanup', flush: 'flush' },
  ledger: { flush: 'flush' },
  // While it started, a held worker once waited for whole conversations (`inFlight`): with one unfinished it never handed over.
  github: { storage: 'hold / release', intake: 'hold / release', leaving: 'pause / resume', busy: 'inFlight / automation.transient / automation.transient / automation.transient', flush: 'flush', close: 'close' },
  slack: { storage: 'holdNewWork / releaseNewWork', intake: 'holdNewWork / releaseNewWork', leaving: 'pause / resume', busy: 'hasInFlight / hasTransient / hasTransient / hasTransient', flush: 'flush', close: 'close' },
  publicAgents: { storage: 'hold / release', intake: 'hold / release', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close flush' },
  skills: { storage: 'pause / resume', waiting: 'pause / resume', intake: 'pause / resume', settling: 'pause / resume', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close flush' },
  restoredSkills: { busy: 'inFlight' },
  tasks: { storage: 'pause / resume', waiting: 'pause / resume', intake: 'pause / resume', settling: 'pause / resume', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close' },
  // The storage retry once released it although nothing had held it for the storage.
  compactions: { intake: 'hold / release', leaving: 'pause / resume', busy: 'inFlight / inFlight / creating / inFlight', flush: 'flush', close: 'close' },
  // While a turn is what the worker waits for, its commands go on; see WorkerHandover.
  permissions: { storage: 'pauseForStorage / resume', overdue: 'holdCommands / releaseCommands', leaving: 'pause / resume', flush: 'flush', close: 'close flush' },
  runner: { storage: 'holdStorage / releaseStorage', overdue: 'holdCommands / releaseCommands', busy: 'inFlight / inFlight / inFlight / active', close: 'flush' },
  reviewer: { startup: 'hold / release', storage: 'hold / release', intake: 'hold / release', settling: 'hold / release', leaving: 'hold flush / release', busy: 'inFlight', close: 'close flush' },
  worktrees: { storage: 'pause / resume', intake: 'pause / resume', settling: 'pause flush / resume', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close flush' },
  triggers: { storage: 'hold / release', intake: 'hold / release', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close settle' },
  secrets: { overdue: 'holdCommands / releaseCommands', leaving: 'pause / resume', busy: 'inFlight', flush: 'flush', close: 'close' },
  tools: { settling: 'pause / resume', leaving: 'pause / resume', busy: 'busy', close: 'stop' },
  notices: { storage: 'pause / resume', leaving: 'pause / resume', busy: 'inFlight', close: 'close' },
  temporary: { storage: 'quiesce / resume', settling: 'quiesce / resume', leaving: 'quiesce / resume', busy: 'inFlight', close: 'close' },
  retention: { storage: 'quiesce / resume', settling: 'quiesce / resume', leaving: 'quiesce / resume', busy: 'inFlight', close: 'stop' },
  receipts: { settling: 'hold / release', leaving: 'hold / release', close: 'stop' },
};
const REASONS: HoldReason[] = ['startup', 'storage', 'waiting', 'overdue', 'intake', 'settling', 'leaving'];

/** The service alone in a worker that serves, with what it was called so far forgotten. */
function serving(name: ServiceName, answers?: Record<string, () => unknown>) {
  const calls: Calls = [], services = new WorkerServices();
  services.add(name, recorder(calls, answers));
  services.release('startup');
  const taken = () => calls.splice(0).join(' ');
  taken();
  return { services, taken };
}

for (const name of SERVICE_NAMES) test(`what the worker does with its ${name}`, async () => {
  const row: Row = {};
  for (const reason of REASONS) {
    const { services, taken } = serving(name);
    if (reason === 'leaving') await services.pause(); else await services.hold(reason);
    const held = taken();
    services.release(reason);
    const released = taken();
    if (held || released) row[reason] = `${held} / ${released}`;
  }
  const asked = (['ordinary', 'handoff', 'forced', 'storage'] as Exit[]).map(exit => { const { services, taken } = serving(name); services.busy(exit); return taken(); });
  if (asked.some(Boolean)) row.busy = new Set(asked).size === 1 ? asked[0] : asked.join(' / ');
  for (const moment of ['flush', 'close'] as const) {
    const { services, taken } = serving(name);
    await services[moment]();
    const called = taken();
    if (called) row[moment] = called;
  }
  assert.deepEqual(row, TABLE[name]);
});

test('the worker adds every service there is', async () => {
  const source = await readFile(new URL('../../../server/runs/worker.ts', import.meta.url), 'utf8');
  const added = [...source.matchAll(/services\.add\('(\w+)'/g)].map(match => match[1]);
  assert.deepEqual([...added].sort(), [...SERVICE_NAMES].sort());
});

test('services start again in the order they are declared, and stop in the reverse one', async () => {
  const calls: Calls = [], services = new WorkerServices();
  const add = (name: ServiceName) => services.add(name, new Proxy({}, { get: (_, key) => () => { calls.push(`${name}.${String(key)}`); } }) as never);
  for (const name of ['reviewer', 'triggers', 'permissions', 'slack'] as const) add(name);
  services.release('startup');
  calls.length = 0;
  await services.pause();
  assert.deepEqual(calls.splice(0), ['triggers.pause', 'reviewer.hold', 'reviewer.flush', 'permissions.pause', 'slack.pause'], 'a review under way still writes its decision');
  services.release('leaving');
  assert.deepEqual(calls.splice(0), ['slack.resume', 'permissions.resume', 'reviewer.release', 'triggers.resume']);
  await services.close();
  assert.deepEqual(calls, ['triggers.close', 'triggers.settle', 'reviewer.close', 'reviewer.flush', 'permissions.close', 'permissions.flush', 'slack.close']);
});

test('what may take longer than a write ends before a handover takes the tools from the turns; then only saving is left', async () => {
  const calls: Calls = [], ends: Record<string, () => void> = {};
  /** Under way at first, and over by a second look. */
  const slow = (name: string) => () => { calls.push(name); return ends[name] ? undefined : new Promise<void>(resolve => { ends[name] = resolve; }); };
  const services = new WorkerServices();
  services.add('runs', { pauseAttachmentCleanup: slow('sweep'), resumeAttachmentCleanup: () => {}, releaseStorage: () => {}, holdStorage: () => {}, flushState: async () => { calls.push('runs saved'); } } as never);
  services.add('receipts', { hold: slow('receipts'), release: () => { calls.push('receipts again'); } } as never);
  services.release('startup');
  calls.length = 0;
  const steps = leaving({ services, sessions: { quiesce: slow('scan') as () => Promise<void>, stop: () => {} }, runs: {} as never, autoPrompts: {} as never, stopTimers: () => {}, show: () => { calls.push('sessions again'); } });
  let settledAll = false;
  const settling = steps.settle().then(() => { settledAll = true; });
  assert.deepEqual(calls.splice(0), ['sweep', 'receipts', 'scan'], 'none begins once the step has');
  ends.scan!(); ends.sweep!();
  await settled();
  assert.equal(settledAll, false);
  ends.receipts!();
  await settling;
  await steps.quiesce();
  assert.deepEqual(calls.splice(0), ['receipts', 'sweep', 'runs saved'], 'the sessions are neither read nor waited for again');
  steps.resume();
  assert.deepEqual(calls.splice(0), ['sessions again', 'receipts again']);
});

test('a service added while something holds its kind is held at once', () => {
  const calls: Calls = [], services = new WorkerServices();
  void services.hold('storage'); void services.hold('intake');
  services.add('skills', recorder(calls)); services.add('secrets', recorder(calls)); services.add('reviewer', recorder(calls));
  assert.deepEqual(new Set(calls), new Set(['pause', 'hold']), 'skills and the reviewer; keys are used on');
  calls.length = 0;
  services.release('storage');
  assert.deepEqual(calls, [], 'the intake is still held');
  services.release('intake');
  assert.deepEqual(calls, ['resume'], 'the reviewer waits for the end of the start');
  services.release('startup');
  assert.deepEqual(calls, ['resume', 'release']);
});

// An intake held for six hours, or by the owner's "update now", stays held until the worker leaves or the update gives up.
const ONE_SWITCH = ['skills', 'tasks', 'worktrees', 'reviewer'] as const;
for (const name of ONE_SWITCH) test(`a handover that fails does not start the ${name} again while the intake is held`, async () => {
  const { services, taken } = serving(name);
  void services.hold('intake');
  await services.pause();
  taken();
  services.release('leaving');
  assert.equal(taken(), '');
  services.release('intake');
  assert.match(taken(), /^(resume|release)$/);
});

for (const name of [...ONE_SWITCH, 'slack', 'github', 'publicAgents', 'triggers'] as const) test(`a storage retry does not start the ${name} again while the intake is held, nor the end of the intake hold while storage is`, async () => {
  const { services, taken } = serving(name);
  for (const [first, second] of [['storage', 'intake'], ['intake', 'storage']] as const) {
    void services.hold('intake'); void services.hold('storage');
    taken();
    services.release(first);
    assert.equal(taken(), '', first);
    services.release(second);
    assert.match(taken(), /^(resume|release|releaseNewWork)$/, second);
  }
});

for (const name of ['slack', 'github', 'publicAgents', 'triggers', 'secrets', 'tools', 'compactions'] as const) test(`${name} stopped by a handover that failed while storage was held start again with the owner’s retry`, async () => {
  const { services, taken } = serving(name);
  void services.hold('storage');
  await services.pause();
  taken();
  services.release('leaving');
  assert.equal(taken(), '', 'nothing starts on a held storage');
  services.release('storage');
  assert.match(taken(), /\bresume$/);
});

test('a service that cannot start again is reported and tried with the next release; the others start', async t => {
  const report = t.mock.method(console, 'error', () => {});
  let refuses = true;
  const calls: Calls = [], services = new WorkerServices();
  services.add('github', recorder(calls, { resume: () => refuses ? Promise.reject(new Error('fixture gate held')) : undefined }));
  services.add('triggers', recorder(calls));
  services.release('startup');
  await services.pause();
  calls.length = 0;
  services.release('leaving');
  await settled();
  assert.deepEqual(calls.splice(0), ['resume', 'resume']);
  assert.equal(report.mock.callCount(), 1);
  assert.match(String(report.mock.calls[0]!.arguments[0]), /github did not start again/);
  refuses = false;
  await services.hold('storage');
  calls.length = 0;
  services.release('storage');
  assert.deepEqual(calls.sort(), ['release', 'release', 'resume'], 'both take new work again, and GitHub goes on');
});

test('a storage hold waits for what is under way and never fails; a handover that cannot stop a service is the caller’s', async t => {
  const report = t.mock.method(console, 'error', () => {});
  const failing = { quiesce: () => Promise.reject(new Error('fixture cycle failed')) };
  let end!: () => void;
  const { services } = serving('retention', { quiesce: () => new Promise<void>(resolve => { end = resolve; }) });
  let held = false;
  const hold = services.hold('storage').then(() => { held = true; });
  await settled();
  assert.equal(held, false);
  end(); await hold;
  const temporary = serving('temporary', failing);
  await temporary.services.hold('storage');
  assert.equal(report.mock.callCount(), 1);
  await assert.rejects(serving('temporary', failing).services.pause(), /fixture cycle failed/);
});
