import { useCallback, useEffect, useRef, useState } from 'react';
import type { SlackStatusSummary } from '../../../shared/slack';
import type { ChatPlace } from '../chat/chat-history';
import { useMediaQuery } from '../common/use-media-query';
import { openShareRequest } from '../secrets/share-request';
import { slackChatSelection } from '../slack/slack-chat-selection';
import type { TowerPage } from '../todo/PageSwitch';
import { isTodoPage, pageSearch } from '../todo/todo-url';
import { listAfterPage, listFirst, pageInView } from './list-first';
import { PAGE_KEYS_OFF, pageShortcut } from './page-shortcuts';

// Storage keys keep the project's first name so saved user state survives the rename (shared/app-identity.ts LEGACY_APP_NAME).
const sidebarPreferenceKey = 'agent-monitor.sidebar-collapsed';
const todoSidebarPreferenceKey = 'agent-session-tower.todo-sidebar-collapsed';
const readSelection = () => new URLSearchParams(window.location.search).get('session');
export const readPage = (): TowerPage => isTodoPage(window.location.search) ? 'todo' : 'canvas';

export type Navigation = ReturnType<typeof useNavigation>;

/**
 * Where the owner is: the page, the conversation or monitor open on it, and what lies over it or beside it. The address
 * holds the page and the conversation. Going anywhere closes what was over the place left.
 */
export function useNavigation(slack: SlackStatusSummary | null) {
  const [selectedId, setSelectedId] = useState<string | null>(readSelection);
  const [requestedSlackId, setSelectedSlackId] = useState<string | null | undefined>(undefined);
  const [triggerEventId, setTriggerEventId] = useState<string | null>(null);
  const { mentionId: selectedSlackId, chatId: activeChatId } = slackChatSelection(slack?.events || [], requestedSlackId, selectedId);
  /** The trigger monitor panel is open: its overview, a Slack mention, or a trigger run. */
  const monitorOpen = selectedSlackId !== undefined || triggerEventId !== null;
  /** Something stands beside the canvas: a conversation or the monitor. */
  const panelOpen = !!selectedId || monitorOpen;
  /** Where a search opened the conversation; opening one any other way shows its latest messages. */
  const [chatPlace, setChatPlace] = useState<ChatPlace & { sessionId: string }>();
  const leavePlace = useCallback(() => setChatPlace(undefined), []);

  // The Todo page replaces the canvas, its sidebar and the conversation; their state stays for coming back.
  const [page, setPage] = useState<TowerPage>(readPage);
  const todoAddress = useRef('');
  /** The issue master whose chat the Todo page shows. */
  const [issueChatId, setIssueChatId] = useState<string | null>(null);
  /** How that chat is left, for the master's `close`. */
  const issueChatClose = useRef<(() => void) | null>(null);
  /** The master's conversation shown over the Todo page (its button keeps the owner there); kept for coming back. */
  const [todoChatId, setTodoChatId] = useState<string | null>(null);
  const todoChatShown = useRef(false);
  todoChatShown.current = page === 'todo' && !!todoChatId;
  const closeTodoChat = useCallback(() => setTodoChatId(null), []);
  /** How the chat the Todo page shows is left; null while it shows none. */
  const todoChatClose = useCallback(() => todoChatShown.current ? closeTodoChat : issueChatClose.current, [closeTodoChat]);
  /** The conversation in view: on the Todo page the chat it shows (the master's over it first), or the canvas's. */
  const focusId = (page === 'todo' ? todoChatId ?? issueChatId : null) ?? activeChatId;

  const [showHelp, setShowHelp] = useState(false);
  /** The list over the page, as the owner last opened or closed it here; unset, it follows `listFirst`. */
  const [showSidebar, setShowSidebar] = useState<boolean>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    // best-effort: without storage the sidebar starts open.
    try { return window.localStorage.getItem(sidebarPreferenceKey) === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(sidebarPreferenceKey, String(sidebarCollapsed)); } catch { /* best-effort: the choice lasts until the page reloads. */ }
  }, [sidebarCollapsed]);
  const [showTodoSidebar, setShowTodoSidebar] = useState(false);
  const [todoSidebarCollapsed, setTodoSidebarCollapsed] = useState(() => {
    // best-effort: without storage the sidebar starts open.
    try { return window.localStorage.getItem(todoSidebarPreferenceKey) === 'true'; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(todoSidebarPreferenceKey, String(todoSidebarCollapsed)); } catch { /* best-effort: the choice lasts until the page reloads. */ }
  }, [todoSidebarCollapsed]);
  const phone = useMediaQuery('(max-width: 680px)');
  const narrow = useMediaQuery('(max-width: 900px)');
  const sidebarIsDrawer = phone || (narrow && panelOpen);
  // A phone with nothing open: the list, while shown, is the page itself and not a drawer over one.
  const listIsPage = listFirst({ phone, conversation: !!selectedId, monitor: monitorOpen, page });
  const sidebarOpen = sidebarIsDrawer ? showSidebar ?? listIsPage : !sidebarCollapsed;
  const drawerOpen = sidebarIsDrawer && sidebarOpen;
  const shownPage = pageInView({ phone, listOpen: sidebarOpen, page });
  const openSidebar = useCallback(() => { if (sidebarIsDrawer) setShowSidebar(true); else setSidebarCollapsed(false); }, [sidebarIsDrawer]);
  const closeDrawer = useCallback(() => setShowSidebar(false), []);
  const toggleSidebar = () => sidebarIsDrawer ? setShowSidebar(!sidebarOpen) : setSidebarCollapsed(value => !value);
  const todoDrawer = phone;
  const todoSidebarOpen = todoDrawer ? showTodoSidebar : !todoSidebarCollapsed;
  const onTodoSidebarOpen = useCallback((open: boolean) => { if (todoDrawer) setShowTodoSidebar(open); else setTodoSidebarCollapsed(!open); }, [todoDrawer]);
  // A new width starts from the rule again.
  useEffect(() => { setShowSidebar(undefined); }, [sidebarIsDrawer, phone]);
  useEffect(() => { if (!sidebarOpen) setShowHelp(false); }, [sidebarOpen]);

  const switchPage = useCallback((next: TowerPage) => {
    if (next === readPage()) return;
    if (next === 'canvas') todoAddress.current = window.location.search;
    window.history.pushState({}, '', `${window.location.pathname}${pageSearch(window.location.search, next, todoAddress.current)}${window.location.hash}`);
    setPage(next); setShowTodoSidebar(false); setShowHelp(false);
  }, []);
  /** The owner's own choice of a page, by the header's buttons or their keys. */
  const choosePage = useCallback((next: TowerPage) => { switchPage(next); setShowSidebar(list => listAfterPage(next, phone, list)); }, [switchPage, phone]);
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

  /** What is open now, by the address: anything else closes. */
  const showSelected = useCallback((id: string | null) => { setSelectedId(id); setChatPlace(undefined); setSelectedSlackId(undefined); setTriggerEventId(null); setShowSidebar(undefined); }, []);
  useEffect(() => {
    const onPop = () => { showSelected(readSelection()); setPage(readPage()); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [showSelected]);
  const selectSession = useCallback((id: string | null) => {
    let url = new URL(window.location.href);
    // A conversation opened from elsewhere (a notification, the master agent) shows on the canvas.
    if (id && isTodoPage(url.search)) { todoAddress.current = url.search; url = new URL(`${url.pathname}${pageSearch(url.search, 'canvas')}`, url.origin); setPage('canvas'); }
    if (id) url.searchParams.set('session', id); else url.searchParams.delete('session');
    window.history.pushState({}, '', `${url.pathname}${url.search}`);
    showSelected(id);
  }, [showSelected]);
  const selectSlack = useCallback((id: string | null) => { selectSession(null); setSelectedSlackId(id); }, [selectSession]);
  const selectTriggerEvent = useCallback((id: string) => { selectSession(null); setTriggerEventId(id); }, [selectSession]);
  const openAt = useCallback((place: ChatPlace & { sessionId: string }) => { selectSession(place.sessionId); setChatPlace(place); }, [selectSession]);
  const closePanel = useCallback(() => selectSession(null), [selectSession]);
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

  return {
    page, shownPage, switchPage, choosePage, phone, focusId,
    selectedId, activeChatId, selectedSlackId, triggerEventId, monitorOpen, panelOpen, selectSession, selectSlack, selectTriggerEvent, closePanel, chatPlace: chatPlace?.sessionId === activeChatId ? chatPlace : undefined, openAt, leavePlace,
    sidebarIsDrawer, sidebarOpen, drawerOpen, listIsPage, openSidebar, closeDrawer, toggleSidebar, showHelp, setShowHelp,
    todoDrawer, todoSidebarOpen, onTodoSidebarOpen, todoChatId, setTodoChatId, closeTodoChat, todoChatClose, issueChatId, setIssueChatId, issueChatClose,
  };
}
