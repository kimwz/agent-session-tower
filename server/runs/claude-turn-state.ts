import type { Run } from '../../shared/types.js';
import type { BackgroundTaskTracker, FinishedTask } from './background-tasks.js';
import type { LimitStop } from './limit-resume.js';

// When a Claude turn is over, and the run it answers with it. Claude reports a turn's end with a result, but background
// work the turn started keeps running in the same process, and Claude takes each notice of it in a follow-up turn. So
// the process's input stays open while such work runs, and a run stays until what it waits for has ended and Claude has
// taken the notices. `reduceClaudeTurn` decides all of it, from one event at a time; it does no input or output and
// starts no timer. claude-turn.ts turns Claude's lines, the saves and the timers into events and does the effects.

/** Why a turn failed; `limit`: the usage limit ended it. */
export interface TurnError { readonly text: string; readonly limit?: LimitStop }

/** A run while the process serves it: what is kept here ends with it, whatever way it ends. */
interface Served {
  readonly run: Run;
  /** When its wait for background work ends at the latest; its follow-up turns do not move it. */
  readonly deadline?: number;
  /** Tower handed Claude a notice itself, as the message with this ID, and Claude has not taken it. */
  readonly notice?: string;
}
/** What a run still waited for at the limit of its wait: its background work, or Claude taking the notice of work that has ended. */
export type LimitPassed = 'work' | 'notice';

/**
 * What can be due while no turn is under way: the end of the grace after a turn, Tower handing over (or letting go) a
 * notice Claude did not take, and the limit of a run's wait.
 */
export const TURN_TIMERS = ['grace', 'notice', 'limit'] as const;
export type TurnTimer = (typeof TURN_TIMERS)[number];
export type Due = { readonly [T in TurnTimer]?: number };

type Phase =
  /**
   * A turn is under way; without a run, one Claude began by itself in a kept process. `prompt`: Claude has not taken the
   * launch prompt, the first message it replays, as it takes stdin in order (it does not replay the notices it takes by
   * itself). A process that resumes a conversation may first take the notices of background work its predecessor left,
   * in a turn of its own that reports a result before Claude takes the prompt ('after notices'). That result is not the
   * run's: closing input there left Claude working on the prompt with no way to insert messages, and killing its
   * background work 10 minutes after its last turn.
   */
  | { readonly at: 'working'; readonly served?: Served; readonly prompt?: 'waiting' | 'after notices' }
  /** A kept process was given the next run's message and has not taken it. */
  | { readonly at: 'handed'; readonly served: Served }
  /**
   * The run's turn is over, answered or failed. The run is once nothing holds it: `waiting`, for its background work. An
   * answered one is held by a request the owner has not answered, too, and by the save of a new conversation's identity.
   */
  | { readonly at: 'over'; readonly served: Served; readonly due: Due; readonly waiting?: true }
  /** No run is served: the process runs on for background work no run waits for. */
  | { readonly at: 'kept'; readonly due: Due }
  /** Tower closed the input, so only the exit is left; Claude may still be `speaking`. */
  | { readonly at: 'closed'; readonly served?: Served; readonly speaking?: boolean };

export interface TurnState {
  readonly phase: Phase;
  /** The run served now or last: the process is held under it, and the process's end is reported for it. */
  readonly last: Run;
  /** Why the run's turn failed. A turn Claude then begins by itself does not undo it; another message it takes for the run does. */
  readonly failure?: TurnError;
  /** What broke the process itself (its input or output, a save, another conversation), which nothing undoes. */
  readonly fault?: string;
  /** A new conversation's identity is being saved: no run of it may succeed before that is durable. */
  readonly saving?: boolean;
  /** The run's wait passed its limit. */
  readonly limitPassed?: LimitPassed;
  /** The process's output has closed: its end is reported as things are now, and nothing more is due. */
  readonly ended?: boolean;
}

export type TurnEvent =
  /** The main conversation says something, or takes a notice: a turn is under way. */
  | { type: 'turn' }
  /** Claude takes a message sent into the conversation, for the run it goes on with or as the next run's. */
  | { type: 'message taken' }
  | { type: 'prompt taken' } | { type: 'notice taken'; id: string }
  /** A task has ended, whichever process started it. */
  | { type: 'task notice' }
  /** The background work Claude follows here changed. */
  | { type: 'work changed' }
  | { type: 'result'; error?: TurnError }
  /** Something sent to Claude arrived or was lost, or a request of its was answered or taken back. */
  | { type: 'settled' }
  | { type: 'due'; timer: TurnTimer }
  /** A new conversation's identity is being saved; `saved` also follows a save that failed (after its `broken`). */
  | { type: 'saving' } | { type: 'saved' }
  /** The process cannot go on; `stop`: Tower ends it. */
  | { type: 'broken'; text: string; stop: boolean }
  /** A kept process gets the next run; it never took that run's message, and `previous` was its last one after all. */
  | { type: 'adopted'; run: Run } | { type: 'returned'; previous: Run }
  | { type: 'ended' };

export type TurnEffect =
  | { do: 'note'; run: Run; text: string }
  /** What the run, or the process kept after it, waits for now; nothing, without `wait`. */
  | { do: 'wait'; run: Run; wait?: { tasks: number; work?: number } }
  /** A turn is under way, or none (`idle`). `fresh`: what was shown before it belongs to another turn. */
  | { do: 'turn'; idle?: boolean; fresh?: true }
  | { do: 'hand over'; id: string; finished: readonly FinishedTask[] }
  /**
   * The process serves this run no more. Agents may still be asking in it: nobody can answer them there, and unanswered
   * they would hold back the requests of the next run in this process.
   */
  | { do: 'leave'; run: Run }
  /**
   * The run ends at its answer while the process stays for background work (`left`) no run waits for any more. It keeps
   * showing that work while its process is kept, so its conversation counts as in use (retention).
   */
  | { do: 'answered'; run: Run; error?: TurnError; left?: { tasks: number; work: number } }
  | { do: 'close input' } | { do: 'stop' };

/** What a turn is judged by besides its own state, read when the event comes. */
export interface Facts {
  readonly now: number;
  /** Follows Claude's tasks; the reducer tells it which ones no run waits for any more and which notices were taken. */
  readonly tasks: BackgroundTaskTracker;
  /** Something sent to Claude is still on its way: a message it has neither taken nor lost, or an answer being written. */
  readonly sending: boolean;
  /** The process has an exit code, or was ended by a signal; its output may still be open. */
  readonly gone: boolean; readonly signalled: boolean;
  newId(): string;
  /** `grace`: task bookends can follow a result, even in the next stdout chunk, so a turn's end is judged once more this much later. */
  readonly ms: { readonly grace: number; readonly followUp: number; readonly waitMax: number };
}

export const startedTurn = (run: Run): TurnState => ({ phase: { at: 'working', served: { run }, prompt: 'waiting' }, last: run });
export const servedRun = ({ phase }: TurnState): Run | undefined => 'served' in phase ? phase.served?.run : undefined;
export const turnUnderWay = ({ phase }: TurnState): boolean => phase.at === 'working' || (phase.at === 'closed' && Boolean(phase.speaking));
export const dueTimes = ({ phase, ended }: TurnState): Due => !ended && 'due' in phase ? phase.due : {};
/** Why the run fails, unless something changes. */
export const turnError = ({ failure, fault }: Pick<TurnState, 'failure' | 'fault'>): TurnError | undefined => fault === undefined ? failure : { text: fault, limit: failure?.limit };
/** The same turn on other objects of its runs. */
export const withRuns = (state: TurnState, other: (run: Run) => Run): TurnState => {
  const { phase, last } = state;
  return { ...state, last: other(last), phase: 'served' in phase && phase.served ? { ...phase, served: { ...phase.served, run: other(phase.served.run) } } as Phase : phase };
};
/** Whether the process may take the conversation's next run now; one that broke never does, its message would be lost. */
export const takesNextRun = (state: TurnState, gone: boolean): boolean => state.phase.at === 'kept' && state.fault === undefined && !state.ended && !gone;
/** Whether the turn under way only takes the notices an earlier process left: what it reports is not the run's. */
export const takesEarlierNotices = ({ phase }: TurnState): boolean => phase.at === 'working' && phase.prompt === 'after notices';
/** Whether the run's turn is over and the owner is still asked something: Claude may take no message before the answer. */
export const awaitsAnswer = ({ phase }: TurnState): boolean => phase.at === 'over' && Boolean(phase.served.run.approvals?.length);

/**
 * Whoever reads a run's result as "done" (an agent, a master, a trigger, Slack) also waits for the long-lived services it
 * started. The owner reads the conversation: a dev server keeps running after the owner's run, which ends.
 */
const waitsForServices = (run: Run): boolean => run.origin?.kind !== 'owner' || run.sender === 'master' || Boolean(run.delegation);
const backgroundTasks = (count: number): string => `${count} background task${count === 1 ? '' : 's'}`;

/** What one event changes, and what is to be done about it, in this order. */
export function reduceClaudeTurn(state: TurnState, event: TurnEvent, facts: Facts): { state: TurnState; effects: TurnEffect[] } {
  const { now, tasks, ms } = facts;
  const effects: TurnEffect[] = [];
  let { phase, last, failure, fault, saving, limitPassed, ended } = state;

  /** What keeps a run open after its turn. A failed one waits for no work, only for the notice Tower sent it. */
  const holding = ({ run, notice }: Served): number =>
    fault !== undefined ? 0 : (failure ? 0 : tasks.holding(waitsForServices(run)) + tasks.unreadCount) + (notice ? 1 : 0);

  const close = (): void => {
    phase = { at: 'closed', ...('served' in phase ? { served: phase.served } : {}) };
    effects.push({ do: 'close input' });
  };

  /** No run is served any more; what failed ended with the one that was. */
  const keep = (): void => {
    failure = undefined;
    phase = { at: 'kept', due: {} };
    judge();
  };
  const release = ({ run }: Served, why?: TurnError): void => {
    tasks.detach();
    const count = tasks.detachedCount;
    effects.push({ do: 'leave', run });
    if (count) effects.push({ do: 'note', run, text: `\n[Tower] ${why ? 'Stopped waiting' : 'Turn finished'}; ${backgroundTasks(count)} keep${count === 1 ? 's' : ''} running in this conversation's Claude process.\n` });
    effects.push({ do: 'answered', run, ...(why ? { error: why } : {}), ...(count ? { left: { tasks: count, work: tasks.detachedWorkCount } } : {}) });
    keep();
  };

  /** What the process waits for next, once no turn is under way. A stopped run waits for nothing but the exit. */
  const judge = (): void => {
    if (ended || facts.sending) return;
    if (phase.at === 'kept') judgeKept(phase.due);
    else if (phase.at === 'over' && phase.served.run.status === 'running') judgeOver(phase);
  };
  /** A kept process ends once nothing it runs is left: its input closes, as at any turn's end. */
  const judgeKept = (due: Due): void => {
    // Work started in a turn Claude began by itself belongs to no run either.
    tasks.detach();
    if (!tasks.detachedCount) { phase = { at: 'kept', due: { ...due, grace: due.grace ?? now + ms.grace } }; return; }
    effects.push({ do: 'wait', run: last, wait: { tasks: tasks.detachedCount, work: tasks.detachedWorkCount } });
    phase = { at: 'kept', due: { ...due, grace: undefined, ...(tasks.detachedUnreadCount ? { notice: due.notice ?? now + ms.followUp } : {}) } };
  };
  const judgeOver = (over: Extract<Phase, { at: 'over' }>): void => {
    const { served, due } = over;
    if (!holding(served)) { phase = { ...over, due: { ...due, grace: due.grace ?? now + ms.grace } }; return; }
    const waiting = failure ? 0 : tasks.holding(waitsForServices(served.run)), deadline = served.deadline ?? now + ms.waitMax;
    if (!over.waiting) effects.push({ do: 'note', run: served.run, text: waiting ? `\n[Tower] Waiting for ${backgroundTasks(waiting)} before this turn ends.\n`
      : '\n[Tower] Waiting for Claude to take the finished background work.\n' });
    effects.push({ do: 'wait', run: served.run, wait: { tasks: waiting } });
    phase = { ...over, served: { ...served, deadline }, waiting: true, due: {
      notice: due.notice ?? (tasks.unreadCount ? now + ms.followUp : undefined), limit: due.limit ?? Math.max(now, deadline) } };
  };

  /** The grace after a turn is over. What it must not cut off is looked at once for an answered and a failed one; its end judges again. */
  const graceOver = (): void => {
    if (facts.sending) return;
    if (phase.at === 'kept') {
      if (tasks.detachedCount) { judge(); return; }
      effects.push({ do: 'wait', run: last });
      close();
      return;
    }
    if (phase.at !== 'over' || phase.served.run.status !== 'running') return;
    const { served } = phase, { run } = served, why = turnError({ failure, fault });
    if (holding(served)) { judge(); return; }
    // A request is the owner's to answer, though nothing the run waits for asks it: an agent an earlier run left, or a
    // teammate. And a run succeeds only once a new conversation's identity is saved, as at an exit.
    if (!why && (facts.gone || run.approvals?.length || saving)) return;
    // Claude does not end while background work runs. What a run others read started ends with its failed turn; the
    // owner's, services no run waits for and what an earlier run left go on, and the process is kept for them.
    if (!tasks.runningCount && !tasks.detachedCount) { effects.push({ do: 'wait', run }); close(); }
    else if (why && waitsForServices(run) && !tasks.detachedCount) { close(); effects.push({ do: 'stop' }); }
    else release(served, why);
  };

  /** Claude normally takes a finished task's notice by itself. If it has not, Tower hands it over as a message. */
  const noticeDue = (): void => {
    if (facts.gone) return;
    // Nobody waits for a kept process's work: a notice Claude did not take by now is let go.
    if (phase.at === 'kept') { tasks.dropDetachedUnread(); judge(); return; }
    if (phase.at !== 'over' || phase.served.run.status !== 'running') return;
    const { served, due } = phase, { run } = served;
    if (run.approvals?.length) { phase = { ...phase, due: { ...due, notice: now + ms.followUp } }; return; }
    if (served.notice) { effects.push({ do: 'note', run, text: '\n[Tower] Claude has not answered the background work notice yet.\n' }); return; }
    const finished = tasks.takeUnread();
    if (!finished.length) { judge(); return; }
    const notice = facts.newId();
    effects.push({ do: 'note', run, text: '\n[Tower] Background work finished; asking Claude to continue.\n' }, { do: 'hand over', id: notice, finished });
    phase = { ...phase, served: { ...served, notice }, due: { ...due, notice: now + ms.followUp } };
  };

  const limitDue = (): void => {
    if (phase.at !== 'over' || facts.gone || phase.served.run.status !== 'running') return;
    const { served, due } = phase, { run } = served;
    // What is on its way to Claude is not answered yet: the turn it joins must not end before Claude takes it.
    if (run.approvals?.length || facts.sending) { phase = { ...phase, due: { ...due, limit: now + ms.followUp } }; return; }
    limitPassed = !failure && tasks.holding(waitsForServices(run)) ? 'work' : 'notice';
    const work = limitPassed === 'work', minutes = Math.round(ms.waitMax / 60_000);
    const passed = `\n[Tower] ${work ? `Background work was still running after ${minutes} minutes` : `Claude has not taken the finished background work after ${minutes} minutes`};`;
    // Work an earlier run left (the owner's server) is not this run's to end.
    if (waitsForServices(run) && !tasks.detachedCount) {
      // Its result is read as the work's end, and no later run of its origin could take the process (a trigger's next
      // event is another origin), so the work ends with it, as the owner's Stop does. Closing input alone no longer
      // ends Claude while background work runs.
      effects.push({ do: 'note', run, text: `${passed} ending the turn${work ? ' and its work' : ''}.\n` });
      close();
      effects.push({ do: 'stop' });
      return;
    }
    effects.push({ do: 'note', run, text: `${passed} the turn ends${work ? ' and the work keeps running' : ''}.\n` });
    // The owner's answered turn ends as such, its process kept, still working (see projectSessionStates). It fails
    // instead on an error, before a new conversation's identity is saved, once a signal ended the process, and for a
    // run others read (it got here only because an earlier run's server keeps the process).
    release(served, turnError({ failure, fault }) ?? (saving || facts.signalled || waitsForServices(run)
      ? { text: work ? `The turn answered, but its background work did not finish within the ${minutes} minutes Tower waits; it keeps running in this conversation.`
        : `The turn answered, but Claude did not take the results of its finished background work within the ${minutes} minutes Tower waits.` } : undefined));
  };

  switch (event.type) {
    case 'message taken':
      // What it says from here on answers the run. A turn it begins by itself answers nothing the run asked.
      failure = undefined;
      // falls through
    case 'turn':
      if (turnUnderWay(state)) break;
      if ('served' in phase && phase.served) effects.push({ do: 'wait', run: phase.served.run });
      phase = phase.at === 'closed' ? { ...phase, speaking: true } : { at: 'working', ...('served' in phase ? { served: phase.served } : {}) };
      // Claude takes every notice queued by then with it.
      tasks.observeTurnStart();
      effects.push({ do: 'turn', idle: false, fresh: true });
      break;
    case 'prompt taken':
      if (phase.at === 'working') phase = { ...phase, prompt: undefined };
      break;
    case 'task notice':
      if (phase.at === 'working' && phase.prompt) phase = { ...phase, prompt: 'after notices' };
      break;
    case 'notice taken':
      if ('served' in phase && phase.served?.notice === event.id) phase = { ...phase, served: { ...phase.served, notice: undefined } };
      break;
    case 'result':
      if (takesEarlierNotices(state)) {
        // The run's own turn comes next, with input still open. A result after it with no new notice is the run's own,
        // even if Claude never replayed the prompt.
        phase = { at: 'working', ...('served' in phase ? { served: phase.served } : {}), prompt: 'waiting' };
        tasks.observeTurnStart();
        effects.push({ do: 'turn', fresh: true }, { do: 'note', run: last, text: '\n[Tower] Claude first took notices its previous process left; this request comes next.\n' });
        break;
      }
      // A turn Claude started by itself in a kept process has no run to fail.
      if ('served' in phase && phase.served) failure = event.error ?? (failure && { text: failure.text });
      effects.push({ do: 'turn', idle: true });
      if (phase.at === 'closed') phase = { ...phase, speaking: false };
      else if (phase.at === 'working' || phase.at === 'handed') phase = phase.served ? { at: 'over', served: phase.served, due: {} } : { at: 'kept', due: {} };
      judge();
      break;
    case 'work changed':
      if (!('served' in phase && phase.served)) {
        // Also work Claude starts in a turn of its own (detached only once that turn ends), so its conversation shows as
        // busy while it runs. Started after the run ended with nothing left, it keeps the process from then on.
        const work = tasks.detachedWorkCount + tasks.holding(false);
        if (last.backgroundWait || work) effects.push({ do: 'wait', run: last, wait: { tasks: tasks.detachedCount + tasks.runningCount, work } });
      }
      judge();
      break;
    case 'settled': judge(); break;
    case 'due':
      if (!('due' in phase)) break;
      phase = { ...phase, due: { ...phase.due, [event.timer]: undefined } };
      if (event.timer === 'grace') graceOver();
      else if (event.timer === 'notice') noticeDue();
      else limitDue();
      break;
    case 'saving': saving = true; break;
    case 'saved': saving = false; judge(); break;
    case 'broken':
      fault = event.text;
      // Nothing holds a run any more once it cannot be answered or told; what Tower ends is judged at its exit.
      if (event.stop) effects.push({ do: 'stop' }); else judge();
      break;
    case 'adopted':
      effects.push({ do: 'wait', run: last }, { do: 'turn', fresh: true });
      phase = { at: 'handed', served: { run: event.run } };
      last = event.run; limitPassed = undefined;
      break;
    case 'returned':
      effects.push({ do: 'leave', run: last });
      last = event.previous;
      keep();
      break;
    case 'ended': ended = true; break;
  }
  return { state: { phase, last, failure, fault, saving, limitPassed, ended }, effects };
}
