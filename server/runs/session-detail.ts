import { TowerError } from '../../shared/errors.js';
import type { SessionDetail } from '../../shared/types.js';
import type { SessionTitleStore } from '../stores/session-titles.js';
import { worktreeCleanupFor, worktreeCleanupVisible } from '../worktrees/janitor.js';
import type { DurableRunManager } from './durable-runner.js';

/** A conversation as its page opens it; one that could not come back from archived storage says why instead. */
export function sessionDetails(runs: Pick<DurableRunManager, 'getSession' | 'restoreProblem' | 'sessionHistory' | 'nativeSessionId' | 'applyClosed'>, titles: Pick<SessionTitleStore, 'apply'>, stateDir: string) {
  return async (id: string, before?: number, limit?: number, after?: number): Promise<SessionDetail | undefined> => {
    const session = runs.getSession(id);
    if (!session) {
      const problem = runs.restoreProblem(id);
      if (problem) throw new TowerError('conflict', problem);
      return undefined;
    }
    const page = await runs.sessionHistory(runs.nativeSessionId(id), before, limit, after);
    // What became of the worktrees it made, once its work was over; the worker records it. Why one was kept only holds while
    // the conversation stays closed (or its automated work finished).
    const over = worktreeCleanupVisible(session, id => runs.getSession(id), root => Boolean(runs.applyClosed(root).closed));
    // best-effort: the conversation opens without the notes on its worktrees when they cannot be read.
    const worktrees = before === undefined && after === undefined ? (await worktreeCleanupFor(stateDir, [session.id]).catch(() => [])).filter(item => over || item.state === 'removed') : [];
    return { ...(page || { messages: [], hasMore: false }), session: runs.applyClosed(titles.apply(session)), ...(worktrees.length ? { worktrees } : {}) };
  };
}
