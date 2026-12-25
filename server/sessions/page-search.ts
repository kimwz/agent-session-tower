import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Session } from '../../shared/types.js';
import { TowerError } from '../../shared/errors.js';
import { MAX_SEARCH_QUERY, searchTerms, type SessionSearchHit, type SessionSearchPage } from '../../shared/session-search.js';
import { excerpt, ordered, searchable, searchConversations, type ConversationMatches, type SearchBudget, type SearchConversation } from './search.js';

/** One answer is quick and small, so the page shows what it has, goes on by asking again, and can stop between answers. */
export const PAGE_SEARCH_BUDGET: SearchBudget = { ms: 2000, bytes: 512 * 1024 * 1024 };
const PAGE_HITS = 20;
const DAY_MS = 86_400_000;
/** Searches whose conversations are remembered, for the owner's few screens; one forgotten starts over. */
const KEPT_SEARCHES = 50;

/** `<search>.<index of the next conversation>`, and where inside it (`.<offset>.<file>`) when it was not finished. */
const CURSOR = /^([\w-]{8,32})\.(\d{1,9})(?:\.(\d{1,15})\.(\d{1,16}))?$/;
const RequestSchema = z.object({ query: z.string().trim().min(1).max(MAX_SEARCH_QUERY), days: z.number().positive().max(36_500).optional(),
  provider: z.enum(['claude', 'codex']).optional(), cwd: z.string().max(4096).optional(), cursor: z.string().regex(CURSOR).optional() }).strict();

/** The owner's own search of every conversation on this computer (closed and archived ones too), from the page's sidebar. */
export class PageSearch {
  /**
   * What each recent search reads, in order, fixed when it starts: a conversation that goes on while the search is paused
   * keeps its place, where the latest order would move it ahead of what was read and so out of the search. Least recently
   * used first.
   */
  private readonly searches = new Map<string, { ids: string[]; since?: number }>();
  constructor(private readonly options: { sessions(): Session[]; search: SearchConversation; budget?: SearchBudget }) {}

  async run(input: unknown): Promise<SessionSearchPage> {
    const parsed = RequestSchema.safeParse(input);
    if (!parsed.success) throw new TowerError('invalid', '검색 요청이 올바르지 않습니다.');
    const { query, days, provider, cwd, cursor } = parsed.data;
    const [, given, index, offset, file] = CURSOR.exec(cursor ?? '') ?? [];
    const sessions = this.options.sessions();
    const known = given === undefined ? undefined : this.searches.get(given);
    // A search this worker does not know (it replaced the one that did) starts over.
    const since = known ? known.since : days ? Date.now() - days * DAY_MS : undefined;
    const running = known ?? { ids: ordered(searchable(sessions, { since, provider, cwd })).map(session => session.id), since };
    const name = known ? given! : randomBytes(9).toString('base64url');
    this.searches.delete(name);
    this.searches.set(name, running);
    if (this.searches.size > KEPT_SEARCHES) this.searches.delete(this.searches.keys().next().value!);

    const from = known ? Number(index) : 0;
    const inside = known && offset !== undefined ? { offset: Number(offset), file: Number(file) } : undefined;
    const { found, searched, unreadable, partial, reread, next } = await searchConversations(running.ids.slice(from), this.options.search,
      { query, prose: true, limit: PAGE_HITS, since }, this.options.budget ?? PAGE_SEARCH_BUDGET, inside);
    const terms = searchTerms(query);
    const byId = new Map(sessions.map(session => [session.id, session]));
    return { sessions: found.flatMap(item => { const session = byId.get(item.id); return session ? [hit(session, item, terms)] : []; }),
      searched: searched - (inside ? 1 : 0), ...(unreadable ? { unreadable } : {}), ...(partial ? { partial } : {}),
      ...(given !== undefined && !known ? { restarted: true as const } : {}), ...(reread ? { reread: running.ids[from]! } : {}),
      ...(next ? { nextCursor: [name, from + next.at, ...(next.inside ? [next.inside.offset, next.inside.file ?? 0] : [])].join('.') } : {}) };
  }
}

/** The page with each conversation's title and closing as `current` has them: both change outside the worker's own list. */
export const asListed = (page: SessionSearchPage, current: (id: string) => Session | undefined): SessionSearchPage => ({ ...page, sessions: page.sessions.map(item => {
  const session = current(item.id);
  if (!session) return item;
  const { closed: _, ...rest } = item;
  return { ...rest, title: titleOf(session), ...(session.closed ? { closed: true as const } : {}) };
}) });

const titleOf = (session: Session): string => session.customTitle || session.title;

function hit(session: Session, { count, matches }: ConversationMatches, terms: string[]): SessionSearchHit {
  return { id: session.id, title: titleOf(session), provider: session.provider, cwd: session.cwd, project: session.project, updatedAt: session.updatedAt,
    ...(session.closed ? { closed: true as const } : {}), ...(session.master ? { master: true as const } : {}), matchCount: count,
    // Short enough for the word to be seen in a narrow sidebar.
    matches: matches.map(({ message, cursor }) => ({ messageId: message.id, role: message.role === 'user' ? 'user' : 'assistant', timestamp: message.timestamp,
      excerpt: excerpt(message.text, terms, 30, 160), cursor })) };
}
