import type { Provider } from './types.js';

/** Searching what conversations say from the page's sidebar (`GET /api/session-search`): one screen's request and answer. */
export interface SessionSearchRequest {
  query: string;
  /** Only messages of the last `days` days; every one when absent. */
  days?: number;
  provider?: Provider;
  /** Only conversations of this folder. */
  cwd?: string;
  /** Where the last answer stopped (`nextCursor`). */
  cursor?: string;
}

/** A message that has every word: where it is (`cursor` pages back to just after it) and the words around the first one. */
export interface SessionSearchMatch { messageId: string; role: 'user' | 'assistant'; timestamp: string; excerpt: string; cursor: number }

export interface SessionSearchHit {
  id: string;
  title: string;
  provider: Provider;
  cwd: string;
  project: string;
  updatedAt: string;
  closed?: true;
  /** The master's own conversation, which no list shows. */
  master?: true;
  /** How many messages of the part read match; `matches` holds the latest of them, newest first. */
  matchCount: number;
  matches: SessionSearchMatch[];
}

export interface SessionSearchPage {
  sessions: SessionSearchHit[];
  /** Conversations read for this answer, without one an earlier answer had begun. */
  searched: number;
  /** Of those, how many could not be read. */
  unreadable?: number;
  /** Of those, how many are too large to be read to their end. */
  partial?: number;
  /** The search began again from the newest conversation: this answer replaces every earlier one. */
  restarted?: true;
  /** This conversation was read again from its start: what earlier answers found in it is dropped first. */
  reread?: string;
  /** There is more to read: the search stopped at its budget or its number of conversations. */
  nextCursor?: string;
}

export const MAX_SEARCH_QUERY = 200;

/** The words of a query as they are looked for: lowercase, each once, the longest (most telling) first. */
export function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
}
