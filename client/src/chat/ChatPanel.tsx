import { translate as t, translateMessage, useI18n } from '../i18n/i18n';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Check, ChevronDown, Copy, Folder, GitBranch, LoaderCircle, MessageSquare, Paperclip, RefreshCw, Send, Terminal, TriangleAlert, X } from 'lucide-react';
import type { ChatMessage, ProviderHealth, Run, Session, SessionDetail } from '../../../shared/types';
import { WorkspaceActions } from '../workspace/WorkspaceActions';
import { useOpenWorkspace, useWorkspaceConversation } from '../workspace/WorkspaceOverlay';
import { resolveWorkspaceFile, workspaceRoots } from '../workspace/workspace-paths';
import { WorkspaceFilesContext, type WorkspaceFiles } from './WorkspacePath';
import { SessionTitleEditor } from '../sessions/SessionTitleEditor';
import { SessionFamilyNav } from '../sessions/SessionFamilyNav';
import { SessionOutcomeBadge } from '../sessions/SessionOutcomeBadge';
import { SessionContextIcon } from '../sessions/SessionContextIcon';
import { CompactButton, CompactionStatus, compactBlock, useSessionCompaction } from './SessionCompaction';
import { ResumeCommandButton } from '../sessions/ResumeCommandButton';
import { resumeCommand } from '../sessions/resume-command';
import { sendAction } from '../common/change';
import { absoluteTime, api, copyText, providerLabels, sessionState, statusLabels } from '../common/lib';
import { appendNewerPage, mergeLatestPage, pageAround, prependOlderPage, type ChatHistory, type ChatPlace } from './chat-history';
import { ChatTranscript } from './ChatTranscript';
import { PinnedPrompt } from './PinnedPrompt';
import { SessionTasks } from './SessionTasks';
import { TerminalWaitNote } from './TerminalWaitNote';
import { WorktreeCleanupNote } from './WorktreeCleanupNote';
import { DeniedActions, refusedTurn } from './DeniedActions';
import { DeliveredSteers, foldDeliveredSteers, isRunGroup, RunControl, withoutResumed, worksInBackground } from './RunControl';
import { DraftAttachments } from './ChatAttachments';
import { addDraftFiles, prepareDraftAttachments } from './chat-attachments';
import { MAX_ATTACHMENTS } from '../../../shared/attachments';
import { confirmSend, finishComposerSend, MAX_PROMPT, restoreComposerEffort, getComposerState, sendingHeaders, setComposerDraft, setComposerError, startComposerSend, startTakeBack, subscribeComposer, takeBack, writeAgain, type ChatDraft } from './chat-drafts';
import { RestoredDraft } from './RestoredDraft';
import { matchChatRuns } from './chat-runs';
import { withAsked } from './chat-questions';
import { QuestionAnswers } from './QuestionCard';
import { EffortPicker, ModelPicker, supportedEffort } from './ModelPicker';
import { useChatAppearance } from './chat-appearance';
import { PanelResizeHandle } from '../common/panel-resize';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { localPart, nodeOf, pathFor, scopeDetail, scopedId } from '../remote/scope';
import { SecretComposer, SecretChips, SecretComposerProvider } from '../secrets/SecretChatDialog';
import { RemoteContent } from '../remote/remote-content';

const emptyMessages: readonly ChatMessage[] = [];
/** A message is asked back again after this long, twice as long each time up to the most. */
const TAKE_BACK_RETRY_MS = 2000, TAKE_BACK_RETRY_MOST_MS = 30_000;

export function ChatPanel({ sessionId, session, allSessions, workspaceFolders = [], provider, host, compactionReady = true, runs, token, connected, onClose, onNavigate, onSnapshotRefresh, onSessionUpdate, onSessionClose, onAcknowledgeOutcome, sessionClosed = false, changingClosed = false, readRevision = '', onRead, contextBanner, widthProperty, place, onLeavePlace }: { contextBanner?: ReactNode;
  /** The message a search opened this conversation at: it stays there, whatever is said meanwhile, until it is left for the latest. */
  place?: ChatPlace; onLeavePlace?: () => void;
  /** The document root property that holds this panel's width for what makes room beside it (`useChatAppearance`). */
  widthProperty?: string | null; sessionId: string; session?: Session; allSessions: Session[];
  /** Folders Tower lists on every computer (scoped keys): the files a conversation names are opened from these. */
  workspaceFolders?: readonly string[]; provider?: ProviderHealth;
  /** The joined computer this conversation lives on; absent for this computer. */
  host?: { name: string; live: boolean; canWork: boolean; problem?: string; workspace: boolean; workspaceNote?: string; compaction?: boolean };
  /** This computer's execution worker serves compaction (it is not waiting to be replaced by a newer build). */
  compactionReady?: boolean; runs: Run[]; token: string; connected: boolean; onClose: () => void; onNavigate: (id: string) => void; onSnapshotRefresh: () => void; onSessionUpdate: (session: Session) => void; onSessionClose?: () => void; onAcknowledgeOutcome?: () => Promise<void>; sessionClosed?: boolean; changingClosed?: boolean; readRevision?: string; onRead?: (id: string, revision: string) => void }) {
  useI18n();
  // Changes to a joined computer's conversation need that computer reachable, not only this Tower.
  const reachable = connected && (!host || host.canWork);
  // What an older worker still does while it waits for its update, a joined computer's too: stopping work, answering an
  // approval, and following or cancelling a compaction under way.
  const attached = connected && (!host || host.live);
  const appearance = useChatAppearance(widthProperty);
  const [detail, setDetail] = useState<ChatHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  /** The place this was opened at is not in the record any more. */
  const [placeGone, setPlaceGone] = useState(false);
  const subscribe = useCallback((listener: () => void) => subscribeComposer(sessionId, listener), [sessionId]);
  const readComposer = useCallback(() => getComposerState(sessionId), [sessionId]);
  const composerState = useSyncExternalStore(subscribe, readComposer, readComposer);
  const { draft, stage, error: sendError, unconfirmed } = composerState;
  const { prompt, attachments } = draft;
  const sending = !!stage, taking = composerState.taking?.run;
  const setSendError = useCallback((error: string) => setComposerError(sessionId, error), [sessionId]);
  const [dragging, setDragging] = useState(false);
  const [cancelling, setCancelling] = useState('');
  const [dismissing, setDismissing] = useState('');
  const [steering, setSteering] = useState('');
  const [resuming, setResuming] = useState('');
  const [copied, setCopied] = useState(false);
  const [following, setFollowing] = useState(true);
  const [showMetadata, setShowMetadata] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible');
  const scroller = useRef<HTMLDivElement>(null);
  const runControls = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const followRef = useRef(true);
  const sessionRef = useRef(sessionId);
  /** The place now, for what began before it was opened. */
  const placeRef = useRef(place);
  placeRef.current = place;
  const latestRun = runs[0];
  // Held at a place, nothing said meanwhile is read.
  const refreshKey = place ? '' : `${session?.updatedAt}:${session?.messageCount}:${latestRun?.status}`;

  useLayoutEffect(() => {
    if (place || sessionRef.current !== sessionId) setPlaceGone(false);
    sessionRef.current = sessionId;
    setDetail(null); setLoading(true); setLoadError(''); setShowMetadata(false);
    setDragging(false);
    followRef.current = !place; setFollowing(!place);
  }, [sessionId, place]);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const loadedView = useRef<ChatPlace | string | undefined>(undefined);
  /** The place whose message was brought into view since it was last read. */
  const shownPlace = useRef<ChatPlace | undefined>(undefined);
  // Messages that arrived while the connection was down, or a read that failed with it, are read again once it is back.
  const wasConnected = useRef(connected);
  const heldRef = useRef(false);
  heldRef.current = !!place && !!detail;
  useEffect(() => {
    if (connected && !wasConnected.current && !heldRef.current) setRetry(value => value + 1);
    wasConnected.current = connected;
  }, [connected]);

  useEffect(() => {
    const controller = new AbortController();
    let timeout: number | undefined;
    const page = async (query: string) => scopeDetail(nodeOf(sessionId), await api<SessionDetail>(pathFor(sessionId, id => `/api/sessions/${encodeURIComponent(id)}?${query}`), { signal: controller.signal }));
    const read = () => {
      const reading = place ? Promise.all([page(`limit=50&before=${place.cursor}`), page(`limit=50&after=${place.cursor}`)]).then(([before, after]) => pageAround(place, before, after)) : page('limit=100');
      void reading.then(next => {
        if (controller.signal.aborted) return;
        if (!next) { setPlaceGone(true); onLeavePlace?.(); return; }
        loadedView.current = place ?? sessionId;
        shownPlace.current = undefined;
        setDetail(previous => place ? next : mergeLatestPage(previous, next));
        setLoading(false); setLoadError('');
      }).catch(error => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : t("대화 기록을 읽지 못했습니다.")); setLoading(false);
      });
    };
    // What is shown already waits a moment for changes to settle; another conversation or place is read at once.
    timeout = window.setTimeout(read, loadedView.current === (place ?? sessionId) ? 450 : 0);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [sessionId, place, refreshKey, retry]);

  // Once, when the message the conversation was opened at is there: a little below the top, clear of the pinned prompt.
  useLayoutEffect(() => {
    const element = scroller.current;
    // Until the pages around this place are read, what is shown is the conversation as it was before.
    if (!place || !detail || !element || loadedView.current !== place || shownPlace.current === place) return;
    const found = element.querySelector('.chat-message.found');
    if (!found) return;
    shownPlace.current = place;
    element.scrollTop += found.getBoundingClientRect().top - element.getBoundingClientRect().top - Math.min(90, element.clientHeight / 4);
  }, [detail, place]);

  useLayoutEffect(() => {
    if (followRef.current && scroller.current && !loadingOlder) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [detail?.messages, runs, loadingOlder, appearance.fontSize, appearance.width]);

  // A panel kept hidden behind another page (Todo), or whose room all went to an approval, has no height: it could not
  // follow and shows nothing to read. Shown again, it catches up.
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    let height = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const hidden = !height;
      height = element.clientHeight;
      if (hidden && height && followRef.current) element.scrollTop = element.scrollHeight;
      setInView(height > 0);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', updateVisibility);
    return () => document.removeEventListener('visibilitychange', updateVisibility);
  }, []);

  useEffect(() => {
    if (!onRead || !readRevision || !pageVisible || !inView || !following || loading || loadError || !detail || detail.session.id !== sessionId) return;
    // A selected panel may still be showing an older page while its fetch is
    // pending. Acknowledge only content that reached the latest visible view.
    if (session && (detail.session.messageCount !== session.messageCount || detail.session.lastMessage !== session.lastMessage)) return;
    const frame = requestAnimationFrame(() => onRead(sessionId, readRevision));
    return () => cancelAnimationFrame(frame);
  }, [detail, following, inView, loadError, loading, onRead, pageVisible, readRevision, session, sessionId]);

  const current = session || detail?.session;
  const openWorkspace = useOpenWorkspace();
  useWorkspaceConversation(sessionId);
  const node = nodeOf(sessionId);
  const roots = useMemo(() => workspaceRoots(node, [current?.cwd, ...workspaceFolders]), [node, current?.cwd, workspaceFolders]);
  // The same conditions as the folder's own editor button.
  const filesUnavailable = !connected || !token ? t('Tower에 연결되면 열 수 있습니다.') : host && !host.workspace ? host.workspaceNote ?? t('이 컴퓨터의 작업 공간을 지금 열 수 없습니다.') : undefined;
  const files = useMemo<WorkspaceFiles | null>(() => openWorkspace ? {
    resolve: path => resolveWorkspaceFile(path, roots),
    open: target => openWorkspace(target.cwd, 'editor', host?.name, target.file),
    ...(filesUnavailable ? { unavailable: filesUnavailable } : {}),
  } : null, [openWorkspace, roots, host?.name, filesUnavailable]);
  const currentRuns = useMemo(() => runs.filter(run => run.sessionId === sessionId), [runs, sessionId]);
  useEffect(() => { restoreComposerEffort(sessionId, currentRuns, effort => supportedEffort(provider, current?.model || provider?.defaultModel, effort)); }, [sessionId, currentRuns, provider, current?.model]);
  useEffect(() => { if (unconfirmed && !stage) confirmSend(sessionId, currentRuns); }, [sessionId, currentRuns, unconfirmed, stage]);
  // A waiting message is asked back until it is known what became of it, also after a reload or a lost connection.
  useEffect(() => {
    if (!taking || !token || !reachable) return;
    let timer: number | undefined, left = false;
    const ask = async (wait = TAKE_BACK_RETRY_MS) => {
      const known = await takeBack(sessionId, id => sendAction('runs.takeBack', id, token));
      if (!known && !left) timer = window.setTimeout(() => { void ask(Math.min(wait * 2, TAKE_BACK_RETRY_MOST_MS)); }, wait);
    };
    void ask();
    return () => { left = true; window.clearTimeout(timer); };
  }, [sessionId, taking, token, reachable]);
  const takenIn = useRef('');
  useEffect(() => {
    if (takenIn.current === sessionId && !taking) { composer.current?.focus(); onSnapshotRefresh(); }
    takenIn.current = taking ? sessionId : '';
  }, [sessionId, taking, onSnapshotRefresh]);
  const controlRuns = useMemo(() => withoutResumed(currentRuns).filter(run => run.status === 'running' || run.status === 'queued' || run.status === 'error' || (run.status === 'completed' && worksInBackground(run))).sort((a, b) => Number(!!b.approvals?.length) - Number(!!a.approvals?.length)), [currentRuns]);
  const approvalKey = controlRuns.flatMap(run => run.status === 'error' ? [] : run.approvals?.map(approval => `${run.id}:${approval.id}`) || []).join('|');
  useLayoutEffect(() => { if (approvalKey && runControls.current) runControls.current.scrollTop = 0; }, [approvalKey]);
  const refused = useMemo(() => refusedTurn(currentRuns), [currentRuns]);
  const runProjection = useMemo(() => matchChatRuns(detail?.messages || emptyMessages, currentRuns, sessionId), [detail?.messages, currentRuns, sessionId]);
  // A page held in the middle of the conversation ends before what was asked since.
  const atEnd = detail?.nextAfter === undefined;
  const transcript = useMemo(() => withAsked(detail?.messages || emptyMessages, atEnd ? currentRuns : [], runProjection.matchedRunIds, place?.messageId), [detail?.messages, atEnd, currentRuns, runProjection, place?.messageId]);
  const contextDescription = useId();
  const compactionSupported = host ? !!host.compaction : compactionReady;
  const compaction = useSessionCompaction(sessionId, token, attached, onNavigate);
  const compactBlocked = compactBlock(current, currentRuns, { reachable, token, supported: compactionSupported });
  const goToLatest = useCallback(() => {
    if (place) { onLeavePlace?.(); return; }
    followRef.current = true; setFollowing(true); scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [place, onLeavePlace]);

  /** Whether the view is still the one it is now: a page asked for here has no place in one opened meanwhile. */
  function sameView() {
    const id = sessionId, at = place;
    return () => sessionRef.current === id && placeRef.current === at;
  }

  async function loadOlder() {
    if (!detail?.hasMore || detail.nextBefore === undefined || loadingOlder) return;
    setLoadingOlder(true);
    const oldHeight = scroller.current?.scrollHeight || 0;
    const oldTop = scroller.current?.scrollTop || 0;
    const id = sessionId, still = sameView();
    const requestedBefore = detail.nextBefore;
    try {
      const older = scopeDetail(nodeOf(id), await api<SessionDetail>(pathFor(id, local => `/api/sessions/${encodeURIComponent(local)}?limit=100&before=${requestedBefore}`)));
      if (!still()) return;
      followRef.current = false; setFollowing(false);
      setDetail(previous => prependOlderPage(previous, older, requestedBefore));
      requestAnimationFrame(() => { if (scroller.current && still()) scroller.current.scrollTop = scroller.current.scrollHeight - oldHeight + oldTop; });
    } catch (error) { if (still()) setLoadError(error instanceof Error ? error.message : t("이전 대화를 불러오지 못했습니다.")); }
    finally { setLoadingOlder(false); }
  }

  async function loadNewer() {
    const id = sessionId, from = detail?.nextAfter, still = sameView();
    if (from === undefined || loadingNewer) return;
    setLoadingNewer(true);
    try {
      const newer = scopeDetail(nodeOf(id), await api<SessionDetail>(pathFor(id, local => `/api/sessions/${encodeURIComponent(local)}?limit=100&after=${from}`)));
      if (still()) { setDetail(previous => appendNewerPage(previous, newer, from)); setLoadError(''); }
    } catch (error) { if (still()) setLoadError(error instanceof Error ? error.message : t("이후 대화를 불러오지 못했습니다.")); }
    finally { setLoadingNewer(false); }
  }

  function updateDraft(next: ChatDraft) {
    setComposerDraft(sessionId, next);
  }

  function addFiles(files: File[]) {
    if (!files.length || disabled || getComposerState(sessionId).stage) return;
    try {
      const currentDraft = getComposerState(sessionId).draft;
      updateDraft({ ...currentDraft, attachments: addDraftFiles(currentDraft.attachments, files) });
      setSendError('');
    } catch (error) { setSendError(error instanceof Error ? error.message : t("파일을 첨부하지 못했습니다.")); }
  }

  async function sendPrompt() {
    const id = sessionId;
    const candidate = getComposerState(id).draft;
    const message = candidate.prompt.trim();
    if ((!message && !candidate.attachments.length) || !token || !reachable || !current?.resumable || !provider?.available) return;
    const submitted = startComposerSend(id);
    if (!submitted) return;
    try {
      const prepared = await prepareDraftAttachments(submitted.attachments, { kind: 'chat', sessionId: id, token });
      const body = JSON.stringify({ prompt: message, ...prepared, ...(submitted.model ? { model: submitted.model } : {}), ...(submitted.effort ? { effort: submitted.effort } : {}) });
      const headers = sendingHeaders(id, submitted, body, currentRuns, { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token });
      await api<{ run: Run }>(pathFor(id, local => `/api/sessions/${encodeURIComponent(local)}/messages`), { method: 'POST', headers, body });
      finishComposerSend(id, submitted);
      if (mounted.current && sessionRef.current === id) { if (placeRef.current) onLeavePlace?.(); followRef.current = true; setFollowing(true); }
      onSnapshotRefresh();
    } catch (error) { finishComposerSend(id, submitted, error instanceof Error ? error.message : t("요청을 보내지 못했습니다."), error); }
  }

  const cancelRun = useCallback(async (id: string) => {
    if (!token || !attached) return;
    setCancelling(id); setSendError('');
    try { await sendAction('runs.cancel', id, token); onSnapshotRefresh(); }
    catch (error) { setSendError(error instanceof Error ? error.message : t("작업을 중지하지 못했습니다.")); }
    finally { setCancelling(''); }
  }, [attached, onSnapshotRefresh, setSendError, token]);
  const steerRun = useCallback(async (id: string) => {
    if (!token || !reachable) return;
    const requestedSession = sessionRef.current;
    setSteering(id); setSendError('');
    try {
      await sendAction('runs.steer', id, token);
      onSnapshotRefresh();
    } catch (error) {
      if (sessionRef.current === requestedSession) setSendError(error instanceof Error ? error.message : t("요청을 끼워넣지 못했습니다."));
      onSnapshotRefresh();
    } finally { setSteering(''); }
  }, [reachable, onSnapshotRefresh, setSendError, token]);
  const resumeRun = useCallback(async (id: string) => {
    if (!token || !reachable) return;
    const requestedSession = sessionRef.current;
    setResuming(id); setSendError('');
    try { await sendAction('runs.resume', id, token); }
    catch (error) { if (sessionRef.current === requestedSession) setSendError(error instanceof Error ? error.message : t("작업을 이어가지 못했습니다.")); }
    finally { setResuming(''); onSnapshotRefresh(); }
  }, [reachable, onSnapshotRefresh, setSendError, token]);
  const dismissRun = useCallback(async (id: string) => {
    if (!token || !reachable) return;
    const requestedSession = sessionRef.current;
    setDismissing(id); setSendError('');
    try {
      await sendAction('runs.dismiss', id, token);
      onSnapshotRefresh();
    } catch (error) { if (sessionRef.current === requestedSession) setSendError(error instanceof Error ? error.message : t("실패 내역을 지우지 못했습니다.")); }
    finally { setDismissing(''); }
  }, [reachable, onSnapshotRefresh, setSendError, token]);
  const retryPrompt = useCallback((run: Run) => {
    if (getComposerState(sessionId).stage) return;
    writeAgain(sessionId, run); composer.current?.focus();
  }, [sessionId]);

  const openAgent = useCallback((taskId: string) => {
    const id = scopedId(node, `claude:${taskId}`);
    return allSessions.some(item => item.id === id) ? () => onNavigate(id) : undefined;
  }, [node, allSessions, onNavigate]);
  const editWaiting = useCallback((run: Run) => startTakeBack(sessionId, run), [sessionId]);

  let composerHint: ReactNode = <><kbd>⌘</kbd><kbd>Enter</kbd><span>{t("전송")}</span></>;
  if (!connected) composerHint = t("서버에 다시 연결되면 요청을 보낼 수 있습니다.");
  else if (host?.problem) composerHint = host.problem;
  else if (current?.creationPending) composerHint = t("새 세션을 시작하고 있습니다.");
  else if (current && !current.resumable) composerHint = t("이 세션은 대화 기록만 확인할 수 있습니다.");
  else if (provider && !provider.available) composerHint = t("{0} CLI를 설치하면 이어서 작업할 수 있습니다.", { 0: current ? providerLabels[current.provider] : t("에이전트") });
  else if (!token) composerHint = t("연결을 준비하는 중…");
  const disabled = !reachable || !current?.resumable || !provider?.available || !token || (host !== undefined && !host.canWork);
  const sendingLabel = stage === 'preparing' ? t("파일 준비 중") : stage === 'taking' ? t("가져오는 중") : t("보내는 중");

  return <RemoteContent.Provider value={host?.name}><WorkspaceFilesContext.Provider value={files}><div className="chat-panel-spacer" aria-hidden="true" style={{ width: appearance.width, flexBasis: appearance.width }} /><aside className="chat-panel" style={{ '--chat-font-size': `${appearance.fontSize}px`, '--chat-width': `${appearance.width}px` } as CSSProperties} aria-label={t("세션 대화")}>
    <PanelResizeHandle panel={appearance.panel} label={t("대화창 너비 조절")} />
    <header className="chat-header">
      <div className="chat-heading-line">
        {current && <span className={`chat-context-icon ${current.status}`}><SessionContextIcon provider={current.provider} usage={current.contextUsage} descriptionId={contextDescription} compact label={providerLabels[current.provider]} /></span>}
        {current ? <SessionTitleEditor key={current.id} session={current} token={token} connected={reachable} onSaved={updated => { onSessionUpdate(updated); setDetail(previous => previous ? { ...previous, session: { ...previous.session, customTitle: updated.customTitle } } : previous); onSnapshotRefresh(); }} /> : <h2 className="chat-loading-title">{t("대화 불러오는 중")}</h2>}
        <div className="chat-header-actions">
          {current && <CompactButton job={compaction.job} busy={compaction.busy === 'start'} blocked={compactBlocked} onStart={() => { void compaction.start(); }} />}
          {onSessionClose && <button className="icon-button session-close-button" aria-label={sessionClosed ? t("세션 다시 열기") : t("세션 종료")} title={sessionClosed ? t("그래프에 다시 표시") : t("그래프에서 숨기기 · 실행 중인 작업은 계속되고, 작업이 끝나면 이 세션이 만든 워크트리를 정리합니다")} disabled={changingClosed || !reachable || !token} onClick={() => { setSendError(''); void Promise.resolve(onSessionClose()).catch(error => setSendError(error instanceof Error ? error.message : t("세션 상태를 저장하지 못했습니다."))); }}>{changingClosed ? <LoaderCircle className="spin" size={15} /> : sessionClosed ? <ArchiveRestore size={16} /> : <Archive size={16} />}</button>}
          <button className="icon-button close-chat" onClick={onClose} aria-label={t("대화 닫기")} title={t("닫기 (Esc)")}><X size={18} /></button>
        </div>
      </div>
      <div className="chat-context-row">
        {/* A judged outcome says more than the plain finished status, so it takes the status's place. */}
        {current && (current.status !== 'working' && current.outcome ? <SessionOutcomeBadge outcome={current.outcome} disabled={!reachable || !token} onAcknowledge={onAcknowledgeOutcome} onError={setSendError} />
          : <span className={`status-badge ${current.waiting ? 'waiting' : current.status}`} title={translateMessage(current.statusReason)}><i />{current.waiting ? sessionState(current).label : statusLabels[current.status]}</span>)}
        <button className="chat-project" onClick={() => setShowMetadata(!showMetadata)} aria-expanded={showMetadata}><Folder size={12} /><span className="folder-tail" title={(current?.cwd && localPart(current.cwd)) || current?.project || t("세션 정보")}><bdi dir="ltr">{current?.project || t("세션 정보")}</bdi></span><ChevronDown size={12} className={showMetadata ? 'rotate' : ''} /></button>
        {current?.cwd && <WorkspaceActions key={current.cwd} cwd={current.cwd} token={token} disabled={!connected || (host ? !host.workspace : false)} note={host?.workspaceNote} machine={host?.name} />}
        <SessionFamilyNav sessions={allSessions} selectedId={sessionId} onNavigate={onNavigate} />
      </div>
      {showMetadata && current && <dl className="session-metadata">{host && <div><dt>{t("컴퓨터")}</dt><dd>{host.name}</dd></div>}<div><dt>{t("작업 폴더")}</dt><dd>{(current.cwd && localPart(current.cwd)) || t("정보 없음")}</dd></div>{current.model && <div><dt>{t("모델")}</dt><dd>{current.model}</dd></div>}<div><dt>{t("세션 ID")}</dt><dd>{current.nativeId}<button className="icon-button" title={t("세션 ID 복사")} aria-label={t("세션 ID 복사")} onClick={() => { void copyText(current.nativeId).then(success => { setCopied(success); window.setTimeout(() => setCopied(false), 1500); }); }}>{copied ? <Check size={12} /> : <Copy size={12} />}</button></dd></div>{resumeCommand(current) && !host && <div><dt>{t("터미널")}</dt><dd><code className="resume-command">{resumeCommand(current)}</code><ResumeCommandButton session={current} size={12} /></dd></div>}<div><dt>{t("상태 판단")}</dt><dd>{translateMessage(current.statusReason)}</dd></div><div><dt>{t("시작")}</dt><dd>{absoluteTime(current.createdAt)}</dd></div></dl>}
      <CompactionStatus job={compaction.job} error={compaction.error} followed={compaction.followed} busy={!!compaction.busy} lastRequestAt={current?.lastRequestAt}
        onCancel={() => { void compaction.cancel(); }} onOpen={id => onNavigate(scopedId(nodeOf(sessionId), id))} onDismiss={compaction.dismiss} />
      {contextBanner}
      {placeGone && <p className="place-gone" role="status"><TriangleAlert size={13} aria-hidden="true" />{t("검색 결과가 오래되었습니다. 그 메시지를 이 대화에서 찾을 수 없어 최신 대화를 표시합니다.")}<button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => setPlaceGone(false)}><X size={12} /></button></p>}
    </header>
    <div className="chat-scroll" ref={scroller} onScroll={() => { const el = scroller.current; if (!el || place) return; const near = el.scrollHeight - el.scrollTop - el.clientHeight < 100; followRef.current = near; setFollowing(near); }}>
      {detail && <PinnedPrompt key={sessionId} scroller={scroller} messages={detail.messages} previousUser={detail.previousUser} runMatches={runProjection.matches} />}
      {loading && !detail ? <div className="chat-loading"><LoaderCircle className="spin" size={22} /><span>{t("대화 기록을 불러오는 중")}</span></div> : <>
        {loadError && <div className="chat-load-error"><TriangleAlert size={18} /><p>{translateMessage(loadError)}</p><button className="secondary-button" onClick={() => setRetry(value => value + 1)}><RefreshCw size={13} />{t("다시 불러오기")}</button></div>}
        {detail?.hasMore && <button className="load-older" onClick={() => { void loadOlder(); }} disabled={loadingOlder}>{loadingOlder ? <LoaderCircle className="spin" size={13} /> : <ArrowUp size={13} />}{loadingOlder ? t("불러오는 중…") : t("이전 대화 불러오기")}</button>}
        {detail?.resetToLatest && <p className="muted" role="status">{t("대화가 갱신되어 최근 내용부터 표시합니다.")}{detail.hasMore && t(" 앞선 내용은 ‘이전 대화 불러오기’에서 확인할 수 있습니다.")}</p>}
        {detail && !detail.hasMore && detail.messages.length > 0 && <div className="conversation-start"><span>{t("세션 시작")}</span><time>{absoluteTime(detail.session.createdAt)}</time></div>}
        {detail && <div className="chat-transcript"><QuestionAnswers key={sessionId} sessionId={sessionId} token={token} disabled={disabled} messages={transcript.asked} runs={currentRuns} delivered={runProjection.matchedRunIds} onError={setSendError} onSent={onSnapshotRefresh}>
          <ChatTranscript messages={transcript.shown} runMatches={runProjection.matches} provider={detail.session.provider} foundId={place?.messageId} />
        </QuestionAnswers></div>}
        {detail?.nextAfter !== undefined && <button className="load-older" onClick={() => { void loadNewer(); }} disabled={loadingNewer}>{loadingNewer ? <LoaderCircle className="spin" size={13} /> : <ArrowDown size={13} />}{loadingNewer ? t("불러오는 중…") : t("이후 대화 불러오기")}</button>}
        {refused && atEnd && <DeniedActions key={refused.id} runId={refused.id} denied={refused.denied!} token={token} disabled={!reachable} onSnapshotRefresh={onSnapshotRefresh} />}
        {detail?.worktrees && <WorktreeCleanupNote items={detail.worktrees} />}
        {detail && detail.messages.length === 0 && !loadError && <div className="empty-chat"><MessageSquare size={27} /><h3>{t("대화가 시작될 자리")}</h3><p>{t("이 세션에 첫 요청을 보내거나")}<br />{t("에이전트의 활동을 기다리세요.")}</p></div>}
      </>}
    </div>
    <SecretComposerProvider key={sessionId} token={token} sessionId={sessionId} cwd={current?.cwd}><div className="composer-section">
      <SecretChips />
      {/* Floats just above the section, whatever it holds (task line, run controls, errors). */}
      {place ? <button className="jump-latest" title={t("검색한 메시지에 멈춰 있습니다. 새 대화는 최신으로 가면 보입니다.")} onClick={goToLatest}><ArrowDown size={13} />{t("최신으로")}</button>
        : !following && <button className="jump-latest" onClick={goToLatest}><ArrowDown size={13} />{t("최신 대화")}</button>}
      {current?.resumable === false && current.parentId && <button className="parent-session-link" onClick={() => onNavigate(current.parentId!)}><GitBranch size={14} /><span>{t("부모 세션에서 이어가기")}</span><ArrowUp size={13} /></button>}
      <RestoredDraft state={composerState} sessionId={sessionId} />
      {sendError && <div className="inline-error" role="alert"><TriangleAlert size={15} /><span>{translateMessage(sendError)}</span><button aria-label={t("오류 메시지 닫기")} onClick={() => setSendError('')}><X size={13} /></button></div>}
      {controlRuns.length > 0 && <div ref={runControls} className={`run-controls${approvalKey ? ' has-approvals' : ''}`} aria-label={t("진행 중이거나 실패한 요청")}>{foldDeliveredSteers(controlRuns).map(run => isRunGroup(run) ? <DeliveredSteers key={`delivered:${run[0]!.id}`} runs={run} /> : <RunControl key={run.id} run={run} onCancel={cancelRun} onRetry={retryPrompt} onDismiss={dismissRun} onSteer={steerRun} steering={steering === run.id} onTakeBack={editWaiting} onResume={resumeRun} resuming={resuming === run.id} cancelling={cancelling === run.id} dismissing={dismissing === run.id} disabled={!attached || !token || !!cancelling || !!dismissing || !!steering || !!resuming} workDisabled={!reachable} retryDisabled={disabled || sending} showPrompt={!runProjection.matchedRunIds.has(run.id)} token={token} openAgent={openAgent} onSnapshotRefresh={onSnapshotRefresh} />)}</div>}
      {current?.waiting && <TerminalWaitNote waiting={current.waiting} machine={host?.name} />}
      {current && <SessionTasks key={current.id} tasks={current.tasks} />}
      <form className={`composer ${disabled ? 'disabled' : ''} ${dragging ? 'composer-dragging' : ''}`} onSubmit={event => { event.preventDefault(); void sendPrompt(); }}
        onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = disabled || sending ? 'none' : 'copy'; if (!disabled && !sending) setDragging(true); } }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)); } setDragging(false); }}>
        <input ref={fileInput} className="attachment-file-input" type="file" multiple aria-label={t("첨부할 파일 선택")} disabled={disabled || sending} onChange={event => { addFiles(Array.from(event.currentTarget.files || [])); event.currentTarget.value = ''; }} />
        {!!attachments.length && <DraftAttachments attachments={attachments} disabled={disabled || sending} onRemove={key => updateDraft({ ...draft, attachments: attachments.filter(file => file.key !== key) })} />}
        {dragging && <div className="attachment-drop-hint" aria-live="polite"><Paperclip size={14} />{t("파일을 놓아 첨부하기")}</div>}
        <textarea ref={composer} aria-label={t("에이전트에게 보낼 요청")} placeholder={current?.resumable === false ? t("이 세션은 읽기 전용입니다") : t("이 세션에서 이어서 작업하기…")} value={prompt} disabled={disabled || sending} rows={3} maxLength={MAX_PROMPT}
          onChange={event => updateDraft({ ...getComposerState(sessionId).draft, prompt: event.target.value })}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files);
            if (!files.length) return;
            // A clipboard can contain both image bytes and ordinary text; retain the text paste.
            if (!event.clipboardData.getData('text/plain')) event.preventDefault();
            addFiles(files);
          }}
          onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void sendPrompt(); } }} />
        <div className="composer-bottom">
          <button className="attach-button" type="button" aria-label={t("파일 첨부")} title={t("파일 첨부 · 최대 {0}개 · 원본 업로드 · 이미지 붙여넣기 가능", { 0: MAX_ATTACHMENTS })} disabled={disabled || sending} onClick={() => fileInput.current?.click()}><Paperclip size={16} aria-hidden="true" /></button>
          <SecretComposer />
          <span className="composer-hint">{sending ? <span role="status">{sendingLabel}…</span> : prompt.length > 24000 ? t("{0} / 32,000자", { 0: prompt.length.toLocaleString() }) : composerHint}</span>
          <ModelPicker provider={provider} observedModel={current?.model} value={draft.model} disabled={disabled || sending} onChange={model => {
            const latest = getComposerState(sessionId).draft;
            updateDraft({ ...latest, model, effort: supportedEffort(provider, model || current?.model || provider?.defaultModel, latest.effort) });
          }} />
          <EffortPicker provider={provider} model={draft.model || current?.model || provider?.defaultModel} value={draft.effort} disabled={disabled || sending} onChange={effort => updateDraft({ ...getComposerState(sessionId).draft, effort })} />
          <button className="send-button" type="submit" disabled={disabled || (!prompt.trim() && !attachments.length) || sending} aria-label={taking ? sendingLabel : sending ? t("요청 보내는 중") : t("요청 보내기")}>{sending ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}<span>{sending ? sendingLabel : t("보내기")}</span></button>
        </div>
      </form>
      <p className="composer-note"><Terminal size={11} />{host ? t("{0}의 {1}에서 기존 대화를 이어갑니다.", { 0: host.name, 1: current ? providerLabels[current.provider] : t("에이전트") })
        : t("이 기기의 {0}에서 기존 대화를 이어갑니다.", { 0: current ? providerLabels[current.provider] : t("에이전트") })}</p>
    </div></SecretComposerProvider>
  </aside></WorkspaceFilesContext.Provider></RemoteContent.Provider>;
}
