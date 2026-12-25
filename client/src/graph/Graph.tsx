import { translate as t, useI18n } from '../i18n/i18n';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { applyNodeChanges, Background, BackgroundVariant, ReactFlow, ReactFlowProvider, useReactFlow, useStore, type Edge, type FitViewOptions, type Node, type NodeChange, type ReactFlowState } from '@xyflow/react';
import { Maximize, Minus, Plus, Scan } from 'lucide-react';
import type { ProjectGroup, ProjectGroupPatch, ProviderHealth, Session } from '../../../shared/types';
import type { RepositoryAction, RepositoryStatus } from '../../../shared/repositories';
import type { SessionDraft } from '../sessions/NewSessionDialog';
import { ProjectEdge } from './ProjectEdge';
import { nodeTypes, type HostLink, type ProjectData } from './GraphNodes';
import { claudeAccountsPath, workspaceNote, type Host } from '../remote/hosts';
import { nodeOf } from '../remote/scope';
import type { SlackStatusSummary } from '../../../shared/slack';
import type { TriggerOverview } from '../../../shared/triggers';
import { SlackMentionNode } from './SlackGraphNodes';
import { TriggerEventNode, TriggerMonitorNode } from './TriggerGraphNodes';
import { SLACK_PAGE_SIZE, slackMentionLayout } from './slack-graph';
import type { MonitorView } from '../triggers/use-trigger-monitor';
import { monitorItems, monitorVisible, readMonitorPosition, TRIGGER_MONITOR_ID, TRIGGER_POSITION_KEY } from '../triggers/trigger-monitor';
const canvasEdgeTypes = { project: ProjectEdge };
const canvasNodeTypes = { ...nodeTypes, triggerMonitor: TriggerMonitorNode, slackMention: SlackMentionNode, triggerEvent: TriggerEventNode };
import { graphProjectId, graphProjectKey, graphProjectPath, graphSessionGroups, clearHostPosition, hostAboveFolders, HOST_HEIGHT, HOST_WIDTH } from './graph-layout';
import { defaultGraphPreferences, GRAPH_PREFERENCES_KEY, manualSessionGroups, moveManualGraphNodes, parseGraphPreferences, projectColumns, projectGrid, PROJECT_GAP, reconcileManualGraph, setGraphLayoutMode, setProjectColumns, type GraphLayoutMode, type GraphPreferences, type ManualProject, type ProjectFrame } from './graph-layout-preferences';
import { includePinnedProjectGroups, projectGroupLabel } from '../project-groups/project-groups';
import { publishCanvasControls } from './canvas-controls-store';
import type { TodoSessionBadge } from '../todo/todo-agents';
import { GRAPH_FIT, graphFitSignature } from './graph-fit';
import { projectGroupMinimumWidth, projectGroupTitleMeasurer } from '../project-groups/project-group-title';

type GraphProps = { slackUnreadIds?: ReadonlySet<string>; slack?: SlackStatusSummary | null; selectedSlackId?: string | null; onSelectSlack?: (id: string | null) => void;
  triggerOverview?: TriggerOverview; monitor: MonitorView; triggerUnreadIds?: ReadonlySet<string>; selectedTriggerEventId?: string | null; onSelectTriggerEvent?: (id: string) => void;
  token?: string; providers: ProviderHealth[];
  /** Every computer on the canvas; without joined computers only this one. */
  hosts?: Host[];
  /** The list of joined computers is final; until then nothing saved for one of them is forgotten. */
  hostsComplete?: boolean;
  /** Every joined computer, including those the computer filter leaves off the canvas. */
  allHosts?: Host[]; sessions: Session[]; projectFolders?: ReadonlyArray<Pick<Session, 'cwd' | 'node' | 'project'>>; sessionsReady?: boolean; unreadIds?: ReadonlySet<string>; selectedId: string | null; hostname: string; onSelect: (id: string) => void; onCanvasClick?: () => void; filterKey: string; groups: ProjectGroup[]; visiblePins: ProjectGroup[]; groupSaving: ReadonlySet<string>; groupErrors: Readonly<Record<string, string>>; groupActionsDisabled: boolean; onGroupUpdate: (patch: ProjectGroupPatch) => Promise<boolean>; onGroupCreate: (cwd: string, draft?: SessionDraft) => void; onAutoPrompt: (cwd?: string, node?: string) => void; repositories?: RepositoryStatus[]; onRepositoryAction?: (cwd: string, action: RepositoryAction) => Promise<string | undefined>; onIssue?: (cwd: string) => void; emptyState?: ReactNode;
  /** Page actions shown first in the view tools at the canvas's top right (the new-session button). */
  tools?: ReactNode;
  /** The todo of each session in an open issue family, by session id. */
  todoBadges?: Readonly<Record<string, TodoSessionBadge>> };


function readPreferences(): GraphPreferences {
  try { return parseGraphPreferences(window.localStorage.getItem(GRAPH_PREFERENCES_KEY)); }
  catch { return defaultGraphPreferences(); }
}

const fitSignatureOf = (state: ReactFlowState) => graphFitSignature(state.nodeLookup.values(), state.width, state.height);

function viewportTransitionDuration() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 280;
}

function Canvas({ slackUnreadIds, slack, selectedSlackId, onSelectSlack, triggerOverview, monitor, triggerUnreadIds, selectedTriggerEventId, onSelectTriggerEvent, token = '', providers, hosts, hostsComplete = true, allHosts, sessions, projectFolders = sessions, sessionsReady = true, unreadIds, selectedId, hostname, onSelect, onCanvasClick, filterKey, groups, visiblePins, groupSaving, groupErrors, groupActionsDisabled, onGroupUpdate, onGroupCreate, onAutoPrompt, repositories, onRepositoryAction, onIssue, emptyState, todoBadges, tools }: GraphProps) {
  const { language } = useI18n();
  const { fitView, zoomIn, zoomOut, getViewport, setViewport } = useReactFlow();
  const canvas = useRef<HTMLDivElement>(null);
  const doubleClickZoomed = useRef(false);
  // Until someone moves the view, it keeps showing the whole graph as it loads, is measured and resizes.
  const followingFit = useRef(true);
  const [settled, setSettled] = useState(false);
  const fitVisibleGraph = useCallback((options: FitViewOptions) => {
    const bounds = canvas.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return;
    followingFit.current = !options.nodes;
    if (!options.nodes) doubleClickZoomed.current = false;
    void fitView({ ...options, duration: options.duration ?? 0 });
  }, [fitView]);
  const fitSignature = useStore(fitSignatureOf);
  useEffect(() => {
    if (!fitSignature || !followingFit.current) return;
    void fitView({ ...GRAPH_FIT, duration: 0 });
    // The queued fit applies with the next node update, before this frame is drawn.
    const frame = window.requestAnimationFrame(() => setSettled(true));
    return () => window.cancelAnimationFrame(frame);
  }, [fitSignature, fitView]);
  // A graph that never finishes measuring is still shown.
  useEffect(() => {
    const timeout = window.setTimeout(() => setSettled(true), 1500);
    return () => window.clearTimeout(timeout);
  }, []);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    // Cancel a pending D3 transition before a hidden mobile pane gives it a zero-size extent.
    const observer = new ResizeObserver(() => {
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height) void setViewport(getViewport(), { duration: 0 });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [getViewport, setViewport]);
  const onCanvasDoubleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element) || !event.target.matches('.react-flow__pane')) return;
    event.preventDefault();
    if (doubleClickZoomed.current) {
      fitVisibleGraph({ ...GRAPH_FIT, duration: viewportTransitionDuration() });
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const viewport = getViewport();
    const nextZoom = Math.min(viewport.zoom * 2, 1.75);
    const ratio = nextZoom / viewport.zoom;
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    doubleClickZoomed.current = true;
    followingFit.current = false;
    void setViewport({ x: x - (x - viewport.x) * ratio, y: y - (y - viewport.y) * ratio, zoom: nextZoom }, { duration: viewportTransitionDuration() });
  }, [fitVisibleGraph, getViewport, setViewport]);
  const [motion, setMotion] = useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [zoom, setZoom] = useState(100);
  const [graphLimit, setGraphLimit] = useState(8);
  const [slackLimit, setSlackLimit] = useState(SLACK_PAGE_SIZE);
  const [slackPosition, setSlackPosition] = useState(() => { try { return readMonitorPosition(window.localStorage); } catch { return null; } });
  const { tab: monitorTab, loadMore: loadMoreRuns } = monitor;
  const monitorTotal = monitorTab.items.length;
  // Older trigger runs load from history once everything already here is shown.
  // A tab that does not fill its room yet only loads: raising the limit would just stretch the lane.
  const showMoreSlack = useCallback(() => { if (monitorTotal >= slackLimit) setSlackLimit(value => value + SLACK_PAGE_SIZE); if (monitorTab.more && slackLimit + SLACK_PAGE_SIZE > monitorTotal) loadMoreRuns(); }, [slackLimit, monitorTotal, monitorTab.more, loadMoreRuns]);
  const showMonitor = monitorVisible(!!slack?.connected, triggerOverview);
  const [preferences, setPreferences] = useState(readPreferences);
  const [manualFitRequest, setManualFitRequest] = useState(0);
  const manual = preferences.mode === 'manual';
  const retainedGroups = useMemo(() => groups.filter(group => group.pinned || group.hidden), [groups]);
  const groupMetadata = useMemo(() => new Map(groups.map(group => [group.cwd, group])), [groups]);
  const repositoryByPath = useMemo(() => new Map((repositories ?? []).map(repository => [repository.cwd, repository])), [repositories]);
  const grouped = useMemo(() => includePinnedProjectGroups(manual ? manualSessionGroups(sessions) : graphSessionGroups(sessions, graphLimit, selectedId), visiblePins), [manual, sessions, graphLimit, selectedId, visiblePins]);
  const minimumProjectWidths = useMemo(() => {
    const measure = projectGroupTitleMeasurer();
    return new Map(grouped.map(([path, members]) => [graphProjectId(path), projectGroupMinimumWidth(projectGroupLabel(path, groupMetadata.get(path)?.title, members[0]?.project), measure)]));
  }, [grouped, groupMetadata, language]);
  const columns = preferences.columns;
  const frames = useMemo<ProjectFrame[]>(() => grouped.map(([path, members]) => {
    const id = graphProjectId(path);
    const grid = projectGrid(members.length, projectColumns(columns, id), minimumProjectWidths.get(id));
    return { id, width: grid.width, height: grid.height };
  }), [grouped, columns, minimumProjectWidths]);
  // Until every session has been read, no saved folder is forgotten; folders of open sessions this page does not hold count too.
  const liveProjects = useMemo(() => sessionsReady ? new Set([...projectFolders.map(folder => graphProjectId(graphProjectKey(folder))), ...retainedGroups.map(group => graphProjectId(group.cwd))]) : undefined, [projectFolders, sessionsReady, retainedGroups]);
  const machines = useMemo<Host[]>(() => hosts?.length ? hosts : [{ name: hostname, status: 'local', live: true, canWork: true, workspace: true, known: true, providers }], [hosts, hostname, providers]);
  // A computer this page has not heard from yet keeps its saved card and folder places until it has.
  const unknownNodes = useMemo(() => new Set((allHosts ?? machines).filter(host => host.node && !host.known).map(host => host.node!)), [allHosts, machines]);
  const retain = useCallback((id: string) => {
    const node = nodeOf(id) ?? nodeOf(id.startsWith('project:') ? graphProjectPath(id) : undefined);
    return node !== undefined && (!hostsComplete || unknownNodes.has(node));
  }, [unknownNodes, hostsComplete]);
  const monitorShown = showMonitor && machines.some(machine => !machine.node);
  const monitorEntries = useMemo(() => showMonitor ? monitorItems(monitorTab.items, slackLimit, selectedTriggerEventId ?? selectedSlackId) : [], [showMonitor, monitorTab.items, slackLimit, selectedTriggerEventId, selectedSlackId]);
  // The lane keeps the size of its fullest tab, so showing another one neither moves nor refits the canvas.
  const monitorRows = Math.max(...monitor.tabs.map(tab => monitorItems(tab.items, slackLimit, selectedTriggerEventId ?? selectedSlackId).length));
  const monitorHasMore = monitor.tabs.some(tab => tab.more || tab.items.length > slackLimit);
  const monitorLayout = useMemo(() => slackMentionLayout(monitorEntries.length, monitorHasMore, monitorRows), [monitorEntries.length, monitorHasMore, monitorRows]);
  // Without a place of its own the monitor follows the folders' right edge, so only a dragged one can be in a new folder's way, also while a computer filter leaves it out.
  const avoid = useMemo<ManualProject[]>(() => showMonitor && slackPosition ? [{ position: slackPosition, width: monitorLayout.width, height: monitorLayout.height }] : [], [showMonitor, slackPosition, monitorLayout.width, monitorLayout.height]);
  const reconcile = useCallback((layout: GraphPreferences['layout']) => reconcileManualGraph(layout, frames, liveProjects, retain, avoid), [frames, liveProjects, retain, avoid]);
  const manualLayout = useMemo(() => reconcile(preferences.layout), [preferences.layout, reconcile]);

  useEffect(() => {
    setPreferences(current => {
      const layout = reconcile(current.layout);
      return layout === current.layout ? current : { ...current, layout };
    });
  }, [reconcile]);
  const changeColumns = useCallback((projectId: string, value: number) => setPreferences(current => setProjectColumns(current, projectId, value)), []);

  useEffect(() => {
    try { window.localStorage.setItem(GRAPH_PREFERENCES_KEY, JSON.stringify(preferences)); }
    catch { /* Layout still works for this visit if storage is unavailable. */ }
  }, [preferences]);

  const { modelNodes, edges, shown } = useMemo(() => {
    const ns: Node[] = [];
    const es: Edge[] = [];
    let x = 0;
    const monitorWidth = monitorShown ? monitorLayout.width : 0;
    let monitorAt = 0;
    // Every computer's folders, whichever card is being placed, so no card overlaps a folder.
    const placedFolders = manual ? frames.flatMap(frame => Object.hasOwn(manualLayout.projects, frame.id) ? [manualLayout.projects[frame.id]] : []) : [];
    // Each computer gets its own cluster: its host node above the folders it shares, left to right.
    machines.forEach((machine, machineIndex) => {
      const hostId = machine.node ? `host:${machine.node}` : 'host';
      const stale = Boolean(machine.node) && !machine.live;
      const disabled = groupActionsDisabled || !machine.canWork;
      const entries = grouped.filter(([path]) => nodeOf(path) === machine.node);
      const start = x;
      entries.forEach(([path, members]) => {
        const projectId = graphProjectId(path);
        const count = projectColumns(columns, projectId);
        const grid = projectGrid(members.length, count, minimumProjectWidths.get(projectId));
        const metadata = groupMetadata.get(path);
        const projectData: ProjectData = { token, name: projectGroupLabel(path, metadata?.title, members[0]?.project), title: metadata?.title || '', pinned: metadata?.pinned || false, hidden: metadata?.hidden || false, path, count: members.length, active: members.filter(s => s.status === 'working').length, columns: count, onColumnsChange: value => changeColumns(projectId, value), disabled, viewDisabled: groupActionsDisabled, workspaceDisabled: groupActionsDisabled || !machine.workspace, workspaceNote: workspaceNote(machine), ...(machine.node ? { machine: machine.name, ...(machine.following ? { permissions: true } : {}) } : {}), saving: groupSaving.has(path), error: groupErrors[path], onUpdate: onGroupUpdate, onCreate: onGroupCreate, onAutoPrompt, repository: repositoryByPath.get(path), onRepositoryAction, onIssue, stale };
        const saved = manual ? manualLayout.projects[projectId] : undefined;
        const origin = saved?.position ?? { x, y: HOST_HEIGHT + 40 };
        ns.push({ id: projectId, type: 'projectGroup', zIndex: 1, position: origin, data: projectData, style: { width: grid.width, height: grid.height }, ...(saved ? { dragHandle: '.project-drag-handle', draggable: true } : { draggable: false }), selectable: false, focusable: false });
        es.push({ id: `${hostId}-${projectId}`, source: hostId, target: projectId, type: 'project', zIndex: 0, animated: motion && !stale && members.some(s => s.status === 'working'), style: { stroke: '#2e3e52', strokeWidth: 1.2 }, pathOptions: { borderRadius: 14 } } as Edge);
        // Cards keep flat world positions and follow their folder's corner in its grid.
        members.forEach((session, index) => {
          ns.push({ id: session.id, type: 'agent', position: { x: origin.x + grid.cards[index].x, y: origin.y + grid.cards[index].y }, zIndex: 3, data: { session, selected: session.id === selectedId, unread: unreadIds?.has(session.id) || false, onSelect, stale, todo: session.node ? undefined : todoBadges?.[session.id]?.title }, style: { pointerEvents: 'all' }, draggable: false, selectable: false, focusable: false });
        });
        x += grid.width + PROJECT_GAP;
      });
      // With several computers, one without shown folders still has its own place beside the others.
      if (!entries.length && machines.length > 1) x += 256 + 36;
      const ownFolders = ns.filter(node => node.type === 'projectGroup' && entries.some(([path]) => node.id === graphProjectId(path)))
        .map(node => ({ position: node.position, width: Number(node.style?.width) || 0, height: Number(node.style?.height) || 0 }));
      const automatic = { x: Math.max(start, (start + x - 36) / 2 - 128), y: 0 };
      const saved = machine.node ? manualLayout.hosts?.[machine.node] : manualLayout.host;
      const beside = ownFolders.length ? hostAboveFolders(ownFolders) : automatic;
      const hostPosition = manual ? clearHostPosition(saved ?? beside, placedFolders) : automatic;
      // An empty node id says "this computer" explicitly, unlike a shortcut that leaves the computer open.
      ns.push({ id: hostId, type: 'host', position: hostPosition, data: { name: machine.name, active: sessions.filter(s => s.status === 'working' && s.node === machine.node).length, providers: machine.providers, disabled, onAutoPrompt: () => onAutoPrompt(undefined, machine.node ?? ''),
        ...(claudeAccountsPath(machine) ? { token, accounts: claudeAccountsPath(machine) } : {}), ...(machine.node ? { link: { status: machine.status as HostLink['status'], live: machine.live, known: machine.known, canWork: machine.canWork, ...(machine.updating ? { updating: true } : {}), ...(machine.version ? { version: machine.version } : {}) } } : {}), ...(machine.versions ? { versions: machine.versions } : {}), ...(machine.system ? { system: machine.system } : {}) }, style: { width: HOST_WIDTH, height: HOST_HEIGHT, pointerEvents: 'all' }, zIndex: 20, draggable: manual, dragHandle: '.host-node', selectable: false, focusable: false });
      // The Slack and trigger monitor belongs to this computer and sits right after its folders.
      if (!machine.node && monitorShown) { monitorAt = x; x += monitorWidth + 36; }
      if (machineIndex < machines.length - 1) x += 72;
    });
    if (monitorShown) {
      // Hand-placed folders can be anywhere; then the monitor starts right of all of them.
      const right = manual ? ns.filter(node => node.type === 'projectGroup').reduce((max, node) => Math.max(max, node.position.x + Number(node.style?.width || 0) + 36), 0) : monitorAt;
      const remaining = monitorTotal - monitorEntries.length;
      const active = monitor.tabs.some(tab => tab.working > 0);
      ns.push({ id: TRIGGER_MONITOR_ID, type: 'triggerMonitor', position: slackPosition || { x: right, y: HOST_HEIGHT + 40 }, style: { width: monitorLayout.width, height: monitorLayout.height }, zIndex: 1, draggable: true, dragHandle: '.slack-monitor-drag-handle', selectable: false, focusable: false,
        data: { ...(slack?.connected ? { slack: { name: slack.account?.teamName || 'Slack', enabled: slack.enabled, status: slack.status, error: slack.error } } : {}),
          enabledTriggers: triggerOverview?.triggers.filter(item => item.kind !== 'slack' && item.kind !== 'public' && item.enabled).length ?? 0, tabs: monitor.tabs, tab: monitorTab, onTab: monitor.pick, remaining, onMore: showMoreSlack, onSelect: () => onSelectSlack?.(null) } });
      monitorEntries.forEach((item, index) => ns.push(item.kind === 'slack'
        ? { id: `slack:mention:${item.id}`, type: 'slackMention', parentId: TRIGGER_MONITOR_ID, extent: 'parent', style: { pointerEvents: 'all' }, position: monitorLayout.positions[index], zIndex: 3, draggable: false, selectable: false, focusable: false, data: { event: item.event, unread: slackUnreadIds?.has(item.id) || false, selected: item.id === selectedSlackId, onSelect: onSelectSlack } }
        : { id: `trigger:event:${item.id}`, type: 'triggerEvent', parentId: TRIGGER_MONITOR_ID, extent: 'parent', style: { pointerEvents: 'all' }, position: monitorLayout.positions[index], zIndex: 3, draggable: false, selectable: false, focusable: false, data: { event: item.event, unread: triggerUnreadIds?.has(item.id) || false, selected: item.id === selectedTriggerEventId, onSelect: onSelectTriggerEvent } }));
      es.push({ id: 'host-monitor', source: 'host', target: TRIGGER_MONITOR_ID, type: 'smoothstep', animated: motion && active, style: { stroke: '#675077', strokeWidth: 1.2 } });
    }
    return { modelNodes: ns, edges: es, shown: grouped.reduce((total, [, members]) => total + members.length, 0) };
  }, [frames, monitorShown, monitorEntries, monitorLayout, slackUnreadIds, slack, slackPosition, selectedSlackId, onSelectSlack, showMoreSlack, monitorTotal, triggerOverview, monitor, monitorTab, triggerUnreadIds, selectedTriggerEventId, onSelectTriggerEvent, token, sessions, selectedId, onSelect, machines, language, motion, grouped, columns, changeColumns, manual, manualLayout, unreadIds, groupMetadata, minimumProjectWidths, groupActionsDisabled, groupSaving, groupErrors, onGroupUpdate, onGroupCreate, onAutoPrompt, repositoryByPath, onRepositoryAction, onIssue, todoBadges]);

  const [nodes, setNodes] = useState(modelNodes);
  const visibleProjectKey = modelNodes.filter(node => node.type === 'projectGroup' || node.type === 'triggerMonitor').map(node => node.id).join('|');
  useLayoutEffect(() => {
    setNodes(current => {
      const prior = new Map(current.map(node => [node.id, node]));
      return modelNodes.map(node => ({ ...node, measured: prior.get(node.id)?.measured, dragging: prior.get(node.id)?.dragging }));
    });
  }, [modelNodes]);

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setNodes(current => applyNodeChanges(changes, current));
    for (const change of changes) {
      if (change.type === 'position' && change.id === TRIGGER_MONITOR_ID && change.position) {
        const position = { ...change.position };
        setSlackPosition(position);
        try { window.localStorage.setItem(TRIGGER_POSITION_KEY, JSON.stringify(position)); } catch { /* Dragging remains usable without storage. */ }
      }
    }
    if (!manual) return;
    const moves = changes.flatMap(change => change.type === 'position' && change.position && (change.id === 'host' || change.id.startsWith('host:') || change.id.startsWith('project:')) ? [{ id: change.id, position: change.position }] : []);
    if (!moves.length) return;
    setPreferences(current => {
      const layout = moveManualGraphNodes(reconcile(current.layout), moves);
      return layout === current.layout ? current : { ...current, layout };
    });
  }, [manual, reconcile]);

  const changeMode = useCallback((mode: GraphLayoutMode) => {
    setPreferences(current => current.mode === mode ? current : setGraphLayoutMode(current, mode));
    if (mode === 'manual' && !manual) setManualFitRequest(value => value + 1);
  }, [manual]);
  // The settings show and change the canvas's layout and motion while the canvas is on the page.
  useEffect(() => { publishCanvasControls({ manual, motion, setLayout: changeMode, setMotion }); }, [manual, motion, changeMode]);
  useEffect(() => () => publishCanvasControls(null), []);

  useEffect(() => { setGraphLimit(8); }, [filterKey]);

  useEffect(() => {
    if (manual) return;
    const timeout = window.setTimeout(() => fitVisibleGraph(GRAPH_FIT), 100);
    return () => window.clearTimeout(timeout);
  }, [filterKey, fitVisibleGraph, graphLimit, manual, visibleProjectKey, slackLimit]);

  useEffect(() => {
    if (!manual || !manualFitRequest) return;
    const timeout = window.setTimeout(() => fitVisibleGraph(GRAPH_FIT), 100);
    return () => window.clearTimeout(timeout);
  }, [manualFitRequest, manual, fitVisibleGraph]);

  // With the sidebar closed the header floats over the canvas; the view tools sit on the settings button's line, just left of it,
  // unless they would run into the page switch on that line: then they drop below the header (`crowded`).
  const quickControls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = canvas.current, controls = quickControls.current, entry = document.querySelector<HTMLElement>('.settings-entry');
    const pageSwitch = document.querySelector<HTMLElement>('.page-switch');
    if (!box || !controls || !entry) return;
    const place = () => {
      const area = box.getBoundingClientRect(), button = entry.getBoundingClientRect();
      if (!button.width) return;
      controls.style.setProperty('--settings-right', `${area.right - button.left}px`);
      controls.style.setProperty('--settings-middle', `${button.top + button.height / 2 - area.top}px`);
      const switchRight = pageSwitch?.getBoundingClientRect().right ?? area.left;
      controls.classList.toggle('crowded', button.left - 8 - controls.offsetWidth < switchRight + 8);
    };
    // The button can also move without resizing (its margin follows the chat panel), so measure again a frame later.
    let frame = 0;
    const observer = new ResizeObserver(() => { place(); cancelAnimationFrame(frame); frame = requestAnimationFrame(place); });
    observer.observe(box); observer.observe(entry); observer.observe(controls);
    if (pageSwitch) observer.observe(pageSwitch);
    place();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);
  const working = sessions.filter(session => session.status === 'working').length;
  return <div ref={canvas} className={`graph-canvas ${manual ? 'manual-layout' : 'auto-layout'} ${motion ? '' : 'motion-off'} ${settled ? '' : 'settling'}`}>
    <ReactFlow onPaneClick={onCanvasClick} onDoubleClick={onCanvasDoubleClick} zoomOnDoubleClick={false} nodes={nodes} edges={edges} onNodesChange={onNodesChange} onNodeDragStart={() => { followingFit.current = false; }} nodeTypes={canvasNodeTypes} edgeTypes={canvasEdgeTypes} fitView fitViewOptions={GRAPH_FIT} minZoom={0.15} maxZoom={1.75} nodesDraggable={manual} nodeDragThreshold={5} nodesConnectable={false} edgesFocusable={false} elementsSelectable={false} panActivationKeyCode={null} proOptions={{ hideAttribution: true }} onMove={(event, viewport) => { if (event) followingFit.current = false; setZoom(Math.round(viewport.zoom * 100)); }} aria-label={t("프로젝트별 에이전트 세션 그래프")} colorMode="dark">
      <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#283343" />
    </ReactFlow>
    {!showMonitor && emptyState}
    <div ref={quickControls} className="canvas-quick-controls" aria-label={t("캔버스 보기 도구")}>
      {tools}
      <div className="canvas-zoom-controls" role="group" aria-label={t("그래프 보기 조절")}><button onClick={() => { followingFit.current = false; void zoomOut({ duration: 0 }); }} aria-label={t("그래프 축소")} title={t("축소")}><Minus size={15} /></button><span>{zoom}%</span><button onClick={() => { followingFit.current = false; void zoomIn({ duration: 0 }); }} aria-label={t("그래프 확대")} title={t("확대")}><Plus size={15} /></button><i /><button onClick={() => fitVisibleGraph(GRAPH_FIT)} aria-label={t("전체 그래프 맞춤")} title={t("전체 맞춤")}><Maximize size={15} /></button>{selectedId && nodes.some(n => n.id === selectedId) && <button className="canvas-find-session" onClick={() => fitVisibleGraph({ nodes: [{ id: selectedId }], maxZoom: 1.1, padding: 0.7 })} aria-label={t("선택한 세션 위치로 이동")} title={t("선택한 세션 찾기")}><Scan size={15} /></button>}</div>
    </div>
    <div className="canvas-session-summary"><span>{t("{0} / {1}개 세션 표시 · {2}개 작업 중", { 0: shown.toLocaleString(), 1: sessions.length.toLocaleString(), 2: working.toLocaleString() })}</span>{!manual && shown < sessions.length && graphLimit < 72 && <button onClick={() => setGraphLimit(value => Math.min(72, value + 8))}>{t("더 표시")}</button>}{!manual && graphLimit > 8 && <button onClick={() => setGraphLimit(8)}>{t("접기")}</button>}</div>
  </div>;
}

export function Graph(props: Parameters<typeof Canvas>[0]) {
  return <ReactFlowProvider><Canvas {...props} /></ReactFlowProvider>;
}
