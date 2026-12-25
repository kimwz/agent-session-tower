import { z } from 'zod';
import type { Session } from '../../shared/types.js';
import { TowerError } from '../../shared/errors.js';
import { MAX_SEARCH_QUERY, searchTerms, type SessionSearchHit, type SessionSearchPage } from '../../shared/session-search.js';
import { excerpt, searchConversations, type ConversationMatches, type SearchBudget, type SearchConversation } from './search.js';

/** One answer is quick and small, so the page shows what it has, goes on by asking again, and can stop between answers. */
export const PAGE_SEARCH_BUDGET: Omit<SearchBudget, 'signal'> = { ms: 2000, bytes: 512 * 1024 * 1024 };
const PAGE_HITS = 20;
const DAY_MS = 86_400_000;

const RequestSchema = z.object({ query: z.string().trim().min(1).max(MAX_SEARCH_QUERY), days: z.number().positive().max(36_500).optional(),
  provider: z.enum(['claude', 'codex']).optional(), cwd: z.string().max(4096).optional(), cursor: z.string().min(1).max(500).optional(),
  screen: z.string().regex(/^[\w-]{1,64}$/).optional() }).strict();

/** The owner's own search of every conversation on this computer (closed and archived ones too), from the page's sidebar. */
export class PageSearch {
  /** The search each screen has under way. */
  private readonly running = new Map<string, AbortController>();
  constructor(private readonly options: { sessions(): Session[]; search: SearchConversation; budget?: Omit<SearchBudget, 'signal'> }) {}

  async run(input: unknown): Promise<SessionSearchPage> {
    const parsed = RequestSchema.safeParse(input);
    if (!parsed.success) throw new TowerError('invalid', '검색 요청이 올바르지 않습니다.');
    const { query, days, provider, cwd, cursor, screen } = parsed.data;
    const controller = new AbortController();
    if (screen) {
      this.running.get(screen)?.abort(new TowerError('conflict', '새 검색을 시작해 앞의 검색을 멈췄습니다.'));
      this.running.set(screen, controller);
    }
    try {
      const result = await searchConversations(this.options.sessions(), this.options.search, { query, prose: true, limit: PAGE_HITS,
        ...(days ? { since: Date.now() - days * DAY_MS } : {}), ...(provider ? { provider } : {}), ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) },
      { ...(this.options.budget ?? PAGE_SEARCH_BUDGET), signal: controller.signal });
      const terms = searchTerms(query);
      return { sessions: result.found.map(item => hit(item, terms)), searched: result.searched - Number(result.resumed),
        ...(result.unreadable ? { unreadable: result.unreadable } : {}), ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}) };
    } finally { if (screen && this.running.get(screen) === controller) this.running.delete(screen); }
  }
}

function hit({ session, count, matches }: ConversationMatches, terms: string[]): SessionSearchHit {
  return { id: session.id, title: session.customTitle || session.title, provider: session.provider, cwd: session.cwd, project: session.project, updatedAt: session.updatedAt,
    ...(session.closed ? { closed: true as const } : {}), ...(session.master ? { master: true as const } : {}), matchCount: count,
    // Short enough for the word to be seen in a narrow sidebar.
    matches: matches.map(({ message, cursor }) => ({ messageId: message.id, role: message.role === 'user' ? 'user' : 'assistant', timestamp: message.timestamp,
      excerpt: excerpt(message.text, terms, 30, 160), cursor })) };
}
