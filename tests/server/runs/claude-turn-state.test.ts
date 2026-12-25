import assert from 'node:assert/strict';
import test from 'node:test';
import { BackgroundTaskTracker } from '../../../server/runs/background-tasks.js';
import { awaitsAnswer, dueTimes, reduceClaudeTurn, servedRun, startedTurn, takesNextRun, turnError, turnUnderWay, type Facts, type TurnEffect, type TurnEvent, type TurnTimer } from '../../../server/runs/claude-turn-state.js';
import type { Run } from '../../../shared/types.js';

const MS = { grace: 250, followUp: 60_000, waitMax: 7_200_000 };
class BrokenRule extends Error {}

/**
 * One random order of what can happen to a Claude process, played on the reducer alone. The made-up outside keeps its own
 * account of what was sent, what each run still waits for and whether it failed, and checks every decision against it.
 * Then everything outside calms down (requests are answered, saves end, timers run out), and the run must have ended,
 * and the process with it unless something goes on running in it for ever.
 */
function walk(seed: number): void {
  const random = (count: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % count; };
  const path: string[] = [];
  const rule = (holds: unknown, broken: string): void => { if (!holds) throw new BrokenRule(`${broken}\n  after: ${path.join(', ')}`); };

  let now = 1_000_000, ids = 0;
  const tasks = new BackgroundTaskTracker({ now: () => now });
  /** The next run in a process is of the same origin; the owner's may be sent by the master, who reads the result. */
  const newRun = (origin: Run['origin']): Run => ({ id: `run-${++ids}`, status: 'running', output: '', origin, ...(origin?.kind === 'owner' && !random(3) ? { sender: 'master' } : {}) } as Run);
  const owners = (run: Run): boolean => run.origin?.kind === 'owner' && !run.sender;
  let state = startedTurn(newRun(random(4) ? { kind: 'owner' } : { kind: 'trigger', triggerId: 'daily' }));

  // The account the outside keeps.
  /** What runs, and for which run; none, once that has ended or for work Claude started by itself. */
  const running = new Map<string, { run?: Run; service: boolean }>();
  const waitsFor = (run: Run): boolean => [...running.values()].some(task => task.run === run && (!task.service || !owners(run)));
  /** Sent to Claude and neither taken nor lost: a message for the run it works on, or the next run's. */
  let message: 'inserted' | { previous: Run } | undefined;
  /** The notice Tower handed over and Claude has not taken. */
  let notice: string | undefined;
  /** Claude has not taken the launch prompt; `notices`: it works on what an earlier process left. */
  let launch = 'waiting' as 'waiting' | 'notices' | 'taken';
  let working = true, input = 'open' as 'open' | 'closed', saving = false, gone = false, stopping = false;
  /** The owner answered a request, and the answer is not written yet. */
  let answering = false;
  /** The process reported an error of its own, which nothing undoes. */
  let faulty = false;
  /** Whose turn failed, and no message sent since was taken. */
  const failed = new Set<Run>(), ended = new Set<Run>(), limits = new Map<Run, number>();
  const facts = (): Facts => ({ now, tasks, sending: Boolean(message) || answering, gone, signalled: false, newId: () => `notice-${++ids}`, ms: MS });

  /** Tower lets a run go, answered or failed. */
  const ends = (run: Run): void => {
    rule(run.status === 'running', 'A stopped run ends again');
    rule(!working, 'A run ends while a turn is under way');
    rule(!message, 'A run ends while a message sent to Claude is not taken');
    rule(!answering, 'A run ends while the owner\'s answer is being written');
    rule(!notice || state.limitPassed || faulty, 'A run ends while Claude has not taken Tower\'s notice');
  };
  const endsWell = (run: Run, unread: number): void => {
    rule(!failed.has(run) && !faulty, 'A run that failed ends as answered');
    rule(!saving, 'A run ends as answered before its conversation\'s identity is saved');
    rule(!run.approvals, 'A run ends as answered while the owner is asked');
    if (state.limitPassed) rule(owners(run), 'A run others read ends as answered though its work did not end in time');
    else rule(!waitsFor(run) && !unread, 'A run ends as answered before its work has ended and Claude knows');
  };
  /** `before`: the notices Claude had not taken when the event came, and what earlier runs had left. */
  const check = (effect: TurnEffect, event: TurnEvent, effects: TurnEffect[], before: { unread: number; left: number }): void => {
    const run = 'run' in effect ? effect.run : servedRun(state), stops = effects.some(({ do: does }) => does === 'stop');
    switch (effect.do) {
      case 'wait':
        if (effect.wait && run!.status === 'running') rule(waitsFor(run!) || before.unread || notice, 'A run waits for nothing');
        if (effect.wait) run!.backgroundWait = { since: '', ...effect.wait }; else delete run!.backgroundWait;
        break;
      case 'turn': if (effect.idle === false) rule(working && !tasks.unreadCount, 'A turn begins without the notices Claude takes with it'); break;
      case 'hand over':
        rule(input === 'open' && !notice && !working, 'A notice is handed over at the wrong time');
        rule(!servedRun(state)!.approvals, 'A notice is handed over while the owner is asked');
        notice = effect.id;
        break;
      case 'leave': delete run!.approvals; notice = undefined; break;
      case 'answered':
        rule(!ended.has(run!), 'A run ends twice');
        ends(run!);
        rule(!tasks.runningCount && !state.failure, 'What a run leaves behind is taken for the next one\'s');
        if (!owners(run!)) rule(before.left || !waitsFor(run!), 'Work of a run others read goes on after it');
        if (!effect.error) endsWell(run!, before.unread);
        else if (!failed.has(run!) && !faulty) rule(state.limitPassed, 'A run fails for no reason');
        run!.status = effect.error ? 'error' : 'completed';
        if (effect.left) run!.backgroundWait = { since: '', ...effect.left }; else delete run!.backgroundWait;
        ended.add(run!);
        for (const task of running.values()) if (task.run === run) delete task.run;
        break;
      case 'close input':
        rule(input === 'open', 'The input is closed twice');
        rule(stops || !tasks.runningCount && !tasks.detachedCount, 'The input is closed over background work');
        input = 'closed';
        if (run) ends(run);
        if (run && !turnError(state) && !stops) endsWell(run, before.unread);
        break;
      case 'stop':
        rule(event.type === 'broken' || !owners(run!), 'The owner\'s background work is ended with their run');
        stopping = true;
        break;
    }
  };
  const send = (event: TurnEvent, step?: string): void => {
    if (step) path.push(step);
    const before = state, waiting = { unread: tasks.unreadCount, left: tasks.detachedCount }, next = reduceClaudeTurn(state, event, facts());
    state = next.state;
    for (const effect of next.effects) {
      if (before.ended) rule(effect.do === 'stop' || effect.do === 'leave', `Something is done after the process ended: ${effect.do}`);
      check(effect, event, next.effects, waiting);
    }
    const { phase, last } = state, run = servedRun(state), due = dueTimes(state), isDue = Object.values(due).some(at => at !== undefined);
    rule(turnUnderWay(state) === working, 'Whether a turn is under way is lost');
    if (run) rule(last === run, 'The process is held under another run than the one it serves');
    if (last !== before.last) rule(!before.last.backgroundWait, 'A run still shows the work of a process that serves another');
    if (state.limitPassed) rule(limits.has(last), 'A run is said to have waited too long that did not wait');
    if (run) rule(!failed.has(run) || turnError(state), 'A run\'s failure is forgotten');
    if (run && !faulty) rule(failed.has(run) || !turnError(state), 'A run keeps a failure though Claude took a message since');
    if (!run) rule(!state.failure, 'A failure stays with the process once its run has ended');
    if (awaitsAnswer(state)) rule(run?.approvals && !working && input === 'open', 'A turn under way is taken for one that only a request holds');
    if (working || input === 'closed' || state.ended) rule(!isDue, 'Something is due while a turn is under way or after the end');
    if (working && run) rule(!run.backgroundWait, 'A run shows as waiting while Claude works on it');
    if (event.type !== 'due') rule(due.grace === undefined || due.grace === (dueTimes(before).grace ?? now + MS.grace), 'A grace starts anew');
    if (run && due.limit !== undefined) {
      const first = limits.get(run) ?? due.limit;
      rule(due.limit <= first || now >= first, 'The limit of a run\'s wait moves');
      limits.set(run, first);
    }
    // Nothing looks again at a process that is gone while its output is open: known, see the replays marked suspicious.
    if (gone || stopping || state.ended || message || answering) return;
    if (phase.at === 'over' && run?.status === 'running') {
      rule(isDue || !faulty && (saving || run.approvals), 'A run whose turn is over has nothing that will end it');
      if (failed.has(run) && !faulty) rule(due.grace || notice, 'A failed run waits for its background work');
      else if (!faulty && tasks.unreadCount && !notice) rule(due.notice, 'Nobody will tell Claude what it did not take');
    }
    if (phase.at === 'kept') {
      rule(isDue || running.size, 'A kept process has nothing that will end it');
      rule(!tasks.runningCount, 'Work Claude started by itself is taken for the next run\'s');
      rule((last.backgroundWait?.work ?? 0) === tasks.detachedWorkCount, 'A kept process does not show the work it runs');
    }
  };

  // What Claude writes.
  const speaks = (): void => { working = true; send({ type: 'turn' }, 'Claude speaks'); tasks.observeReply(`reply-${++ids}`); };
  const result = (error: boolean): void => {
    const run = servedRun(state);
    path.push(error ? 'a failure' : 'a result');
    if (launch === 'notices') { launch = 'waiting'; send({ type: 'result', ...(error ? { error: { text: 'It failed.' } } : {}) }); return; }
    launch = 'taken'; working = false;
    if (error && run) failed.add(run);
    send({ type: 'result', ...(error && run ? { error: { text: 'It failed.' } } : {}) });
  };
  const taskStarts = (): void => {
    const id = `task-${++ids}`, service = !random(3), run = servedRun(state);
    path.push(`${service ? 'a server' : 'an agent'} starts (${id})`);
    if (service) tasks.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `call-${id}`, name: 'Bash', input: { command: 'npm run dev' } }] } });
    running.set(id, { ...(run ? { run } : {}), service });
    if (tasks.observe({ type: 'system', subtype: 'task_started', task_id: id, task_type: service ? 'local_bash' : 'local_agent', tool_use_id: `call-${id}`,
      ...(random(5) || service ? {} : { owned_by_subagent: true }) })) send({ type: 'work changed' });
  };
  const taskEnds = (id: string | undefined): void => {
    if (launch !== 'taken') launch = 'notices';
    send({ type: 'task notice' }, id ? `${id} ends` : 'a task of an earlier process ends');
    if (id) running.delete(id);
    if (tasks.observe({ type: 'system', subtype: 'task_notification', task_id: id ?? 'earlier', status: 'completed' })) send({ type: 'work changed' });
  };
  const promptTaken = (): void => { launch = 'taken'; send({ type: 'prompt taken' }, 'Claude takes the prompt'); };
  const noticeTaken = (): void => { const id = notice!; working = true; notice = undefined; send({ type: 'turn' }, 'Claude takes Tower\'s notice'); send({ type: 'notice taken', id }); };
  const messageTaken = (): void => {
    const run = servedRun(state);
    working = true; message = undefined;
    if (run) failed.delete(run);
    send({ type: 'message taken' }, 'Claude takes the message'); send({ type: 'settled' });
  };
  const answerWritten = (): void => { answering = false; send({ type: 'settled' }, 'the answer is written'); };
  // What else happens to the process.
  const messageLost = (): void => {
    const lost = message!, run = servedRun(state);
    path.push('the message is lost');
    message = undefined;
    if (lost === 'inserted') { send({ type: 'settled' }); return; }
    run!.status = 'error'; ended.add(run!);
    for (const task of running.values()) if (task.run === run) delete task.run;
    send({ type: 'returned', previous: lost.previous });
    rule(!run!.approvals && state.last === lost.previous, 'A run whose message was lost keeps the process');
  };
  const saveEnds = (well: boolean): void => {
    saving = false;
    if (!well) { faulty = true; send({ type: 'broken', text: 'Not saved.', stop: true }, 'the save is refused'); }
    send({ type: 'saved' }, 'the save ends');
  };
  const breaks = (): void => { faulty = true; send({ type: 'broken', text: 'Broken.', stop: false }, 'the process reports an error'); };
  const nextRun = (): void => {
    const previous = state.last, run = newRun(previous.origin);
    rule(!faulty && !message && !gone, 'The next run goes into a process that cannot take it');
    send({ type: 'adopted', run }, 'the next run goes in');
    message = { previous };
  };
  const timerRunsOut = (): boolean => {
    const first = (Object.entries(dueTimes(state)) as [TurnTimer, number | undefined][]).filter(([, at]) => at !== undefined).sort((a, b) => a[1]! - b[1]!)[0];
    if (!first) return false;
    now = Math.max(now, first[1]!);
    send({ type: 'due', timer: first[0] }, `the time for "${first[0]}" is up`);
    return true;
  };
  const processEnds = (): void => {
    gone = true;
    send({ type: 'ended' }, 'the process ends');
    const run = servedRun(state);
    if (run?.status === 'running' && (failed.has(run) || faulty)) rule(turnError(state), 'The process ends without the run\'s failure');
  };

  for (let step = 3 + random(14); step > 0 && !state.ended; step--) {
    const run = servedRun(state), served = run?.status === 'running' && input === 'open' ? run : undefined;
    const possible: (() => void)[] = [speaks, () => result(false), () => result(false), () => result(!random(2)), taskStarts, taskStarts, () => taskEnds(undefined), timerRunsOut, timerRunsOut, timerRunsOut,
      () => { now += 100 + random(20_000); }];
    if (running.size) possible.push(() => taskEnds([...running.keys()][random(running.size)]), () => taskEnds([...running.keys()][0]));
    if (launch !== 'taken') possible.push(promptTaken);
    if (notice) possible.push(noticeTaken, noticeTaken);
    if (message) { possible.push(messageTaken, messageTaken); if (!working) possible.push(messageLost); }
    else if (served) possible.push(() => { path.push('a message is inserted'); message = 'inserted'; });
    if (takesNextRun(state, gone)) possible.push(nextRun, nextRun, nextRun);
    if (served) possible.push(() => {
      if (!served.approvals) { path.push('an agent asks'); served.approvals = [{ id: 'ask' } as never]; return; }
      delete served.approvals;
      if (random(3)) { path.push('the owner answers'); answering = true; } else send({ type: 'settled' }, 'Claude takes its request back');
    });
    if (answering) possible.push(answerWritten, answerWritten);
    if (saving) possible.push(() => saveEnds(Boolean(random(3))), () => saveEnds(true));
    else if (step > 8 && served && !random(4)) possible.push(() => { saving = true; send({ type: 'saving' }, 'the identity is being saved'); });
    if (!random(12)) possible.push(breaks);
    if (!random(20)) possible.push(() => { path.push('the process is gone, its output open'); gone = true; });
    if (!random(20)) possible.push(processEnds);
    if (served && !random(20)) possible.push(() => { path.push('the owner stops the run'); served.status = 'cancelled'; stopping = true; message = undefined; answering = false; });
    possible[random(possible.length)]();
  }

  // Tasks end, or go on for ever; Claude still takes what it is handed, or no longer does.
  const tasksEnd = random(2), takes = random(2);
  path.push(`then everything calms down${tasksEnd ? '' : ', but the tasks go on'}`);
  for (let left = 60; !state.ended; left--) {
    rule(left, 'The process never ends');
    const run = servedRun(state);
    if (run?.approvals) { delete run.approvals; answering = true; }
    if (gone || stopping || input === 'closed') processEnds();
    else if (saving) saveEnds(true);
    else if (answering) answerWritten();
    else if (message) { if (takes || working) messageTaken(); else messageLost(); }
    else if (working) result(false);
    else if (tasksEnd && running.size) taskEnds([...running.keys()][0]);
    else if (notice && takes) noticeTaken();
    else if (!timerRunsOut()) { rule(!run, 'A run never ends'); rule(running.size, 'A kept process never ends'); break; }
  }
  if (saving) saveEnds(!random(2));
}

test('whatever the order of events, a run ends once, for the right reason, and nothing is left waiting', () => {
  let shortest: BrokenRule | undefined;
  for (let seed = 1; seed <= 40_000; seed++) {
    try { walk(seed); } catch (error) {
      if (!(error instanceof BrokenRule)) throw error;
      if (!shortest || error.message.length < shortest.message.length) shortest = error;
    }
  }
  assert.equal(shortest?.message, undefined);
});
