import type { WorkerStorageStatus } from '../../shared/storage.js';
import { parseRunSenderMaster } from '../runs/origin.js';
import { MASTER_HEARTBEAT_HEADER, MASTER_SENDER_HEADER, TODO_MASTER_ISSUE_HEADER, TODO_MASTER_TASK_ID, type HeartbeatAdmission } from '../../shared/master.js';
import type { AttachmentStore } from '../stores/attachments.js';
import type { AttachmentUploads } from '../stores/attachment-uploads.js';
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { chatImageReference, readChatImage, sendChatImage, withChatImages } from './chat-images.js';
import { sendLinkLogin, sendLinkReopen } from './link-reopen.js';
import { isReopenableLink } from '../../shared/reopenable-links.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readWebAsset } from './web-assets.js';
import { normalizeSessionTitle } from '../stores/session-titles.js';
import { claudeAccountRequest, claudeAccountRoute, type ClaudeAccountRoutes } from './claude-account-routes.js';
import { CLAUDE_ACCOUNTS_CHECKED, DENIED_RETRY_PATH, OWNER_PAGE_CHECKED } from '../../shared/link.js';
import { attachmentUploadRoute, uploadAppendPath, uploadProgressPath, ATTACHMENT_BODY_BYTES, approvalResponse, DENIED_RETRY_OWNER_ONLY, errorAnswer, errorStatus, parseAutoPrompt, parseAutoPromptSuggestion, parseCreateSession, parseMessage, readJson, UUID } from './requests.js';
import type { SkillBundle, SkillDetail, SkillImportPlan, SkillOverview, SkillSummary } from '../../shared/skills.js';
import { MAX_SKILL_BUNDLE_BYTES } from '../../shared/skills.js';
import { REQUEST_ID_HEADER, type RequestContext } from './request-context.js';
import { CALLER_CAPABILITY_HEADER } from '../runs/session-mcp.js';
import type { RemoteExclusionStore } from '../remote/exclusions.js';
import { handleLinkRoute, type LinkRoutes } from '../link/routes.js';
import type { RemoteNodes } from '../link/nodes.js';
import { proxyToNode } from '../link/proxy.js';
import { normalizeProjectGroupPatch } from '../stores/project-groups.js';
import { todoRoute, TODO_OPS_PATH, type TodoBackend } from './todo-routes.js';
import { TODO_TOOLS_PATH } from '../todo/agent-tools.js';
import type { SessionSearchPage, SessionSearchRequest } from '../../shared/session-search.js';
import type { AutoPromptJob, AutoPromptInput, NewSessionInput, MessageAttachments, ProjectGroup, ProjectGroupPatch, Snapshot, Session, SessionCompaction, SessionDetail, Run, RunApprovalResponse } from '../../shared/types.js';
import { acceptedEncoding, compressedEventStream, isBuildAsset, sendBody, StaticCompression } from './compression.js';
import { SseClient } from './sse-client.js';
import { publicSnapshot, scopedViews } from './public-snapshot.js';
import { scopeFromBody, scopeFromParams } from '../../shared/session-scope.js';
import { sessionActivityAt } from '../../shared/session-activity.js';
import { SnapshotStream, type FrameFormat } from './snapshot-stream.js';
import { APP_VERSION, HEALTH_APPLICATION_ID, REQUEST_TOKEN_HEADER } from '../../shared/app-identity.js';
import { assertWorkspace, listWorkspaceTree, readWorkspaceFile, saveWorkspaceFile, createWorkspaceDirectory, retentionWorkspacePath, openWorkspaceMedia, MAX_WORKSPACE_FILE_BYTES } from '../workspace-files.js';
import { editsInWorkspace, workspaceChanges, workspaceFileChange } from '../workspace-changes.js';
import { conversationEdits, withSubagents } from '../sessions/edited-files.js';
import { WorkspaceTerminals, type WorkspaceTerminalBackend } from '../workspace-terminals.js';
import { localRelay, nodeRelay, serveTerminalSocket, MAX_SOCKET_MESSAGE, type TerminalRelay } from './terminal-socket.js';
import { sessionKey, type AuthStore } from '../auth/store.js';
import { VaultPassword, type Viewer } from '../auth/vault-password.js';
import { ownerIdentity, sessionCookie, setSessionCookie } from './auth.js';
import type { AuthStatus } from '../../shared/auth.js';
import type { SlackPublicStatus, SlackStatusSummary, SlackWorkflow } from '../../shared/slack.js';
import type { Tagged } from '../slack/reads.js';
import type { PublicAgentOverview, PublicConversationView } from '../../shared/public-agents.js';
import { OPERATIONS, isOperationName } from '../../shared/api/operations.js';
import type { RepositoryAction, RepositoryStatus } from '../../shared/repositories.js';
import type { NotificationOverview } from '../../shared/notifications.js';
import type { BackupOverview, BackupPreview, RemoteBackup, RestoreReport } from '../../shared/backup.js';
import { MAX_BACKUP_FILE_BYTES } from '../../shared/backup.js';
import type { AutoPromptSuggestionRequest, AutoPromptSuggestionResponse, DecisionOverview } from '../../shared/decisions.js';
import { TowerError, statusOf } from '../../shared/errors.js';
import { sendStoredAttachment, sendWorkspaceMedia, sseSink, untilClosed } from './sinks.js';
import { REMOTE_MCP_KEY_HEADER, type RemoteMcpKeyView, type RemoteMcpOverview } from '../../shared/remote-mcp.js';
import type { RemoteMcpKeys } from '../remote-mcp/keys.js';

export interface Backend {
  storageStatus?(): WorkerStorageStatus | undefined;
  storageRetry?(): Promise<WorkerStorageStatus>;
  storageRecovery?(action: string, input: Record<string, unknown>): Promise<unknown>;
  /** Dedicated owner input channel; never included in agent operations or their request ledger. */
  secrets?(action: string, input: Record<string, unknown>): Promise<unknown>;
  /** Tower operations (see shared/api/operations.ts), run by the worker as the owner. */
  /** `context` is a controlling computer's request: it sees and changes only what this computer shares. */
  api?(operation: string, input: unknown, context?: RequestContext): Promise<unknown>;
  slackOverview?(): Promise<SlackPublicStatus>;
  slackMutate?(action: string, body: Record<string, unknown>): Promise<SlackPublicStatus>;
  /** `held` is the tag of the answer the page already has; the same one comes back without its value. */
  slackSummary?(held?: string): Promise<Tagged<SlackStatusSummary>>;
  slackWorkflow?(id: string, held?: string): Promise<Tagged<SlackWorkflow>>;
  slackChange?(action: string, body: Record<string, unknown>): Promise<void>;
  /** Public agents: managed only from this Tower's own pages, never by a controlling computer. */
  publicAgents?: {
    overview(): Promise<PublicAgentOverview>;
    conversation(agentId: string, conversationId: string): Promise<PublicConversationView>;
    mutate(action: string, body: Record<string, unknown>): Promise<PublicAgentOverview>;
  };
  /** The owner's skills on this computer; managed only from this Tower's own pages. */
  skills?: {
    overview(input: Record<string, unknown>): Promise<SkillOverview>;
    detail(input: Record<string, unknown>): Promise<SkillDetail>;
    summary(): Promise<SkillSummary>;
    mutate(action: string, body: Record<string, unknown>): Promise<SkillOverview>;
    exportBundle(body: Record<string, unknown>): Promise<SkillBundle>;
    importPlan(bundle: unknown): Promise<SkillImportPlan>;
  };
  snapshot(): Snapshot;
  /** The page before `before`, the one going on from `after`, or the newest. */
  detail(id: string, before?: number, limit?: number, after?: number): Promise<SessionDetail | undefined>;
  /** The owner's search of what this computer's conversations say. */
  sessionSearch?(input: SessionSearchRequest): Promise<SessionSearchPage>;
  setTitle?(id: string, title: string): Promise<Session | undefined>;
  setClosed?(id: string, closed: boolean): Promise<Session | undefined>;
  retention?(action: string, value?: string, extra?: string): Promise<unknown>;
  /** Marks the conversation's current last turn, judged as needing the owner or broken off, as done. */
  acknowledgeOutcome?(id: string): Promise<Session | undefined>;
  setGroup?(patch: ProjectGroupPatch): Promise<ProjectGroup>;
  /** The owner's todo list, kept on this computer only. */
  todos?: TodoBackend;
  repositoryAction?(cwd: string, action: RepositoryAction): Promise<RepositoryStatus>;
  createSession?(input: NewSessionInput, context?: RequestContext): Promise<{ session: Session; run: Run }>;
  /** The conversation compacted into a new session of the same model and effort; `get` is its latest compaction. */
  compaction?(action: 'start' | 'get' | 'cancel', id: string, context?: RequestContext): Promise<SessionCompaction | null>;
  startAutoPrompt?(input: AutoPromptInput, context?: RequestContext): Promise<AutoPromptJob>;
  getAutoPrompt?(id: string): AutoPromptJob | undefined;
  cancelAutoPrompt?(id: string): Promise<AutoPromptJob>;
  enqueue(id: string, prompt: string, attachments?: MessageAttachments, context?: RequestContext): Promise<Run>;
  /** The session with this Tower or native ID, resolved the same way requests about it are. */
  session?(id: string): Session | undefined;
  /** Coordinator conversations (Slack, GitHub) that stay on this machine. Undefined while unknown. */
  coordinators?(): ReadonlySet<string> | undefined;
  cancel(id: string): Promise<void>;
  /** `targetRunId` inserts only into that turn, or refuses. */
  steerRun?(id: string, options?: { targetRunId?: string }): Promise<Run>;
  /** Starts a continuation that waits for a usage limit to reset now. */
  resumeRun?(id: string): Promise<Run>;
  respondToApproval?(runId: string, approvalId: string, response: RunApprovalResponse): Promise<Run>;
  /** One retry of an action Codex's reviewer refused; only ever called for the owner's own page. */
  approveDenied?(runId: string, denialId: string): Promise<Run>;
  dismiss?(id: string): Promise<void>;
  subscribe(listener: () => void): () => void;
}
export interface HttpOptions {
  attachmentStores?: { chat: AttachmentStore; auto: AttachmentStore };
  attachmentUploads?: AttachmentUploads;
  port: number;
  clientDir: string;
  backend: Backend;
  remote?: { origins: ReadonlySet<string> };
  auth?: AuthStore;
  workspaceTerminals?: WorkspaceTerminalBackend;
  /** The list of folders never shared with remote controllers; managed only from this machine's own browser. */
  exclusions?: RemoteExclusionStore;
  /** Remote computers, managed from this Tower's own pages; or why they are unavailable. */
  links?: LinkRoutes | { error: string };
  /** Joined computers this page shows and works with through their links. */
  nodes?: RemoteNodes;
  /** A message this page sent to a joined computer's conversation, as that computer accepted it. */
  onNodeMessage?(nodeId: string, run: Run): void;
  /** It runs as the background service's own install, which updates replace. */
  service?: boolean;
  /** Why this web's own storage runtime is refused (its one cached preflight); health answers 503 while it is. */
  storageRefusal?: () => Promise<{ code: string; message: string } | undefined>;
  /** Moves this Tower to a version (the latest release when none is given), when it runs as the background service. */
  towerUpdate?: (version?: string) => Promise<{ status: number; body: unknown }>;
  claudeAccounts?: ClaudeAccountRoutes;
  /** The owner's "update now": running turns wrap up, the rest stop at a deadline, and the worker switches. */
  forceRunnerUpdate?: () => Promise<{ status: number; body: unknown }>;
  /** Full backups of this Tower's settings; made and restored only from this Tower's own pages, by the owner. */
  backup?: {
    overview(): Promise<BackupOverview>;
    saveSettings(body: unknown): Promise<BackupOverview>;
    export(passphrase: unknown): Promise<{ name: string; text: string }>;
    upload(): Promise<string>;
    test(): Promise<void>;
    remote(): Promise<RemoteBackup[]>;
    download(key: unknown): Promise<{ name: string; text: string }>;
    check(file: unknown, passphrase: unknown): Promise<BackupPreview>;
    apply(id: unknown): Promise<RestoreReport>;
    cancel(id: unknown): Promise<RestoreReport>;
  };
  /** Push notifications to the owner's browsers; managed only from this Tower's own pages. */
  notifications?: {
    overview(): NotificationOverview;
    subscribe(body: Record<string, unknown>): Promise<NotificationOverview>;
    update(body: Record<string, unknown>): Promise<NotificationOverview>;
    remove(body: Record<string, unknown>): Promise<NotificationOverview>;
    test(body: Record<string, unknown>): Promise<NotificationOverview>;
    approvalNotice?(body: Record<string, unknown>): { ok: true };
  };
  /** Fast multiple-choice judgments (such as Jev) and the features that use them; set up from the owner's pages. */
  decisions?: {
    overview(): DecisionOverview;
    update(body: Record<string, unknown>): Promise<DecisionOverview>;
    test(): Promise<DecisionOverview>;
    /** `load` reads the state of the computer the draft is for, as it is right now: this one or a joined one. */
    suggestAutoPrompt(input: AutoPromptSuggestionRequest, load: () => Promise<Snapshot>, signal: AbortSignal): Promise<AutoPromptSuggestionResponse>;
  };
  /** Tower's tools for the owner's own agents on this computer, as MCP over HTTP at `/mcp` (see owner-mcp). */
  localMcp?: { answer(body: unknown): Promise<unknown> };
  /**
   * The owner's outside MCP clients at `/mcp` on the public HTTPS address, each with a Tower key (see remote-mcp). Their
   * tools call back over loopback as a remote agent (`X-Tower-Agent: remote`).
   */
  remoteMcp?: { keys: RemoteMcpKeys; answer(body: unknown, key: RemoteMcpKeyView): Promise<unknown> };
  /** The Todo tools of the agents' turns (todo/agent-mcp.ts): opened by their own key, at this computer only. */
  todoTools?: { key: string; answer(body: Record<string, unknown>): unknown };
  /**
   * The master agent's `/api/master/*` routes, answered after the usual sign-in and page-token checks. Its own calls
   * to this API carry `callerSecret`, which gives them a request budget apart from the owner's pages.
   */
  master?: {
    callerSecret: string;
    handle(req: IncomingMessage, res: ServerResponse, path: string, url: URL, identity: { local: boolean }): Promise<boolean>;
  };
}
/** What the page where voice is on sends while it listens and plays (turning voice on counts as an ordinary change). */
const VOICE_REPORT = /^\/api\/master\/voice\/(presence|token|usage|request|activity|finished|played|progress|off)$/;
/** Refusals of the secret routes answered with their own `code`, which the page acts on. */
const SECRET_CODES = new Set(['worker-update-pending', 'needs-recovery', 'view-locked', 'account-required', 'login-required', 'conflict']);
/** Suggestions follow the owner's typing; they change nothing, so they have their own budget apart from changes. */
const SUGGESTION_PATH = '/api/auto-prompt-suggestions';
/** Where a page changes which sessions its event stream holds; it only reads, so it costs none of the change budget. */
const SCOPE_PATH = '/api/events/scope';
const RESUME_CANDIDATES = 80;
const SUGGESTIONS_PER_MINUTE = 60;
const SUGGESTIONS_AT_ONCE = 4;
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
/** Who a remote agent's calls are from, in place of an address: they come over loopback but are not this computer's. */
const REMOTE_AGENT_IP = 'remote-agent';
/** What a browser fetches to install the page as an app and to show its notifications, before or without signing in. */
const APP_SHELL = new Set(['/favicon.svg', '/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/icon-1024.png', '/apple-touch-icon.png']);
function publicSession<T extends { filePath?: string }>(session: T): Omit<T, 'filePath'> {
  const { filePath: _, ...safe } = session;
  return safe;
}
export function createMonitorServer({ attachmentStores, attachmentUploads, port, clientDir, backend, remote, auth, workspaceTerminals = new WorkspaceTerminals(), exclusions, links, nodes, onNodeMessage, towerUpdate, storageRefusal, forceRunnerUpdate, service, notifications, decisions, master, backup, localMcp, remoteMcp, todoTools, claudeAccounts }: HttpOptions) {
  const token = randomBytes(32).toString('hex');
  const streams = new Map<string, Set<() => void>>();
  // The Tower password's part in the vault: value viewing of each sign-in, and unlock, lock and credential changes in one turn.
  const vault = new VaultPassword(auth, backend.secrets && ((action, input) => backend.secrets!(action, input)));
  const unsubscribeAuth = auth?.onRevoke(id => {
    for (const close of streams.get(id) || []) close();
    streams.delete(id);
  });
  // Streams are filed under the sign-in's key, which is what revocation reports.
  const trackStream = (sessionId: string, res: { once(event: 'close', listener: () => void): unknown }, close: () => void) => {
    if (!sessionId) return;
    const id = sessionKey(sessionId);
    const active = streams.get(id) || new Set<() => void>();
    active.add(close);
    streams.set(id, active);
    res.once('close', () => { active.delete(close); if (!active.size) streams.delete(id); });
  };
  const rates = new Map<string, { count: number; at: number }>();
  /** When the master and the owner's local agents last changed something on each joined computer. */
  const agentWrites = new Map<string, number[]>();
  let activeUploads = 0;
  const suggestions = { count: 0, at: 0, running: 0 };
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    sendBody(res, JSON.stringify(body));
  };
  /** Answers a page that follows a value: only its tag when the page already holds that content. */
  const conditional = (res: ServerResponse, answer: Tagged<unknown>) => {
    res.setHeader('ETag', `"${answer.etag}"`);
    if (answer.value !== undefined) return json(res, 200, answer.value);
    res.statusCode = 304;
    res.end();
  };
  /** Also from a weak tag: a proxy in front of Tower that compresses anew marks it so. */
  const heldTag = (req: IncomingMessage) => /[0-9a-f]{64}/.exec(req.headers['if-none-match'] ?? '')?.[0];
  /**
   * `/mcp` for a caller not at this computer: the owner's outside MCP client, through an HTTPS public address (where
   * Cloudflare Access already let only the owner in), with a Tower key. Refusals are 403, never 401, so a client signed
   * in to Access is not sent to sign in again.
   */
  const answerRemoteMcp = async (req: IncomingMessage, res: ServerResponse, secureOrigin: boolean) => {
    const refuse = (message: string) => json(res, 403, { jsonrpc: '2.0', id: null, error: { code: -32001, message } });
    if (req.headers.origin || req.headers['sec-fetch-site']) return refuse('MCP는 브라우저에서 부를 수 없습니다.');
    if (!remoteMcp) return refuse('이 Tower는 원격 MCP를 제공하지 않습니다.');
    if (!secureOrigin) return refuse('원격 MCP는 Tower의 HTTPS 공개 주소로만 쓸 수 있습니다.');
    const key = remoteMcp.keys.verify(req.headers[REMOTE_MCP_KEY_HEADER.toLowerCase()]);
    if (!key) return refuse(`Tower 원격 MCP 키가 없거나 올바르지 않습니다. 설정 › 외부 MCP에서 만든 키를 ${REMOTE_MCP_KEY_HEADER} 헤더로 보내세요.`);
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON 요청이 필요합니다.' });
    let body: Record<string, unknown>;
    try { body = await readJson(req, 1_000_000); }
    catch (error) {
      if (statusOf(error) !== 400) throw error;
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON (one message per request)' } });
    }
    const reply = await remoteMcp.answer(body, key);
    if (reply === undefined) { res.writeHead(202).end(); return; }
    return json(res, 200, reply);
  };
  const staticCompression = new StaticCompression();
  const snapshot = () => publicSnapshot(backend.snapshot());
  const stream = new SnapshotStream(snapshot, Date.now, undefined, scopedViews);
  const clients = new Set<SseClient>();
  /** Event streams of pages that hold only some sessions, by the id each page was given to change its scope. */
  const scopedStreams = new Map<string, SseClient>();
  const unsubscribe = backend.subscribe(() => {
    if (!scheduled) scheduled = setTimeout(() => { scheduled = undefined; stream.publish(); }, 200);
  });
  const heartbeat = setInterval(() => {
    for (const client of clients) client.heartbeat();
    stream.resendToCompletePages(60_000);
  }, 15_000);
  heartbeat.unref();
  // Each joined computer's snapshot travels on the same browser connection as this Tower's, in its own frames.
  const nodeStreams = new Map<string, SnapshotStream>();
  const nodeClients = new Set<SseClient>();
  const nodeFrames = (id: string): FrameFormat => ({ key: id,
    snapshot: (sequence, snapshot) => `event: node\ndata: ${JSON.stringify({ node: id, sequence, snapshot })}\n\n`,
    patch: (sequence, patch) => `event: node\ndata: ${JSON.stringify({ node: id, sequence, patch })}\n\n` });
  const nodeChanged = (id: string) => {
    if (!nodes?.snapshot(id)) return;
    let feed = nodeStreams.get(id);
    if (!feed) { feed = new SnapshotStream(() => nodes.snapshot(id)!, Date.now, nodeFrames(id)); nodeStreams.set(id, feed); }
    for (const client of nodeClients) if (!feed.has(client)) feed.attach(client, true);
    feed.publish();
  };
  const nodeRemoved = (id: string) => {
    nodeStreams.get(id)?.release();
    nodeStreams.delete(id);
    for (const client of nodeClients) client.snapshot(`event: node\ndata: ${JSON.stringify({ node: id, removed: true })}\n\n`, id);
  };
  nodes?.on('change', nodeChanged);
  nodes?.on('removed', nodeRemoved);

  /** The hosts and origins this server answers: loopback on its port, and the public origins it was given. */
  const allowed = () => {
    const address = server.address();
    const effectivePort = address && typeof address === 'object' ? address.port : port;
    const hosts = new Set([`localhost:${effectivePort}`, `127.0.0.1:${effectivePort}`, `[::1]:${effectivePort}`]);
    if (address && typeof address === 'object' && address.address.startsWith('127.')) hosts.add(`${address.address}:${effectivePort}`);
    const origins = new Set([...hosts].map(host => `http://${host}`));
    // Public origins may become available after the HTTP listener starts.
    // Trust only explicitly supplied origins, never proxy headers.
    for (const origin of remote?.origins || []) {
      try {
        const parsed = new URL(origin);
        if (['http:', 'https:'].includes(parsed.protocol) && parsed.origin === origin) {
          hosts.add(parsed.host);
          origins.add(origin);
        }
      } catch { /* Ignore malformed configured origins. */ }
    }
    return { hosts, origins };
  };
  const tokenValid = (value: string) => /^[a-f0-9]{64}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(token));
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' wss://api.elevenlabs.io; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const address = server.address();
    const { hosts, origins } = allowed();
    if (!req.headers.host || !hosts.has(req.headers.host)) return json(res, 403, { error: '허용되지 않은 호스트입니다.' });
    // Opening the page itself from elsewhere is allowed: a login in front of Tower (such as Cloudflare Access) redirects
    // back from its own site, and links arrive from chat apps. That load carries no Tower session (SameSite=Strict),
    // and the API stays same-site only. An image or attachment link opened that way gets a page that opens it again
    // from Tower.
    const navigation = (req.method === 'GET' || req.method === 'HEAD') && req.headers['sec-fetch-mode'] === 'navigate'
      && req.headers['sec-fetch-dest'] === 'document';
    const crossSite = req.headers['sec-fetch-site'] === 'cross-site';
    const pageNavigation = navigation && !(req.url || '/').startsWith('/api/');
    const linkNavigation = navigation && isReopenableLink(req.url || '/');
    const linkReopen = crossSite && linkNavigation;
    if (crossSite && !pageNavigation && !linkReopen) return json(res, 403, { error: '다른 사이트에서의 접근은 허용되지 않습니다.' });
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return json(res, 403, { error: '허용되지 않은 출처입니다.' });
    if (linkReopen) return sendLinkReopen(res, req.url!, req.method === 'HEAD');
    // Reached on one of the HTTPS public addresses this Tower was given (such as through Cloudflare Access).
    const secureOrigin = origins.has(`https://${req.headers.host}`) && !origins.has(`http://${req.headers.host}`);
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const path = decodeURIComponent(url.pathname);
      if (req.method === 'GET' && path === '/api/health') {
        // 503 only when this web's storage runtime is refused or the worker reports its storage unavailable.
        const webRefused = Boolean(await storageRefusal?.());
        const worker = backend.storageStatus?.();
        const status = webRefused || worker?.healthStatus === 503 ? 503 : 200;
        return json(res, status, {
          ok: status === 200, diagnostic: webRefused || Boolean(worker && !worker.admissionOpen), application: HEALTH_APPLICATION_ID, pid: process.pid, version: APP_VERSION,
          bindHost: address && typeof address === 'object' ? address.address : undefined,
          remoteAccess: Boolean(remote), service: Boolean(service), ...(worker ? { storage: worker } : {}),
        });
      }
      const connection = await ownerIdentity(req);
      // The tools of the owner's outside MCP client call this web over loopback and say so. They are served as a page
      // signed in from elsewhere, so whatever only this computer may do stays closed to them; claimed from elsewhere,
      // or by anything else here, it only ever takes rights away.
      const remoteAgent = connection.local && req.headers['x-tower-agent'] === 'remote';
      const identity = remoteAgent ? { ip: REMOTE_AGENT_IP, local: false } : connection;
      const sessionId = remoteAgent ? '' : sessionCookie(req);
      const authenticated = identity.local || remoteAgent || Boolean(auth?.session(sessionId, identity.ip));
      if (path === '/mcp' && !connection.local) return await answerRemoteMcp(req, res, secureOrigin);
      const authStatus = (signedIn = authenticated): AuthStatus => ({
        local: identity.local, authenticated: signedIn, configured: Boolean(auth?.configured()), token,
        ...(signedIn && auth?.username() ? { username: auth.username() } : {}),
      });
      // Only the login shell and its static assets are public; all application data stays behind this gate.
      const publicAsset = (req.method === 'GET' || req.method === 'HEAD') && (path === '/' || APP_SHELL.has(path) || path.startsWith('/assets/'));
      if (req.method === 'GET' && path === '/api/auth/status') return json(res, 200, authStatus());
      const login = req.method === 'POST' && path === '/api/auth/login';
      // A link Tower hands out, opened in a browser not signed in here, goes through the sign-in and on to the link.
      if (!authenticated && linkNavigation) return sendLinkLogin(res, req.url!);
      if (!authenticated && !login && !publicAsset) return json(res, 401, { error: '로그인이 필요합니다.', ...(/^\/api\/secrets\/(value|value-update|view-lock)$/.test(path) ? { code: 'login-required' } : {}) });
      const adminRoute = ['/api/auth/overview', '/api/auth/credentials', '/api/auth/unblock'].includes(path);
      if (adminRoute && !identity.local) return json(res, 403, { error: '계정 관리는 로컬 접속에서만 사용할 수 있습니다.' });
      if (path === '/mcp') {
        // Its tools act through loopback with this computer's rights, so only a caller at this computer may use it; a
        // remote signed-in page would otherwise reach what only localhost may (accounts, updates).
        if (!identity.local) return json(res, 403, { error: 'MCP는 이 컴퓨터(localhost)에서만 쓸 수 있습니다.' });
        // Not even a page of Tower's own: only an agent calls it, and agents send neither header.
        if (req.headers.origin || req.headers['sec-fetch-site']) return json(res, 403, { error: 'MCP는 브라우저에서 부를 수 없습니다.' });
        if (!localMcp) return json(res, 503, { error: 'MCP를 사용할 수 없습니다.' });
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
        if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON 요청이 필요합니다.' });
        let body: Record<string, unknown>;
        try { body = await readJson(req, 1_000_000); }
        catch (error) {
          if (statusOf(error) !== 400) throw error;
          return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON (one message per request)' } });
        }
        const reply = await localMcp.answer(body);
        if (reply === undefined) { res.writeHead(202).end(); return; }
        return json(res, 200, reply);
      }
      if (path === TODO_TOOLS_PATH) {
        // A turn's todo tools, from this computer only and never a page: the key opens these tools and nothing else.
        if (!identity.local) return json(res, 403, { error: { message: 'The todo tools work only on this computer.' } });
        if (req.headers.origin || req.headers['sec-fetch-site']) return json(res, 403, { error: { message: 'The todo tools cannot be called from a browser.' } });
        if (!todoTools) return json(res, 503, { error: { message: 'The todos are unavailable.' } });
        const presented = /^TodoKey ([a-f\d]{64})$/.exec(req.headers.authorization ?? '')?.[1];
        if (!presented || !timingSafeEqual(Buffer.from(presented), Buffer.from(todoTools.key))) return json(res, 403, { error: { message: 'This todo tools key is not valid.' } });
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
        if (!req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: { message: 'A JSON request is required.' } });
        const now = Date.now(), rate = rates.get('\0todo-agent');
        if (!rate || now - rate.at > 60_000) rates.set('\0todo-agent', { count: 1, at: now });
        else if (++rate.count > 240) return json(res, 429, { error: { message: 'Too many todo tool calls; try again in a minute.' } });
        let body: Record<string, unknown>;
        try { body = await readJson(req, 4 * 1024 * 1024); }
        catch (error) { return json(res, statusOf(error) ?? 400, { error: { message: statusOf(error) === 413 ? 'The request is too large (at most 4 MiB); send fewer or shorter changes at a time.' : 'The request could not be read as JSON.' } }); }
        try { return json(res, 200, { result: await todoTools.answer(body) }); }
        catch (error) { return json(res, statusOf(error) === 500 ? 500 : 200, { error: { message: error instanceof Error ? error.message : 'The todo tool failed.' } }); }
      }
      // The master agent calls with its own secret, and its calls count apart.
      const caller = req.headers['x-tower-master'];
      const masterCall = Boolean(master && typeof caller === 'string' && caller.length === master.callerSecret.length && timingSafeEqual(Buffer.from(caller), Buffer.from(master.callerSecret)));
      // An agent of the owner's on this computer (`agent-session-tower mcp`) says so, and its changes count apart too.
      const localAgent = !masterCall && identity.local && req.headers['x-tower-agent'] === 'local';
      // What only the owner does in person (backups, storage recovery, compaction, retention) is refused to every agent.
      const agentAsking = masterCall || localAgent || remoteAgent || Boolean(req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()]);
      // A job this request made, not one an earlier request with the same id made (that one keeps whom it was for).
      const madeNow = (createdAt: unknown, asked: number) => typeof createdAt === 'string' && Date.parse(createdAt) >= asked;
      // An issue master calls as the master does, naming its todo; only the verified master is believed.
      const issueOf = (record: (taskId: string) => void) => {
        const issue = masterCall ? req.headers[TODO_MASTER_ISSUE_HEADER.toLowerCase()] : undefined;
        if (typeof issue === 'string' && TODO_MASTER_TASK_ID.test(issue)) record(issue);
      };
      const callerContext = (): RequestContext | undefined => {
        const capability = req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()];
        // Which master's own tool call this is, believed only from the verified master (its bookkeeping names none).
        const senderMaster = masterCall ? parseRunSenderMaster(req.headers[MASTER_SENDER_HEADER.toLowerCase()]) : undefined;
        const sender = masterCall ? { sender: 'master' as const, ...(senderMaster ? { senderMaster } : {}) } : undefined;
        if (capability === undefined) return sender;
        if (!identity.local || typeof capability !== 'string' || !/^[a-f\d]{64}$/.test(capability)) {
          throw new TowerError('forbidden', 'A calling turn must use its local reporting credential.');
        }
        return { callerCapability: capability, ...sender };
      };
      /** For what starts work: with the ID the page gave the request, so sending it again does not run it twice. */
      const startContext = (): RequestContext | undefined => {
        const id = req.headers[REQUEST_ID_HEADER];
        return typeof id === 'string' && UUID.test(id) ? { ...callerContext(), requestId: id.toLowerCase() } : callerContext();
      };
      if (req.method === 'POST') {
        const header = req.headers[REQUEST_TOKEN_HEADER.toLowerCase()];
        if (typeof header !== 'string' || !/^[a-f0-9]{64}$/.test(header) || !timingSafeEqual(Buffer.from(header), Buffer.from(token))) {
          return json(res, 403, { error: '연결 인증이 만료되었습니다. 페이지를 새로고침하세요.' });
        }
        if (!uploadAppendPath(path) && !req.headers['content-type']?.startsWith('application/json')) return json(res, 415, { error: 'JSON 요청이 필요합니다.' });
        // Keystrokes and resize events have their own per-terminal byte/request budget.
        // Reading Tower state is not a mutation; only changes count against the request budget.
        const read = path.match(/^\/api\/(?:nodes\/[a-f0-9]{32}\/)?v1\/([a-z][a-zA-Z]*\.[a-zA-Z]+)$/)?.[1];
        // Reading one saved value needs a value-view grant and changes nothing; it does not use up the page's changes.
        const readOnly = (read !== undefined && isOperationName(read) && !OPERATIONS[read].write) || path === '/api/secrets/value';
        if (!uploadProgressPath(path) && !login && !readOnly && path !== SUGGESTION_PATH && path !== SCOPE_PATH && !/^\/api\/(nodes\/[a-f0-9]{32}\/)?workspace\/terminals\/[0-9a-f-]{36}\/(input|resize)$/.test(path)) {
          // The master agent's own calls count apart, so they never use up the owner's budget (or the other way round).
          // The page where voice is on reports every few seconds, and turns voice off; each has a budget of its own,
          // so neither uses up the owner's changes and a flood of reports never keeps voice from turning off.
          const voice = master && !masterCall ? VOICE_REPORT.exec(path)?.[1] : undefined;
          const address = req.socket.remoteAddress || 'local';
          // Dragging and ticking off todos sends many small changes; they have a budget of their own.
          const todo = path === TODO_OPS_PATH && !masterCall && !localAgent && !remoteAgent;
          const key = masterCall ? '\0master' : localAgent ? '\0local-agent' : remoteAgent ? '\0remote-agent' : todo ? `\0todo ${address}` : voice === 'off' ? `\0voice-off ${address}` : voice ? `\0voice ${address}` : address;
          const now = Date.now();
          const rate = rates.get(key);
          if (!rate || now - rate.at > 60_000) rates.set(key, { count: 1, at: now });
          else if (++rate.count > (masterCall || localAgent || remoteAgent ? 120 : voice === 'off' ? 60 : voice || todo ? 240 : 30)) return json(res, 429, { error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
          // A joined computer allows this computer 60 changes a minute, shared with the owner's pages: the master and
          // the owner's local agents together keep to half of it, so the pages always have room there.
          const node = masterCall || localAgent || remoteAgent ? /^\/api\/nodes\/([a-f0-9]{32})\//.exec(path)?.[1] : undefined;
          if (node) {
            // Counted over the last minute, not a fixed one, so no minute of the joined computer's sees more than 30.
            const recent = (agentWrites.get(node) ?? []).filter(at => now - at < 60_000);
            if (recent.length >= 30) return json(res, 429, { error: '이 컴퓨터로 보내는 에이전트의 요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
            agentWrites.set(node, [...recent, now]);
          }
        }
      }
      if (req.method === 'POST' && uploadProgressPath(path)) {
        if (activeUploads >= 4) return json(res, 429, { error: '동시에 업로드하는 파일이 너무 많습니다. 잠시 후 다시 시도하세요.' });
        activeUploads++;
        let released = false;
        const release = () => { if (!released) { released = true; activeUploads--; } };
        res.once('finish', release); res.once('close', release);
      }
      // Only the master host says an approval it follows still waits on the owner; its tools keep off /api/master routes.
      if (path === '/api/master/approval-notice' && req.method === 'POST') {
        if (!masterCall) return json(res, 403, { error: '마스터만 보낼 수 있습니다.' });
        if (!notifications?.approvalNotice) return json(res, 503, { error: '알림을 사용할 수 없습니다.' });
        return json(res, 200, notifications.approvalNotice(await readJson(req, 16 * 1024)));
      }
      if (master && path.startsWith('/api/master')) {
        // A signed-out page loses the master's live stream too, like every other stream here.
        if (!identity.local) trackStream(sessionId, res, () => res.destroy());
        if (await master.handle(req, res, path, url, identity)) return;
      }
      // The owner's own operations (secrets, permission rules and decisions, model settings…) stay with the owner's pages,
      // here and on joined computers, which take this computer's requests as the owner's.
      const ownOperation = /^\/api\/(?:nodes\/[a-f0-9]{32}\/)?v1\/([a-z][a-zA-Z]*\.[a-zA-Z]+)$/.exec(path)?.[1];
      if (remoteAgent && ownOperation && isOperationName(ownOperation) && 'ownerOnly' in OPERATIONS[ownOperation] && OPERATIONS[ownOperation].ownerOnly) return json(res, 403, { error: 'Only the owner can do this in Tower.' });
      const operation = path.match(/^\/api\/v1\/([a-z][a-zA-Z]*\.[a-zA-Z]+)$/);
      if (operation && req.method === 'POST') {
        if (!isOperationName(operation[1])) return json(res, 404, { error: 'Unknown Tower operation.' });
        if (!backend.api) return json(res, 503, { error: 'Tower operations are unavailable.' });
        const input = await readJson(req, 1_000_000);
        if (masterCall && operation[1] === 'autoPrompt.submit') input.modelRole = 'master.worker';
        const asked = Date.now();
        const result = await backend.api(operation[1], input, callerContext());
        const job = operation[1] === 'autoPrompt.submit' ? (result as { job?: { id?: unknown; createdAt?: unknown } } | undefined)?.job : undefined;
        if (job && typeof job.id === 'string' && madeNow(job.createdAt, asked)) issueOf(taskId => backend.todos?.issueJob?.(taskId, job.id as string));
        return json(res, 200, { result });
      }
      if (path === '/api/runner/force-update' && req.method === 'POST') {
        // It may stop running turns: the owner's own act, never one of an outside MCP client.
        if (remoteAgent) return json(res, 403, { error: '작업자 업데이트는 소유자만 요청할 수 있습니다.' });
        if (!forceRunnerUpdate) return json(res, 503, { error: 'Updates are unavailable.' });
        const answer = await forceRunnerUpdate();
        return json(res, answer.status, answer.body);
      }
      if (path === '/api/tower/update' && req.method === 'POST') {
        // Like account management, replacing this computer's Tower is for someone at this computer.
        if (!identity.local) return json(res, 403, { error: 'Tower 업데이트는 로컬 접속에서만 요청할 수 있습니다.' });
        if (!towerUpdate) return json(res, 503, { error: 'Updates are unavailable.' });
        const body = await readJson(req, 1_000) as { version?: unknown };
        if (!body || typeof body !== 'object' || Object.keys(body).some(key => key !== 'version') || (body.version !== undefined && (typeof body.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(body.version)))) {
          return json(res, 400, { error: '버전은 x.y.z 형식이어야 합니다.' });
        }
        const answer = await towerUpdate(body.version as string | undefined);
        return json(res, answer.status, answer.body);
      }
      const secretAction = path.match(/^\/api\/secrets\/(settings|session|session-connect|session-disconnect|session-reallow|sharing|initialize|unlock|lock|password|create|remove|trust|untrust|preview|import|view-unlock|value|value-update|view-lock)$/);
      const secretRead = secretAction && ['settings', 'session'].includes(secretAction[1]);
      if (secretAction && ((secretRead && req.method === 'GET') || (!secretRead && req.method === 'POST'))) {
        // Only the owner's own page: a request naming the master, a local agent or a run is refused, whether or not it proves it.
        if (req.headers['x-tower-master'] !== undefined || req.headers['x-tower-agent'] !== undefined || req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()] !== undefined) return json(res, 403, { error: '시크릿 보관함 관리는 소유자의 전용 화면에서만 가능합니다.' });
        // Only an explicitly configured HTTPS origin proves a secure reverse-proxy endpoint.
        // Forwarded protocol headers supplied by a caller cannot permit sensitive input.
        if (!identity.local && !secureOrigin && !('encrypted' in req.socket && req.socket.encrypted)) return json(res, 403, { error: '원격 시크릿 관리는 인증된 HTTPS 접속에서만 가능합니다.' });
        if (!backend.secrets) return json(res, 503, { error: '시크릿 보관함을 사용할 수 없습니다.' });
        const input = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJson(req, 3 * 1024 * 1024);
        if (!input || typeof input !== 'object' || Array.isArray(input)) return json(res, 400, { error: '시크릿 입력이 올바르지 않습니다.' });
        const viewer: Viewer = { token: sessionId, ip: identity.ip, local: identity.local };
        try {
          const action = secretAction[1]; let answer: unknown;
          // Values go only to a sign-in that unlocked value viewing; like every answer here, never cached (`no-store`).
          if (action === 'value' || action === 'value-update') answer = await vault.value(viewer, action, input);
          else if (action === 'view-unlock') { viewer.token = await vault.viewUnlock(viewer, input, cookie => setSessionCookie(req, res, cookie, secureOrigin)); answer = await backend.secrets('settings', {}); }
          else if (action === 'view-lock') { vault.viewLock(viewer); answer = await backend.secrets('settings', {}); }
          else if (action === 'unlock' || action === 'lock') answer = await vault[action](input);
          else answer = await backend.secrets(action, input);
          return json(res, 200, await vault.view(answer, viewer));
        } catch (error) {
          // A refusal the page acts on (an older worker, value viewing) carries its code; an older worker was not asked.
          const code = (error as { code?: unknown }).code;
          if (typeof code === 'string' && SECRET_CODES.has(code)) return json(res, errorStatus(error), { ...errorAnswer(error, (error as Error).message), code });
          throw error;
        }
      }
      if (path === '/api/slack' && req.method === 'GET') {
        // Every whole conversation, for pages opened before an update; newer ones read the summary.
        if (!backend.slackOverview) return json(res, 503, { error: 'Slack 연동을 사용할 수 없습니다.' });
        return json(res, 200, await backend.slackOverview());
      }
      // A path of its own: a Tower put back to an older version refuses it instead of answering in the old shape.
      if (path === '/api/slack/summary' && req.method === 'GET') {
        if (!backend.slackSummary) return json(res, 503, { error: 'Slack 연동을 사용할 수 없습니다.' });
        return conditional(res, await backend.slackSummary(heldTag(req)));
      }
      if (path === '/api/slack/event' && req.method === 'GET') {
        if (!backend.slackWorkflow) return json(res, 503, { error: 'Slack 연동을 사용할 수 없습니다.' });
        const id = url.searchParams.get('id');
        if (!id || id.length > 200) return json(res, 400, { error: '멘션을 지정하세요.' });
        return conditional(res, await backend.slackWorkflow(id, heldTag(req)));
      }
      const slackAction = path.match(/^\/api\/slack\/(connect|disconnect|settings|rules|tone\/collect|tone\/save|replies\/approve)$/);
      if (slackAction && req.method === 'POST') {
        if (!backend.slackMutate) return json(res, 503, { error: 'Slack 연동을 사용할 수 없습니다.' });
        const body = await readJson(req, 1_000_000);
        // The page reads the state on its own after a change, so it asks not to be sent every whole conversation here.
        if (url.searchParams.get('view') === 'none' && backend.slackChange) { await backend.slackChange(slackAction[1], body); return json(res, 200, { ok: true }); }
        return json(res, 200, await backend.slackMutate(slackAction[1], body));
      }
      if (path === '/api/public-agents' && req.method === 'GET') {
        if (!backend.publicAgents) return json(res, 503, { error: '공개 에이전트를 사용할 수 없습니다.' });
        return json(res, 200, await backend.publicAgents.overview());
      }
      if (path === '/api/public-agents/conversation' && req.method === 'GET') {
        if (!backend.publicAgents) return json(res, 503, { error: '공개 에이전트를 사용할 수 없습니다.' });
        const agent = url.searchParams.get('agent'), conversation = url.searchParams.get('id');
        if (!agent || !UUID.test(agent) || !conversation || !UUID.test(conversation)) return json(res, 400, { error: '대화를 지정하세요.' });
        return json(res, 200, await backend.publicAgents.conversation(agent, conversation));
      }
      const publicAction = path.match(/^\/api\/public-agents\/(create|update|password|rotate|delete|reset|delete-conversation|listener)$/);
      if (publicAction && req.method === 'POST') {
        if (!backend.publicAgents) return json(res, 503, { error: '공개 에이전트를 사용할 수 없습니다.' });
        return json(res, 200, await backend.publicAgents.mutate(publicAction[1], await readJson(req, 100_000)));
      }
      if (path === '/api/backup' || path.startsWith('/api/backup/')) {
        if (!backup) return json(res, 503, { error: '백업을 사용할 수 없습니다.' });
        // The master agent and outside MCP clients never make or apply a backup: it holds every secret Tower keeps.
        if (masterCall || remoteAgent) return json(res, 403, { error: '백업은 소유자만 할 수 있습니다.' });
        if (path === '/api/backup' && req.method === 'GET') return json(res, 200, await backup.overview());
        if (req.method === 'POST') {
          const sendFile = (file: { name: string; text: string; notice?: string }) => {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': Buffer.byteLength(file.text), 'Content-Disposition': `attachment; filename="${file.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`, 'Cache-Control': 'no-store',
              ...(file.notice ? { 'X-Tower-Backup-Notice': file.notice } : {}) });
            res.end(file.text);
          };
          switch (path) {
            case '/api/backup/settings': return json(res, 200, await backup.saveSettings(await readJson(req, 16 * 1024)));
            case '/api/backup/export': return sendFile(await backup.export((await readJson(req, 4 * 1024)).passphrase));
            case '/api/backup/run': { await readJson(req, 1024); return json(res, 200, { key: await backup.upload() }); }
            case '/api/backup/test': { await readJson(req, 1024); await backup.test(); return json(res, 200, { ok: true }); }
            case '/api/backup/remote': { await readJson(req, 1024); return json(res, 200, { backups: await backup.remote() }); }
            case '/api/backup/remote/download': return sendFile(await backup.download((await readJson(req, 4 * 1024)).key));
            case '/api/backup/restore/check': { const body = await readJson(req, MAX_BACKUP_FILE_BYTES + 64 * 1024); return json(res, 200, await backup.check(body.file, body.passphrase)); }
            case '/api/backup/restore/apply': return json(res, 200, await backup.apply((await readJson(req, 1024)).id));
            case '/api/backup/restore/cancel': return json(res, 200, await backup.cancel((await readJson(req, 1024)).id));
          }
        }
      }
      if (path === '/api/notifications' && req.method === 'GET') {
        if (!notifications) return json(res, 503, { error: '알림을 사용할 수 없습니다.' });
        return json(res, 200, notifications.overview());
      }
      const notificationAction = path.match(/^\/api\/notifications\/(subscribe|update|remove|test)$/);
      if (notificationAction && req.method === 'POST') {
        if (!notifications) return json(res, 503, { error: '알림을 사용할 수 없습니다.' });
        return json(res, 200, await notifications[notificationAction[1] as 'subscribe'](await readJson(req, 16 * 1024)));
      }
      if ((path === '/api/skills' || path === '/api/skills/detail' || path === '/api/skills/summary') && req.method === 'GET') {
        if (!backend.skills) return json(res, 503, { error: '스킬을 사용할 수 없습니다.' });
        const input = { cwd: url.searchParams.get('cwd') ?? undefined, dir: url.searchParams.get('dir') ?? undefined };
        if (path === '/api/skills/summary') return json(res, 200, await backend.skills.summary());
        return json(res, 200, path === '/api/skills' ? await backend.skills.overview(input) : await backend.skills.detail(input));
      }
      if ((path === '/api/skills/export' || path === '/api/skills/import-plan') && req.method === 'POST') {
        if (!backend.skills) return json(res, 503, { error: '스킬을 사용할 수 없습니다.' });
        const body = await readJson(req, path === '/api/skills/export' ? 200_000 : MAX_SKILL_BUNDLE_BYTES + 1024 * 1024);
        return json(res, 200, path === '/api/skills/export' ? await backend.skills.exportBundle(body) : await backend.skills.importPlan(body));
      }
      const skillAction = path.match(/^\/api\/skills\/(save|pin|assign|link|merge|adopt|guidance|import|delete|dismiss|settings|backfill)$/);
      if (skillAction && req.method === 'POST') {
        if (!backend.skills) return json(res, 503, { error: '스킬을 사용할 수 없습니다.' });
        // A backup being imported comes with the request; everything else is small.
        return json(res, 200, await backend.skills.mutate(skillAction[1], await readJson(req, skillAction[1] === 'import' ? MAX_SKILL_BUNDLE_BYTES + 1024 * 1024 : 400_000)));
      }
      if (path === '/api/decisions' && req.method === 'GET') {
        if (!decisions) return json(res, 503, { error: '빠른 판단을 사용할 수 없습니다.' });
        return json(res, 200, decisions.overview());
      }
      const decisionAction = path.match(/^\/api\/decisions\/(settings|test)$/);
      if (decisionAction && req.method === 'POST') {
        if (!decisions) return json(res, 503, { error: '빠른 판단을 사용할 수 없습니다.' });
        const body = await readJson(req, 8 * 1024);
        if (decisionAction[1] === 'settings') return json(res, 200, await decisions.update(body));
        if (Object.keys(body).length) return json(res, 400, { error: '키 확인 요청 본문은 비워 두세요.' });
        return json(res, 200, await decisions.test());
      }
      if (path === SUGGESTION_PATH && req.method === 'POST') {
        const input = parseAutoPromptSuggestion(await readJson(req, 128 * 1024));
        if (!decisions) return json(res, 200, { available: false });
        const node = input.node;
        if (node && !nodes?.known(node)) return json(res, 404, { error: '연결된 컴퓨터가 아닙니다.' });
        // A joined computer is asked what it shares now before anything of it is sent out, never read from an older copy.
        const now = Date.now();
        if (now - suggestions.at > 60_000) { suggestions.at = now; suggestions.count = 0; }
        if (++suggestions.count > SUGGESTIONS_PER_MINUTE || suggestions.running >= SUGGESTIONS_AT_ONCE) return json(res, 429, { error: '추천 요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
        // A page that moved on no longer waits for its answer.
        const abandoned = new AbortController();
        res.once('close', () => abandoned.abort());
        const load = node ? () => nodes!.currentSnapshot(node, abandoned.signal) : async () => backend.snapshot();
        suggestions.running++;
        try { return json(res, 200, await decisions.suggestAutoPrompt(input, load, abandoned.signal)); }
        finally { suggestions.running--; }
      }
      if (login) {
        if (identity.local) return json(res, 200, authStatus(true));
        if (!auth) return json(res, 503, { error: '서버의 로컬 계정 관리에서 계정을 설정하세요.' });
        const body = await readJson(req, 4096);
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.username.length > 64 || body.password.length > 256
          || Object.keys(body).some(key => key !== 'username' && key !== 'password')) return json(res, 400, { error: '로그인 요청 형식이 올바르지 않습니다.' });
        const result = await auth.login(identity.ip, body.username, body.password);
        if (result.status === 'blocked') return json(res, 403, { error: '이 IP는 로그인 5회 실패로 차단되었습니다. 로컬 계정 관리에서 해제하세요.' });
        if (result.status === 'unconfigured') return json(res, 503, { error: '서버의 로컬 계정 관리에서 계정을 설정하세요.' });
        if (result.status !== 'success' || !result.sessionId) return json(res, 401, { error: 'ID 또는 비밀번호가 올바르지 않습니다.' });
        if (sessionId) auth.logout(sessionId);
        setSessionCookie(req, res, result.sessionId, secureOrigin);
        return json(res, 200, authStatus(true));
      }
      if (req.method === 'POST' && path === '/api/auth/logout') {
        auth?.logout(sessionId);
        setSessionCookie(req, res, '', secureOrigin);
        return json(res, 200, { ok: true });
      }
      if (adminRoute && !auth) return json(res, 503, { error: '계정 관리를 사용할 수 없습니다.' });
      if (req.method === 'GET' && path === '/api/auth/overview') return json(res, 200, auth!.overview());
      if (req.method === 'POST' && path === '/api/auth/credentials') {
        // The Tower password also opens the vault: a request naming the master, a local agent or a run is refused.
        if (req.headers['x-tower-master'] !== undefined || req.headers['x-tower-agent'] !== undefined || req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()] !== undefined) return json(res, 403, { error: '계정 비밀번호는 소유자의 전용 화면에서만 바꿀 수 있습니다.' });
        const body = await readJson(req, 4096);
        if (typeof body.username !== 'string' || typeof body.password !== 'string' || Object.keys(body).some(key => key !== 'username' && key !== 'password')) return json(res, 400, { error: '계정 요청 형식이 올바르지 않습니다.' });
        const outcome = await vault.changeCredentials(body.username, body.password);
        return json(res, 200, { ...auth!.overview(), vault: outcome });
      }
      if (req.method === 'POST' && path === '/api/auth/unblock') {
        const body = await readJson(req, 4096);
        if (typeof body.ip !== 'string' || Object.keys(body).some(key => key !== 'ip')) return json(res, 400, { error: 'IP 주소를 지정하세요.' });
        await auth!.unblock(body.ip);
        return json(res, 200, auth!.overview());
      }
      if (path.startsWith('/api/storage/') && req.method === 'POST' && agentAsking) return json(res, 403, { error: '저장소 복구는 소유자만 할 수 있습니다.' });
      if (path === '/api/storage/status' && req.method === 'GET') return json(res, 200, backend.storageStatus?.() ?? { state: 'unavailable', code: 'worker-contract-missing' });
      const storageRecovery = /^\/api\/storage\/(snapshot|adopt|reconcile|runs-receipt)$/.exec(path);
      if (storageRecovery && req.method === 'POST') {
        if (!backend.storageRecovery) throw new TowerError('unavailable', 'Storage recovery is unavailable.');
        return json(res, 200, await backend.storageRecovery(storageRecovery[1], await readJson(req)));
      }
      if (path === '/api/storage/retry' && req.method === 'POST') {
        if (agentAsking) return json(res, 403, { error: '저장소 복구는 소유자만 할 수 있습니다.' });
        if (!backend.storageRetry) throw new TowerError('unavailable', 'Storage recovery is unavailable.');
        return json(res, 200, await backend.storageRetry());
      }
      if (req.method === 'GET' && (path === '/api/snapshot' || path === '/api/session-search' || path.startsWith('/api/sessions/')) && backend.storageStatus?.()?.sessionsAvailable === false) throw new TowerError('unavailable', backend.storageStatus?.()?.reason ?? 'Sessions are unavailable.');
      if (req.method === 'GET' && path === '/api/bootstrap') return json(res, 200, { token });
      if (req.method === 'GET' && path === '/api/snapshot') {
        const scope = scopeFromParams(url.searchParams);
        return json(res, 200, scope ? scopedViews(snapshot())(scope) : snapshot());
      }
      // The owner's compact button, here or for a joined computer's conversation: an agent's turn or the master never
      // starts or stops one (checked before a joined computer's request is passed on, which would carry no caller).
      if (req.method === 'POST' && /^\/api\/(nodes\/[a-f0-9]{32}\/)?sessions\/[^/]+\/compaction(\/cancel)?$/.test(path)
        && agentAsking) return json(res, 403, { error: '세션 압축은 소유자만 할 수 있습니다.' });
      if ((path === '/api/retention' || path.startsWith('/api/retention/')) && agentAsking) return json(res, 403, { error: '세션 보관 관리는 소유자만 할 수 있습니다.' });
      if (req.method === 'GET' && path === '/api/retention') {
        if (!backend.retention) return json(res, 503, { error: '세션 보관 정책을 사용할 수 없습니다.' });
        return json(res, 200, await backend.retention('overview'));
      }
      const retentionManifest = path.match(/^\/api\/retention\/bundles\/([^/]+)$/);
      if (req.method === 'GET' && retentionManifest) {
        if (!backend.retention) return json(res, 503, { error: '세션 보관 정책을 사용할 수 없습니다.' });
        return json(res, 200, await backend.retention('manifest', retentionManifest[1]));
      }
      const retentionContent = path.match(/^\/api\/retention\/bundles\/([^/]+)\/files\/([^/]+)$/);
      if (req.method === 'GET' && retentionContent) {
        if (!/^file-[0-9]+\.gz$/.test(retentionContent[2])) throw new TowerError('invalid', 'Invalid cold file name.');
        if (!backend.retention) return json(res, 503, { error: '세션 보관 정책을 사용할 수 없습니다.' });
        return json(res, 200, await backend.retention('read', retentionContent[1], retentionContent[2]));
      }
      const retentionAction = path.match(/^\/api\/retention\/(check|archive|backup|restore|export|import)$/);
      if (req.method === 'POST' && retentionAction) {
        if (!backend.retention) return json(res, 503, { error: '세션 보관 정책을 사용할 수 없습니다.' });
        const action = retentionAction[1], body = await readJson(req);
        if (action === 'check') {
          if (Object.keys(body).length) throw new TowerError('invalid', 'Invalid retention check request.');
          return json(res, 200, await backend.retention(action));
        }
        const value = body.id;
        if (typeof value !== 'string' || !value || Object.keys(body).some(key => !['id', 'cwd', 'path'].includes(key))) throw new TowerError('invalid', 'Invalid retention request.');
        if (action === 'export' || action === 'import') {
          const workspace = await assertWorkspace(body.cwd, backend.snapshot());
          // Export/import use the same owner-authorized workspace boundary as the editor.
          const file = await retentionWorkspacePath(workspace, body.path, action === 'export');
          return json(res, 200, await backend.retention(action, action === 'import' ? file : value, action === 'export' ? file : undefined));
        }
        return json(res, 200, await backend.retention(action, value));
      }
      if (req.method === 'GET' && path === '/api/workspace/tree') {
        return json(res, 200, await listWorkspaceTree(url.searchParams.get('cwd'), url.searchParams.get('path') ?? '', backend.snapshot()));
      }
      if (req.method === 'GET' && path === '/api/workspace/file') {
        return json(res, 200, await readWorkspaceFile(url.searchParams.get('cwd'), url.searchParams.get('path'), backend.snapshot()));
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/api/workspace/media') {
        // Tracked before the file opens, so a sign-out meanwhile ends this answer too.
        if (!identity.local) trackStream(sessionId, res, () => res.destroy());
        const media = await openWorkspaceMedia(url.searchParams.get('cwd'), url.searchParams.get('path'), backend.snapshot());
        return await sendWorkspaceMedia(res, media, req.headers.range, req.method === 'HEAD');
      }
      if (req.method === 'GET' && path === '/api/workspace/changes') {
        return json(res, 200, await workspaceChanges(url.searchParams.get('cwd'), backend.snapshot(), { signal: untilClosed(res) }));
      }
      if (req.method === 'GET' && path === '/api/workspace/changes/file') {
        return json(res, 200, await workspaceFileChange(url.searchParams.get('cwd'), { path: url.searchParams.get('path'), from: url.searchParams.get('from'), base: url.searchParams.get('base') }, backend.snapshot(), { signal: untilClosed(res) }));
      }
      if (req.method === 'GET' && path === '/api/workspace/changes/edited') {
        const snapshot = backend.snapshot();
        const conversation = withSubagents(snapshot.sessions, url.searchParams.get('session') ?? '');
        if (!conversation.length) return json(res, 404, { error: '세션을 찾을 수 없습니다.' });
        const cwd = url.searchParams.get('cwd');
        await assertWorkspace(cwd, snapshot);
        return json(res, 200, await editsInWorkspace(cwd, await conversationEdits(conversation, backend.detail, { signal: untilClosed(res) }), backend.snapshot()));
      }
      if (req.method === 'POST' && path === '/api/workspace/file') {
        return json(res, 200, await saveWorkspaceFile(await readJson(req, 6 * MAX_WORKSPACE_FILE_BYTES + 16 * 1024), backend.snapshot()));
      }
      if (req.method === 'POST' && path === '/api/workspace/directory') {
        return json(res, 200, await createWorkspaceDirectory(await readJson(req), backend.snapshot()));
      }
      if (req.method === 'GET' && path === '/api/workspace/terminals/all') {
        // Every shell open on this computer, in any folder: the limit counts them all, so the owner must be able to
        // find and end each one, including those of a folder no longer on the canvas. Null when the host is too old to say.
        const shells = await workspaceTerminals.list?.();
        if (shells === undefined) return json(res, 200, { terminals: workspaceTerminals.list ? null : [] });
        const names = new Map(links && !('error' in links) ? links.node.list().map(item => [item.id, item.name]) : []);
        return json(res, 200, { terminals: shells.filter(shell => !shell.exited).sort((a, b) => a.cwd.localeCompare(b.cwd) || a.openedAt.localeCompare(b.openedAt))
          .map(shell => ({ id: shell.id, cwd: shell.cwd, openedAt: shell.openedAt, origin: shell.opener === 'local' ? 'self' : 'controller', ...(names.has(shell.opener) ? { openedBy: names.get(shell.opener) } : {}) })) });
      }
      if (req.method === 'GET' && path === '/api/workspace/terminals') {
        // Shells in this folder, whoever opened them, so any window can join one.
        const cwd = await assertWorkspace(url.searchParams.get('cwd'), backend.snapshot());
        const names = new Map(links && !('error' in links) ? links.node.list().map(item => [item.id, item.name]) : []);
        const shells = (await workspaceTerminals.list?.()) ?? [];
        return json(res, 200, { terminals: shells.filter(shell => shell.cwd === cwd && !shell.exited)
          .map(shell => ({ id: shell.id, openedAt: shell.openedAt, origin: shell.opener === 'local' ? 'self' : 'controller', ...(names.has(shell.opener) ? { openedBy: names.get(shell.opener) } : {}) })) });
      }
      if (req.method === 'POST' && path === '/api/workspace/terminals') {
        const body = await readJson(req);
        if (Object.keys(body).some(key => !['cwd', 'cols', 'rows'].includes(key))) return json(res, 400, { error: '폴더와 터미널 크기만 지정할 수 있습니다.' });
        const cwd = await assertWorkspace(body.cwd, backend.snapshot());
        return json(res, 200, await workspaceTerminals.create(cwd, body.cols, body.rows));
      }
      const terminalMatch = path.match(/^\/api\/workspace\/terminals\/([0-9a-f-]{36})\/(events|input|resize|close)$/);
      if (terminalMatch && req.method === 'GET' && terminalMatch[2] === 'events') {
        const cursor = req.headers['last-event-id'];
        if (Array.isArray(cursor)) return json(res, 400, { error: '터미널 출력 위치가 올바르지 않습니다.' });
        await workspaceTerminals.attach(terminalMatch[1], sseSink(res), cursor);
        // A remote agent has no sign-in to follow; its read ends on its own tool's short timeout.
        if (!identity.local && !remoteAgent) {
          if (!auth?.session(sessionId, identity.ip)) res.end();
          else trackStream(sessionId, res, () => { res.end(); });
        }
        return;
      }
      if (terminalMatch && req.method === 'POST' && terminalMatch[2] !== 'events') {
        const body = await readJson(req);
        const action = terminalMatch[2];
        const allowed = action === 'input' ? ['data'] : action === 'resize' ? ['cols', 'rows'] : [];
        if (Object.keys(body).some(key => !allowed.includes(key))) return json(res, 400, { error: '터미널 요청 형식이 올바르지 않습니다.' });
        if (action === 'input') await workspaceTerminals.input(terminalMatch[1], body.data);
        else if (action === 'resize') await workspaceTerminals.resize(terminalMatch[1], body.cols, body.rows);
        else await workspaceTerminals.close(terminalMatch[1]);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/auto-prompts') {
        const body = await readJson(req, ATTACHMENT_BODY_BYTES);
        const request = parseAutoPrompt(masterCall ? { ...body, modelRole: 'master.worker' } : body);
        if (!backend.startAutoPrompt) return json(res, 503, { error: 'Auto Prompt를 현재 사용할 수 없습니다.' });
        const asked = Date.now();
        const job = await backend.startAutoPrompt(request, callerContext());
        if (madeNow(job.createdAt, asked)) issueOf(taskId => backend.todos?.issueJob?.(taskId, job.id));
        return json(res, 202, { job });
      }
      const autoPromptMatch = url.pathname.match(/^\/api\/auto-prompts\/([a-f\d-]+)(\/cancel)?$/i);
      if (autoPromptMatch && UUID.test(autoPromptMatch[1])) {
        const id = autoPromptMatch[1];
        if (req.method === 'GET' && !autoPromptMatch[2]) {
          const job = backend.getAutoPrompt?.(id);
          return job ? json(res, 200, { job }) : json(res, 404, { error: 'Auto Prompt 요청을 찾을 수 없습니다.' });
        }
        if (req.method === 'POST' && autoPromptMatch[2]) {
          if (Object.keys(await readJson(req)).length) return json(res, 400, { error: '취소 요청 본문은 비워 두세요.' });
          if (!backend.cancelAutoPrompt) return json(res, 503, { error: 'Auto Prompt를 현재 사용할 수 없습니다.' });
          return json(res, 200, { job: await backend.cancelAutoPrompt(id) });
        }
      }
      // Starting an issue master is the owner's own act, decided as for the secret vault's screens: a page (it names its
      // origin) of the signed-in owner, or of this computer where no sign-in is asked, and nothing that names the master,
      // a local agent, a calling turn or the todo tools' key, whether or not it proves it.
      const ownerPage = Boolean(origin) && (identity.local || Boolean(auth?.session(sessionId, identity.ip))) && req.headers['x-tower-master'] === undefined
        && req.headers['x-tower-agent'] === undefined && req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()] === undefined && !/^\s*TodoKey\b/i.test(req.headers.authorization ?? '');
      if (await todoRoute(req, res, url, path, backend.todos, json, ownerPage)) return;
      // A browser names no origin on its own GET requests, so reading the list is gated without one. A sign-in code typed
      // elsewhere travels only over HTTPS, as the vault's values do.
      // The same rule decides for a joined computer's accounts below, before the request crosses its link.
      const notAgent = req.headers['x-tower-master'] === undefined && req.headers['x-tower-agent'] === undefined && req.headers[CALLER_CAPABILITY_HEADER.toLowerCase()] === undefined;
      const accountsAllowed = req.method === 'GET'
        ? notAgent && (identity.local || Boolean(auth?.session(sessionId, identity.ip)))
        : ownerPage && (identity.local || secureOrigin || ('encrypted' in req.socket && Boolean(req.socket.encrypted)));
      if (await claudeAccountRoute(req, res, path, claudeAccounts, json, accountsAllowed)) return;
      if (path === '/api/remote-mcp' || path.startsWith('/api/remote-mcp/')) {
        // Keys are made and revoked only on the owner's own page, as the vault's settings are: never by an agent, the
        // master or an outside MCP client, and only over this computer or an HTTPS address.
        const allowed = req.method === 'GET' ? notAgent && (identity.local || Boolean(auth?.session(sessionId, identity.ip)))
          : ownerPage && (identity.local || secureOrigin || ('encrypted' in req.socket && Boolean(req.socket.encrypted)));
        if (!allowed) return json(res, 403, { error: '원격 MCP 키는 소유자의 화면에서만 관리할 수 있습니다.' });
        if (!remoteMcp) return json(res, 503, { error: '원격 MCP를 사용할 수 없습니다.' });
        const overview = (): RemoteMcpOverview => ({ ...remoteMcp.keys.list(), passwordRequired: !identity.local,
          endpoints: [...(remote?.origins ?? [])].filter(origin => origin.startsWith('https://')).map(origin => `${new URL(origin).origin}/mcp`) });
        if (req.method === 'GET' && path === '/api/remote-mcp') return json(res, 200, overview());
        if (req.method === 'POST' && path === '/api/remote-mcp/create') {
          const body = await readJson(req, 4096);
          if (Object.keys(body).some(key => !['name', 'scope', 'password'].includes(key))) return json(res, 400, { error: '키 요청 형식이 올바르지 않습니다.' });
          // A key outlives the sign-in that made it, so a page from elsewhere proves the Tower password again.
          if (!identity.local) {
            if (!auth) return json(res, 503, { error: '계정 관리를 사용할 수 없습니다.' });
            if (typeof body.password !== 'string' || !body.password) return json(res, 400, { error: 'Tower 비밀번호를 입력하세요.' });
            const checked = await auth.verifyPassword(identity.ip, body.password);
            if (checked.status === 'blocked') return json(res, 403, { error: '이 IP는 로그인 5회 실패로 차단되었습니다. 로컬 계정 관리에서 해제하세요.' });
            if (checked.status !== 'success') return json(res, 403, { error: 'Tower 비밀번호가 올바르지 않습니다.' });
          }
          const made = await remoteMcp.keys.create({ name: body.name, scope: body.scope });
          return json(res, 200, { ...overview(), ...made });
        }
        if (req.method === 'POST' && path === '/api/remote-mcp/revoke') {
          const body = await readJson(req, 1024);
          if (Object.keys(body).some(key => key !== 'id')) return json(res, 400, { error: '폐기할 키를 지정하세요.' });
          await remoteMcp.keys.revoke(body.id);
          return json(res, 200, overview());
        }
        return json(res, 404, { error: '찾을 수 없습니다.' });
      }
      if (req.method === 'POST' && path === '/api/groups') {
        const patch = normalizeProjectGroupPatch(await readJson(req));
        if (!backend.setGroup) return json(res, 503, { error: '폴더 그룹을 저장할 수 없습니다.' });
        return json(res, 200, { group: await backend.setGroup(patch) });
      }
      // This Tower's own pages decide what stays out of remote sharing, whether opened here or after signing in.
      // Requests from a remote controller come through its link, which has no route to this.
      if (path === '/api/remote/exclusions' && (req.method === 'GET' || req.method === 'POST')) {
        if (!exclusions) return json(res, 503, { error: '원격 공유 제외 목록을 사용할 수 없습니다.' });
        if (req.method === 'POST') {
          const body = await readJson(req, 16 * 1024);
          const keys = Object.keys(body);
          if (keys.length !== 1 || !['add', 'remove', 'reset'].includes(keys[0]) || (keys[0] === 'reset' && body.reset !== true)) return json(res, 400, { error: '추가하거나 제거할 폴더 하나를 지정하세요.' });
          if (keys[0] === 'add') await exclusions.add(body.add); else if (keys[0] === 'remove') await exclusions.remove(body.remove); else await exclusions.reset();
        }
        return json(res, 200, { folders: exclusions.list(), revision: exclusions.revision, ...(exclusions.error ? { error: exclusions.error } : {}) });
      }
      // Joining, trusting, removing and updating computers is the owner's own act, never an outside MCP client's.
      if (remoteAgent && req.method === 'POST' && (path === '/api/link' || path.startsWith('/api/link/'))) return json(res, 403, { error: '컴퓨터 연결 관리는 소유자만 할 수 있습니다.' });
      if (links && await handleLinkRoute(req, res, path, links, json)) return;
      const nodeRoute = url.pathname.match(/^\/api\/nodes\/([a-f0-9]{32})\/(.+)$/);
      if (nodes && nodeRoute) {
        if (nodeRoute[2] === 'view' && req.method === 'POST') {
          // How this Tower shows another computer's folder stays here.
          const body = await readJson(req, 8192);
          if (Object.keys(body).some(key => !['cwd', 'pinned', 'hidden'].includes(key)) || (body.pinned === undefined && body.hidden === undefined)) return json(res, 400, { error: '고정 또는 숨김 상태를 지정하세요.' });
          await nodes.setView(nodeRoute[1], body.cwd, { pinned: body.pinned, hidden: body.hidden });
          return json(res, 200, { ok: true });
        }
        if (!nodes.known(nodeRoute[1])) return json(res, 404, { error: '연결된 컴퓨터가 아닙니다.' });
        // Only this server says a request passed the owner check; whatever the browser sent under that name is dropped first.
        delete req.headers[CLAUDE_ACCOUNTS_CHECKED];
        delete req.headers[OWNER_PAGE_CHECKED];
        if (DENIED_RETRY_PATH.test(`/api/${nodeRoute[2]}`)) {
          if (!ownerPage) return json(res, 403, { error: DENIED_RETRY_OWNER_ONLY });
          req.headers[OWNER_PAGE_CHECKED] = '1';
        }
        if (claudeAccountRequest(req.method, `/api/${nodeRoute[2]}`) !== undefined) {
          if (!accountsAllowed) return json(res, 403, { error: 'Claude 계정 관리는 소유자의 화면에서만 할 수 있습니다.' });
          req.headers[CLAUDE_ACCOUNTS_CHECKED] = '1';
        }
        // A signed-in browser elsewhere loses its streams to other computers when it signs out, like its own.
        if (!identity.local) trackStream(sessionId, res, () => res.destroy());
        const message = req.method === 'POST' && onNodeMessage && /^sessions\/[^/]+\/messages$/.test(nodeRoute[2]);
        return proxyToNode(req, res, nodes.session(nodeRoute[1]), `/api/${nodeRoute[2]}${url.search}`,
          message ? (status, answer) => { const run = (answer as { run?: Run } | undefined)?.run; if (status < 300 && run && typeof run.id === 'string') onNodeMessage!(nodeRoute[1], run); } : undefined);
      }
      if (req.method === 'POST' && path === '/api/repositories') {
        const body = await readJson(req, 8192);
        if (typeof body.cwd !== 'string' || !body.cwd.startsWith('/') || body.cwd.includes('\0') || !['pull', 'push', 'refresh'].includes(body.action as string)) {
          return json(res, 400, { error: '프로젝트 폴더와 작업(pull, push, refresh)을 지정하세요.' });
        }
        if (!backend.repositoryAction) return json(res, 503, { error: 'Git 상태를 확인할 수 없습니다.' });
        return json(res, 200, { repository: await backend.repositoryAction(body.cwd, body.action as RepositoryAction) });
      }
      const chatImage = path.match(/^\/api\/chat-images\/([^/]+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && chatImage) {
        const ref = chatImageReference(chatImage[1]);
        const session = backend.session?.(ref.sessionId) ?? backend.snapshot().sessions.find(item => item.id === ref.sessionId);
        if (!session) return json(res, 404, { error: '이미지를 찾을 수 없습니다.' });
        return sendChatImage(res, await readChatImage(session, ref.path), req.method === 'HEAD');
      }
      if (await attachmentUploadRoute(req, res, url, attachmentUploads, 'local', async target => {
        if (target.kind === 'auto') return target;
        const found = backend.session?.(target.sessionId) ?? backend.snapshot().sessions.find(session => session.id === target.sessionId);
        if (!found) throw new TowerError('not-found', '세션을 찾을 수 없습니다.');
        return { ...target, sessionId: found.id };
      })) return;
      const attachmentMatch = path.match(/^\/api\/attachments\/([^/]+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && attachmentMatch) {
        if (!identity.local) trackStream(sessionId, res, () => res.destroy());
        if (!attachmentStores) return json(res, 404, { error: '첨부 파일을 찾을 수 없습니다.' });
        return await sendStoredAttachment(res, attachmentStores.chat, attachmentMatch[1], req.method === 'HEAD');
      }
      if (req.method === 'GET' && path === '/api/events') {
        if (clients.size >= 40) return json(res, 503, { error: '열린 모니터 연결이 너무 많습니다.' });
        const encoding = acceptedEncoding(req.headers['accept-encoding']);
        // no-transform keeps proxies such as Cloudflare from re-encoding or holding back frames.
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Vary': 'Accept-Encoding', ...(encoding ? { 'Content-Encoding': encoding } : {}) });
        // A page that holds only some sessions is given an id with which it changes what it holds (SCOPE_PATH).
        const scope = url.searchParams.get('patch') === '1' ? scopeFromParams(url.searchParams) : undefined;
        const streamId = scope ? randomBytes(16).toString('hex') : undefined;
        const client = new SseClient(encoding ? compressedEventStream(res, encoding) : res, () => {
          clients.delete(client); stream.detach(client);
          if (streamId) scopedStreams.delete(streamId);
          nodeClients.delete(client);
          for (const feed of nodeStreams.values()) feed.detach(client);
        });
        clients.add(client);
        if (!identity.local) trackStream(sessionId, res, () => client.end());
        // Pages that predate patches omit the parameter and keep receiving complete snapshots.
        if (streamId) scopedStreams.set(streamId, client);
        stream.attach(client, url.searchParams.get('patch') === '1', `retry: 2000\n\n${streamId ? `event: stream\ndata: ${JSON.stringify({ id: streamId })}\n\n` : ''}`, scope);
        // Pages that know about joined computers ask for them; others see only this Tower, as before.
        if (nodes && url.searchParams.get('nodes') === '1' && url.searchParams.get('patch') === '1') {
          nodeClients.add(client);
          for (const id of nodes.ids()) nodeChanged(id);
        }
        return;
      }
      if (req.method === 'POST' && path === SCOPE_PATH) {
        const body = await readJson(req, 4 * 1024) as { stream?: unknown; scope?: unknown };
        const client = typeof body.stream === 'string' ? scopedStreams.get(body.stream) : undefined;
        if (!client || !stream.setScope(client, scopeFromBody(body.scope))) return json(res, 404, { error: '세션 목록 연결을 찾을 수 없습니다.' });
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/api/sessions/resume-candidates') {
        // What a trigger may continue: the provider's resumable conversations, newest first, and the one it names.
        const provider = url.searchParams.get('provider');
        const include = url.searchParams.get('include');
        const sessions = backend.snapshot().sessions;
        const candidates = sessions.filter(session => session.provider === provider && !session.isSubagent && !session.master && session.resumable)
          .sort((a, b) => Date.parse(sessionActivityAt(b)) - Date.parse(sessionActivityAt(a))).slice(0, RESUME_CANDIDATES);
        const named = include && !candidates.some(session => session.id === include) ? sessions.find(session => session.id === include) : undefined;
        return json(res, 200, { sessions: [...candidates, ...(named ? [named] : [])].map(publicSession) });
      }
      if (req.method === 'POST' && path === '/api/sessions') {
        const body = await readJson(req);
        const input = parseCreateSession(masterCall ? { ...body, modelRole: 'master.worker' } : body);
        if (!backend.createSession) return json(res, 503, { error: '새 세션을 생성할 수 없습니다.' });
        const result = await backend.createSession(input, startContext());
        issueOf(taskId => backend.todos?.issueSession?.(taskId, result.session.id));
        return json(res, 202, { ...result, session: publicSession(result.session) });
      }
      const compactionMatch = path.match(/^\/api\/sessions\/([^/]+)\/compaction(\/cancel)?$/);
      if (compactionMatch && (req.method === 'POST' || (req.method === 'GET' && !compactionMatch[2]))) {
        if (!backend.compaction) return json(res, 503, { error: '세션을 압축할 수 없습니다.' });
        if (req.method === 'GET') return json(res, 200, { compaction: await backend.compaction('get', compactionMatch[1]) });
        if (Object.keys(await readJson(req)).length) return json(res, 400, { error: '압축 요청의 본문은 비워 두세요.' });
        const compaction = await backend.compaction(compactionMatch[2] ? 'cancel' : 'start', compactionMatch[1]);
        return json(res, compactionMatch[2] ? 200 : 202, { compaction });
      }
      if (req.method === 'GET' && path === '/api/session-search') {
        // Agents have `sessions.search`, which answers in their own shape and with their own budget.
        if (agentAsking) return json(res, 403, { error: '화면의 대화 본문 검색은 소유자만 쓸 수 있습니다. 에이전트는 sessions.search를 쓰세요.' });
        if (!backend.sessionSearch) return json(res, 503, { error: '대화 본문을 검색할 수 없습니다.' });
        // The worker checks the values (page-search.ts).
        const given = (name: keyof SessionSearchRequest) => { const value = url.searchParams.get(name); return value === null ? {} : { [name]: name === 'days' ? Number(value) : value }; };
        return json(res, 200, await backend.sessionSearch({ query: url.searchParams.get('q') ?? '', ...given('days'), ...given('provider'), ...given('cwd'), ...given('cursor') }));
      }
      const detailMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'GET' && detailMatch) {
        const position = (name: string) => { const value = url.searchParams.get(name); return value === null ? undefined : Number(value); };
        const [before, after] = [position('before'), position('after')];
        const limit = Number(url.searchParams.get('limit') || 100);
        if ([before, after].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0)) || (before !== undefined && after !== undefined)
          || !Number.isInteger(limit) || limit < 1 || limit > 200) {
          return json(res, 400, { error: '올바르지 않은 페이지 요청입니다.' });
        }
        const detail = await backend.detail(detailMatch[1], before, limit, after);
        if (!detail) return json(res, 404, { error: '세션을 찾을 수 없습니다. 원본 기록이 이동되었을 수 있습니다.' });
        return json(res, 200, { ...withChatImages(detail), session: publicSession(detail.session) });
      }
      const titleMatch = path.match(/^\/api\/sessions\/([^/]+)\/title$/);
      if (req.method === 'POST' && titleMatch) {
        const title = normalizeSessionTitle((await readJson(req)).title);
        if (!backend.setTitle) return json(res, 503, { error: '제목을 저장할 수 없습니다.' });
        const session = await backend.setTitle(titleMatch[1], title);
        if (!session) return json(res, 404, { error: '세션을 찾을 수 없습니다. 원본 기록이 이동되었을 수 있습니다.' });
        return json(res, 200, { session: publicSession(session) });
      }
      const closedMatch = path.match(/^\/api\/sessions\/([^/]+)\/(close|reopen)$/);
      if (req.method === 'POST' && closedMatch) {
        await readJson(req);
        if (!backend.setClosed) return json(res, 503, { error: '세션 표시 상태를 저장할 수 없습니다.' });
        const session = await backend.setClosed(closedMatch[1], closedMatch[2] === 'close');
        if (!session) return json(res, 404, { error: '세션을 찾을 수 없습니다. 원본 기록이 이동되었을 수 있습니다.' });
        return json(res, 200, { session: publicSession(session) });
      }
      const acknowledgeMatch = path.match(/^\/api\/sessions\/([^/]+)\/acknowledge$/);
      if (req.method === 'POST' && acknowledgeMatch) {
        await readJson(req);
        if (!backend.acknowledgeOutcome) return json(res, 503, { error: '세션 상태를 저장할 수 없습니다.' });
        const session = await backend.acknowledgeOutcome(acknowledgeMatch[1]);
        if (!session) return json(res, 404, { error: '세션을 찾을 수 없습니다. 원본 기록이 이동되었을 수 있습니다.' });
        return json(res, 200, { session: publicSession(session) });
      }
      const messageMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'POST' && messageMatch) {
        const message = parseMessage(await readJson(req, ATTACHMENT_BODY_BYTES));
        let context = startContext();
        const heartbeatHeader = req.headers[MASTER_HEARTBEAT_HEADER.toLowerCase()];
        if (heartbeatHeader !== undefined) {
          if (!masterCall || typeof heartbeatHeader !== 'string' || Buffer.byteLength(heartbeatHeader) > 8192) throw new TowerError('forbidden', 'Heartbeat admission requires the authenticated master.');
          let heartbeat: HeartbeatAdmission;
          try { heartbeat = JSON.parse(heartbeatHeader); } catch { throw new TowerError('invalid', 'Invalid heartbeat admission.'); }
          context = { ...context, origin: { kind: 'agent' }, heartbeat };
        }
        const run = await backend.enqueue(messageMatch[1], message.prompt, message.attachments, context);
        return json(res, 202, { run });
      }
      // Provider request IDs are opaque and may contain an encoded slash.
      const approvalMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        const body = await readJson(req);
        const response = approvalResponse(body);
        if (response === undefined) return json(res, 400, { error: '승인 응답 형식이 올바르지 않습니다. 실행 내용은 변경할 수 없습니다.' });
        if (!backend.respondToApproval) return json(res, 503, { error: '이 실행기의 승인 요청을 처리할 수 없습니다.' });
        const run = await backend.respondToApproval(decodeURIComponent(approvalMatch[1]), decodeURIComponent(approvalMatch[2]), response);
        return json(res, 200, { run });
      }
      // The provider's reviewer said no: only the owner overrules it, never the master, an agent or a program on this computer.
      const deniedMatch = url.pathname.match(DENIED_RETRY_PATH);
      if (req.method === 'POST' && deniedMatch) {
        if (!ownerPage) return json(res, 403, { error: DENIED_RETRY_OWNER_ONLY });
        if (Object.keys(await readJson(req)).length) return json(res, 400, { error: '재시도 승인 요청의 본문은 비워 두세요.' });
        if (!backend.approveDenied) return json(res, 503, { error: '이 실행기의 승인 요청을 처리할 수 없습니다.' });
        return json(res, 200, { run: await backend.approveDenied(decodeURIComponent(deniedMatch[1]), decodeURIComponent(deniedMatch[2])) });
      }
      const steerMatch = path.match(/^\/api\/runs\/([^/]+)\/steer$/);
      if (req.method === 'POST' && steerMatch) {
        const body = await readJson(req);
        if (Object.keys(body).length) return json(res, 400, { error: '끼워넣기 요청의 내용은 변경할 수 없습니다.' });
        if (!backend.steerRun) return json(res, 503, { error: '이 실행기는 요청 끼워넣기를 지원하지 않습니다.' });
        return json(res, 200, { run: await backend.steerRun(decodeURIComponent(steerMatch[1])) });
      }
      const resumeMatch = path.match(/^\/api\/runs\/([^/]+)\/resume$/);
      if (req.method === 'POST' && resumeMatch) {
        await readJson(req);
        if (!backend.resumeRun) return json(res, 503, { error: '이 실행기는 한도 대기 작업을 지원하지 않습니다.' });
        return json(res, 200, { run: await backend.resumeRun(decodeURIComponent(resumeMatch[1])) });
      }
      const cancelMatch = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        await readJson(req);
        await backend.cancel(cancelMatch[1]);
        return json(res, 200, { ok: true });
      }
      const dismissMatch = path.match(/^\/api\/runs\/([^/]+)\/dismiss$/);
      if (req.method === 'POST' && dismissMatch) {
        await readJson(req);
        if (!backend.dismiss) return json(res, 503, { error: '실패 기록을 지울 수 없습니다.' });
        await backend.dismiss(dismissMatch[1]);
        return json(res, 200, { ok: true });
      }
      if (path.startsWith('/api/')) return json(res, 404, { error: 'API 경로를 찾을 수 없습니다.' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '허용되지 않은 요청입니다.' });
      const asset = await readWebAsset(clientDir, path);
      if (!asset) return json(res, 404, { error: '파일을 찾을 수 없습니다.' });
      res.setHeader('Content-Type', contentTypes[asset.extension] || 'application/octet-stream');
      // Build-hashed files never change. private keeps shared caches out; signed-out pages load them too.
      if (isBuildAsset(asset.name)) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('Vary', 'Accept-Encoding');
      const { body, encoding } = await staticCompression.body(asset.name, asset.content, acceptedEncoding(req.headers['accept-encoding']));
      if (encoding) res.setHeader('Content-Encoding', encoding);
      res.statusCode = 200;
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      const message = error instanceof Error ? error.message : '요청을 처리하지 못했습니다.';
      if (!res.headersSent) json(res, errorStatus(error), errorAnswer(error, message));
      else res.end();
    }
  });
  // A terminal tab's output, keys and sizes travel on one WebSocket, which takes none of the six connections a browser
  // allows one address (see terminal-socket.ts). It passes the same checks as the page's other requests.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_SOCKET_MESSAGE, perMessageDeflate: false });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node stops watching the socket's errors once it hands it here; a client resetting it before the upgrade is
    // accepted must not take the server down.
    socket.on('error', () => socket.destroy());
    const refuse = (status: number) => { socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    void (async () => {
      const { hosts, origins } = allowed();
      // A browser always names the page's origin on a WebSocket; one from any other page is refused.
      if (!req.headers.host || !hosts.has(req.headers.host) || !req.headers.origin || !origins.has(req.headers.origin) || req.headers['sec-fetch-site'] === 'cross-site') return refuse(403);
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const match = url.pathname.match(/^\/api\/(?:nodes\/([a-f0-9]{32})\/)?workspace\/terminals\/([0-9a-f-]{36})\/socket$/);
      if (!match || req.method !== 'GET') return refuse(404);
      const identity = await ownerIdentity(req);
      const sessionId = sessionCookie(req);
      if (!identity.local && !auth?.session(sessionId, identity.ip)) return refuse(401);
      let relay: TerminalRelay;
      if (match[1]) {
        if (!nodes?.known(match[1])) return refuse(404);
        const node = match[1];
        relay = nodeRelay(() => nodes.session(node));
      } else relay = localRelay(workspaceTerminals);
      sockets.handleUpgrade(req, socket, head, ws => {
        // A signed-out page loses its terminals too, like its other streams.
        // Cut off at once: a closing handshake would still deliver keys until the page answered it.
        if (!identity.local) trackStream(sessionId, ws, () => ws.terminate());
        serveTerminalSocket(ws, match[2], relay, tokenValid);
      });
    })().catch(() => { if (!socket.destroyed) refuse(500); });
  });
  // A large attachment for another computer can arrive slowly when the link to it is slow.
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  server.on('clientError', (_err, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
  const dispose = () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    workspaceTerminals.dispose();
    unsubscribeAuth?.();
    vault.close();
    for (const active of streams.values()) for (const close of active) close();
    streams.clear();
    unsubscribe();
    clearInterval(heartbeat);
    if (scheduled) clearTimeout(scheduled);
    stream.close();
    nodes?.off('change', nodeChanged);
    nodes?.off('removed', nodeRemoved);
    for (const feed of nodeStreams.values()) feed.release();
    nodeStreams.clear();
    nodeClients.clear();
    for (const client of clients) client.end();
    clients.clear();
  };
  server.on('close', dispose);
  return { server, dispose, token };
}
