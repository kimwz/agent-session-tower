import { loadModelSettings } from '../models/model-settings';
import { useSlackReadState } from '../slack/use-slack-read-state';
import { slackProposalsShown } from '../slack/slack-read-state';
import { WorkspaceOverlayProvider } from '../workspace/WorkspaceOverlay';
import { AuthGate } from '../auth/AuthGate';
import { TriggerMonitorPanel } from '../triggers/TriggerMonitorPanel';
import { GitHubReplyProposals } from '../triggers/GitHubReplyProposals';
import { useMonitorTabs, useTriggerEvents, useTriggerReadState } from '../triggers/use-trigger-monitor';
import { monitorVisible } from '../triggers/trigger-monitor';
import { SlackConversationBanner } from '../slack/SlackReplyProposals';
import { useSlackMonitor } from '../slack/use-slack-monitor';
import { openShareRequestFromAddress } from '../secrets/share-request';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LoaderCircle, Monitor, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import type { Run } from '../../../shared/types';
import { Graph } from '../graph/Graph';
import { ProvidersContext } from '../common/providers-context';
import { AreaBoundary } from '../common/AreaBoundary';
import { lazyPart } from '../common/lazy-part';
import { FailedChat } from '../chat/FailedChat';
import { isAutoPromptShortcut, isNewSessionShortcut, isShowAllShortcut } from '../graph/canvas-shortcuts';
import { useSessionList } from '../sessions/use-session-list';
import { reconcileApprovalDecisions } from '../chat/chat-approvals';
import { putAway } from '../../../shared/session-scope';
import { pageScope } from './page-scope';
import { hostOf, hostProblem, workspaceNote } from '../remote/hosts';
import { localPart, nodeOf, scopedId } from '../remote/scope';
import type { MasterFilter } from '../../../shared/master';
import { masterOpener, screenSelect, TodoAgentContext, useTodoSessionBadges, type TodoAgentView } from '../todo/todo-agents';
import { AppDialogs, useAppDialogs } from './AppDialogs';
import { AppHeader } from './AppHeader';
import { Sidebar } from './Sidebar';
import { readPage, useNavigation } from './use-navigation';
import { useSessionChanges } from './use-session-changes';
import { useSnapshotStream, useTowerSnapshot } from './use-tower-snapshot';

const ChatPanel = lazyPart(() => import('../chat/ChatPanel').then(module => ({ default: module.ChatPanel })));
const editingControls = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
const shortcutEditingControls = 'input:not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

const WorkspacePage = lazyPart(() => import('../workspace/WorkspacePage').then(module => ({ default: module.WorkspacePage })));
const MasterDock = lazyPart(() => import('../master/MasterDock').then(module => ({ default: module.MasterDock })));
// Its props stay the same while snapshots arrive, so the board is not drawn again for each.
const TodoPage = lazyPart(() => import('../todo/TodoPage').then(module => ({ default: memo(module.TodoPage) })));
/** A conversation's runs, the newest first. */
const runsOf = (runs: readonly Run[] | undefined, sessionId: string | null) => (runs || []).filter(run => run.sessionId === sessionId).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));

export function App() {
  const params = new URLSearchParams(window.location.search);
  const cwd = params.get('workspace');
  return <AuthGate>{cwd ? <AreaBoundary area={t('작업 공간')} whole><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}><WorkspacePage cwd={cwd} initialTool={params.get('tool') || 'editor'} /></Suspense></AreaBoundary> : <WorkspaceOverlayProvider><TowerApp /></WorkspaceOverlayProvider>}</AuthGate>;
}

/** The page's parts and what passes between them: what a part keeps is in its own hook, called here in the order they need each other. */
function TowerApp() {
  const { language } = useI18n();
  const tower = useTowerSnapshot();
  const { snapshot, view, hosts, hostsComplete, connected, token, loadError } = tower;
  const slackMonitor = useSlackMonitor(connected, token);
  const { slack, error: slackError, loadError: slackLoadError, refresh: refreshSlack } = slackMonitor;
  const nav = useNavigation(slack);
  const { page, activeChatId, selectedSlackId, triggerEventId, monitorOpen, panelOpen, selectSession, selectSlack, selectTriggerEvent, closePanel, switchPage, phone, sidebarOpen, drawerOpen, listIsPage, openSidebar, closeDrawer, showHelp, setShowHelp, todoChatId, setTodoChatId, closeTodoChat, todoChatClose, setIssueChatId, issueChatClose } = nav;
  const list = useSessionList(tower, slack, activeChatId);
  const { sessionListReady, sessions, groups, summary, selectedMainId, selectedSession, selectedMainSession, workspaceFolders, unreadIds, showClosed, showHidden, setShowHidden, filterKey, canvasSessions, visiblePins, hasHiddenMatches, hasCanvasHistory } = list;
  // The page holds only the sessions its list shows and the opened session's family (shared/session-scope.ts); the Todo
  // page also every master session, for its issue masters, and the family of the chat it shows.
  const scope = useMemo(() => pageScope(list.period, showClosed, nav.focusId, page === 'todo'), [list.period, showClosed, nav.focusId, page]);
  const { refresh, refreshing } = useSnapshotStream(tower, scope);
  const changes = useSessionChanges(tower, nav, list, refresh);
  const dialogs = useAppDialogs();
  const { showNewSession, showAutoPrompt, issueCwd, openNewSession, openAutoPrompt } = dialogs;
  // Work each todo's issue master handed out that is still running, as the master host follows it (MasterDock's overview).
  const [issueTasks, setIssueTasks] = useState<Readonly<Record<string, number>>>({});
  const searchRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const canvasPointerScope = useRef(true);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);

  // Forms start from Settings › Models; read once so they open with it.
  // best-effort: they start from the defaults until a later connection reads it.
  useEffect(() => { if (token && connected) loadModelSettings(token).catch(() => {}); }, [token, connected]);
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  useEffect(() => { if (view) reconcileApprovalDecisions(view.runs); }, [view?.runs]);
  // A share push opened in a new window: its secret's sharing opens once the settings can.
  useEffect(() => { if (token) openShareRequestFromAddress(); }, [token]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('.workspace-overlay')) return;
      // The Todo page has keys of its own; only the help closes here.
      if (page === 'todo') {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        if (showHelp) { event.preventDefault(); setShowHelp(false); }
        // The master's conversation over the page, as the canvas closes its own (the page's Esc waits for it).
        else if (todoChatId && !document.querySelector('dialog[open], [aria-modal="true"], .todo-popover')) { event.preventDefault(); closeTodoChat(); }
        return;
      }
      if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) && !target.isContentEditable) { event.preventDefault(); openSidebar(); requestAnimationFrame(() => searchRef.current?.focus()); }
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (showNewSession || showAutoPrompt || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (showHelp) { event.preventDefault(); setShowHelp(false); return; }
      if (drawerOpen) { event.preventDefault(); closeDrawer(); sidebarToggleRef.current?.focus(); return; }
      if (panelOpen) {
        event.preventDefault();
        closePanel();
        requestAnimationFrame(() => canvasRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [closePanel, panelOpen, showHelp, setShowHelp, showNewSession, showAutoPrompt, drawerOpen, closeDrawer, openSidebar, page, todoChatId, closeTodoChat]);
  useEffect(() => {
    const inCanvasContext = (element: Element | null) => {
      if (!element || element.closest(`${shortcutEditingControls}, .chat-panel, .workspace-overlay, .help-popover, dialog, [role="dialog"]`)) return false;
      if (element.closest('.sidebar')) return listIsPage;
      return !!canvasRef.current?.contains(element) || (canvasPointerScope.current && (element === document.body || element === document.documentElement
        || element.id === 'root' || element.matches('.app, .workspace')));
    };
    const handler = (event: KeyboardEvent) => {
      const showAllShortcut = isShowAllShortcut(event);
      const newSessionShortcut = isNewSessionShortcut(event);
      if ((!isAutoPromptShortcut(event) && !showAllShortcut && !newSessionShortcut) || showHelp || showNewSession || showAutoPrompt || (drawerOpen && !listIsPage)
        || !canvasRef.current?.getClientRects().length
        || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      const inShortcutContext = (element: Element | null) => inCanvasContext(element) || (newSessionShortcut && !!element?.closest('.sidebar-toggle'));
      if (!inShortcutContext(event.target instanceof Element ? event.target : document.activeElement) || !inShortcutContext(document.activeElement)) return;
      if (newSessionShortcut && (!token || !connected)) return;
      event.preventDefault();
      if (showAllShortcut) setShowHidden(value => !value);
      else { canvasRef.current?.focus({ preventScroll: true }); if (newSessionShortcut) openNewSession(); else openAutoPrompt(); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [openAutoPrompt, openNewSession, showHelp, showNewSession, showAutoPrompt, drawerOpen, listIsPage, token, connected, setShowHidden]);
  // The master agent works the page through its own controls and setters, never through state of its own.
  const { resetFilters, setQuery, setProvider, setStatus, setPeriod, chooseMachine, setProject, setShowClosed } = list;
  const masterControls = useMemo(() => ({
    selectSession: screenSelect(selectSession, todoChatClose),
    openMaster: masterOpener(() => readPage() === 'todo', setTodoChatId, selectSession),
    openNewSession,
    openAutoPrompt,
    showHelp: () => setShowHelp(true),
    // The sessions it shows and filters are the canvas's: from the Todo page it goes back there first.
    // On a phone they are a screen of their own, never one over the conversation they were asked for from.
    showSessions: () => {
      switchPage('canvas');
      if (phone && panelOpen) closePanel();
      else openSidebar();
    },
    filter: (filter: MasterFilter) => {
      switchPage('canvas');
      if (filter.reset) resetFilters();
      if (filter.query !== undefined) setQuery(filter.query);
      if (filter.provider) setProvider(filter.provider);
      if (filter.status) setStatus(filter.status);
      if (filter.period) setPeriod(filter.period);
      if (filter.computer) chooseMachine(filter.computer);
      const node = filter.computer && filter.computer !== 'all' && filter.computer !== 'local' ? filter.computer : undefined;
      if (filter.project !== undefined) setProject(filter.project ? scopedId(node, filter.project) : 'all');
      if (filter.closed !== undefined) setShowClosed(filter.closed);
      if (filter.showHidden !== undefined) setShowHidden(filter.showHidden);
    },
  }), [selectSession, todoChatClose, setTodoChatId, openNewSession, openAutoPrompt, setShowHelp, switchPage, phone, panelOpen, closePanel, openSidebar, resetFilters, setQuery, setProvider, setStatus, setPeriod, chooseMachine, setProject, setShowClosed, setShowHidden]);

  const panelVisible = page !== 'todo' && !showHelp && !showNewSession && !showAutoPrompt && !issueCwd && !drawerOpen;
  const { unreadIds: slackUnreadIds, acknowledge: acknowledgeSlack } = useSlackReadState(slack?.events || [], selectedSlackId, panelVisible);
  const { events: triggerEvents, hasMore: triggerHasMore, loadMore: loadMoreTriggers, update: updateTriggerEvent } = useTriggerEvents(snapshot?.triggers, token);
  const { unreadIds: triggerUnreadIds, acknowledge: acknowledgeTrigger } = useTriggerReadState(triggerEvents, !!snapshot?.triggers, panelVisible);
  const triggerMonitor = useMonitorTabs({ slack, overview: snapshot?.triggers, events: triggerEvents, slackUnreadIds, triggerUnreadIds, hasMore: triggerHasMore, loadMore: loadMoreTriggers });
  const selectedSlack = slack?.events.find(event => event.id === selectedSlackId);
  const [slackShown, setSlackShown] = useState('');
  const slackResultShown = slackProposalsShown(selectedSlack, slackShown);
  const { onRead } = list;
  const onConversationRead = useCallback((id: string, revision: string) => { onRead(id, revision); if (id === activeChatId && slackResultShown) acknowledgeSlack(); }, [onRead, activeChatId, slackResultShown, acknowledgeSlack]);
  const currentRuns = useMemo(() => runsOf(view?.runs, activeChatId), [view?.runs, activeChatId]);
  // The Todo page's issue masters: this computer's sessions, and their chat drawn as the canvas draws its own.
  const localSessions = snapshot?.sessions;
  const { onSessionUpdate, acknowledgeOutcomeOf } = changes;
  // The Todo page's chats (an issue master's, the master's over the page) never hold the canvas's panel width.
  const todoChat = useCallback((sessionId: string, onClose: () => void, widthProperty: string | null) => {
    const session = localSessions?.find(item => item.id === sessionId);
    return <AreaBoundary area={t('대화창')} showing={sessionId} onClose={onClose} frame={failure => <FailedChat widthProperty={widthProperty}>{failure}</FailedChat>}><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}>
      <ChatPanel key={sessionId} sessionId={sessionId} session={session} allSessions={sessions} workspaceFolders={workspaceFolders} provider={(snapshot?.providers ?? []).find(item => item.provider === (session?.provider ?? (sessionId.startsWith('claude') ? 'claude' : 'codex')))}
        compactionReady={!!snapshot?.compaction} runs={runsOf(view?.runs, sessionId)} token={token} connected={connected} onClose={onClose} onNavigate={selectSession} onSnapshotRefresh={refresh} onSessionUpdate={onSessionUpdate}
        onAcknowledgeOutcome={() => acknowledgeOutcomeOf(sessionId)} widthProperty={widthProperty} />
    </Suspense></AreaBoundary>;
  }, [localSessions, view?.runs, sessions, workspaceFolders, snapshot?.providers, snapshot?.compaction, token, connected, selectSession, refresh, onSessionUpdate, acknowledgeOutcomeOf]);
  const todoAgentView = useMemo((): TodoAgentView => {
    const byId = new Map((localSessions ?? []).map(session => [session.id, session]));
    return {
      session: id => byId.get(id),
      running: taskId => issueTasks[taskId] ?? 0,
      chat: (sessionId, onClose) => <ShownChat sessionId={sessionId} onShown={setIssueChatId} onClose={onClose} closer={issueChatClose}>{todoChat(sessionId, onClose, null)}</ShownChat>,
    };
  }, [localSessions, todoChat, issueTasks, setIssueChatId, issueChatClose]);
  const todoBadges = useTodoSessionBadges(snapshot?.todoRevision);
  const chatHostEntry = activeChatId ? hostOf(hosts, nodeOf(activeChatId)) : undefined;
  const chatHost = chatHostEntry?.node ? { name: chatHostEntry.name, live: chatHostEntry.live, canWork: chatHostEntry.canWork, problem: hostProblem(chatHostEntry), workspace: chatHostEntry.workspace, workspaceNote: workspaceNote(chatHostEntry), ...(chatHostEntry.compaction ? { compaction: true } : {}) }
    : activeChatId && nodeOf(activeChatId) ? { name: t("더 이상 연결되지 않은 컴퓨터"), live: false, canWork: false, workspace: false, problem: t("그 컴퓨터는 더 이상 연결되어 있지 않습니다.") } : undefined;
  /** What the canvas and the session list show: opening something else, or coming back to them, tries a failed one again. */
  const canvasShows = `${page} ${activeChatId} ${showClosed} ${filterKey}`;
  const canvasEmptyState = !canvasSessions.length && !visiblePins.length && <div className="graph-empty canvas-empty">
    <h3>{hasHiddenMatches ? t("폴더가 숨겨져 있습니다") : hasCanvasHistory ? t("표시할 세션이 없습니다") : t("새 세션을 시작해 보세요")}</h3>
    <p>{hasHiddenMatches ? t("전체보기를 켜면 현재 필터에 맞는 숨긴 폴더와 세션을 볼 수 있습니다.") : hasCanvasHistory ? t("검색어나 필터를 바꾸면 다른 세션을 볼 수 있습니다.") : t("Claude Code 또는 Codex를 선택해 이곳에서 작업을 시작할 수 있습니다.")}</p>
    {hasHiddenMatches ? <button className="secondary-button" onClick={() => setShowHidden(true)}>{t("전체보기 켜기")}</button> : hasCanvasHistory ? <button className="secondary-button" onClick={list.showAllTime}><RefreshCw size={13} />{t("전체 기록 보기")}</button> : <button className="secondary-button" onClick={() => openNewSession()} disabled={!token || !connected}><Plus size={13} />{t("새 세션")}</button>}
  </div>;

  const listCoversCanvas = nav.shownPage === null;
  const loadErrorNote = loadError && <div className="main-error canvas-error" role="alert"><TriangleAlert size={15} /><span>{translateMessage(loadError)}</span><button onClick={refresh}>{t("다시 시도")}</button></div>;

  return <div className={page === 'todo' ? `app todo-mode ${nav.todoSidebarOpen ? '' : 'sidebar-closed'}` : `app ${panelOpen ? 'has-chat' : ''} ${sidebarOpen ? '' : 'canvas-only sidebar-closed'}`} onPointerDownCapture={event => {
    // Clicking ordinary sidebar/chat text can leave body focused. Preserve the
    // interaction scope so that fallback does not turn a canvas key into a global one.
    // Portalled dialogs bubble through React; keep their opener's scope intact.
    if (!(event.target instanceof Element) || event.target.closest('dialog, [role="dialog"], [aria-modal="true"]')) return;
    canvasPointerScope.current = !!canvasRef.current?.contains(event.target) || event.target === event.currentTarget || event.target.matches('.workspace') || (listIsPage && !!event.target.closest('.sidebar'));
  }}>
    <AppHeader tower={tower} nav={nav} list={list} toggleRef={sidebarToggleRef} refresh={refresh} />
    {page === 'todo' && <div className="workspace todo-workspace"><AreaBoundary area={t('할 일')}><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}><TodoAgentContext.Provider value={todoAgentView}><TodoPage token={token} revision={snapshot?.todoRevision} sidebarOpen={nav.todoSidebarOpen} drawer={nav.todoDrawer} onSidebarOpen={nav.onTodoSidebarOpen} onTaskOpen={closeTodoChat}
        onBackgroundClick={todoChatId ? closeTodoChat : undefined} /></TodoAgentContext.Provider></Suspense></AreaBoundary>
      {todoChatId && <div className="todo-master-chat">{todoChat(todoChatId, closeTodoChat, '--todo-chat-panel-width')}</div>}</div>}
    {/* The canvas stays mounted, hidden, while Todo is shown, so its view, zoom and open conversation are as left. */}
    <div className="workspace" hidden={page === 'todo'}>
      <Sidebar tower={tower} nav={nav} list={list} slackMonitor={slackMonitor} searchRef={searchRef} showing={canvasShows} note={listCoversCanvas && loadErrorNote} refresh={refresh} refreshing={refreshing} onNewSession={() => openNewSession()} />
      <main ref={canvasRef} className="main-area" tabIndex={-1} inert={listCoversCanvas} onPointerDownCapture={event => {
        // React Flow may prevent the browser's usual blur during a canvas drag.
        // Focus the canvas explicitly while preserving its interactive controls.
        if (event.button === 0 && event.target instanceof Element && !event.target.closest(`${editingControls}, button, a, summary, [role="button"]`)) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}>
        <AreaBoundary area={t('캔버스')} showing={canvasShows}>
        {!listCoversCanvas && loadErrorNote}
        {!snapshot || !sessionListReady || (snapshot.scanning && sessions.length === 0 && !visiblePins.length && !monitorVisible(!!slack?.connected, snapshot.triggers)) ? <>
          {slackLoadError && !slack ? <div className="graph-loading"><TriangleAlert size={25} /><h3>{t("세션 표시 정보를 불러오지 못했습니다")}</h3><p role="alert">{translateMessage(slackLoadError)}</p><button className="secondary-button" onClick={() => void refreshSlack()}>{t("다시 시도")}</button></div> : <div className="graph-loading"><div className="loading-constellation"><span /><span /><span /><Monitor size={25} /></div><h3>{t("이 Mac의 에이전트를 찾고 있습니다")}</h3><p>{t("Claude Code와 Codex의 실제 세션 기록을 연결합니다.")}</p></div>}
        </> : <Graph slackUnreadIds={slackUnreadIds} slack={slack || undefined} selectedSlackId={selectedSlackId} onSelectSlack={selectSlack}
          triggerOverview={snapshot.triggers} monitor={triggerMonitor} triggerUnreadIds={triggerUnreadIds} selectedTriggerEventId={triggerEventId} onSelectTriggerEvent={selectTriggerEvent} token={token} providers={snapshot.providers} hosts={list.canvasHosts} allHosts={hosts} hostsComplete={hostsComplete} sessions={canvasSessions} projectFolders={summary.openFolders} sessionsReady={!snapshot.scanning} unreadIds={unreadIds} selectedId={selectedMainId} hostname={snapshot.hostname} onSelect={selectSession} onCanvasClick={panelOpen ? closePanel : undefined} filterKey={`${filterKey}:${showHidden}`} groups={groups} visiblePins={visiblePins} groupSaving={changes.groupSaving} groupErrors={changes.groupErrors} groupActionsDisabled={!token || !connected} onGroupUpdate={changes.updateGroup} onGroupCreate={openNewSession} onAutoPrompt={openAutoPrompt} repositories={view?.repositories} onRepositoryAction={changes.repositoryAction} onIssue={dialogs.openIssue} emptyState={canvasEmptyState} todoBadges={todoBadges}
          tools={<button className="new-session-button canvas-new-session" onClick={() => openNewSession()} disabled={!token || !connected} aria-label={t("새 세션")} title={`${t("새 세션")} (Shift+N)`} aria-keyshortcuts="Shift+N"><Plus size={15} /><span>{t("새 세션")}</span></button>} />}
        </AreaBoundary>
      </main>
      <AreaBoundary area={t('대화창')} showing={`${activeChatId} ${selectedSlackId} ${triggerEventId}`} onClose={closePanel} frame={failure => <FailedChat>{failure}</FailedChat>}>
      {monitorOpen && !activeChatId && <TriggerMonitorPanel token={token} connected={connected} monitor={triggerMonitor} slack={slack} slackError={slackError} mentionId={selectedSlackId} jobs={snapshot?.autoPrompts || []} slackUnreadIds={slackUnreadIds} onSlackRead={acknowledgeSlack}
        events={triggerEvents} eventId={triggerEventId} triggerUnreadIds={triggerUnreadIds} onTriggerRead={acknowledgeTrigger} onEventUpdate={updateTriggerEvent} onClose={closePanel} onSelectMention={selectSlack} onSelectEvent={selectTriggerEvent} onNavigate={selectSession} />}
      {activeChatId && <Suspense fallback={<aside className="chat-panel"><div className="chat-loading"><LoaderCircle className="spin" size={20} /><span>{t("대화를 여는 중")}</span></div></aside>}><ChatPanel place={nav.chatPlace} onLeavePlace={nav.leavePlace} contextBanner={<><SlackConversationBanner token={token} connected={connected} workflow={selectedSlack} onShown={setSlackShown} />
        <GitHubReplyProposals token={token} sessionId={activeChatId} enabled={!selectedSession?.node && selectedSession?.launchedBy?.kind === 'trigger'} /></>} key={activeChatId} sessionId={activeChatId} session={selectedSession} allSessions={sessions} workspaceFolders={workspaceFolders} provider={(hostOf(hosts, nodeOf(activeChatId))?.providers ?? []).find(item => item.provider === (selectedSession?.provider || (localPart(activeChatId).startsWith('claude') ? 'claude' : 'codex')))} host={chatHost} compactionReady={!!snapshot?.compaction} runs={currentRuns} token={token} connected={connected} onClose={closePanel} onNavigate={selectSession} onSnapshotRefresh={refresh} onSessionUpdate={onSessionUpdate} onSessionClose={changes.changeSessionClosed} onAcknowledgeOutcome={changes.acknowledgeOutcome} sessionClosed={!!selectedMainSession && putAway(selectedMainSession)} changingClosed={changes.changingClosed} readRevision={page === 'todo' || showNewSession || showAutoPrompt || issueCwd || drawerOpen ? '' : list.revisions.get(activeChatId)} onRead={onConversationRead} /></Suspense>}
      </AreaBoundary>
    </div>
    <AppDialogs dialogs={dialogs} tower={tower} list={list} onCreated={changes.sessionCreated} onNavigate={selectSession} onRefresh={refresh} />
    <AreaBoundary area={t('마스터')} showing={`${page} ${activeChatId}`} dismissible frame={failure => <div className="area-failure-dock">{failure}</div>}>
    {token && <ProvidersContext.Provider value={snapshot?.providers || []}><Suspense fallback={null}><MasterDock token={token} controls={masterControls} sessionId={page === 'todo' ? todoChatId : activeChatId ?? null} issueChat={page === 'todo' && !!nav.issueChatId} onIssueTasks={setIssueTasks} /></Suspense></ProvidersContext.Provider>}
    </AreaBoundary>
  </div>;
}

/** An issue chat the Todo page shows: while it does, the page holds its session's family and the master's screen commands come here. */
function ShownChat({ sessionId, onShown, onClose, closer, children }: { sessionId: string; onShown: (id: string | null) => void; onClose: () => void; closer: { current: (() => void) | null }; children: ReactNode }) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const close = () => latest.current();
    onShown(sessionId); closer.current = close;
    return () => { onShown(null); if (closer.current === close) closer.current = null; };
  }, [sessionId, onShown, closer]);
  return children;
}
