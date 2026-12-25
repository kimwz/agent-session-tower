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
import { slackChatSelection, slackCoordinatorSessionIds } from '../slack/slack-chat-selection';
import { finishedAutomationSessionIds } from '../../../shared/automation-sessions';
import { SettingsButton } from '../settings/SettingsButton';
import { openShareRequest, openShareRequestFromAddress } from '../secrets/share-request';
import type { SettingsContext } from '../settings/SettingsDialog';
import { RunnerUpdateBadge, ToolVersion, TowerUpdateBadge } from './AutoUpdate';
import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Archive, Check, ChevronDown, CircleHelp, Folder, LoaderCircle, Monitor, PanelLeftClose, PanelLeftOpen, Plus, RefreshCw, Search, ShieldCheck, Terminal, TriangleAlert, WifiOff, X } from 'lucide-react';
import type { ProjectGroup, ProjectGroupPatch, Provider, Run, Session, SessionStatus, Snapshot } from '../../../shared/types';
import type { RepositoryAction, RepositoryStatus } from '../../../shared/repositories';
import { Graph } from '../graph/Graph';
import { BrandMark, ProviderIcon } from '../common/Icons';
import { useMediaQuery } from '../common/use-media-query';
import { ProvidersContext } from '../common/providers-context';
import { AreaBoundary, DialogBoundary } from '../common/AreaBoundary';
import { lazyPart } from '../common/lazy-part';
import { FailedChat } from '../chat/FailedChat';
import { api, providerLabels, recoverRefusedConnection, sessionTitle, sortSessions } from '../common/lib';
import { listShows } from '../../../shared/session-activity';
import { getMainSessionId, getMainSessions } from '../../../shared/session-family';
import { MAX_SEARCH_QUERY } from '../../../shared/session-search';
import { pageSummary } from './session-summary';
import { acknowledgeSession, conversationRevision, parseReadState, pruneReadState, readStateKey } from '../sessions/session-read-state';
import { NewSessionDialog, type SessionDraft } from '../sessions/NewSessionDialog';
import { IssueDialog } from '../project-groups/IssueDialog';
import { AutoPromptDialog } from '../auto-prompt/AutoPromptDialog';
import { canvasVisibleSessions, projectGroupChoices, visiblePinnedProjectGroups } from '../project-groups/project-groups';
import { secretFolderChoices, type SecretCanvas } from '../secrets/secrets-client';
import { isAutoPromptShortcut, isNewSessionShortcut, isShowAllShortcut } from '../graph/canvas-shortcuts';
import { PAGE_KEYS_OFF, pageShortcut } from './page-shortcuts';
import { SidebarFilters } from '../sessions/SidebarFilters';
import { SessionRow } from '../sessions/SessionRow';
import { TextSearchResults, TextSearchStart } from '../sessions/SessionTextSearch';
import { useTextSearch, type TextSearchRequest } from '../sessions/text-search';
import type { ChatPlace } from '../chat/chat-history';
import { reconcileApprovalDecisions } from '../chat/chat-approvals';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { releaseWhileHidden } from '../common/hidden-release';
import { connectSnapshotStream, NodeSnapshotStore, SnapshotStore, type SnapshotConnection } from './snapshot-stream';
import { putAway, sameScope, scopeParams } from '../../../shared/session-scope';
import { listAfterPage, listFirst, pageInView } from './list-first';
import { archivedPending, pageScope } from './page-scope';
import { combinedView, hostOf, hostProblem, workspaceNote } from '../remote/hosts';
import { localPart, nodeOf, nodePath, pathFor, scopedId, splitScopedId } from '../remote/scope';
import type { MasterFilter } from '../../../shared/master';
import { PageSwitch, type TowerPage } from '../todo/PageSwitch';
import { isTodoPage, pageSearch } from '../todo/todo-url';
import { masterOpener, screenSelect, TodoAgentContext, useTodoSessionBadges, type TodoAgentView } from '../todo/todo-agents';

type StatusFilter = 'all' | SessionStatus;
const readSelection = () => new URLSearchParams(window.location.search).get('session');
const ChatPanel = lazyPart(() => import('../chat/ChatPanel').then(module => ({ default: module.ChatPanel })));
// Storage keys keep the project's first name so saved user state survives the rename (shared/app-identity.ts LEGACY_APP_NAME).
const sidebarPreferenceKey = 'agent-monitor.sidebar-collapsed';
const emptyProjectGroups: ProjectGroup[] = [];
const editingControls = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
const shortcutEditingControls = 'input:not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

const WorkspacePage = lazyPart(() => import('../workspace/WorkspacePage').then(module => ({ default: module.WorkspacePage })));
const MasterDock = lazyPart(() => import('../master/MasterDock').then(module => ({ default: module.MasterDock })));
// Its props stay the same while snapshots arrive, so the board is not drawn again for each.
const TodoPage = lazyPart(() => import('../todo/TodoPage').then(module => ({ default: memo(module.TodoPage) })));
const todoSidebarPreferenceKey = 'agent-session-tower.todo-sidebar-collapsed';
const readPage = (): TowerPage => isTodoPage(window.location.search) ? 'todo' : 'canvas';
export function App() {
  const params = new URLSearchParams(window.location.search);
  const cwd = params.get('workspace');
  return <AuthGate>{cwd ? <AreaBoundary area={t('작업 공간')} whole><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}><WorkspacePage cwd={cwd} initialTool={params.get('tool') || 'editor'} /></Suspense></AreaBoundary> : <WorkspaceOverlayProvider><TowerApp /></WorkspaceOverlayProvider>}</AuthGate>;
}

function TowerApp() {
  const { language } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [snapshots] = useState(() => new SnapshotStore(setSnapshot));
  // Joined computers' snapshots arrive on the same stream; `view` shows them beside this computer's.
  const [nodeSnapshots, setNodeSnapshots] = useState<ReadonlyMap<string, Snapshot>>(() => new Map());
  const [nodeStore] = useState(() => new NodeSnapshotStore(setNodeSnapshots));
  const { view, hosts, complete: hostsComplete } = useMemo(() => combinedView(snapshot, nodeSnapshots), [snapshot, nodeSnapshots]);
  const [machine, setMachine] = useState<'all' | 'local' | string>('all');
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'offline'>('connecting');
  const [requestedSlackId, setSelectedSlackId] = useState<string | null | undefined>(undefined);
  const [loadError, setLoadError] = useState('');
  const [token, setToken] = useState('');
  const { slack, error: slackError, loadError: slackLoadError, refresh: refreshSlack } = useSlackMonitor(connection === 'connected', token);
  // Forms start from Settings › Models; read once so they open with it.
  useEffect(() => { if (token && connection === 'connected') loadModelSettings(token).catch(() => {}); }, [token, connection]);
  const [selectedId, setSelectedId] = useState<string | null>(readSelection);
  /** Where a search opened the conversation; opening one any other way shows its latest messages. */
  const [chatPlace, setChatPlace] = useState<ChatPlace & { sessionId: string }>();
  const leavePlace = useCallback(() => setChatPlace(undefined), []);
  // The Todo page replaces the canvas, its sidebar and the conversation; their state stays for coming back.
  const [page, setPage] = useState<TowerPage>(readPage);
  const todoAddress = useRef('');
  const [todoSidebarCollapsed, setTodoSidebarCollapsed] = useState(() => {
    // best-effort: without storage the sidebar starts open.
    try { return window.localStorage.getItem(todoSidebarPreferenceKey) === 'true'; } catch { return false; }
  });
  const [showTodoSidebar, setShowTodoSidebar] = useState(false);
  /** The issue master whose chat the Todo page shows. */
  const [issueChatId, setIssueChatId] = useState<string | null>(null);
  // Work each todo's issue master handed out that is still running, as the master host follows it (MasterDock's overview).
  const [issueTasks, setIssueTasks] = useState<Readonly<Record<string, number>>>({});
  /** How that chat is left, for the master's `close`. */
  const issueChatClose = useRef<(() => void) | null>(null);
  /** The master's conversation shown over the Todo page (its button keeps the owner there); kept for coming back. */
  const [todoChatId, setTodoChatId] = useState<string | null>(null);
  const todoChatShown = useRef(false);
  todoChatShown.current = page === 'todo' && !!todoChatId;
  const closeTodoChat = useCallback(() => setTodoChatId(null), []);
  const { mentionId: selectedSlackId, chatId: activeChatId } = slackChatSelection(slack?.events || [], requestedSlackId, selectedId);
  const [triggerEventId, setTriggerEventId] = useState<string | null>(null);
  /** The trigger monitor panel is open: its overview, a Slack mention, or a trigger run. */
  const monitorOpen = selectedSlackId !== undefined || triggerEventId !== null;
  const [provider, setProvider] = useState<'all' | Provider>('all');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [project, setProject] = useState('all');
  const [period, setPeriod] = useState('7');
  const [showHidden, setShowHidden] = useState(false);
  const [query, setQuery] = useState('');
  const [listLimit, setListLimit] = useState(80);
  /** The list over the page, as the owner last opened or closed it here; unset, it follows `listFirst`. */
  const [showSidebar, setShowSidebar] = useState<boolean>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return window.localStorage.getItem(sidebarPreferenceKey) === 'true'; } catch { return false; }
  });
  const [showHelp, setShowHelp] = useState(false);
  const [showNewSession, setShowNewSession] = useState(false);
  const [showAutoPrompt, setShowAutoPrompt] = useState(false);
  const [autoPromptCwd, setAutoPromptCwd] = useState<string>();
  const [autoPromptNode, setAutoPromptNode] = useState<string>();
  const [newSessionCwd, setNewSessionCwd] = useState<string>();
  const [newSessionDraft, setNewSessionDraft] = useState<SessionDraft>();
  const [groupSaving, setGroupSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [groupErrors, setGroupErrors] = useState<Record<string, string>>({});
  const groupInFlight = useRef(new Set<string>());
  const [showClosed, setShowClosed] = useState(false);
  const [changingClosed, setChangingClosed] = useState(false);
  const [readState, setReadState] = useState(() => {
    try { return parseReadState(window.localStorage.getItem(readStateKey)); } catch { return {}; }
  });
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now());
  const searchRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const canvasPointerScope = useRef(true);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  // The page holds only the sessions its list shows and the opened session's family (shared/session-scope.ts); the Todo
  // page also every master session, for its issue masters, and the family of the chat it shows (the master's over it first).
  const todoFocus = page === 'todo' ? todoChatId ?? issueChatId : null;
  const scopeFocus = todoFocus ?? activeChatId;
  const scope = useMemo(() => pageScope(period, showClosed, scopeFocus, page === 'todo'), [period, showClosed, scopeFocus, page]);
  const scopeRef = useRef(scope);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const connectionRef = useRef<SnapshotConnection | undefined>(undefined);
  useEffect(() => {
    if (sameScope(scopeRef.current, scope)) return;
    scopeRef.current = scope;
    connectionRef.current?.rescope();
  }, [scope]);
  const mobileViewport = useMediaQuery('(max-width: 680px)');
  const narrowViewport = useMediaQuery('(max-width: 900px)');
  const sidebarIsDrawer = mobileViewport || (narrowViewport && (!!selectedId || monitorOpen));
  // A phone with nothing open: the list, while shown, is the page itself and not a drawer over one.
  const listIsPage = listFirst({ phone: mobileViewport, conversation: !!selectedId, monitor: monitorOpen, page });
  const sidebarOpen = sidebarIsDrawer ? showSidebar ?? listIsPage : !sidebarCollapsed;
  const shownPage = pageInView({ phone: mobileViewport, listOpen: sidebarOpen, page });
  const todoDrawer = mobileViewport;
  const todoSidebarOpen = todoDrawer ? showTodoSidebar : !todoSidebarCollapsed;
  const onTodoSidebarOpen = useCallback((open: boolean) => { if (todoDrawer) setShowTodoSidebar(open); else setTodoSidebarCollapsed(!open); }, [todoDrawer]);
  useEffect(() => {
    try { window.localStorage.setItem(todoSidebarPreferenceKey, String(todoSidebarCollapsed)); } catch { /* best-effort: the choice lasts until the page reloads. */ }
  }, [todoSidebarCollapsed]);
  const switchPage = useCallback((next: TowerPage) => {
    if (next === readPage()) return;
    if (next === 'canvas') todoAddress.current = window.location.search;
    window.history.pushState({}, '', `${window.location.pathname}${pageSearch(window.location.search, next, todoAddress.current)}${window.location.hash}`);
    setPage(next); setShowTodoSidebar(false); setShowHelp(false);
  }, []);
  /** The owner's own choice of a page, by the header's buttons or their keys. */
  const choosePage = useCallback((next: TowerPage) => { switchPage(next); setShowSidebar(list => listAfterPage(next, mobileViewport, list)); }, [switchPage, mobileViewport]);
  // `1` and `2` switch between the canvas and the todos wherever nothing is being typed and no dialog is open.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const next = pageShortcut(event);
      if (!next) return;
      const off = (element: unknown) => element instanceof Element && !!element.closest(PAGE_KEYS_OFF);
      if (next === shownPage || off(event.target) || off(document.activeElement) || document.querySelector('dialog[open], [aria-modal="true"], .todo-popover')) return;
      event.preventDefault();
      choosePage(next);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [choosePage, shownPage]);

  useEffect(() => { document.documentElement.lang = language; }, [language]);
  useEffect(() => { if (view) reconcileApprovalDecisions(view.runs); }, [view?.runs]);

  useEffect(() => {
    try { window.localStorage.setItem(sidebarPreferenceKey, String(sidebarCollapsed)); } catch { /* Keep the current preference when storage is unavailable. */ }
  }, [sidebarCollapsed]);
  // A new width starts from the rule again.
  useEffect(() => { setShowSidebar(undefined); }, [sidebarIsDrawer, mobileViewport]);
  useEffect(() => { if (!sidebarOpen) setShowHelp(false); }, [sidebarOpen]);
  useEffect(() => {
    try { window.localStorage.setItem(readStateKey, JSON.stringify(readState)); } catch { /* Reading remains usable when browser storage is unavailable. */ }
  }, [readState]);
  const onRead = useCallback((id: string, revision: string) => setReadState(previous => acknowledgeSession(previous, id, revision)), []);

  const refresh = useCallback(() => {
    setRefreshing(true);
    const request = snapshots.beginRequest();
    void api<Snapshot>(`/api/snapshot?${scopeParams(scopeRef.current)}`).then(value => { snapshots.response(request, value); setLoadError(''); }).catch(error => setLoadError(error instanceof Error ? error.message : t("서버에 연결하지 못했습니다."))).finally(() => setRefreshing(false));
    void api<{ token: string }>('/api/bootstrap').then(value => setToken(value.token)).catch(() => {});
  }, [snapshots]);

  useEffect(() => {
    // The event stream supplies the initial snapshot; HTTP refresh is only for explicit refreshes and edits.
    const disconnect = connectSnapshotStream(snapshots, {
      onFrame: () => { setConnection('connected'); setLoadError(''); },
      onUnreadable: () => setLoadError(t("세션 업데이트를 읽지 못했습니다. 새로고침해 주세요.")),
      onOpen: () => { setConnection('connected'); void api<{ token: string }>('/api/bootstrap').then(value => setToken(value.token)).catch(() => {}); },
      onError: retrying => { setConnection('offline'); if (retrying) void recoverRefusedConnection(); },
    }, undefined, undefined, nodeStore, {
      current: () => scopeRef.current,
      send: async (stream, next) => {
        if (!tokenRef.current) return false;
        await api('/api/events/scope', { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: tokenRef.current }, body: JSON.stringify({ stream, scope: next }) });
        return true;
      },
    });
    connectionRef.current = disconnect;
    // Phones suspend a page in the background and drop its connection without saying so; coming back reconnects at once.
    const wake = () => { if (!document.hidden) disconnect.wake(); };
    const events = ['pageshow', 'online', 'focus'] as const;
    document.addEventListener('visibilitychange', wake);
    for (const name of events) window.addEventListener(name, wake);
    // A tab left in the background lets its stream go, so the Tower page in use keeps connections to work with.
    const release = releaseWhileHidden(() => disconnect.sleep(), () => disconnect.wake());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    const onPop = () => { setSelectedId(readSelection()); setChatPlace(undefined); setSelectedSlackId(undefined); setTriggerEventId(null); setPage(readPage()); setShowSidebar(undefined); };
    window.addEventListener('popstate', onPop);
    return () => {
      connectionRef.current = undefined;
      release(); disconnect(); window.clearInterval(timer); window.removeEventListener('popstate', onPop);
      document.removeEventListener('visibilitychange', wake);
      for (const name of events) window.removeEventListener(name, wake);
    };
  }, [refresh, snapshots, nodeStore]);

  const selectSession = useCallback((id: string | null) => {
    let url = new URL(window.location.href);
    // A conversation opened from elsewhere (a notification, the master agent) shows on the canvas.
    if (id && isTodoPage(url.search)) { todoAddress.current = url.search; url = new URL(`${url.pathname}${pageSearch(url.search, 'canvas')}`, url.origin); setPage('canvas'); }
    if (id) url.searchParams.set('session', id); else url.searchParams.delete('session');
    window.history.pushState({}, '', `${url.pathname}${url.search}`);
    setSelectedId(id); setChatPlace(undefined); setSelectedSlackId(undefined); setTriggerEventId(null); setShowSidebar(undefined);
  }, []);
  const selectSlack = useCallback((id: string | null) => { selectSession(null); setSelectedSlackId(id); }, [selectSession]);
  const selectTriggerEvent = useCallback((id: string) => { selectSession(null); setTriggerEventId(id); }, [selectSession]);
  const onSelect = useCallback((id: string) => selectSession(id), [selectSession]);
  // A clicked notification opens its conversation in the page that is already open.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'tower:open' || typeof event.data.url !== 'string') return;
      const url = new URL(event.data.url, window.location.origin);
      if (url.origin === window.location.origin && !openShareRequest(url)) selectSession(url.searchParams.get('session'));
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [selectSession]);
  // A share push opened in a new window: its secret's sharing opens once the settings can.
  useEffect(() => { if (token) openShareRequestFromAddress(); }, [token]);
  const closeChat = useCallback(() => selectSession(null), [selectSession]);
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
      if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) && !target.isContentEditable) { event.preventDefault(); if (sidebarIsDrawer) setShowSidebar(true); else setSidebarCollapsed(false); requestAnimationFrame(() => searchRef.current?.focus()); }
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (showNewSession || showAutoPrompt || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (showHelp) { event.preventDefault(); setShowHelp(false); return; }
      if (sidebarIsDrawer && sidebarOpen) { event.preventDefault(); setShowSidebar(false); sidebarToggleRef.current?.focus(); return; }
      if (selectedId || monitorOpen) {
        event.preventDefault();
        closeChat();
        requestAnimationFrame(() => canvasRef.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [closeChat, selectedId, monitorOpen, showHelp, showNewSession, showAutoPrompt, sidebarIsDrawer, sidebarOpen, page, todoChatId, closeTodoChat]);
  const onSessionUpdate = useCallback((updated: Session) => {
    if (updated.node) return;
    snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === updated.id ? { ...session, customTitle: updated.customTitle } : session) } : previous);
  }, [snapshots]);
  const openNewSession = useCallback((cwd?: string, draft?: SessionDraft) => { setNewSessionCwd(cwd); setNewSessionDraft(draft); setShowNewSession(true); }, []);
  const [issueCwd, setIssueCwd] = useState<string>();
  const closeIssue = useCallback(() => setIssueCwd(undefined), []);
  const closeNewSession = useCallback(() => { setShowNewSession(false); setNewSessionCwd(undefined); setNewSessionDraft(undefined); }, []);
  const openAutoPrompt = useCallback((cwd?: string, node?: string) => { setAutoPromptCwd(cwd); setAutoPromptNode(node); setShowAutoPrompt(true); }, []);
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
      if ((!isAutoPromptShortcut(event) && !showAllShortcut && !newSessionShortcut) || showHelp || showNewSession || showAutoPrompt || (sidebarIsDrawer && sidebarOpen && !listIsPage)
        || !canvasRef.current?.getClientRects().length
        || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      const inShortcutContext = (element: Element | null) => inCanvasContext(element) || (newSessionShortcut && !!element?.closest('.sidebar-toggle'));
      if (!inShortcutContext(event.target instanceof Element ? event.target : document.activeElement) || !inShortcutContext(document.activeElement)) return;
      if (newSessionShortcut && (!token || connection !== 'connected')) return;
      event.preventDefault();
      if (showAllShortcut) setShowHidden(value => !value);
      else { canvasRef.current?.focus({ preventScroll: true }); if (newSessionShortcut) openNewSession(); else openAutoPrompt(); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [openAutoPrompt, openNewSession, showHelp, showNewSession, showAutoPrompt, sidebarIsDrawer, sidebarOpen, listIsPage, token, connection]);
  const closeAutoPrompt = useCallback(() => setShowAutoPrompt(false), []);
  // The master agent works the page through its own controls and setters, never through state of its own.
  const masterControls = useMemo(() => ({
    selectSession: screenSelect(selectSession, () => todoChatShown.current ? closeTodoChat : issueChatClose.current),
    openMaster: masterOpener(() => readPage() === 'todo', setTodoChatId, selectSession),
    openNewSession,
    openAutoPrompt,
    showHelp: () => setShowHelp(true),
    // The sessions it shows and filters are the canvas's: from the Todo page it goes back there first.
    // On a phone they are a screen of their own, never one over the conversation they were asked for from.
    showSessions: () => {
      switchPage('canvas');
      if (mobileViewport && (selectedId || monitorOpen)) closeChat();
      else if (sidebarIsDrawer) setShowSidebar(true);
      else setSidebarCollapsed(false);
    },
    filter: (filter: MasterFilter) => {
      switchPage('canvas');
      if (filter.reset) { setQuery(''); setMachine('all'); setProvider('all'); setProject('all'); setStatus('all'); }
      if (filter.query !== undefined) setQuery(filter.query);
      if (filter.provider) setProvider(filter.provider);
      if (filter.status) setStatus(filter.status);
      if (filter.period) setPeriod(filter.period);
      if (filter.computer) setMachine(filter.computer);
      const node = filter.computer && filter.computer !== 'all' && filter.computer !== 'local' ? filter.computer : undefined;
      // Choosing a computer resets the folder, as the computer menu does.
      if (filter.project !== undefined) setProject(filter.project ? scopedId(node, filter.project) : 'all');
      else if (filter.computer) setProject('all');
      if (filter.closed !== undefined) setShowClosed(filter.closed);
      if (filter.showHidden !== undefined) setShowHidden(filter.showHidden);
    },
  }), [selectSession, closeTodoChat, openNewSession, openAutoPrompt, sidebarIsDrawer, switchPage, mobileViewport, selectedId, monitorOpen, closeChat]);
  const openAutoPromptSession = useCallback((id: string) => {
    selectSession(id);
    refresh();
  }, [refresh, selectSession]);
  const updateGroup = useCallback(async (patch: ProjectGroupPatch): Promise<boolean> => {
    if (groupInFlight.current.has(patch.cwd) || !token || connection !== 'connected') return false;
    groupInFlight.current.add(patch.cwd);
    setGroupSaving(new Set(groupInFlight.current));
    setGroupErrors(previous => ({ ...previous, [patch.cwd]: '' }));
    try {
      const { node, id: cwd } = splitScopedId(patch.cwd);
      const headers = { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token };
      if (node) {
        // Another computer keeps its folder names; pins and hidden folders stay with this Tower.
        if (patch.title !== undefined) await api(nodePath(node, '/api/groups'), { method: 'POST', headers, body: JSON.stringify({ cwd, title: patch.title }) });
        if (patch.pinned !== undefined || patch.hidden !== undefined) await api(`/api/nodes/${node}/view`, { method: 'POST', headers, body: JSON.stringify({ cwd, ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}), ...(patch.hidden !== undefined ? { hidden: patch.hidden } : {}) }) });
        return true;
      }
      const { group } = await api<{ group: ProjectGroup }>('/api/groups', { method: 'POST', headers, body: JSON.stringify(patch) });
      snapshots.provisional(previous => previous ? { ...previous, groups: [...(previous.groups || []).filter(item => item.cwd !== group.cwd), group] } : previous);
      return true;
    } catch (error) {
      setGroupErrors(previous => ({ ...previous, [patch.cwd]: error instanceof Error ? error.message : t("그룹을 저장하지 못했습니다. 다시 시도해 주세요.") }));
      return false;
    } finally {
      groupInFlight.current.delete(patch.cwd);
      setGroupSaving(new Set(groupInFlight.current));
    }
  }, [connection, snapshots, token]);
  const repositoryAction = useCallback(async (cwd: string, action: RepositoryAction): Promise<string | undefined> => {
    if (!token || connection !== 'connected') return t("연결이 끊겨 있습니다.");
    try {
      const node = nodeOf(cwd);
      const { repository } = await api<{ repository: RepositoryStatus }>(nodePath(node, '/api/repositories'), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: JSON.stringify({ cwd: localPart(cwd), action }) });
      if (node) return repository.lastAction && !repository.lastAction.ok && action !== 'refresh' ? t("Git 작업을 처리하지 못했습니다.") : undefined;
      snapshots.provisional(previous => previous ? { ...previous, repositories: [...(previous.repositories || []).filter(item => item.cwd !== cwd), repository] } : previous);
      return repository.lastAction && !repository.lastAction.ok && action !== 'refresh' ? repository.lastAction.error : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : t("Git 작업을 처리하지 못했습니다.");
    }
  }, [connection, snapshots, token]);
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
  const panelVisible = page !== 'todo' && !showHelp && !showNewSession && !showAutoPrompt && !issueCwd && !(sidebarIsDrawer && sidebarOpen);
  const { unreadIds: slackUnreadIds, acknowledge: acknowledgeSlack } = useSlackReadState(slack?.events || [], selectedSlackId, panelVisible);
  const { events: triggerEvents, hasMore: triggerHasMore, loadMore: loadMoreTriggers, update: updateTriggerEvent } = useTriggerEvents(snapshot?.triggers, token);
  const { unreadIds: triggerUnreadIds, acknowledge: acknowledgeTrigger } = useTriggerReadState(triggerEvents, !!snapshot?.triggers, panelVisible);
  const triggerMonitor = useMonitorTabs({ slack, overview: snapshot?.triggers, events: triggerEvents, slackUnreadIds, triggerUnreadIds, hasMore: triggerHasMore, loadMore: loadMoreTriggers });
  const selectedSlack = slack?.events.find(event => event.id === selectedSlackId);
  const [slackShown, setSlackShown] = useState('');
  const slackResultShown = slackProposalsShown(selectedSlack, slackShown);
  const onConversationRead = useCallback((id: string, revision: string) => { onRead(id, revision); if (id === activeChatId && slackResultShown) acknowledgeSlack(); }, [onRead, activeChatId, slackResultShown, acknowledgeSlack]);
  const selectedMainId = useMemo(() => getMainSessionId(sessions, activeChatId), [sessions, activeChatId]);
  const selectedSession = sessions.find(session => session.id === activeChatId);
  const selectedMainSession = sessions.find(session => session.id === selectedMainId);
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
  useEffect(() => { setListLimit(80); }, [filterKey]);
  const projects = useMemo(() => projectGroupChoices(summary.folders, groups), [summary.folders, groups, language]);
  const workspaceFolders = useMemo(() => [...summary.folders.map(folder => folder.cwd), ...groups.map(group => group.cwd)], [summary.folders, groups]);
  // Triggers and the sharing list belong to each computer; this computer's panel reaches joined computers' triggers too.
  const localProjects = useMemo(() => projects.filter(([key]) => !nodeOf(key)), [projects]);
  // Secret sharing picks among the folders of every computer and names each computer as the canvas does.
  const secretCanvas = useMemo((): SecretCanvas => ({ folders: secretFolderChoices(projects, hosts), hosts }), [projects, hosts]);
  const triggerComputers = useMemo(() => hosts.flatMap(host => host.node ? [{ node: host.node, name: host.name, providers: host.providers, ready: Boolean(host.triggers), connected: host.status === 'connected', models: Boolean(host.models), permissions: Boolean(host.following) }] : []), [hosts]);
  // What a trigger on another computer can aim at, named as that computer knows it.
  const triggerTargets = useCallback((node: string) => ({
    projects: projects.filter(([key]) => nodeOf(key) === node).map(([key, title]): [string, string] => [localPart(key), title]),
    sessions: mainSessions.filter(session => session.node === node).map(session => ({ ...session, id: localPart(session.id), cwd: localPart(session.cwd) })),
  }), [projects, mainSessions]);
  // In the sidebar, folders of other computers say where they are.
  const projectOptions = useMemo(() => !multipleMachines ? projects : projects.filter(([key]) => machineFilter === 'all' || (nodeOf(key) ?? 'local') === machineFilter)
    .map(([key, name]): [string, string] => { const node = nodeOf(key); return [key, node ? `${name} · ${hostOf(hosts, node)?.name ?? ''}` : name]; }), [projects, multipleMachines, machineFilter, hosts]);
  const filtered = useMemo(() => {
    const term = query.toLocaleLowerCase().trim();
    const cutoff = period === 'all' ? 0 : now - Number(period) * 86_400_000;
    return mainSessions.filter(session => onMachine(session) && (provider === 'all' || session.provider === provider) && (status === 'all' || session.status === status) && (project === 'all' || session.cwd === project) && listShows(session, cutoff) && (!term || `${groupTitles.get(session.cwd) || ''} ${session.customTitle || ''} ${session.title} ${session.agentName || ''} ${session.project} ${session.cwd} ${session.nativeId} ${session.lastMessage}`.toLocaleLowerCase().includes(term))).sort(sortSessions);
  }, [mainSessions, onMachine, provider, status, project, period, query, now, groupTitles]);
  const finishedSlackIds = useMemo(() => finishedAutomationSessionIds(slack?.events || [], sessions, view?.runs || []), [slack?.events, sessions, view?.runs]);
  const canvasCandidates = useMemo(() => filtered.filter(session => !finishedSlackIds.has(session.id)), [filtered, finishedSlackIds]);
  const canvasSessions = useMemo(() => canvasVisibleSessions(canvasCandidates, groups, showHidden), [canvasCandidates, groups, showHidden]);
  // Pinned folders follow the computer filter like sessions do.
  const machineGroups = useMemo(() => machineFilter === 'all' ? groups : groups.filter(group => (nodeOf(group.cwd) ?? 'local') === machineFilter), [groups, machineFilter]);
  const revealableGroups = useMemo(() => visiblePinnedProjectGroups(machineGroups, summary.folders, project, query, true, canvasCandidates), [machineGroups, summary.folders, project, query, canvasCandidates]);
  const canvasHosts = useMemo(() => machineFilter === 'all' ? hosts : hosts.filter(host => (host.node ?? 'local') === machineFilter), [hosts, machineFilter]);
  const visiblePins = useMemo(() => showHidden ? revealableGroups : revealableGroups.filter(group => !group.hidden), [showHidden, revealableGroups]);
  const hasHiddenMatches = !showHidden && (canvasSessions.length < canvasVisibleSessions(canvasCandidates, groups, true).length || revealableGroups.some(group => group.hidden));
  const { working, completed } = summary.counts;
  const currentRuns = useMemo(() => (view?.runs || []).filter(run => run.sessionId === activeChatId).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)), [view?.runs, activeChatId]);
  const clearFilters = () => { setMachine('all'); setProvider('all'); setStatus('all'); setProject('all'); setPeriod('all'); setQuery(''); };
  const hasFilters = machineFilter !== 'all' || provider !== 'all' || status !== 'all' || project !== 'all' || !!query;
  const listedSessions = showClosed ? closedSessions.filter(session => onMachine(session) && (provider === 'all' || session.provider === provider) && (project === 'all' || session.cwd === project) && (!query.trim() || `${groupTitles.get(session.cwd) || ''} ${sessionTitle(session)} ${session.cwd} ${session.lastMessage}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))) : filtered;
  // The text search follows the list's filters except the status, which says how a conversation is now, not what was said in it.
  const textRequest: TextSearchRequest = { query: query.trim(), ...(period === 'all' ? {} : { days: Number(period) }), ...(provider === 'all' ? {} : { provider }), ...(project === 'all' ? {} : { cwd: project }) };
  const textElsewhere = (machineFilter !== 'all' && machineFilter !== 'local') || (project !== 'all' && !!nodeOf(project));
  const { search: textSearch, state: textFound, shown: textFoundShown } = useTextSearch(textRequest, { elsewhere: textElsewhere, list: `${showClosed} ${status}` });
  const textBlocked = textElsewhere ? 'computer' as const : !snapshot?.sessionSearch ? 'worker' as const : undefined;
  const startTextSearch = () => { if (snapshot && textRequest.query && !textBlocked) void textSearch.start(textRequest); };
  const changeSessionClosed = useCallback(async () => {
    if (!selectedMainSession || changingClosed || !token || connection !== 'connected') return;
    const closing = !putAway(selectedMainSession);
    setChangingClosed(true);
    try {
      await api(pathFor(selectedMainSession.id, id => `/api/sessions/${encodeURIComponent(id)}/${closing ? 'close' : 'reopen'}`), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: '{}' });
      snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === selectedMainSession.id ? { ...session, closed: closing, archiveRequested: undefined } : session) } : previous);
      if (closing) closeChat();
      else setShowClosed(false);
      refresh();
    } finally { setChangingClosed(false); }
  }, [changingClosed, closeChat, connection, refresh, selectedMainSession, snapshots, token]);
  const acknowledgeOutcomeOf = useCallback(async (id: string) => {
    if (!token || connection !== 'connected') return;
    await api(pathFor(id, local => `/api/sessions/${encodeURIComponent(local)}/acknowledge`), { method: 'POST', headers: { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, body: '{}' });
    snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.map(session => session.id === id && (session.outcome === 'needsOwner' || session.outcome === 'blocked') ? { ...session, outcome: 'done' } : session) } : previous);
    refresh();
  }, [connection, refresh, snapshots, token]);
  const acknowledgeOutcome = useCallback(async () => { if (selectedMainSession) await acknowledgeOutcomeOf(selectedMainSession.id); }, [acknowledgeOutcomeOf, selectedMainSession]);
  const sessionCreated = useCallback((session: Session, run: Run) => {
    // Another computer's new session arrives on its own stream.
    if (!session.node) snapshots.provisional(previous => previous ? { ...previous, sessions: previous.sessions.some(item => item.id === session.id) ? previous.sessions : [...previous.sessions, session], runs: previous.runs.some(item => item.id === run.id) ? previous.runs : [...previous.runs, run] } : previous);
    setShowClosed(false); setMachine('all'); setProvider('all'); setStatus('all'); setProject('all'); setQuery(''); setPeriod('7');
    selectSession(session.id);
    refresh();
  }, [refresh, selectSession, snapshots]);

  const settingsContext = useMemo((): SettingsContext => ({ token, triggers: snapshot?.triggers, providers: snapshot?.providers || [], projects: localProjects, secretCanvas,
    computers: triggerComputers, targets: triggerTargets, controlledBy: snapshot?.controlledBy || [], showHidden, onShowHiddenChange: setShowHidden, onOpenSession: selectSession }),
  [token, snapshot?.triggers, snapshot?.providers, localProjects, secretCanvas, triggerComputers, triggerTargets, snapshot?.controlledBy, showHidden, selectSession]);
  // The Todo page's issue masters: this computer's sessions, and their chat drawn as the canvas draws its own.
  const localSessions = snapshot?.sessions;
  // The Todo page's chats (an issue master's, the master's over the page) never hold the canvas's panel width.
  const todoChat = useCallback((sessionId: string, onClose: () => void, widthProperty: string | null) => {
    const session = localSessions?.find(item => item.id === sessionId);
    const runs = (view?.runs || []).filter(run => run.sessionId === sessionId).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
    return <AreaBoundary area={t('대화창')} showing={sessionId} onClose={onClose} frame={failure => <FailedChat widthProperty={widthProperty}>{failure}</FailedChat>}><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}>
      <ChatPanel key={sessionId} sessionId={sessionId} session={session} allSessions={sessions} workspaceFolders={workspaceFolders} provider={(snapshot?.providers ?? []).find(item => item.provider === (session?.provider ?? (sessionId.startsWith('claude') ? 'claude' : 'codex')))}
        compactionReady={!!snapshot?.compaction} runs={runs} token={token} connected={connection === 'connected'} onClose={onClose} onNavigate={onSelect} onSnapshotRefresh={refresh} onSessionUpdate={onSessionUpdate}
        onAcknowledgeOutcome={() => acknowledgeOutcomeOf(sessionId)} widthProperty={widthProperty} />
    </Suspense></AreaBoundary>;
  }, [localSessions, view?.runs, sessions, workspaceFolders, snapshot?.providers, snapshot?.compaction, token, connection, onSelect, refresh, onSessionUpdate, acknowledgeOutcomeOf]);
  const todoAgentView = useMemo((): TodoAgentView => {
    const byId = new Map((localSessions ?? []).map(session => [session.id, session]));
    return {
      session: id => byId.get(id),
      running: taskId => issueTasks[taskId] ?? 0,
      chat: (sessionId, onClose) => <ShownChat sessionId={sessionId} onShown={setIssueChatId} onClose={onClose} closer={issueChatClose}>{todoChat(sessionId, onClose, null)}</ShownChat>,
    };
  }, [localSessions, todoChat, issueTasks]);
  const todoBadges = useTodoSessionBadges(snapshot?.todoRevision);
  const chatHostEntry = activeChatId ? hostOf(hosts, nodeOf(activeChatId)) : undefined;
  const chatHost = chatHostEntry?.node ? { name: chatHostEntry.name, live: chatHostEntry.live, canWork: chatHostEntry.canWork, problem: hostProblem(chatHostEntry), workspace: chatHostEntry.workspace, workspaceNote: workspaceNote(chatHostEntry), ...(chatHostEntry.compaction ? { compaction: true } : {}) }
    : activeChatId && nodeOf(activeChatId) ? { name: t("더 이상 연결되지 않은 컴퓨터"), live: false, canWork: false, workspace: false, problem: t("그 컴퓨터는 더 이상 연결되어 있지 않습니다.") } : undefined;
  /** What the canvas and the session list show: opening something else, or coming back to them, tries a failed one again. */
  const canvasShows = `${page} ${activeChatId} ${showClosed} ${filterKey}`;
  const hasCanvasHistory = summary.canvasHistory || canvasVisibleSessions(summary.uncounted.filter(session => !finishedSlackIds.has(session.id)), [], true).length > 0;
  const canvasEmptyState = !canvasSessions.length && !visiblePins.length && <div className="graph-empty canvas-empty">
    <h3>{hasHiddenMatches ? t("폴더가 숨겨져 있습니다") : hasCanvasHistory ? t("표시할 세션이 없습니다") : t("새 세션을 시작해 보세요")}</h3>
    <p>{hasHiddenMatches ? t("전체보기를 켜면 현재 필터에 맞는 숨긴 폴더와 세션을 볼 수 있습니다.") : hasCanvasHistory ? t("검색어나 필터를 바꾸면 다른 세션을 볼 수 있습니다.") : t("Claude Code 또는 Codex를 선택해 이곳에서 작업을 시작할 수 있습니다.")}</p>
    {hasHiddenMatches ? <button className="secondary-button" onClick={() => setShowHidden(true)}>{t("전체보기 켜기")}</button> : hasCanvasHistory ? <button className="secondary-button" onClick={clearFilters}><RefreshCw size={13} />{t("전체 기록 보기")}</button> : <button className="secondary-button" onClick={() => openNewSession()} disabled={!token || connection !== 'connected'}><Plus size={13} />{t("새 세션")}</button>}
  </div>;

  const listCoversCanvas = shownPage === null;
  const loadErrorNote = loadError && <div className="main-error canvas-error" role="alert"><TriangleAlert size={15} /><span>{translateMessage(loadError)}</span><button onClick={refresh}>{t("다시 시도")}</button></div>;

  return <div className={page === 'todo' ? `app todo-mode ${todoSidebarOpen ? '' : 'sidebar-closed'}` : `app ${selectedId || monitorOpen ? 'has-chat' : ''} ${sidebarOpen ? '' : 'canvas-only sidebar-closed'}`} onPointerDownCapture={event => {
    // Clicking ordinary sidebar/chat text can leave body focused. Preserve the
    // interaction scope so that fallback does not turn a canvas key into a global one.
    // Portalled dialogs bubble through React; keep their opener's scope intact.
    if (!(event.target instanceof Element) || event.target.closest('dialog, [role="dialog"], [aria-modal="true"]')) return;
    canvasPointerScope.current = !!canvasRef.current?.contains(event.target) || event.target === event.currentTarget || event.target.matches('.workspace') || (listIsPage && !!event.target.closest('.sidebar'));
  }}>
    <header className="app-header"><div className="brand">{page === 'todo' ? <button className="icon-button sidebar-toggle" onClick={() => onTodoSidebarOpen(!todoSidebarOpen)} aria-label={todoSidebarOpen ? t("할 일 목록 접기") : t("할 일 목록 열기")} title={todoSidebarOpen ? t("할 일 목록 접기") : t("할 일 목록 열기")} aria-expanded={todoSidebarOpen}>{todoSidebarOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}</button> : <button ref={sidebarToggleRef} className="icon-button sidebar-toggle" onClick={() => sidebarIsDrawer ? setShowSidebar(!sidebarOpen) : setSidebarCollapsed(value => !value)} aria-label={sidebarOpen ? t("세션 목록 접기") : t("세션 목록 열기")} title={sidebarOpen ? t("세션 목록 접기") : t("세션 목록 열기")} aria-controls="session-sidebar" aria-expanded={sidebarOpen}>{sidebarOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}</button>}<span className="brand-mark"><BrandMark /></span><h1>Agent Session Tower</h1><span className="brand-local">local</span><PageSwitch page={shownPage} onChange={choosePage} /></div><div className="header-center"><Monitor size={13} /><span>{snapshot?.hostname || t("이 Mac")}</span><span className="header-divider" /><span className="localhost">{window.location.host}</span></div><div className="header-actions"><span className={`connection-state ${connection}`} role="status">{connection === 'offline' ? <WifiOff size={12} /> : <i />}{connection === 'connected' ? t("실시간 연결") : connection === 'offline' ? t("재연결 중") : t("연결 중")}</span><TowerUpdateBadge snapshot={snapshot} /><RunnerUpdateBadge snapshot={snapshot} token={token} /><button className={`icon-button ${showHelp ? 'active' : ''}`} title={t("사용 안내")} aria-label={t("사용 안내")} aria-expanded={showHelp} onClick={() => setShowHelp(!showHelp)}><CircleHelp size={18} /></button><SettingsButton context={settingsContext} joined={snapshot?.controllerJoined} /></div></header>
    {connection === 'offline' && <div className="connection-banner" role="alert"><WifiOff size={14} /><span>{t("Monitor와의 연결이 끊겼습니다. 저장된 화면을 표시하며 자동으로 다시 연결합니다.")}</span><button onClick={refresh}>{t("다시 확인")}</button></div>}
    {showHelp && <div className="help-popover"><div className="help-heading"><h2>{t("내 컴퓨터의 에이전트를 한눈에")}</h2><button className="icon-button" onClick={() => setShowHelp(false)} aria-label={t("안내 닫기")}><X size={15} /></button></div><p>{t("Claude Code와 Codex의 로컬 세션 기록을 자동으로 읽습니다. 그래프의 에이전트를 선택하면 실제 대화를 보고 작업을 이어갈 수 있습니다.")}</p><div className="help-statuses"><span><i className="legend-dot working" /><b>{t("작업 중")}</b>{t("현재 실행 중인 작업")}</span><span><i className="legend-dot idle" /><b>{t("대기 중")}</b>{t("입력이나 다음 작업 대기")}</span><span><i className="legend-dot completed" /><b>{t("완료")}</b>{t("작업 종료가 기록된 세션")}</span></div><p>{t("상태는 프로세스와 세션 기록을 함께 확인합니다. 대화 상단의 프로젝트 이름을 누르면 상태 판단 근거를 볼 수 있습니다.")}</p><div className="help-privacy"><ShieldCheck size={16} /><span>{t("로컬에서 실행됩니다. 새 요청은 해당 CLI와 기존 로그인 계정을 사용합니다.")}</span></div>{page === 'todo' ? <div className="help-shortcuts"><span><kbd>1</kbd> <kbd>2</kbd> {t("캔버스·할 일 전환")}</span><span><kbd>Q</kbd> {t("작업 추가")}</span><span><kbd>/</kbd> {t("할 일 검색")}</span><span><kbd>B</kbd> <kbd>C</kbd> {t("보드·캘린더 (다시 누르면 돌아감)")}</span><span><kbd>Shift V</kbd> {t("보드·캘린더 전환")}</span><span><kbd>W</kbd> <kbd>M</kbd> {t("캘린더 주·월 (다시 누르면 돌아감)")}</span><span><kbd>T</kbd> {t("전체에서 오늘 표시 켜기·끄기")}</span><span><kbd>↑↓←→</kbd> {t("작업 고르기")}</span><span><kbd>Enter</kbd> {t("고른 작업 열기")}</span><span><kbd>E</kbd> {t("고른 작업 완료")}</span><span><kbd>Shift E</kbd> {t("완료 및 후속작업")}</span><span><kbd>N</kbd> {t("후속 작업 추가")}</span><span><kbd>V</kbd> {t("목록 이동 (숫자·↑↓ Enter)")}</span><span><kbd>G A</kbd> {t("전체로 이동")}</span><span><kbd>G T</kbd> {t("오늘로 이동")}</span><span><kbd>G U</kbd> {t("다가오는으로 이동")}</span><span><kbd>G I</kbd> {t("관리함으로 이동")}</span><span><kbd>Esc</kbd> {t("닫기·선택 해제")}</span><span><kbd>⌘ Z</kbd> {t("마지막 변경 되돌리기")}</span></div> : <div className="help-shortcuts"><span><kbd>1</kbd> <kbd>2</kbd> {t("캔버스·할 일 전환")}</span><span><kbd>/</kbd> {' '}{t("세션 검색")}</span><span><kbd>Shift N</kbd> {t("새 세션")}</span><span><kbd>Shift P</kbd> Auto Prompt</span><span><kbd>Shift A</kbd> {t("숨긴 폴더 표시 전환")}</span><span><kbd>Esc</kbd> {' '}{t("대화 닫기")}</span><span><kbd>⌘ Enter</kbd> {' '}{t("요청 보내기")}</span></div>}</div>}
    {page === 'todo' && <div className="workspace todo-workspace"><AreaBoundary area={t('할 일')}><Suspense fallback={<div className="chat-loading"><LoaderCircle className="spin" size={20} /></div>}><TodoAgentContext.Provider value={todoAgentView}><TodoPage token={token} revision={snapshot?.todoRevision} sidebarOpen={todoSidebarOpen} drawer={todoDrawer} onSidebarOpen={onTodoSidebarOpen} onTaskOpen={closeTodoChat}
        onBackgroundClick={todoChatId ? closeTodoChat : undefined} /></TodoAgentContext.Provider></Suspense></AreaBoundary>
      {todoChatId && <div className="todo-master-chat">{todoChat(todoChatId, closeTodoChat, '--todo-chat-panel-width')}</div>}</div>}
    {/* The canvas stays mounted, hidden, while Todo is shown, so its view, zoom and open conversation are as left. */}
    <div className="workspace" hidden={page === 'todo'}>
      {sidebarIsDrawer && !mobileViewport && sidebarOpen && <button className="sidebar-scrim" aria-label={t("세션 목록 닫기")} onClick={() => setShowSidebar(false)} />}
      <aside id="session-sidebar" className={`sidebar ${sidebarOpen ? 'open' : ''}`} hidden={!sidebarOpen} aria-label={t("세션 탐색")}><AreaBoundary area={t('세션 목록')} showing={canvasShows}>{listCoversCanvas && loadErrorNote}<div className="sidebar-heading"><h2>{t("세션")}</h2><span>{sessionListReady ? summary.counts.open.toLocaleString() : '—'}</span><button className="icon-button refresh-button" onClick={refresh} title={t("세션 새로고침")} aria-label={t("세션 새로고침")} disabled={refreshing}><RefreshCw size={14} className={refreshing ? 'spin' : ''} /></button>
        {/* The canvas, which has this button, is behind the list on a phone. */}
        {mobileViewport && <button className="new-session-button" onClick={() => openNewSession()} disabled={!token || connection !== 'connected'}><Plus size={15} /><span>{t("새 세션")}</span></button>}</div><div className="search-wrap"><Search size={15} /><input ref={searchRef} type="search" placeholder={t("세션, 프로젝트 검색")} aria-label={t("세션 검색")} value={query} maxLength={MAX_SEARCH_QUERY} enterKeyHint="search" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || !textRequest.query) return; startTextSearch(); if (mobileViewport) event.currentTarget.blur(); }} /><kbd>/</kbd></div>
        {snapshot && textRequest.query && !textFoundShown && <TextSearchStart blocked={textBlocked} onStart={startTextSearch} />}<div className="provider-filters" aria-label={t("에이전트 종류")}><button className={provider === 'all' ? 'selected' : ''} onClick={() => setProvider('all')} aria-pressed={provider === 'all'}>{t("전체")}</button><button className={provider === 'claude' ? 'selected claude' : ''} onClick={() => setProvider('claude')} aria-pressed={provider === 'claude'}><ProviderIcon provider="claude" size={13} />Claude</button><button className={provider === 'codex' ? 'selected codex' : ''} onClick={() => setProvider('codex')} aria-pressed={provider === 'codex'}><ProviderIcon provider="codex" size={13} />Codex</button></div><div className="sidebar-selects">{multipleMachines && <label><Monitor size={13} /><select aria-label={t("컴퓨터 필터")} value={machineFilter} onChange={event => { setMachine(event.target.value); setProject('all'); }}><option value="all">{t("모든 컴퓨터")}</option>{hosts.map(host => <option key={host.node ?? 'local'} value={host.node ?? 'local'}>{host.node ? host.name : t("{0} (이 컴퓨터)", { 0: host.name })}</option>)}</select><ChevronDown size={11} /></label>}<label><Folder size={13} /><select aria-label={t("프로젝트 필터")} value={project} onChange={event => setProject(event.target.value)}><option value="all">{t("모든 프로젝트")}</option>{projectOptions.map(([path, name]) => <option key={path} value={path}>{name}</option>)}</select><ChevronDown size={11} /></label></div><SidebarFilters status={status} onStatusChange={setStatus} period={period} onPeriodChange={setPeriod} total={sessionListReady ? summary.counts.open : undefined} working={sessionListReady ? working : undefined} completed={sessionListReady ? completed : undefined} /><button className={`closed-sessions-toggle ${showClosed ? 'selected' : ''}`} onClick={() => { setShowClosed(value => !value); setListLimit(80); }} aria-pressed={showClosed}><Archive size={12} /><span>{showClosed ? t("열린 세션 보기") : t("종료한 세션")}</span><b>{sessionListReady ? summary.counts.closed : '—'}</b></button>{textFoundShown ? <TextSearchResults state={textFound} onlyHere={multipleMachines} onOpen={(hit, match) => { selectSession(hit.id); setChatPlace({ sessionId: hit.id, messageId: match.messageId, timestamp: match.timestamp, cursor: match.cursor }); }}
        onMore={() => void textSearch.more()} onPause={() => textSearch.pause()} onClose={() => textSearch.clear()} onAllTime={() => void textSearch.start({ ...textRequest, days: undefined })} /> : <><div className="session-list-label"><span>{showClosed ? t("종료한 세션") : hasFilters ? t("검색 결과") : t("최근 활동")}</span><span>{sessionListReady ? <>{listedSessions.length.toLocaleString()}{t("개")}</> : '—'}{hasFilters && <button onClick={() => { setQuery(''); setMachine('all'); setProvider('all'); setProject('all'); setStatus('all'); }} aria-label={t("검색 및 필터 초기화")}><X size={12} /></button>}</span></div><div className="session-list">
        {!sessionListReady || archivedPending(showClosed, snapshot?.sessionScope) ? <div className="sidebar-loading">{slackLoadError && !slack ? <><span role="alert">{translateMessage(slackLoadError)}</span><button onClick={() => void refreshSlack()}>{t("다시 시도")}</button></> : <><LoaderCircle className="spin" size={17} /><span>{t("세션을 찾고 있습니다")}</span></>}</div> : listedSessions.length ? <>{listedSessions.slice(0, listLimit).map(session => <SessionRow key={session.id} session={session} selected={selectedMainId === session.id} unread={unreadIds.has(session.id)} onSelect={onSelect} machine={multipleMachines ? hostOf(hosts, session.node)?.name : undefined} stale={!!session.node && !hostOf(hosts, session.node)?.live} />)}{listedSessions.length > listLimit && <button className="load-more-sessions" onClick={() => setListLimit(value => value + 80)}>{t("세션 더 보기")}{' '}<ChevronDown size={13} /><span>{Math.min(listLimit, listedSessions.length)} / {listedSessions.length.toLocaleString()}</span></button>}</> : <div className="sidebar-empty"><Search size={22} /><span>{showClosed ? t("종료한 세션이 없습니다") : anySessions ? t("조건에 맞는 세션이 없습니다") : t("아직 발견된 세션이 없습니다")}</span>{anySessions && <button onClick={clearFilters}>{t("전체 기록 보기")}</button>}</div>}
      </div></>}<div className="providers-health"><div className="providers-health-label"><Terminal size={12} /><span>{t("로컬 에이전트")}</span>{snapshot?.scanning && <LoaderCircle size={11} className="spin" />}</div>{(['claude', 'codex'] as const).map(name => { const health = snapshot?.providers.find(item => item.provider === name); return <div className="provider-health" key={name} title={(health?.error ? translateMessage(health.error) : undefined) || health?.executable || t("{0} 상태 확인 중", { 0: providerLabels[name] })}><ProviderIcon provider={name} size={13} /><span>{providerLabels[name]}</span><ToolVersion tool={snapshot?.autoUpdate?.tools[name]} /><span className={health?.available ? 'available' : 'unavailable'}>{health ? health.available ? <><Check size={10} />{t("사용 가능")}</> : t("CLI 없음") : t("확인 중")}</span></div>; })}<p><ShieldCheck size={10} />{t("이 Mac의 에이전트와 연결됩니다")}</p></div></AreaBoundary></aside>
      <main ref={canvasRef} className="main-area" tabIndex={-1} inert={listCoversCanvas} onPointerDownCapture={event => {
        // React Flow may prevent the browser's usual blur during a canvas drag.
        // Focus the canvas explicitly while preserving its interactive controls.
        if (event.button === 0 && event.target instanceof Element && !event.target.closest(`${editingControls}, button, a, summary, [role="button"]`)) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}>
        <AreaBoundary area={t('캔버스')} showing={canvasShows}>
        {!listCoversCanvas && loadErrorNote}
        {!sessionListReady || (snapshot.scanning && sessions.length === 0 && !visiblePins.length && !monitorVisible(!!slack?.connected, snapshot.triggers)) ? <>
          {slackLoadError && !slack ? <div className="graph-loading"><TriangleAlert size={25} /><h3>{t("세션 표시 정보를 불러오지 못했습니다")}</h3><p role="alert">{translateMessage(slackLoadError)}</p><button className="secondary-button" onClick={() => void refreshSlack()}>{t("다시 시도")}</button></div> : <div className="graph-loading"><div className="loading-constellation"><span /><span /><span /><Monitor size={25} /></div><h3>{t("이 Mac의 에이전트를 찾고 있습니다")}</h3><p>{t("Claude Code와 Codex의 실제 세션 기록을 연결합니다.")}</p></div>}
        </> : <Graph slackUnreadIds={slackUnreadIds} slack={slack || undefined} selectedSlackId={selectedSlackId} onSelectSlack={selectSlack}
          triggerOverview={snapshot.triggers} monitor={triggerMonitor} triggerUnreadIds={triggerUnreadIds} selectedTriggerEventId={triggerEventId} onSelectTriggerEvent={selectTriggerEvent} token={token} providers={snapshot.providers} hosts={canvasHosts} allHosts={hosts} hostsComplete={hostsComplete} sessions={canvasSessions} projectFolders={summary.openFolders} sessionsReady={!snapshot.scanning} unreadIds={unreadIds} selectedId={selectedMainId} hostname={snapshot.hostname} onSelect={onSelect} onCanvasClick={selectedId || monitorOpen ? closeChat : undefined} filterKey={`${filterKey}:${showHidden}`} groups={groups} visiblePins={visiblePins} groupSaving={groupSaving} groupErrors={groupErrors} groupActionsDisabled={!token || connection !== 'connected'} onGroupUpdate={updateGroup} onGroupCreate={openNewSession} onAutoPrompt={openAutoPrompt} repositories={view?.repositories} onRepositoryAction={repositoryAction} onIssue={setIssueCwd} emptyState={canvasEmptyState} todoBadges={todoBadges}
          tools={<button className="new-session-button canvas-new-session" onClick={() => openNewSession()} disabled={!token || connection !== 'connected'} aria-label={t("새 세션")} title={`${t("새 세션")} (Shift+N)`} aria-keyshortcuts="Shift+N"><Plus size={15} /><span>{t("새 세션")}</span></button>} />}
        </AreaBoundary>
      </main>
      <AreaBoundary area={t('대화창')} showing={`${activeChatId} ${selectedSlackId} ${triggerEventId}`} onClose={closeChat} frame={failure => <FailedChat>{failure}</FailedChat>}>
      {monitorOpen && !activeChatId && <TriggerMonitorPanel token={token} connected={connection === 'connected'} monitor={triggerMonitor} slack={slack} slackError={slackError} mentionId={selectedSlackId} jobs={snapshot?.autoPrompts || []} slackUnreadIds={slackUnreadIds} onSlackRead={acknowledgeSlack}
        events={triggerEvents} eventId={triggerEventId} triggerUnreadIds={triggerUnreadIds} onTriggerRead={acknowledgeTrigger} onEventUpdate={updateTriggerEvent} onClose={closeChat} onSelectMention={selectSlack} onSelectEvent={selectTriggerEvent} onNavigate={onSelect} />}
      {activeChatId && <Suspense fallback={<aside className="chat-panel"><div className="chat-loading"><LoaderCircle className="spin" size={20} /><span>{t("대화를 여는 중")}</span></div></aside>}><ChatPanel place={chatPlace?.sessionId === activeChatId ? chatPlace : undefined} onLeavePlace={leavePlace} contextBanner={<><SlackConversationBanner token={token} connected={connection === 'connected'} workflow={selectedSlack} onShown={setSlackShown} />
        <GitHubReplyProposals token={token} sessionId={activeChatId} enabled={!selectedSession?.node && selectedSession?.launchedBy?.kind === 'trigger'} /></>} key={activeChatId} sessionId={activeChatId} session={selectedSession} allSessions={sessions} workspaceFolders={workspaceFolders} provider={(hostOf(hosts, nodeOf(activeChatId))?.providers ?? []).find(item => item.provider === (selectedSession?.provider || (localPart(activeChatId).startsWith('claude') ? 'claude' : 'codex')))} host={chatHost} compactionReady={!!snapshot?.compaction} runs={currentRuns} token={token} connected={connection === 'connected'} onClose={closeChat} onNavigate={onSelect} onSnapshotRefresh={refresh} onSessionUpdate={onSessionUpdate} onSessionClose={changeSessionClosed} onAcknowledgeOutcome={acknowledgeOutcome} sessionClosed={!!selectedMainSession && putAway(selectedMainSession)} changingClosed={changingClosed} readRevision={page === 'todo' || showNewSession || showAutoPrompt || issueCwd || (sidebarIsDrawer && sidebarOpen) ? '' : revisions.get(activeChatId)} onRead={onConversationRead} /></Suspense>}
      </AreaBoundary>
    </div>
    <DialogBoundary area="Auto Prompt" open={showAutoPrompt} onClose={closeAutoPrompt}>
    <AutoPromptDialog visible={showAutoPrompt} initialCwd={autoPromptCwd} initialNode={autoPromptNode === '' ? undefined : autoPromptNode ?? (autoPromptCwd ? undefined : selectedSession?.node)} providers={snapshot?.providers || []} hosts={hosts} projects={projects} sessions={sessions} jobs={view?.autoPrompts || []} token={token} connected={connection === 'connected'} onClose={closeAutoPrompt} onNavigate={openAutoPromptSession} onRefresh={refresh} />
    </DialogBoundary>
    <DialogBoundary area={t('이슈 등록')} open={!!issueCwd} onClose={closeIssue}>
    {issueCwd && <IssueDialog key={issueCwd} cwd={issueCwd} providers={snapshot?.providers || []} hosts={hosts} token={token} connected={connection === 'connected'} onClose={closeIssue} onCreated={sessionCreated} />}
    </DialogBoundary>
    <DialogBoundary area={t('새 세션')} open={showNewSession} onClose={closeNewSession}>
    {showNewSession && <NewSessionDialog providers={snapshot?.providers || []} hosts={hosts} projects={projects} folder={newSessionCwd} initialCwd={(selectedSession?.master ? undefined : selectedSession?.cwd) || (project !== 'all' ? project : undefined)} draft={newSessionDraft} token={token} connected={connection === 'connected'} onClose={closeNewSession} onCreated={sessionCreated} />}
    </DialogBoundary>
    <AreaBoundary area={t('마스터')} showing={`${page} ${activeChatId}`} dismissible frame={failure => <div className="area-failure-dock">{failure}</div>}>
    {token && <ProvidersContext.Provider value={snapshot?.providers || []}><Suspense fallback={null}><MasterDock token={token} controls={masterControls} sessionId={page === 'todo' ? todoChatId : activeChatId ?? null} issueChat={page === 'todo' && !!issueChatId} onIssueTasks={setIssueTasks} /></Suspense></ProvidersContext.Provider>}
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
