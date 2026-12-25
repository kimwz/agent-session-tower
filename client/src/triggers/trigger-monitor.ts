import type { SlackStatusSummary, SlackWorkflowSummary } from '../../../shared/slack';
import type { TriggerEvent, TriggerOverview, TriggerSummary } from '../../../shared/triggers';
import { parseSlackPosition, SLACK_POSITION_KEY } from '../graph/slack-graph';
import { compareSlackActivity, slackWorkflowWorking } from '../slack/slack-monitor';

/** One lane on the canvas for everything triggers do, Slack mentions included. */
export const TRIGGER_MONITOR_ID = 'trigger:monitor';
export const TRIGGER_POSITION_KEY = 'tower.trigger-monitor.position.v1';
export const TRIGGER_READ_KEY = 'tower.trigger-read.v1';
/** When this browser first showed the monitor; runs that finished before then start out read. */
export const TRIGGER_READ_SINCE_KEY = 'tower.trigger-read-since.v1';

export type MonitorItem =
  | { kind: 'slack'; id: string; event: SlackWorkflowSummary }
  | { kind: 'trigger'; id: string; event: TriggerEvent };

/** The monitor's tabs, by the kind of trigger; `other` holds runs whose trigger's kind is no longer known. */
export type MonitorTabId = 'slack' | 'schedule' | 'github' | 'http' | 'other';
export interface MonitorTab {
  id: MonitorTabId;
  /** Newest first. */
  items: MonitorItem[];
  working: number;
  unread: number;
  /** Unread runs that failed or whose outcome is unknown. */
  failed: number;
  /** Older runs, of any kind, can still be loaded from history. */
  more: boolean;
}

const WORKING = new Set<TriggerEvent['status']>(['queued', 'claimed', 'running']);
export const triggerEventWorking = (event: Pick<TriggerEvent, 'status'>) => WORKING.has(event.status);

/** Runs that were skipped or merged into another are only history; the canvas shows what ran or failed. */
export const laneWorthy = (event: TriggerEvent) => event.status !== 'skipped' && event.status !== 'coalesced';

/** A finished run with a result to look at; seeing it once marks that result read. */
export function triggerEventRevision(event: Pick<TriggerEvent, 'status' | 'updatedAt'>): string {
  return event.status === 'completed' || event.status === 'error' || event.status === 'uncertain' ? `${event.status}:${event.updatedAt}` : '';
}

/** The tab a run belongs to: its trigger's kind. "Run now" is a way to start a trigger, not a kind of one. */
export function triggerEventTab(event: Pick<TriggerEvent, 'kind' | 'triggerId'>, triggers: Pick<TriggerSummary, 'id' | 'kind'>[]): Exclude<MonitorTabId, 'slack'> {
  const kind = event.kind === 'manual' ? triggers.find(item => item.id === event.triggerId)?.kind : event.kind;
  return kind === 'schedule' || kind === 'github' || kind === 'http' ? kind : 'other';
}

/**
 * What each tab holds, Slack first. Slack and schedules always have a tab, so their setup hints and older history
 * stay reachable; the others appear once there is such a trigger or run.
 */
export function monitorTabs({ mentions, runs, triggers, slackUnread, runUnread, more }: {
  mentions: SlackWorkflowSummary[]; runs: TriggerEvent[]; triggers: TriggerSummary[]; slackUnread?: ReadonlySet<string>; runUnread?: ReadonlySet<string>; more: boolean;
}): MonitorTab[] {
  const slack: MonitorTab = { id: 'slack', items: [...mentions].sort(compareSlackActivity).map(event => ({ kind: 'slack', id: event.id, event })),
    working: mentions.filter(slackWorkflowWorking).length, unread: mentions.filter(event => slackUnread?.has(event.id)).length, failed: 0, more: false };
  const byTab = new Map<MonitorTabId, TriggerEvent[]>();
  for (const event of runs) {
    const id = triggerEventTab(event, triggers);
    const held = byTab.get(id);
    if (held) held.push(event); else byTab.set(id, [event]);
  }
  const configured = new Set<string>(triggers.filter(item => !item.archivedAt).map(item => item.kind));
  const rest = (['schedule', 'github', 'http', 'other'] as const).filter(id => id === 'schedule' || byTab.has(id) || configured.has(id)).map((id): MonitorTab => {
    const events = byTab.get(id) ?? [];
    const unread = events.filter(event => runUnread?.has(event.id));
    return { id, items: events.map(event => ({ kind: 'trigger', id: event.id, event })), working: events.filter(triggerEventWorking).length,
      unread: unread.length, failed: unread.filter(event => event.status !== 'completed').length, more };
  });
  return [slack, ...rest];
}

/** Slack comes first, unless it is known to be unused here: not connected, nothing received and nothing wrong. */
export function defaultMonitorTab(slack: Pick<SlackStatusSummary, 'connected' | 'events' | 'error'> | null): MonitorTabId {
  return !slack || slack.connected || slack.events.length || slack.error ? 'slack' : 'schedule';
}

/** How many items a tab shows: those loaded here, with a plus when there can be more. */
export function monitorCountText(tab: Pick<MonitorTab, 'items' | 'more'>): string {
  const count = tab.items.length;
  return count > 99 ? '99+' : tab.more ? count ? `${count}+` : '' : String(count);
}

/** The first `limit` items of a tab; a selected item of that tab stays visible even when it is older. */
export function monitorItems(items: MonitorItem[], limit: number, selected?: string | null): MonitorItem[] {
  const shown = items.slice(0, limit);
  const chosen = selected ? items.find(item => item.id === selected) : undefined;
  if (chosen && !shown.includes(chosen)) shown.push(chosen);
  return shown;
}

/**
 * Reads history older than `from` until a page holds a run that is `wanted`, or history ends. Runs of every kind share
 * one history, so a page can hold none of the kind being looked at; pages after the first are larger to get past those.
 */
export async function readOlderRuns(from: Pick<TriggerEvent, 'id' | 'receivedAt'>, wanted: (event: TriggerEvent) => boolean, page: number,
  read: (from: Pick<TriggerEvent, 'id' | 'receivedAt'>, limit: number) => Promise<TriggerEvent[]>): Promise<{ events: TriggerEvent[]; exhausted: boolean }> {
  const events: TriggerEvent[] = [];
  for (let limit = page; ; limit = page * 5) {
    const older = await read(events.at(-1) ?? from, limit);
    events.push(...older);
    if (older.length < limit) return { events, exhausted: true };
    if (older.some(wanted)) return { events, exhausted: false };
  }
}

/** The lane appears once Slack is connected or any trigger exists or has run. */
export function monitorVisible(slackConnected: boolean, overview: TriggerOverview | undefined): boolean {
  return slackConnected || !!overview?.triggers.some(item => item.kind !== 'slack' && item.kind !== 'public') || !!overview?.recent.length;
}

/** Where the lane was left; the Slack monitor's saved place carries over once, into the lane's own key. */
export function readMonitorPosition(storage: Pick<Storage, 'getItem' | 'setItem'>): { x: number; y: number } | null {
  const own = parseSlackPosition(storage.getItem(TRIGGER_POSITION_KEY));
  if (own) return own;
  const earlier = parseSlackPosition(storage.getItem(SLACK_POSITION_KEY));
  if (earlier) { try { storage.setItem(TRIGGER_POSITION_KEY, JSON.stringify(earlier)); } catch { /* Still usable for this visit. */ } }
  return earlier;
}

/** Merges two lists of runs; of two copies of a run the later update wins, and on a tie the first list's. */
export function mergeTriggerEvents(recent: TriggerEvent[], older: TriggerEvent[]): TriggerEvent[] {
  const byId = new Map<string, TriggerEvent>();
  for (const event of older) byId.set(event.id, event);
  for (const event of recent) { const other = byId.get(event.id); if (!other || event.updatedAt >= other.updatedAt) byId.set(event.id, event); }
  return [...byId.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
}

const KEPT = 500;
/** At most 500 runs stay loaded; runs still working always stay, so their cards keep updating. */
export function keepTriggerEvents(events: TriggerEvent[]): TriggerEvent[] {
  if (events.length <= KEPT) return events;
  const working = events.filter(triggerEventWorking);
  const room = Math.max(0, KEPT - working.length);
  const finished = new Set(events.filter(event => !triggerEventWorking(event)).slice(0, room));
  return events.filter(event => triggerEventWorking(event) || finished.has(event));
}

/**
 * Folds a snapshot into the runs already shown. When the snapshot's latest runs do not reach what is here
 * (a long disconnect), the list starts over from them so it never has a hole. Every run still working is in
 * each snapshot, so a run shown as working that is missing from it has finished and must be read again.
 */
export function reconcileSnapshot(previous: TriggerEvent[], recent: TriggerEvent[], updated: TriggerEvent[] = [], page = 20) {
  const joined = !previous.length || recent.length < page || recent.some(event => previous.some(item => item.id === event.id));
  const next = keepTriggerEvents(mergeTriggerEvents([...recent, ...updated], joined ? previous : []));
  const live = new Set([...recent, ...updated].map(event => event.id));
  const stale = next.filter(event => triggerEventWorking(event) && !live.has(event.id)).map(event => event.id);
  return { next, joined, stale };
}

/**
 * Reads runs again a few at a time until each is done. A read that fails for a moment waits before it is
 * tried again, however often the run is added meanwhile; one the worker cannot answer at all is left alone.
 * After `stop`, reads still out change nothing and schedule nothing.
 */
export class RecheckQueue {
  private readonly waiting = new Set<string>();
  private readonly active = new Set<string>();
  private readonly cooling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly abandoned = new Set<string>();
  private epoch = 0;
  private stopped = false;
  constructor(private readonly read: (id: string, current: () => boolean) => Promise<void>,
    private readonly options: { concurrency?: number; retryMs?: number; permanent?: (error: unknown) => boolean } = {}) {}
  add(ids: Iterable<string>): void {
    if (this.stopped) return;
    for (const id of ids) if (!this.active.has(id) && !this.cooling.has(id) && !this.abandoned.has(id)) this.waiting.add(id);
    this.pump();
  }
  get busy(): number { return this.active.size; }
  get queued(): number { return this.waiting.size + this.cooling.size; }
  start(): void { this.stopped = false; }
  stop(): void {
    this.stopped = true;
    this.epoch++;
    this.waiting.clear(); this.active.clear();
    for (const timer of this.cooling.values()) clearTimeout(timer);
    this.cooling.clear();
  }
  private pump(): void {
    while (!this.stopped && this.active.size < (this.options.concurrency ?? 4) && this.waiting.size) {
      const id = this.waiting.values().next().value as string;
      const epoch = this.epoch;
      const current = () => epoch === this.epoch;
      this.waiting.delete(id);
      this.active.add(id);
      this.read(id, current).catch(error => {
        if (!current()) return;
        if (this.options.permanent?.(error)) { this.abandoned.add(id); return; }
        this.cooling.set(id, setTimeout(() => { this.cooling.delete(id); this.add([id]); }, this.options.retryMs ?? 15_000));
      }).finally(() => { if (!current()) return; this.active.delete(id); this.pump(); });
    }
  }
}

export type TriggerReadState = Record<string, string>;
export function readTriggerState(value: string | null): TriggerReadState {
  try {
    const parsed: unknown = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed).filter(([, revision]) => typeof revision === 'string')) as TriggerReadState : {};
  } catch { return {}; }
}
/**
 * A finished run is unread until it is opened. Runs that finished before this browser first showed the
 * monitor start out read, however they are loaded; a run still working then is unread once it finishes.
 */
export function triggerUnread(event: TriggerEvent, read: TriggerReadState, since: string | null): boolean {
  const revision = triggerEventRevision(event);
  return !!revision && since !== null && event.updatedAt > since && read[event.id] !== revision;
}
