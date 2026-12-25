import type { SessionDetail } from '../../../shared/types';
import { api } from './lib';
import { useRead } from './use-read';
import { nodeOf, pathFor, scopeDetail } from '../remote/scope';

/** The latest messages of a session that automation started, refreshed every few seconds while shown. */
export function useSessionTail(sessionId: string) {
  const { value, error } = useRead<SessionDetail>(`session tail ${sessionId}`, { every: 3000,
    read: async signal => scopeDetail(nodeOf(sessionId), await api<SessionDetail>(pathFor(sessionId, id => `/api/sessions/${encodeURIComponent(id)}?limit=100`), { signal })) });
  return { detail: value, error: error?.message };
}
