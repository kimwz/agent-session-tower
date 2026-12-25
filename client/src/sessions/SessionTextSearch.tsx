import { useMemo } from 'react';
import { ChevronDown, LoaderCircle, Search, TextSearch as TextSearchIcon, TriangleAlert, X } from 'lucide-react';
import { searchTerms, type SessionSearchHit, type SessionSearchMatch } from '../../../shared/session-search';
import { absoluteTime, providerLabels } from '../common/lib';
import { ProviderIcon } from '../common/Icons';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { markWords, type TextSearchState } from './text-search';

/** Why the text of conversations cannot be searched now: the worker is older, or the list shows another computer's. */
export type TextSearchBlock = 'worker' | 'computer';

/** Below the title filter: starts the search of what the conversations say. */
export function TextSearchStart({ blocked, onStart }: { blocked?: TextSearchBlock; onStart: () => void }) {
  useI18n();
  if (blocked) return <p className="text-search-note" role="status">{blocked === 'worker' ? t('본문에서 찾기는 실행 워커가 업데이트된 뒤에 쓸 수 있습니다. 진행 중인 작업이 끝나면 바뀝니다.')
    : t('본문에서 찾기는 이 컴퓨터의 대화에서만 됩니다.')}</p>;
  return <button type="button" className="text-search-start" onClick={onStart}><TextSearchIcon size={13} aria-hidden="true" /><span>{t('본문에서 찾기')}</span><kbd>Enter</kbd></button>;
}

/** What the conversations say, in place of the session list: each match opens its conversation at that message. */
export function TextSearchResults({ state, onlyHere, onOpen, onMore, onPause, onAllTime, onClose }: { state: TextSearchState;
  /** Other computers are shown too, whose conversations this does not search. */
  onlyHere: boolean; onOpen: (hit: SessionSearchHit, match: SessionSearchMatch) => void; onMore: () => void; onPause: () => void;
  /** Searches every period, leaving the list's own as it is. */
  onAllTime: () => void; onClose: () => void }) {
  useI18n();
  const { phase, hits, searched, unreadable, partial } = state;
  const days = state.request?.days;
  const period = days === undefined ? t('전체 기록') : days === 1 ? t('최근 24시간') : days === 7 ? t('최근 7일') : t('최근 30일');
  const terms = useMemo(() => searchTerms(state.request?.query ?? ''), [state.request?.query]);
  const progress = phase === 'searching' ? t('찾는 중 · 대화 {0}개를 읽었습니다', { 0: searched.toLocaleString() })
    : phase === 'done' ? hits.length ? t('대화 {0}개를 모두 읽었습니다', { 0: searched.toLocaleString() }) : t('대화 {0}개를 모두 읽었지만 찾지 못했습니다', { 0: searched.toLocaleString() })
      : t('대화 {0}개까지 읽었습니다', { 0: searched.toLocaleString() });
  return <>
    <div className="session-list-label"><span>{t('본문 검색 결과')} · {period}</span><span>{hits.length.toLocaleString()}{t('개')}<button type="button" onClick={onClose} aria-label={t('본문 검색 닫기')} title={t('본문 검색 닫기')}><X size={12} /></button></span></div>
    <div className="session-list text-search-results">
      {hits.map(hit => <section key={hit.id} className="text-search-hit">
        <div className="text-search-hit-heading"><span className={`text-search-provider ${hit.provider}`} title={providerLabels[hit.provider]}><ProviderIcon provider={hit.provider} size={12} /></span><strong title={hit.title}>{hit.title || t('제목 없는 세션')}</strong></div>
        <p className="text-search-hit-meta"><span title={hit.cwd}>{hit.project}</span>{hit.master && <b>{t('마스터')}</b>}{hit.closed && <b>{t('종료됨')}</b>}</p>
        {hit.matches.map(match => <button type="button" key={`${match.messageId}:${match.cursor}`} className="text-search-match" onClick={() => onOpen(hit, match)}>
          <span className="text-search-match-meta"><span>{match.role === 'user' ? t('나') : t('에이전트')}</span><time dateTime={match.timestamp}>{absoluteTime(match.timestamp)}</time></span>
          <span className="text-search-excerpt">{markWords(match.excerpt, terms).map((part, index) => part.found ? <mark key={index}>{part.text}</mark> : part.text)}</span>
        </button>)}
        {hit.matchCount > hit.matches.length && <p className="text-search-hit-rest">{t('이 대화에 {0}곳 더 있습니다', { 0: (hit.matchCount - hit.matches.length).toLocaleString() })}</p>}
      </section>)}
      <div className="text-search-status">
        {phase === 'failed' ? <p role="alert"><TriangleAlert size={12} aria-hidden="true" />{translateMessage(state.error)}</p>
          : <p role="status">{phase === 'searching' && <LoaderCircle className="spin" size={12} aria-hidden="true" />}{progress}</p>}
        {unreadable > 0 && <p>{t('{0}개는 기록을 읽지 못했습니다', { 0: unreadable.toLocaleString() })}</p>}
        {partial > 0 && <p>{t('{0}개는 기록이 너무 커서 앞부분만 찾았습니다', { 0: partial.toLocaleString() })}</p>}
        {onlyHere && <p>{t('이 컴퓨터의 대화만 찾습니다')}</p>}
        {phase === 'searching' && <button type="button" onClick={onPause}>{t('멈추기')}</button>}
        {phase === 'paused' && <button type="button" onClick={onMore}>{t('더 찾기')}<ChevronDown size={12} aria-hidden="true" /></button>}
        {phase === 'failed' && <button type="button" onClick={onMore}>{t('다시 시도')}</button>}
        {phase === 'done' && days !== undefined && <button type="button" onClick={onAllTime}><Search size={11} aria-hidden="true" />{t('전체 기록에서 찾기')}</button>}
      </div>
    </div>
  </>;
}
