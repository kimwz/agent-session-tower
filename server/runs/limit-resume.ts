import { createHash } from 'node:crypto';
import { TOWER_NOTICE } from '../../shared/task-notification.js';
import type { Run } from '../../shared/types.js';
import { carriesOn, continuation } from './continuations.js';
import { MAX_LIMITS, ownerMessage } from './run-records.js';
import type { RunTable } from './run-table.js';

/** A turn the provider's usage limit ended, as its adapter read it from the provider's own structured events. */
export interface LimitStop {
  /** When the limit resets; absent when the provider did not say, and then nothing is scheduled. */
  resetsAt?: number;
  /** The turn answered something or used a tool before the limit: its request is under way, not to be repeated. */
  progressed: boolean;
}

/** After the reset, so a clock a little ahead of the provider's does not start the turn into the same limit. */
const RESET_MARGIN_MS = 60_000;
/** Spread per conversation, so everything one limit stopped does not start in the same second. */
const SPREAD_MS = 120_000;
/** The longest limit is a week; a later time is not one that waiting lifts, or not one to trust. */
const MAX_WAIT_MS = 8 * 24 * 60 * 60 * 1000;
/** Codex answers at once or is not worth waiting for: the turn has already ended. */
export const CODEX_LIMITS_TIMEOUT_MS = 5000;

export const LIMIT_WAIT = 'The usage limit was reached. Tower continues this once the limit resets.';
const LIMIT_NOTICE = `${TOWER_NOTICE} The previous turn in this conversation ended because the usage limit was reached. Continue the unfinished work now. First check the conversation, files and running processes to see what was already done; do not repeat actions with outside effects (deploys, pushes, sent messages) without checking their result. If the work is already complete, say so briefly and stop.`;
const GAVE_UP = `The usage limit ended this work ${MAX_LIMITS} times in a row without any progress, so Tower does not continue it by itself any more. Send an instruction to continue.`;

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Both providers give reset times in seconds. */
const resetTime = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : undefined;

/**
 * What Claude Code says about the account's usage limit, for the turns of one process. A refusal is remembered until
 * Claude says the account may go on: a later turn that meets the same limit is not told again. It means that a turn
 * was ended by the limit only together with that turn's own error result.
 */
export class ClaudeLimitWatch {
  private refused?: { resetsAt?: number };
  private progressed = false;

  /** A run's own turn begins in the process. */
  begin(): void { this.progressed = false; }

  observe(event: Record<string, any>): void {
    if (event.type === 'rate_limit_event') {
      const info = record(event.rate_limit_info) ? event.rate_limit_info : {};
      // Extra usage that covers the plan's limit goes on; extra usage that ran out is money, which waiting does not bring.
      this.refused = info.status === 'rejected' && info.rateLimitType !== 'overage' && info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning'
        ? { resetsAt: resetTime(info.resetsAt) } : undefined;
    } else if (event.type === 'assistant' && !String(event.message?.model ?? '').includes('synthetic') && Array.isArray(event.message?.content)) {
      this.progressed ||= event.message.content.some((block: any) => block?.type === 'tool_use' || (block?.type === 'text' && String(block.text ?? '').trim()));
    }
  }

  /** Whether the limit is what this result, of the turn that just ended, reports. */
  ended(result: Record<string, any>): LimitStop | undefined {
    if (!result.is_error || !this.refused) return undefined;
    // Newer versions name the refusal's HTTP status; any other one is a different failure.
    if (typeof result.api_error_status === 'number' && result.api_error_status !== 429) return undefined;
    return { ...this.refused, progressed: this.progressed };
  }
}

/** Codex items that are no work of their own: what was asked, and what the model says and thinks about it. */
export const CODEX_NOT_WORK = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan', 'contextCompaction']);
/** Whether a finished Codex item got the request anywhere: something was answered or done. */
export const codexProgressed = (item: { type?: unknown; text?: unknown }): boolean => item.type === 'agentMessage' ? Boolean(String(item.text ?? '').trim()) : !CODEX_NOT_WORK.has(String(item.type));

/** Codex ended a turn at the plan's usage limit. Spend limits and plain rate limiting have names of their own. */
export function codexUsageLimit(turn: unknown): boolean {
  return record(turn) && turn.status === 'failed' && record(turn.error) && turn.error.codexErrorInfo === 'usageLimitExceeded';
}

/**
 * When Codex's limits let it go on, from `account/rateLimits/read`: the latest reset among the windows that are used up,
 * as Codex does not name the one that ended the turn. Nothing when none is, or when the workspace's money is.
 */
export function codexResetTime(answer: unknown): number | undefined {
  if (!record(answer)) return undefined;
  const models = record(answer.rateLimitsByLimitId) ? Object.values(answer.rateLimitsByLimitId) : [];
  // A spend or workspace limit that was reached: no window's reset lifts it, whichever snapshot says so.
  if ([answer.rateLimits, ...models].some(snapshot => record(snapshot) && (snapshot.spendControlReached === true || String(snapshot.rateLimitReachedType ?? '').startsWith('workspace_')))) return undefined;
  const of = (snapshot: unknown): number | undefined => {
    if (!record(snapshot)) return undefined;
    const resets = [snapshot.primary, snapshot.secondary].flatMap(window => record(window) && typeof window.usedPercent === 'number' && window.usedPercent >= 100 ? [resetTime(window.resetsAt) ?? NaN] : []);
    // A used-up window without a time may be the later one.
    return resets.length && resets.every(Number.isFinite) ? Math.max(...resets) : undefined;
  };
  // The account's own limits first; a model with limits of its own is listed only among the others.
  const known = of(answer.rateLimits);
  if (known !== undefined) return known;
  const others = models.map(of).filter((at): at is number => at !== undefined);
  return others.length ? Math.max(...others) : undefined;
}

/** How the limit stopped a turn, by the app server's answer; without one the time stays unknown. */
export function codexLimit(answer: unknown, progressed: boolean): LimitStop {
  const resetsAt = codexResetTime(answer);
  return { ...(resetsAt !== undefined ? { resetsAt } : {}), progressed };
}

/** Asks the app server a turn just ended in, once, before it closes; no answer in time leaves the time unknown. */
export async function readCodexLimit(request: () => Promise<unknown>, progressed: boolean, timeoutMs = CODEX_LIMITS_TIMEOUT_MS): Promise<LimitStop> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
  try { return codexLimit(await Promise.race([request(), timeout]), progressed); }
  catch { return { progressed }; }
  finally { clearTimeout(timer); }
}

/** A run that only waits for a limit to reset. */
export const waitsForLimit = (run: Run | undefined, now = Date.now()): boolean => run?.status === 'queued' && run.scheduled?.resume === 'limit' && Date.parse(run.scheduled.at) > now;

/**
 * The runs an unfinished limit continuation goes on for: kept meanwhile, as their watchers know the work by them. So is
 * the last turn of its conversation, which shows that the latest request there was Tower's own (`continuedOutside`).
 */
export function continuedForLimit(runs: ReadonlyMap<string, Run>): string[] {
  const ids = new Set<string>();
  for (const run of runs.values()) {
    if ((run.status !== 'queued' && run.status !== 'running') || run.scheduled?.resume !== 'limit') continue;
    let last: Run | undefined;
    for (const other of runs.values()) if (other.sessionId === run.sessionId && other.startedAt && (!last || Date.parse(other.startedAt) >= Date.parse(last.startedAt!))) last = other;
    if (last) ids.add(last.id);
    const before = new Set<string>();
    for (let next: Run | undefined = run; next && carriesOn(next.scheduled) && !before.has(next.scheduled.afterRunId); next = runs.get(next.scheduled.afterRunId)) before.add(next.scheduled.afterRunId);
    for (const id of before) ids.add(id);
    // What was inserted into those turns goes on with them: whoever sent it finds the work through its own record.
    for (const other of runs.values()) if (other.steering && before.has(other.steering.targetRunId)) ids.add(other.id);
  }
  return [...ids];
}

/** The failed turns a limit continuation goes on for, latest first, each with what was inserted into it and failed with it. */
export function limitedBefore(runs: readonly Run[], run: Run | undefined): Run[] {
  const before: Run[] = [];
  while (run?.scheduled?.resume === 'limit') {
    const id = run.scheduled.afterRunId;
    run = runs.find(item => item.id === id);
    if (run?.status !== 'error' || before.includes(run)) break;
    before.push(run, ...runs.filter(item => item.status === 'error' && item.steering?.state === 'delivered' && item.steering.targetRunId === id));
  }
  return before;
}

/** Continues the work a usage limit ended, once, after the limit resets. */
export class LimitContinuations {
  constructor(private readonly table: Pick<RunTable, 'all' | 'runs' | 'touch' | 'changed' | 'wake'>,
    /** A permission continuation waiting for the run becomes the limit's: the work is carried on once. */
    private readonly mergePermission: (run: Run, scheduled: NonNullable<Run['scheduled']>, notice: string, wait: string) => boolean) {}

  /**
   * Called in the step that ends `run`, before anyone is told: whoever sees that it ended also sees what carries it on.
   * Returns what the run's error says when Tower does not try again.
   */
  schedule(run: Run, limit: LimitStop | undefined, now = Date.now()): string | undefined {
    if (!limit) return undefined;
    const limits = limit.progressed ? 0 : (run.scheduled?.resume === 'limit' ? run.scheduled.limits ?? 0 : 0) + 1;
    if (limits >= MAX_LIMITS) return GAVE_UP;
    if (limit.resetsAt === undefined || limit.resetsAt - now > MAX_WAIT_MS) return undefined;
    // By conversation, not by run: two requests of one conversation keep their order.
    const spread = createHash('sha256').update(run.sessionId).digest().readUInt32BE(0) % SPREAD_MS;
    const scheduled: NonNullable<Run['scheduled']> = { at: new Date(Math.max(limit.resetsAt, now) + RESET_MARGIN_MS + spread).toISOString(), afterRunId: run.id, resume: 'limit', ...(limits ? { limits } : {}) };
    if (this.mergePermission(run, scheduled, LIMIT_NOTICE, LIMIT_WAIT)) return undefined;
    // A request the provider never got to is sent again as it was. An instruction inserted into the turn is only in the
    // conversation, so the agent is told to go on from there instead.
    const repeat = !limit.progressed && !this.table.all().some(other => other.steering?.targetRunId === run.id);
    const next = continuation(run, { prompt: repeat ? run.prompt : LIMIT_NOTICE, output: LIMIT_WAIT, scheduled, createdAt: new Date(now).toISOString(),
      ...(repeat && run.attachments?.length ? { attachments: run.attachments.map(item => ({ ...item })) } : {}) }, { reviewer: true });
    this.table.runs.set(next.id, next); this.table.touch(next.id);
    return undefined;
  }

  /**
   * The continuations an accepted message takes the place of: the owner's own words do. Work that came by itself (Slack,
   * a trigger, another agent, Tower's reports) runs beside them, as neither is said to replace the other. One the Codex
   * app already has is under way: the app may start it whatever Tower says here.
   */
  replacedBy(message: Run): Run[] {
    return ownerMessage(message) ? this.table.all().filter(run => run.sessionId === message.sessionId && run.status === 'queued' && !run.handedToApp && run.scheduled?.resume === 'limit') : [];
  }

  /** Starts waiting continuations now, counted from the start again; returns how many. */
  bringForward(which: (run: Run) => boolean): number {
    const now = Date.now();
    const runs = this.table.all().filter(run => waitsForLimit(run, now) && which(run));
    for (const run of runs) run.scheduled = { at: new Date(now).toISOString(), afterRunId: run.scheduled!.afterRunId, resume: 'limit' };
    if (runs.length) { this.table.changed(...runs); this.table.wake(); }
    return runs.length;
  }
}
