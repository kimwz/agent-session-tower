import type { Provider, Session } from '../../shared/types.js';
import { TowerError } from '../../shared/errors.js';
import { searchTerms } from '../../shared/session-search.js';
import type { SessionSearch, SessionSearchResult } from './service.js';

/** Reads one conversation for a search; undefined when it is not known (any more). */
export type SearchConversation = (id: string, query: SessionSearch) => Promise<SessionSearchResult | undefined>;

export interface ConversationSearch {
  query: string;
  /** Milliseconds, `until` excluded. */
  since?: number;
  until?: number;
  provider?: Provider;
  cwd?: string;
  sessionId?: string;
  tools?: boolean;
  prose?: boolean;
  cursor?: string;
  /** Conversations that match, not conversations read. */
  limit: number;
}
/** What one call may read, and what ends it before that. */
export interface SearchBudget { ms: number; bytes: number; signal?: AbortSignal }
/** `matches` are the latest of the matching messages, newest first. */
export interface ConversationMatches { session: Session; count: number; matches: SessionSearchResult['matches'] }
/** `resumed`: the first conversation read is one an earlier page had read part of. */
export interface ConversationSearchResult { found: ConversationMatches[]; searched: number; resumed: boolean; unreadable: number; nextCursor?: string }

const KEPT_MATCHES = 3;

/**
 * Searches conversations newest first until `limit` of them match or the read budget is spent; the cursor then
 * continues after the last conversation read, or inside a long one where the budget ran out. Conversations whose
 * activity lies wholly outside the period are skipped without being read.
 */
export async function searchConversations(list: Session[], search: SearchConversation, query: ConversationSearch, budget: SearchBudget): Promise<ConversationSearchResult> {
  const terms = searchTerms(query.query);
  const { since, until, sessionId, provider, cwd, limit } = query;
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const eligible = list.filter(session => !session.isSubagent && !session.launchedByAgent && (!sessionId || session.id === sessionId)
    && (!provider || session.provider === provider) && (!cwd || session.cwd === cwd)
    && (since === undefined || !(Date.parse(session.updatedAt) < since)) && (until === undefined || !(Date.parse(session.createdAt) >= until)));
  // A conversation the last page stopped inside is finished first, from where it stopped.
  // It keeps the place the cursor gave it, whatever its activity since, so nothing is read twice or passed over.
  const resumed = after?.offset !== undefined ? eligible.find(session => session.id === after.id) : undefined;
  const candidates = [...(resumed ? [resumed] : []), ...ordered(eligible.filter(session => session !== resumed), after)];
  const result = (nextCursor?: string): ConversationSearchResult => ({ found, searched, resumed: resumed !== undefined, unreadable, ...(nextCursor ? { nextCursor } : {}) });
  const place = (session: Session) => session === resumed ? { updatedAt: after!.updatedAt, id: after!.id } : session;
  const found: ConversationMatches[] = [];
  const deadline = Date.now() + budget.ms;
  let bytes = 0, searched = 0, unreadable = 0;
  for (const session of candidates) {
    if (found.length >= limit || (searched && (bytes >= budget.bytes || Date.now() >= deadline))) {
      return result(encodeCursor(place(candidates[searched - 1]!)));
    }
    searched++;
    let read: SessionSearchResult | undefined;
    try {
      read = await search(session.id, { terms, since, until, tools: query.tools === true, ...(query.prose ? { prose: true } : {}), keep: KEPT_MATCHES, maxBytes: Math.max(1, budget.bytes - bytes), deadline,
        ...(budget.signal ? { signal: budget.signal } : {}), ...(session === resumed ? { from: after!.offset, file: after!.file } : {}) });
    } catch (error) {
      if (budget.signal?.aborted) throw error;
      unreadable++;
    }
    budget.signal?.throwIfAborted();
    if (!read) continue;
    bytes += read.bytes;
    if (read.count) found.push({ session, count: read.count, matches: read.matches.reverse() });
    if (read.next !== undefined) return result(encodeCursor(place(session), { offset: read.next, file: read.file }));
  }
  return result();
}

/** Most recently active first; ties in a stable order, so a cursor names one place in the list. */
export function ordered(sessions: Session[], after?: { updatedAt: string; id: string }): Session[] {
  const sorted = [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  return after ? sorted.filter(session => session.updatedAt < after.updatedAt || (session.updatedAt === after.updatedAt && session.id < after.id)) : sorted;
}
/**
 * Where a page ended: after a conversation, or at `offset` inside one (`file` names which reading of its file) a search had not finished. A
 * conversation whose file was replaced since is read again from its start, and may then be read once more in its new place.
 */
export const encodeCursor = (session: { updatedAt: string; id: string }, inside?: { offset: number; file?: number }): string =>
  Buffer.from(JSON.stringify([session.updatedAt, session.id, ...(inside ? [inside.offset, inside.file ?? null] : [])])).toString('base64url');
export function decodeCursor(cursor: string): { updatedAt: string; id: string; offset?: number; file?: number } {
  const index = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const invalid = () => new TowerError('invalid', 'Invalid request: cursor: Pass nextCursor unchanged.');
  try {
    const [updatedAt, id, offset, file] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
    if (typeof updatedAt === 'string' && typeof id === 'string' && (offset === undefined || (index(offset) && (file === undefined || file === null || index(file))))) {
      return { updatedAt, id, ...(index(offset) ? { offset, ...(index(file) ? { file } : {}) } : {}) };
    }
  } catch { throw invalid(); }
  throw invalid();
}

/** Around the first place a term appears, on one line: up to `before` characters ahead of it and `after` from it on. */
export function excerpt(text: string, terms: readonly string[], before = 120, after = 280): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  const at = Math.max(0, Math.min(...terms.map(term => lower.indexOf(term)).filter(index => index !== -1)));
  const start = Math.max(0, at - before);
  const end = Math.min(flat.length, at + after);
  return `${start ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}
