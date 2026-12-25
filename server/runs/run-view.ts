import type { Run, Session } from '../../shared/types.js';
import { withNativeContext } from '../sessions/context.js';
import { followedRun } from './continuations.js';
import type { SessionOrigin } from './origin.js';
import { requestedRun } from './own-requests.js';
import { shown } from './run-records.js';
import type { RunTable } from './run-table.js';
import { markMaster, subscriptionOnly } from './subscription.js';

export interface RunViewHost {
  readonly stateDir: string;
  /** What the options say now: parts of the worker that start later add to them. */
  readonly options: {
    getSession(id: string): Session | undefined;
    isExternallyLinked?: (sessionIds: readonly string[]) => boolean;
    sessionOverlay?: (session: Session) => Session;
  };
  /** Whether this conversation (by its native ID) was moved to cold storage: it is not listed. */
  cold(nativeId: string): boolean;
  /** What the owner can do with a run now. */
  page(run: Run): Partial<Run>;
}

/** The runs and conversations as everything outside the runner sees them. It answers from the table and keeps nothing. */
export class RunView {
  constructor(private readonly table: RunTable, private readonly host: RunViewHost) {}

  /** Copies of the runs, or only one session's: the filter comes before the copying. */
  list(sessionId?: string): Run[] { return this.table.all().filter(run => sessionId === undefined || run.sessionId === sessionId).map(run => this.copy(run)); }
  /** A copy of one run. Looking an ID up in `list()` copies every run there is, which adds up where it is asked often. */
  get(id: string): Run | undefined { const run = this.table.runs.get(id); return run && this.copy(run); }
  /** `followedRun` among all runs. The coordinators ask it every second for every task they ever gave away, so only the answer is copied. */
  followed(id: string): Run | undefined { return followedRun(this.table.all(), id, run => this.copy(run)); }
  /** The run an earlier send of this request made (see own-requests.ts). */
  requested(id: string): Run | undefined { return requestedRun(this.table.runs.values(), id, runId => this.table.uncertain(runId)); }

  private copy(run: Run): Run {
    return { ...shown(run), ...(run.steering ? { steering: { ...run.steering } } : {}), ...(run.attachments ? { attachments: run.attachments.map(item => ({ ...item })) } : {}),
      ...(run.contextUsage ? { contextUsage: { ...run.contextUsage } } : {}), ...(run.approvals ? { approvals: structuredClone(run.approvals) } : {}), ...this.host.page(run) };
  }

  /** Stable monitor IDs keep layout, titles and closure attached after native discovery. */
  nativeId(id: string): string { return this.table.registry.nativeId(id); }
  monitorId(id: string): string { return this.table.registry.monitorId(id); }

  session(id: string): Session | undefined { return this.view(id, session => withRuns(session, this.table.runs.values())); }

  sessions(nativeSessions: readonly Session[]): Session[] {
    // Sorted out once: every session looking through every run is what makes a long list expensive.
    const runs = new Map<string, Run[]>();
    for (const run of this.table.runs.values()) { const own = runs.get(run.sessionId); if (own) own.push(run); else runs.set(run.sessionId, [run]); }
    const withContext = (session: Session) => withRuns(session, runs.get(session.id) ?? []);
    const listed = markMaster(this.table.registry.list(nativeSessions, id => this.view(id, withContext)).filter(session => !this.host.cold(this.nativeId(session.id))).map(withContext), this.host.stateDir);
    const overlay = this.host.options.sessionOverlay;
    return overlay ? listed.map(overlay) : listed;
  }

  private view(id: string, withContext: (session: Session) => Session): Session | undefined {
    id = this.monitorId(id);
    if (this.host.cold(this.nativeId(id))) return undefined;
    if (this.table.registry.has(id)) return this.table.registry.view(id, runId => this.table.runs.get(runId), withContext);
    const native = this.host.options.getSession(id);
    return native && withContext(native.parentId ? { ...native, parentId: this.monitorId(native.parentId) } : native);
  }

  /**
   * Provenance of a session Tower created. Native sessions the owner opened elsewhere return undefined.
   * A ledger link to external content always wins over the stored record.
   */
  origin(id: string): SessionOrigin | undefined {
    id = this.monitorId(id);
    return this.table.registry.origin(id, this.host.options.isExternallyLinked?.([id, this.nativeId(id)]) === true);
  }

  /**
   * Whether someone continued the conversation outside Tower after `run` was scheduled. Tower's continuation after an
   * update follows its own wrap-up message, which counts as a request; Tower's own turns while a limit is waited for (a
   * Slack message, say) are requests there too.
   */
  continuedOutside(run: Run): boolean {
    // One the Codex app already has is that request itself.
    if (!run.scheduled || run.handedToApp || run.scheduled.resume === 'update' || run.scheduled.resume === 'permission') return false;
    const requested = Date.parse(this.session(run.sessionId)?.lastRequestAt ?? '');
    if (!(requested > Date.parse(run.createdAt))) return false;
    return run.scheduled.resume !== 'limit' || !this.table.all().some(item => item.sessionId === run.sessionId && item.startedAt && Date.parse(item.createdAt) <= requested
      && (!item.finishedAt || requested <= Date.parse(item.finishedAt)));
  }

  provider(sessionId: string): string { return (this.session(sessionId) ?? this.table.registry.created(sessionId))?.provider ?? sessionId.split(':')[0]!; }

  /** The master's session talks only through a subscription sign-in (see subscription.ts). */
  master(session: Session): boolean { return subscriptionOnly(this.host.stateDir, session.cwd); }
}

/** The session with what `runs` say of it: how full its context is, and when a turn set for later starts. */
function withRuns(session: Session, runs: Iterable<Run>): Session {
  let latest: Run['contextUsage'];
  let scheduledAt: string | undefined;
  for (const run of runs) {
    if (run.sessionId !== session.id) continue;
    if (run.contextUsage && (!latest || run.contextUsage.updatedAt > latest.updatedAt)) latest = run.contextUsage;
    if (run.status === 'queued' && run.scheduled) scheduledAt = run.scheduled.at;
  }
  const current = withNativeContext(session, latest);
  return scheduledAt ? { ...current, scheduledAt } : current;
}
