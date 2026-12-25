import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectGroup, Provider, Session, SessionStatus } from '../../../shared/types';
import type { SlackStatusSummary } from '../../../shared/slack';
import { finishedAutomationSessionIds } from '../../../shared/automation-sessions';
import { listShows } from '../../../shared/session-activity';
import { getMainSessionId, getMainSessions } from '../../../shared/session-family';
import { putAway } from '../../../shared/session-scope';
import { pageSummary } from '../app/session-summary';
import type { TowerSnapshot } from '../app/use-tower-snapshot';
import { sessionTitle, sortSessions } from '../common/lib';
import { useI18n } from '../i18n/i18n';
import { canvasVisibleSessions, projectGroupChoices, visiblePinnedProjectGroups } from '../project-groups/project-groups';
import { hostOf } from '../remote/hosts';
import { nodeOf } from '../remote/scope';
import { slackCoordinatorSessionIds } from '../slack/slack-chat-selection';
import { acknowledgeSession, conversationRevision, parseReadState, pruneReadState, readStateKey } from './session-read-state';

type StatusFilter = 'all' | SessionStatus;
const emptyProjectGroups: ProjectGroup[] = [];
/** Sessions the list shows at first, and how many more each time. */
const LIST_STEP = 80;

export type SessionList = ReturnType<typeof useSessionList>;

/**
 * The sessions the page knows, as the owner's filters leave them in the list and on the canvas, and which of them have
 * something unread. `activeChatId`: the conversation that is open.
 */
export function useSessionList({ snapshot, view, hosts, hostsComplete }: TowerSnapshot, slack: SlackStatusSummary | null, activeChatId: string | null) {
  const { language } = useI18n();
  const [machine, setMachine] = useState<'all' | 'local' | string>('all');
  const [provider, setProvider] = useState<'all' | Provider>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [project, setProject] = useState('all');
  const [period, setPeriod] = useState('7');
  const [showHidden, setShowHidden] = useState(false);
  const [query, setQuery] = useState('');
  const [listLimit, setListLimit] = useState(LIST_STEP);
  const [showClosed, setShowClosed] = useState(false);
  /** Folders belong to one computer, so choosing a computer lets the folder go. */
  const chooseMachine = useCallback((value: string) => { setMachine(value); setProject('all'); }, []);
  const resetFilters = useCallback(() => { setQuery(''); setMachine('all'); setProvider('all'); setProject('all'); setStatus('all'); }, []);
  const showAllTime = useCallback(() => { resetFilters(); setPeriod('all'); }, [resetFilters]);
  /** Lets go of every filter that could keep a session just made out of the list. */
  const showNewest = useCallback(() => { setShowClosed(false); resetFilters(); setPeriod('7'); }, [resetFilters]);
  const toggleClosed = () => { setShowClosed(value => !value); setListLimit(LIST_STEP); };
  const showMore = () => setListLimit(value => value + LIST_STEP);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Slack's first overview identifies coordinator conversations and finished delegates hidden from the canvas.
  const sessionListReady = snapshot !== null && slack !== null;
  const sessions = view?.sessions || [];
  const groups = view?.groups || emptyProjectGroups;
  const multipleMachines = hosts.length > 1;
  // A machine filter for a computer that is no longer joined shows everything again.
  const machineFilter = machine === 'all' || machine === 'local' || hosts.some(host => host.node === machine) ? machine : 'all';
  const onMachine = useCallback((session: Session) => machineFilter === 'all' || (session.node ?? 'local') === machineFilter, [machineFilter]);
  const groupTitles = useMemo(() => new Map(groups.map(group => [group.cwd, group.title])), [groups]);
  const coordinatorIds = useMemo(() => slackCoordinatorSessionIds(slack?.events || []), [slack?.events]);
  const allMainSessions = useMemo(() => getMainSessions(sessions).filter(session => !coordinatorIds.has(session.id)), [sessions, coordinatorIds]);
  const mainSessions = useMemo(() => allMainSessions.filter(session => !putAway(session)), [allMainSessions]);
  const closedSessions = useMemo(() => allMainSessions.filter(putAway).sort(sortSessions), [allMainSessions]);
  // The page holds only the sessions its list shows; counts and folders cover all of them.
  const summary = useMemo(() => pageSummary(snapshot?.sessionSummary, allMainSessions), [snapshot?.sessionSummary, allMainSessions]);
  const anySessions = summary.counts.open + summary.counts.closed > 0 || sessions.length > 0;
  const selectedMainId = useMemo(() => getMainSessionId(sessions, activeChatId), [sessions, activeChatId]);
  const selectedSession = sessions.find(session => session.id === activeChatId);
  const selectedMainSession = sessions.find(session => session.id === selectedMainId);

  const [readState, setReadState] = useState(() => {
    // best-effort: without storage every conversation starts unread.
    try { return parseReadState(window.localStorage.getItem(readStateKey)); } catch { return {}; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(readStateKey, JSON.stringify(readState)); } catch { /* best-effort: what was read is known until the page reloads. */ }
  }, [readState]);
  const onRead = useCallback((id: string, revision: string) => setReadState(previous => acknowledgeSession(previous, id, revision)), []);
  const revisions = useMemo(() => new Map(sessions.map(session => [session.id, conversationRevision(session, view?.runs)])), [sessions, view?.runs]);
  const unreadIds = useMemo(() => new Set(mainSessions.filter(session => readState[session.id] !== revisions.get(session.id)).map(session => session.id)), [mainSessions, readState, revisions]);
  // Read marks of a computer this page has not heard from yet are kept until it has.
  useEffect(() => {
    if (!view || view.scanning) return;
    const unknown = new Set(hosts.filter(host => host.node && !host.known).map(host => host.node!));
    // This computer's page holds only some of its sessions, so only joined computers' read marks are let go here.
    setReadState(previous => pruneReadState(previous, view.sessions, id => { const node = nodeOf(id); return !node || !hostsComplete || unknown.has(node); }));
  }, [view, hosts, hostsComplete]);

  const filterKey = `${machineFilter}:${provider}:${status}:${project}:${period}:${query}`;
  useEffect(() => { setListLimit(LIST_STEP); }, [filterKey]);
  const hasFilters = machineFilter !== 'all' || provider !== 'all' || status !== 'all' || project !== 'all' || !!query;
  const projects = useMemo(() => projectGroupChoices(summary.folders, groups), [summary.folders, groups, language]);
  const workspaceFolders = useMemo(() => [...summary.folders.map(folder => folder.cwd), ...groups.map(group => group.cwd)], [summary.folders, groups]);
  // In the sidebar, folders of other computers say where they are.
  const projectOptions = useMemo(() => !multipleMachines ? projects : projects.filter(([key]) => machineFilter === 'all' || (nodeOf(key) ?? 'local') === machineFilter)
    .map(([key, name]): [string, string] => { const node = nodeOf(key); return [key, node ? `${name} · ${hostOf(hosts, node)?.name ?? ''}` : name]; }), [projects, multipleMachines, machineFilter, hosts]);
  const filtered = useMemo(() => {
    const term = query.toLocaleLowerCase().trim();
    const cutoff = period === 'all' ? 0 : now - Number(period) * 86_400_000;
    return mainSessions.filter(session => onMachine(session) && (provider === 'all' || session.provider === provider) && (status === 'all' || session.status === status) && (project === 'all' || session.cwd === project) && listShows(session, cutoff) && (!term || `${groupTitles.get(session.cwd) || ''} ${session.customTitle || ''} ${session.title} ${session.agentName || ''} ${session.project} ${session.cwd} ${session.nativeId} ${session.lastMessage}`.toLocaleLowerCase().includes(term))).sort(sortSessions);
  }, [mainSessions, onMachine, provider, status, project, period, query, now, groupTitles]);
  const listedSessions = showClosed ? closedSessions.filter(session => onMachine(session) && (provider === 'all' || session.provider === provider) && (project === 'all' || session.cwd === project) && (!query.trim() || `${groupTitles.get(session.cwd) || ''} ${sessionTitle(session)} ${session.cwd} ${session.lastMessage}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))) : filtered;

  const finishedSlackIds = useMemo(() => finishedAutomationSessionIds(slack?.events || [], sessions, view?.runs || []), [slack?.events, sessions, view?.runs]);
  const canvasCandidates = useMemo(() => filtered.filter(session => !finishedSlackIds.has(session.id)), [filtered, finishedSlackIds]);
  const canvasSessions = useMemo(() => canvasVisibleSessions(canvasCandidates, groups, showHidden), [canvasCandidates, groups, showHidden]);
  // Pinned folders follow the computer filter like sessions do.
  const machineGroups = useMemo(() => machineFilter === 'all' ? groups : groups.filter(group => (nodeOf(group.cwd) ?? 'local') === machineFilter), [groups, machineFilter]);
  const revealableGroups = useMemo(() => visiblePinnedProjectGroups(machineGroups, summary.folders, project, query, true, canvasCandidates), [machineGroups, summary.folders, project, query, canvasCandidates]);
  const canvasHosts = useMemo(() => machineFilter === 'all' ? hosts : hosts.filter(host => (host.node ?? 'local') === machineFilter), [hosts, machineFilter]);
  const visiblePins = useMemo(() => showHidden ? revealableGroups : revealableGroups.filter(group => !group.hidden), [showHidden, revealableGroups]);
  const hasHiddenMatches = !showHidden && (canvasSessions.length < canvasVisibleSessions(canvasCandidates, groups, true).length || revealableGroups.some(group => group.hidden));
  const hasCanvasHistory = summary.canvasHistory || canvasVisibleSessions(summary.uncounted.filter(session => !finishedSlackIds.has(session.id)), [], true).length > 0;

  return {
    machineFilter, chooseMachine, provider, setProvider, status, setStatus, project, setProject, period, setPeriod, showHidden, setShowHidden, query, setQuery, showClosed, setShowClosed, toggleClosed,
    filterKey, hasFilters, resetFilters, showAllTime, showNewest,
    sessionListReady, sessions, groups, multipleMachines, mainSessions, summary, anySessions, selectedMainId, selectedSession, selectedMainSession,
    projects, projectOptions, workspaceFolders, listedSessions, listLimit, showMore, revisions, unreadIds, onRead,
    canvasSessions, canvasHosts, visiblePins, hasHiddenMatches, hasCanvasHistory,
  };
}
