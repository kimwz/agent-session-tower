import { hostname } from 'node:os';
import { APP_VERSION } from '../../shared/app-identity.js';
import { finishedAutomationSessionIds } from '../../shared/automation-sessions.js';
import type { Snapshot } from '../../shared/types.js';
import { getProviderHealth } from '../providers/discovery.js';
import { projectSessionStates } from '../sessions/snapshot.js';
import { ClosedSessionStore } from '../stores/closed-sessions.js';
import { ProjectGroupStore } from '../stores/project-groups.js';
import { SessionTitleStore } from '../stores/session-titles.js';
import { withoutMasterFolder } from './subscription.js';
import type { RunnerHostOptions } from './worker-host.js';

export type RunnerContext = Awaited<ReturnType<typeof runnerContext>>;

/** The conversations and folders as the owner sees them: with the titles, closures and pins the web saves. */
export async function runnerContext({ stateDir, runs, sessions, slack, exclusions }: Pick<RunnerHostOptions, 'stateDir' | 'runs' | 'sessions' | 'slack' | 'exclusions'>) {
  let titles = new SessionTitleStore(stateDir);
  let closed = new ClosedSessionStore(stateDir);
  let groups = new ProjectGroupStore(stateDir);
  const metadata = async () => {
    const nextTitles = new SessionTitleStore(stateDir), nextClosed = new ClosedSessionStore(stateDir), nextGroups = new ProjectGroupStore(stateDir);
    await Promise.all([nextTitles.start(), nextClosed.start(), nextGroups.start()]);
    titles = nextTitles; closed = nextClosed; groups = nextGroups;
  };
  await metadata();
  const providers = await getProviderHealth();
  const projectedSessions = () => projectSessionStates(runs.sessionList(sessions.list()), runs.list(), runs.settledRunIds());
  const visibleSessions = () => {
    const projected = projectedSessions();
    const finished = finishedAutomationSessionIds(slack?.automation.workflows() ?? [], projected, runs.list());
    const coordinators = new Set(slack?.coordinatorSessionIds() ?? []);
    return projected.filter(session => !finished.has(session.id) && !coordinators.has(session.id)).map(session => closed.apply(titles.apply(session)));
  };
  /** Every conversation, also those the canvas leaves out once their work is done (Slack coordinators and the work they delegated). */
  const allSessions = () => projectedSessions().map(session => closed.apply(titles.apply(session)));
  const snapshot = (): Snapshot => ({ sessions: visibleSessions(),
    runs: runs.list(), groups: withoutMasterFolder(groups.list(), stateDir), providers, scanning: false, hostname: hostname(), version: APP_VERSION, updatedAt: new Date().toISOString() });
  return { snapshot, allSessions,
    refresh: async () => { await Promise.all([sessions.refresh(true), metadata(), exclusions?.reload()]); },
    detail: async (id: string) => { const session = runs.getSession(id); if (!session) return undefined; const history = await sessions.detail(runs.nativeSessionId(id)); return { ...(history ?? { messages: [], hasMore: false }), session: closed.apply(titles.apply(session)) }; },
  };
}
