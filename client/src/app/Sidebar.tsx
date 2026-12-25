import type { ReactNode, RefObject } from 'react';
import { Archive, Check, ChevronDown, Folder, LoaderCircle, Monitor, Plus, RefreshCw, Search, ShieldCheck, Terminal, X } from 'lucide-react';
import { MAX_SEARCH_QUERY } from '../../../shared/session-search';
import { AreaBoundary } from '../common/AreaBoundary';
import { ProviderIcon } from '../common/Icons';
import { providerLabels } from '../common/lib';
import { translate as t, translateMessage } from '../i18n/i18n';
import { hostOf } from '../remote/hosts';
import { nodeOf } from '../remote/scope';
import { SessionRow } from '../sessions/SessionRow';
import { TextSearchResults, TextSearchStart } from '../sessions/SessionTextSearch';
import { SidebarFilters } from '../sessions/SidebarFilters';
import { useTextSearch, type TextSearchRequest } from '../sessions/text-search';
import type { SessionList } from '../sessions/use-session-list';
import type { useSlackMonitor } from '../slack/use-slack-monitor';
import { ToolVersion } from './AutoUpdate';
import { archivedPending } from './page-scope';
import type { Navigation } from './use-navigation';
import type { TowerSnapshot } from './use-tower-snapshot';

/** The session list beside the canvas, over it, or in its place on a phone: search, filters, rows and the agents' health. */
export function Sidebar({ tower, nav, list, slackMonitor, searchRef, showing, note, refresh, refreshing, onNewSession }: {
  tower: TowerSnapshot; nav: Navigation; list: SessionList; slackMonitor: ReturnType<typeof useSlackMonitor>; searchRef: RefObject<HTMLInputElement | null>;
  /** What the list shows: another one tries a failed list again. */
  showing: string; note: ReactNode; refresh: () => void; refreshing: boolean; onNewSession: () => void;
}) {
  const { snapshot, hosts, token, connected } = tower;
  const { phone, sidebarOpen, drawerOpen, closeDrawer, selectSession, openAt } = nav;
  const { machineFilter, chooseMachine, provider, setProvider, status, setStatus, project, setProject, period, setPeriod, query, setQuery, showClosed, toggleClosed, hasFilters, resetFilters, showAllTime,
    sessionListReady, multipleMachines, summary, anySessions, selectedMainId, projectOptions, listedSessions, listLimit, showMore, unreadIds } = list;
  const { slack, loadError: slackLoadError, refresh: refreshSlack } = slackMonitor;
  // The text search follows the list's filters except the status, which says how a conversation is now, not what was said in it.
  const textRequest: TextSearchRequest = { query: query.trim(), ...(period === 'all' ? {} : { days: Number(period) }), ...(provider === 'all' ? {} : { provider }), ...(project === 'all' ? {} : { cwd: project }) };
  const textElsewhere = (machineFilter !== 'all' && machineFilter !== 'local') || (project !== 'all' && !!nodeOf(project));
  const { search: textSearch, state: textFound, shown: textFoundShown } = useTextSearch(textRequest, { elsewhere: textElsewhere, list: `${showClosed} ${status}` });
  const textBlocked = textElsewhere ? 'computer' as const : !snapshot?.sessionSearch ? 'worker' as const : undefined;
  const startTextSearch = () => { if (snapshot && textRequest.query && !textBlocked) void textSearch.start(textRequest); };
  return <>
    {drawerOpen && !phone && <button className="sidebar-scrim" aria-label={t("세션 목록 닫기")} onClick={closeDrawer} />}
    <aside id="session-sidebar" className={`sidebar ${sidebarOpen ? 'open' : ''}`} hidden={!sidebarOpen} aria-label={t("세션 탐색")}><AreaBoundary area={t('세션 목록')} showing={showing}>{note}
      <div className="sidebar-heading"><h2>{t("세션")}</h2><span>{sessionListReady ? summary.counts.open.toLocaleString() : '—'}</span><button className="icon-button refresh-button" onClick={refresh} title={t("세션 새로고침")} aria-label={t("세션 새로고침")} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''} /></button>
        {/* The canvas, which has this button, is behind the list on a phone. */}
        {phone && <button className="new-session-button" onClick={onNewSession} disabled={!token || !connected}><Plus size={15} /><span>{t("새 세션")}</span></button>}</div>
      <div className="search-wrap"><Search size={15} /><input ref={searchRef} type="search" placeholder={t("세션, 프로젝트 검색")} aria-label={t("세션 검색")} value={query} maxLength={MAX_SEARCH_QUERY} enterKeyHint="search" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || !textRequest.query) return; startTextSearch(); if (phone) event.currentTarget.blur(); }} /><kbd>/</kbd></div>
      {snapshot && textRequest.query && !textFoundShown && <TextSearchStart blocked={textBlocked} onStart={startTextSearch} />}
      <div className="provider-filters" aria-label={t("에이전트 종류")}><button className={provider === 'all' ? 'selected' : ''} onClick={() => setProvider('all')} aria-pressed={provider === 'all'}>{t("전체")}</button><button className={provider === 'claude' ? 'selected claude' : ''} onClick={() => setProvider('claude')} aria-pressed={provider === 'claude'}><ProviderIcon provider="claude" size={13} />Claude</button><button className={provider === 'codex' ? 'selected codex' : ''} onClick={() => setProvider('codex')} aria-pressed={provider === 'codex'}><ProviderIcon provider="codex" size={13} />Codex</button></div>
      <div className="sidebar-selects">
        {multipleMachines && <label><Monitor size={13} /><select aria-label={t("컴퓨터 필터")} value={machineFilter} onChange={event => chooseMachine(event.target.value)}><option value="all">{t("모든 컴퓨터")}</option>{hosts.map(host => <option key={host.node ?? 'local'} value={host.node ?? 'local'}>{host.node ? host.name : t("{0} (이 컴퓨터)", { 0: host.name })}</option>)}</select><ChevronDown size={11} /></label>}
        <label><Folder size={13} /><select aria-label={t("프로젝트 필터")} value={project} onChange={event => setProject(event.target.value)}><option value="all">{t("모든 프로젝트")}</option>{projectOptions.map(([path, name]) => <option key={path} value={path}>{name}</option>)}</select><ChevronDown size={11} /></label></div>
      <SidebarFilters status={status} onStatusChange={setStatus} period={period} onPeriodChange={setPeriod} total={sessionListReady ? summary.counts.open : undefined} working={sessionListReady ? summary.counts.working : undefined} completed={sessionListReady ? summary.counts.completed : undefined} />
      <button className={`closed-sessions-toggle ${showClosed ? 'selected' : ''}`} onClick={toggleClosed} aria-pressed={showClosed}><Archive size={12} /><span>{showClosed ? t("열린 세션 보기") : t("종료한 세션")}</span><b>{sessionListReady ? summary.counts.closed : '—'}</b></button>
      {textFoundShown ? <TextSearchResults state={textFound} onlyHere={multipleMachines} onOpen={(hit, match) => openAt({ sessionId: hit.id, messageId: match.messageId, timestamp: match.timestamp, cursor: match.cursor })}
        onMore={() => void textSearch.more()} onPause={() => textSearch.pause()} onClose={() => textSearch.clear()} onAllTime={() => void textSearch.start({ ...textRequest, days: undefined })} /> : <>
      <div className="session-list-label"><span>{showClosed ? t("종료한 세션") : hasFilters ? t("검색 결과") : t("최근 활동")}</span><span>{sessionListReady ? <>{listedSessions.length.toLocaleString()}{t("개")}</> : '—'}{hasFilters && <button onClick={resetFilters} aria-label={t("검색 및 필터 초기화")}><X size={12} /></button>}</span></div>
      <div className="session-list">
        {!sessionListReady || archivedPending(showClosed, snapshot?.sessionScope) ? <div className="sidebar-loading">{slackLoadError && !slack ? <><span role="alert">{translateMessage(slackLoadError)}</span><button onClick={() => void refreshSlack()}>{t("다시 시도")}</button></> : <><LoaderCircle className="spin" size={17} /><span>{t("세션을 찾고 있습니다")}</span></>}</div>
          : listedSessions.length ? <>{listedSessions.slice(0, listLimit).map(session => <SessionRow key={session.id} session={session} selected={selectedMainId === session.id} unread={unreadIds.has(session.id)} onSelect={selectSession} machine={multipleMachines ? hostOf(hosts, session.node)?.name : undefined} stale={!!session.node && !hostOf(hosts, session.node)?.live} />)}{listedSessions.length > listLimit && <button className="load-more-sessions" onClick={showMore}>{t("세션 더 보기")}{' '}<ChevronDown size={13} /><span>{Math.min(listLimit, listedSessions.length)} / {listedSessions.length.toLocaleString()}</span></button>}</>
          : <div className="sidebar-empty"><Search size={22} /><span>{showClosed ? t("종료한 세션이 없습니다") : anySessions ? t("조건에 맞는 세션이 없습니다") : t("아직 발견된 세션이 없습니다")}</span>{anySessions && <button onClick={showAllTime}>{t("전체 기록 보기")}</button>}</div>}
      </div></>}
      <div className="providers-health"><div className="providers-health-label"><Terminal size={12} /><span>{t("로컬 에이전트")}</span>{snapshot?.scanning && <LoaderCircle size={11} className="spin" />}</div>
        {(['claude', 'codex'] as const).map(name => { const health = snapshot?.providers.find(item => item.provider === name); return <div className="provider-health" key={name} title={(health?.error ? translateMessage(health.error) : undefined) || health?.executable || t("{0} 상태 확인 중", { 0: providerLabels[name] })}><ProviderIcon provider={name} size={13} /><span>{providerLabels[name]}</span><ToolVersion tool={snapshot?.autoUpdate?.tools[name]} /><span className={health?.available ? 'available' : 'unavailable'}>{health ? health.available ? <><Check size={10} />{t("사용 가능")}</> : t("CLI 없음") : t("확인 중")}</span></div>; })}
        <p><ShieldCheck size={10} />{t("이 Mac의 에이전트와 연결됩니다")}</p></div></AreaBoundary></aside>
  </>;
}
