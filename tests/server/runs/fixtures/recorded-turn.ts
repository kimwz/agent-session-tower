import assert from 'node:assert/strict';
import { ClaudeControl } from '../../../../server/runs/claude-control.js';
import { ClaudeTasks } from '../../../../server/runs/claude-tasks.js';
import type { ClaudeTurn } from '../../../../server/runs/claude-turn.js';
import type { TurnExit, TurnHost } from '../../../../server/runs/turn-host.js';
import type { StepRequest } from '../../../../server/turns/host.js';
import type { JournalEntry, JournalItem, Step, StepPart } from '../../../../server/turns/journal.js';
import type { OpenPipe } from '../../../../server/turns/pipe.js';
import type { Run } from '../../../../shared/types.js';

// ---- What a turn is, as text -----------------------------------------------------------------------------------------

/** What only a turn that lives, or one being rebuilt, has. Everything else must come out of its journal, a field somebody adds later as well. */
const LIVING = new Set(['lives', 'pipe', 'host', 'config', 'told', 'paused', 'timers', 'saving', 'report', 'finish', 'done', 'answers', 'deliveries']);
/** What a turn changes in its runs, with what it judges them by. */
const OF_A_RUN = ['id', 'status', 'output', 'replies', 'repliesTrimmed', 'approvals', 'backgroundWait', 'denied', 'contextUsage'] as const;
const isRun = (value: object): value is Run => 'sessionId' in value && 'status' in value && 'output' in value;

function plain(value: unknown): unknown {
  if (typeof value === 'function') return 'function';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(plain);
  if (value instanceof Map) return [...value].map(([key, item]) => [key, plain(item)]);
  if (value instanceof Set) return [...value];
  if (isRun(value)) return Object.fromEntries(OF_A_RUN.map(field => [field, value[field]]));
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
    // The journal has a request once it is sent. One that is not is sent by nobody else (see ClaudeTurn.goOn).
    value instanceof ClaudeControl && name === 'input' ? Boolean(item) : value instanceof ClaudeTasks && name === 'stops' ? undefined : plain(item)]));
}
/** The runs a turn holds, each object once. */
export function runsOf(turn: ClaudeTurn): Run[] {
  const seen = new Set<object>(), runs: Run[] = [];
  const look = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (isRun(value)) runs.push(value);
    else for (const item of value instanceof Map ? value.values() : Object.values(value)) look(item);
  };
  for (const [name, value] of Object.entries(turn)) if (!LIVING.has(name)) look(value);
  return runs;
}
/** Every field of the turn and of what it is made of, whatever their names. */
export const picture = (turn: ClaudeTurn): string => JSON.stringify(plain(Object.fromEntries(Object.entries(turn).filter(([name]) => !LIVING.has(name)))));
export function assertSamePicture(actual: string, expected: string, where: string): void {
  if (actual !== expected) assert.deepEqual(JSON.parse(actual), JSON.parse(expected), where);
}

// ---- A turn's journal, and what the turn was at each entry -----------------------------------------------------------

/** What a turn tells the runs once, whose status is their own: that one is answered while its process is kept (`by`: the step that led to it), and the process's end. */
export interface Told { by?: string; run: unknown; how: unknown }

/** One process as its pipe saw it. The journal is kept as text, as each reader takes entries of its own from it. */
export class Recording {
  /** In the order a turn host would note them: a step after every line that had come when it was taken. */
  readonly journal: string[] = [];
  /** By the number of the entry. */
  readonly pictures = new Map<number, string>();
  readonly told: Told[] = [];
  /** How many entries there were when its end was told. */
  over = Infinity;
  constructor(readonly turn: ClaudeTurn) {}

  add(item: JournalItem): JournalEntry {
    this.journal.push(JSON.stringify({ n: this.journal.length + 1, at: Date.now(), ...item }));
    return JSON.parse(this.journal.at(-1)!);
  }
  entries(): JournalEntry[] { return this.journal.map(line => JSON.parse(line)); }
}

/** A step as a turn host's journal has it. */
export const asJournaled = (step: StepRequest): Step => ({ ...step, step: step.step.map((part): StepPart => 'in' in part ? { in: part.kept ?? part.in } : part) });

/** Notes everything that goes through the pipes `open` gives, each a recording of its own. */
export const recorded = (open: OpenPipe, recordings: Recording[]): OpenPipe => reader => {
  const turn = reader as ClaudeTurn, recording = new Recording(turn);
  recordings.push(recording);
  const pipe = open({
    broke: message => reader.broke(message), unstarted: () => reader.unstarted(), replaced: () => reader.replaced(),
    take: ({ n: _n, at: _at, ...item }) => {
      const entry = recording.add(item);
      reader.take(entry);
      // What came of it has its picture already; whatever happened after that is no part of it.
      if (recording.journal.length === entry.n || recording.entries().slice(entry.n).every(later => 'seen' in later && later.seen < entry.n)) recording.pictures.set(entry.n, picture(turn));
    },
  });
  return {
    start: spec => { const living = turn as unknown as { host: TurnHost }, host = watched(turn, living.host, recording.told); living.host = { ...host, exited: exit => { recording.over = recording.journal.length; host.exited(exit); } }; return pipe.start(spec); },
    step: step => {
      const now = picture(turn);
      if (step.key === `line-${step.seen}`) recording.pictures.set(step.seen, now);
      recording.pictures.set(recording.add(asJournaled(step)).n, now);
      return pipe.step(step);
    },
  };
};
/** The host, with what it is told only once noted before it acts on it. */
export function watched(turn: ClaudeTurn, host: TurnHost, onto: Told[]): TurnHost {
  const note = (run: Run, how: unknown, by?: string): void => { onto.push(JSON.parse(JSON.stringify({ by, run: { ...plain(run) as object, status: undefined }, how }))); };
  return { ...host,
    answered: (run, error, limit) => { note(run, { error, limit }, (turn as unknown as { id: string }).id); host.answered(run, error, limit); },
    exited: exit => { note(exit.run, (exit as Extract<TurnExit, { kind: 'claude' }>).summary); host.exited(exit); } };
}

/** What leaves for the process, in order. */
export const leaves = (steps: Iterable<{ step: StepPart[] }>): string[] => [...steps].flatMap(({ step }) => step.flatMap(part => 'in' in part ? [part.in] : 'end' in part ? ['(end)'] : 'stop' in part ? ['(stop)'] : []));
