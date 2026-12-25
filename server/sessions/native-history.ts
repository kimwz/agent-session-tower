import type { RunnerCapability, SessionHistoryPage } from '../runs/runner-protocol.js';
import { SessionService } from './service.js';

interface Runner {
  supports(capability: RunnerCapability): boolean;
  sessionHistory(nativeId: string, before?: number, limit?: number, after?: number): Promise<SessionHistoryPage | undefined>;
}
export interface NativeHistory {
  /** The page before `before`, after `after`, or the newest. */
  read(nativeId: string, before?: number, limit?: number, after?: number): Promise<SessionHistoryPage | undefined>;
  start(): Promise<void>;
  stop(): void;
  /** True while this process is still building its own index of native history. */
  readonly indexing: boolean;
}

/**
 * The execution worker already indexes native history and serves it. Only a worker that
 * predates `sessionHistory` makes the web process keep its own index, and that index is used
 * solely to read conversations.
 */
export function nativeHistory(runner: Runner, createIndex: () => SessionService = () => new SessionService()): NativeHistory {
  if (runner.supports('sessionHistory')) {
    return { indexing: false, read: (nativeId, before, limit, after) => runner.sessionHistory(nativeId, before, limit, after), start: async () => {}, stop: () => {} };
  }
  const index = createIndex();
  let indexing = true;
  return {
    get indexing() { return indexing; },
    read: async (nativeId, before, limit, after) => {
      const detail = after === undefined ? await index.detail(nativeId, before, limit) : await index.following(nativeId, after, limit);
      return detail && { messages: detail.messages, hasMore: detail.hasMore, ...(detail.nextBefore !== undefined ? { nextBefore: detail.nextBefore } : {}), ...(detail.nextAfter !== undefined ? { nextAfter: detail.nextAfter } : {}), ...(detail.previousUser ? { previousUser: detail.previousUser } : {}), ...(detail.skipped !== undefined ? { skipped: detail.skipped } : {}) };
    },
    start: async () => { try { await index.start(); } finally { indexing = false; } },
    stop: () => index.stop(),
  };
}
