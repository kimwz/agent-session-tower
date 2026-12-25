import type { Provider, Session } from '../../shared/types.js';
import { searchTerms } from '../../shared/session-search.js';
import type { SessionSearch, SessionSearchResult } from './service.js';

/** Reads one conversation for a search; undefined when it is not known (any more). */
export type SearchConversation = (id: string, query: SessionSearch) => Promise<SessionSearchResult | undefined>;

export interface ConversationSearch {
  query: string;
  /** Milliseconds, `until` excluded. */
  since?: number;
  until?: number;
  tools?: boolean;
  prose?: boolean;
  /** Conversations that match, not conversations read. */
  limit: number;
}
/** What one call may read. */
export interface SearchBudget { ms: number; bytes: number }
/** Where in a conversation a search stopped; `file` names which reading of its file. */
export interface InsideConversation { offset: number; file?: number }
/** `matches` are the latest of the matching messages, newest first. */
export interface ConversationMatches { id: string; count: number; matches: SessionSearchResult['matches'] }
export interface ConversationSearchResult {
  found: ConversationMatches[];
  /** Conversations read, those that could not be, and those too large to be read to their end. */
  searched: number;
  unreadable: number;
  partial: number;
  /** The conversation gone on with was read from its start instead: what was found in it before is found again. */
  reread: boolean;
  /** There is more to read: from conversation `at` of the list on, or from `inside` it. */
  next?: { at: number; inside?: InsideConversation };
}

const KEPT_MATCHES = 3;

/**
 * Searches conversations in the order given until `limit` of them match or the budget is spent, at least one a call.
 * `inside` is where in the first one an earlier call stopped.
 */
export async function searchConversations(ids: readonly string[], search: SearchConversation, query: ConversationSearch, budget: SearchBudget, inside?: InsideConversation): Promise<ConversationSearchResult> {
  const { since, until, limit } = query;
  const terms = searchTerms(query.query);
  const result: ConversationSearchResult = { found: [], searched: 0, unreadable: 0, partial: 0, reread: false };
  const deadline = Date.now() + budget.ms;
  let bytes = 0;
  for (const [at, id] of ids.entries()) {
    if (at && (result.found.length >= limit || bytes >= budget.bytes || Date.now() >= deadline)) return { ...result, next: { at } };
    result.searched++;
    let read: SessionSearchResult | undefined;
    try {
      read = await search(id, { terms, since, until, tools: query.tools === true, ...(query.prose ? { prose: true } : {}), keep: KEPT_MATCHES, maxBytes: Math.max(1, budget.bytes - bytes), deadline,
        ...(inside && !at ? { from: inside.offset, file: inside.file } : {}) });
    } catch { result.unreadable++; }
    if (!read) continue;
    bytes += read.bytes;
    if (read.reread) result.reread = true;
    if (read.partial) result.partial++;
    if (read.count) result.found.push({ id, count: read.count, matches: read.matches.reverse() });
    if (read.next !== undefined) return { ...result, next: { at, inside: { offset: read.next, file: read.file } } };
  }
  return result;
}

/** The conversations a search may read: never a helper's, nor one whose activity lies wholly outside the period. */
export const searchable = (sessions: Session[], { since, until, provider, cwd, sessionId }: { since?: number; until?: number; provider?: Provider; cwd?: string; sessionId?: string }): Session[] =>
  sessions.filter(session => !session.isSubagent && !session.launchedByAgent && (!sessionId || session.id === sessionId)
    && (!provider || session.provider === provider) && (!cwd || session.cwd === cwd)
    && (since === undefined || !(Date.parse(session.updatedAt) < since)) && (until === undefined || !(Date.parse(session.createdAt) >= until)));

/** Most recently active first; ties in a stable order, so a cursor names one place in the list. */
export function ordered(sessions: Session[], after?: { updatedAt: string; id: string }): Session[] {
  const sorted = [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  return after ? sorted.filter(session => session.updatedAt < after.updatedAt || (session.updatedAt === after.updatedAt && session.id < after.id)) : sorted;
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
