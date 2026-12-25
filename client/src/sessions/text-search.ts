import { useState, useSyncExternalStore } from 'react';
import type { Provider } from '../../../shared/types';
import type { SessionSearchHit, SessionSearchPage } from '../../../shared/session-search';
import { translate as t } from '../i18n/i18n';
import { api } from '../common/lib';

/** What the sidebar asks for: the typed words and the filters it is set to. */
export interface TextSearchRequest { query: string; days?: number; provider?: Provider; cwd?: string }
export interface TextSearchState {
  /** What the hits were searched for; none before the first search. */
  request?: TextSearchRequest;
  /** `paused`: there is more to read, and the owner decides whether to. */
  phase: 'searching' | 'paused' | 'done' | 'failed';
  hits: readonly SessionSearchHit[];
  /** Conversations read so far, and how many of them could not be. */
  searched: number;
  unreadable: number;
  error: string;
}
type ReadPage = (params: URLSearchParams, signal: AbortSignal) => Promise<SessionSearchPage>;

/** A search goes on by itself, one short answer after another, until it shows this many more conversations. */
const ENOUGH = 10;
const SHOWN_MATCHES = 3;
const nothing: TextSearchState = { phase: 'done', hits: [], searched: 0, unreadable: 0, error: '' };
const readPage: ReadPage = (params, signal) => api<SessionSearchPage>(`/api/session-search?${params}`, { signal });

/** What was found answers what the sidebar is set to now; a search of every period also answers any one of them. */
export const answersTextSearch = (found: TextSearchRequest | undefined, wanted: TextSearchRequest): boolean =>
  !!found && found.query === wanted.query && (found.days === undefined || found.days === wanted.days) && found.provider === wanted.provider && found.cwd === wanted.cwd;

/** The search of one page: a new one replaces the last here, and on the worker by the page's own `screen`. */
export class TextSearch {
  private state = nothing;
  private readonly listeners = new Set<() => void>();
  private readonly screen = crypto.randomUUID();
  private running?: AbortController;
  private cursor?: string;
  constructor(private readonly read: ReadPage = readPage) {}

  readonly current = (): TextSearchState => this.state;
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  start(request: TextSearchRequest): Promise<void> {
    this.cursor = undefined;
    this.set({ ...nothing, request });
    return this.more();
  }
  /** Goes on from where the search paused or failed. */
  async more(): Promise<void> {
    const { request, hits } = this.state;
    if (!request) return;
    this.running?.abort();
    const running = this.running = new AbortController();
    const enough = hits.length + ENOUGH;
    this.set({ ...this.state, phase: 'searching', error: '' });
    try {
      do {
        const page = await this.read(this.params(request), running.signal);
        if (running.signal.aborted) return;
        this.cursor = page.nextCursor;
        this.set({ ...this.state, hits: mergeHits(this.state.hits, page.sessions), searched: this.state.searched + page.searched, unreadable: this.state.unreadable + (page.unreadable ?? 0) });
      } while (this.cursor && this.state.hits.length < enough);
      this.set({ ...this.state, phase: this.cursor ? 'paused' : 'done' });
    } catch (error) {
      if (!running.signal.aborted) this.set({ ...this.state, phase: 'failed', error: error instanceof Error ? error.message : t('대화 본문을 검색하지 못했습니다.') });
    }
  }
  pause(): void { this.running?.abort(); this.set({ ...this.state, phase: 'paused' }); }
  clear(): void { this.running?.abort(); this.set(nothing); }

  private params({ query, days, provider, cwd }: TextSearchRequest): URLSearchParams {
    return new URLSearchParams({ q: query, screen: this.screen, ...(days ? { days: String(days) } : {}), ...(provider ? { provider } : {}), ...(cwd ? { cwd } : {}), ...(this.cursor ? { cursor: this.cursor } : {}) });
  }
  private set(state: TextSearchState): void { this.state = state; for (const listener of this.listeners) listener(); }
}

/** A long conversation's matches can come in several answers, each later in it than the last: one hit, latest first. */
export function mergeHits(shown: readonly SessionSearchHit[], found: readonly SessionSearchHit[]): SessionSearchHit[] {
  const hits = new Map(shown.map(hit => [hit.id, hit]));
  for (const hit of found) {
    const before = hits.get(hit.id);
    hits.set(hit.id, before ? { ...hit, matchCount: before.matchCount + hit.matchCount, matches: [...hit.matches, ...before.matches].slice(0, SHOWN_MATCHES) } : hit);
  }
  return [...hits.values()];
}

/** An excerpt cut where the searched words are, so they can be marked. */
export function markWords(excerpt: string, terms: readonly string[]): Array<{ text: string; found: boolean }> {
  if (!terms.length) return [{ text: excerpt, found: false }];
  const words = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  // A split on one group alternates between what is around the words and the words.
  return excerpt.split(words).map((text, index) => ({ text, found: index % 2 === 1 })).filter(part => part.text);
}

export function useTextSearch(): { search: TextSearch; state: TextSearchState } {
  const [search] = useState(() => new TextSearch());
  return { search, state: useSyncExternalStore(search.subscribe, search.current, search.current) };
}
