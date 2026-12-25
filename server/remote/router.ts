import type { PermissionOverview } from '../../shared/permissions.js';
import { permissionProtected } from '../permissions/protection.js';
import { heartbeatRunProtected } from '../runs/continuations.js';
import type { AttachmentStore } from '../stores/attachments.js';
import type { AttachmentUploads } from '../stores/attachment-uploads.js';
import { chatImageReference, readChatImage, sendChatImage, withChatImages } from '../http/chat-images.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { Backend } from '../http/server.js';
import type { RequestContext } from '../http/request-context.js';
import { attachmentUploadRoute, approvalResponse, DENIED_RETRY_OWNER_ONLY, ATTACHMENT_BODY_BYTES, errorAnswer, errorStatus, httpError, parseAutoPrompt, parseCreateSession, parseMessage, readJson, UUID } from '../http/requests.js';
import { publicSnapshot } from '../http/public-snapshot.js';
import { SnapshotStream } from '../http/snapshot-stream.js';
import { SseClient } from '../http/sse-client.js';
import { normalizeSessionTitle } from '../stores/session-titles.js';
import { assertWorkspace, createWorkspaceDirectory, listWorkspaceTree, MAX_WORKSPACE_FILE_BYTES, openWorkspaceMedia, readWorkspaceFile, saveWorkspaceFile, wroteNothing, type WorkspaceMediaFile } from '../workspace-files.js';
import { editsInWorkspace, workspaceChanges, workspaceFileChange } from '../workspace-changes.js';
import { conversationEdits, withSubagents } from '../sessions/edited-files.js';
import type { WorkspaceTerminalBackend } from '../workspace-terminals.js';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AutoPromptJob, RunOrigin, Session } from '../../shared/types.js';
import type { RemoteExclusionStore } from './exclusions.js';
import { remoteJob, remoteJobVisible, remotePage, remoteRepository, remoteRun, remoteSession, remoteSessionIds, remoteSnapshot, type RemoteScope } from './visibility.js';
import type { RepositoryAction } from '../../shared/repositories.js';
import { FOLLOWED_OPERATIONS, isOperationName, OPERATIONS, REMOTE_PAGE_OPERATIONS } from '../../shared/api/operations.js';
import { DENIED_RETRY_PATH, HOST_TODO_HEADER, OWNER_PAGE_CHECKED, type RemoteAction, type RemoteChange } from '../../shared/link.js';
import { TowerError } from '../../shared/errors.js';
import { followedHostOrigin } from '../runs/origin.js';
import { sendStoredAttachment, sendWorkspaceMedia, sseSink, untilClosed } from '../http/sinks.js';

type Request = IncomingMessage | Http2ServerRequest;
// The HTTP/2 compatibility response offers the same calls as an HTTP/1 response.
type Reply = ServerResponse;
/** A paired controller, as its authenticated link identified it. */
export interface RemotePrincipal { controllerId: string }

export interface RemoteRouterOptions {
  attachmentStores?: { chat: AttachmentStore; auto: AttachmentStore };
  attachmentUploads?: AttachmentUploads;
  backend: Backend;
  exclusions: RemoteExclusionStore;
  /** This computer's shells; a controller opens and joins them in folders it can see. */
  terminals?: WorkspaceTerminalBackend;
  /** Mutating requests one controller may make per minute. */
  mutationsPerMinute?: number;
  /** Records what controllers change here, for this computer's owner. */
  audit?: { record(change: Omit<RemoteChange, 'at' | 'controller' | 'name'>, request?: string): void };
  /** The controlling Tower this computer follows now ("호스트 설정 따르기"): its pages manage this computer's permissions. */
  followedHost?: () => Promise<string | undefined>;
}

const NOT_FOUND = '찾을 수 없습니다.';
const FOLDER_NOT_FOUND = '작업 폴더를 찾을 수 없습니다.';
const notFound = () => httpError(404, NOT_FOUND);
const REQUEST_ID_HEADER = 'x-tower-request-id';

/**
 * Serves one machine's Tower to its paired controllers. Only the requests listed here exist for them; each
 * answers with remote views that leave out excluded folders and coordinator conversations. Local management
 * (accounts, pairing, the exclusion list) has no route here at all.
 */
export function createRemoteRouter({ attachmentStores, attachmentUploads, backend, exclusions, terminals, mutationsPerMinute = 60, audit, followedHost }: RemoteRouterOptions) {
  const streams = new Map<string, { stream: SnapshotStream; clients: Set<SseClient> }>();
  /** Terminal output streams to controllers; they end when the sharing list changes (the shells go on). */
  const downloads = new Map<string, Set<Reply>>();
  const shellStreams = new Set<Reply>();
  const rates = new Map<string, { count: number; at: number }>();
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  /** Resolves where every folder in the snapshot really is, so views are exact instead of hiding the unresolved. */
  const prepare = () => {
    const snapshot = backend.snapshot();
    const paths = [...snapshot.sessions.map(item => item.cwd), ...(snapshot.groups ?? []).map(item => item.cwd),
      ...(snapshot.autoPrompts ?? []).flatMap(item => [item.cwd, item.decision?.cwd].filter((path): path is string => Boolean(path))),
      ...(snapshot.repositories ?? []).flatMap(item => [item.cwd, item.root])];
    return exclusions.prepare(paths);
  };
  const publish = () => {
    if (scheduled || !streams.size) return;
    scheduled = setTimeout(() => {
      void prepare().catch(() => {}).then(() => {
        scheduled = undefined;
        for (const [controllerId, entry] of [...streams]) {
          // A view that cannot be built safely (for example while the worker is being replaced) ends that stream only.
          try { entry.stream.publish(); } catch { disconnect(controllerId); }
        }
      });
    }, 200);
  };
  const unsubscribe = backend.subscribe(publish);
  /** Counts the changes of the sharing list, one that can no longer be read included. */
  let listChanges = 0;
  // A frame built or queued under the old list must never go out: end every stream; controllers reconnect to a fresh view.
  const listChanged = () => {
    listChanges++;
    for (const id of [...streams.keys()]) disconnect(id);
    for (const active of downloads.values()) for (const res of active) res.destroy();
    downloads.clear();
    for (const res of [...shellStreams]) res.end();
    shellStreams.clear();
  };
  exclusions.on('change', listChanged);
  exclusions.on('resolved', publish);
  const heartbeat = setInterval(() => { for (const entry of streams.values()) for (const client of entry.clients) client.heartbeat(); }, 15_000);
  heartbeat.unref();
  // Folder locations are checked again from time to time, so a symlink pointed elsewhere is noticed without other activity.
  const recheck = setInterval(publish, 30_000);
  recheck.unref();
  /** Tracks an answer that a sharing-list change or disconnect must end; the returned call stops tracking it. */
  const holdDownload = (controllerId: string, res: Reply) => {
    const active = downloads.get(controllerId) ?? new Set<Reply>();
    active.add(res); downloads.set(controllerId, active);
    // A set that a list change already let go of is not this controller's current one.
    return () => { active.delete(res); if (!active.size && downloads.get(controllerId) === active) downloads.delete(controllerId); };
  };
  const disconnect = (controllerId: string) => {
    for (const res of downloads.get(controllerId) ?? []) res.destroy();
    downloads.delete(controllerId);
    const entry = streams.get(controllerId);
    if (!entry) return;
    streams.delete(controllerId);
    for (const client of entry.clients) client.end();
    entry.stream.close();
  };

  const scope = (): RemoteScope => {
    const coordinators = backend.coordinators?.();
    // A worker that cannot name its coordinator conversations cannot keep them private; serve nothing.
    if (!coordinators) throw Object.assign(httpError(503, '그 컴퓨터의 실행 작업자가 업데이트를 기다리고 있습니다. 잠시 후 다시 시도하세요.'), { disposition: 'not-admitted' });
    return { matcher: exclusions.matcher(), coordinators };
  };
  const view = (principal: RemotePrincipal) => remoteSnapshot(publicSnapshot(backend.snapshot()), scope(), principal.controllerId);
  const visibleSessions = (current: RemoteScope) => remoteSessionIds(backend.snapshot().sessions, current);
  const session = (id: string): Session => {
    const current = scope();
    const found = backend.session?.(id);
    if (!found || !visibleSessions(current).has(found.id)) throw notFound();
    return found;
  };
  /**
   * A decision about one conversation looks at its folders again now, not at an earlier look that a
   * re-pointed symlink could have made stale. Used before acting on it and again right before answering.
   */
  const confirm = async (id: string): Promise<Session> => {
    const found = session(id);
    const chain: string[] = [];
    for (let current: Session | undefined = found, depth = 0; current && depth < 32; current = current.parentId ? backend.session?.(current.parentId) : undefined, depth++) chain.push(current.cwd);
    await exclusions.prepare(chain, { fresh: true });
    return session(id);
  };
  const stillVisible = async (id: string) => { await prepare(); await confirm(id); };
  /** The same fresh look for an Auto Prompt job: every folder and conversation it touched. */
  const jobVisible = async (job: AutoPromptJob, principal: RemotePrincipal): Promise<RemoteScope | undefined> => {
    const sessions = [job.decision?.sessionId, job.sessionId].flatMap(id => { const found = id ? backend.session?.(id) : undefined; return found ? [found.cwd] : []; });
    await exclusions.prepare([job.cwd, job.decision?.cwd, ...sessions].filter((path): path is string => Boolean(path)), { fresh: true });
    const current = scope();
    return remoteJobVisible(job, current, visibleSessions(current), principal.controllerId) ? current : undefined;
  };
  const run = async (id: string) => {
    const current = scope();
    const snapshot = backend.snapshot();
    const found = snapshot.runs.find(item => item.id === id);
    if (!found || !remoteSessionIds(snapshot.sessions, current).has(found.sessionId)) throw notFound();
    await confirm(found.sessionId);
    return found;
  };
  const folderAllowed = async (cwd: string) => {
    if (!cwd.startsWith('/') || await exclusions.excludesNow(cwd)) throw httpError(404, FOLDER_NOT_FOUND);
  };
  /** Auto Prompt only takes folders Tower lists; to a controller, one it cannot see is simply not there. */
  const listedFolder = async (cwd: string) => {
    await folderAllowed(cwd);
    const view = remoteSnapshot(backend.snapshot(), scope());
    if (!view.sessions.some(item => item.cwd === cwd) && !view.groups?.some(item => item.cwd === cwd)) throw httpError(404, FOLDER_NOT_FOUND);
  };
  const context = (principal: RemotePrincipal, requestId?: string): RequestContext => ({ origin: { kind: 'owner', controllerId: principal.controllerId } satisfies RunOrigin, ...(requestId ? { requestId } : {}) });
  /** The controller's todo the work is for, when its issue master sent it (HOST_TODO_HEADER); the worker checks it. */
  const working = (principal: RemotePrincipal, req: Request, id: string): RequestContext => {
    const [assignment, todo] = String(req.headers[HOST_TODO_HEADER] ?? '').split(' ');
    return { ...context(principal, id), ...(assignment && todo ? { hostTodo: { assignment, todo } } : {}) };
  };
  const requestId = (req: Request) => {
    const value = req.headers[REQUEST_ID_HEADER];
    if (typeof value !== 'string' || !UUID.test(value)) throw httpError(400, '원격 요청에는 요청 ID가 필요합니다.');
    return value.toLowerCase();
  };
  const json = (res: Reply, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  /** A shell a controller may use: one Tower knows the folder and opener of, in a folder shared right now. */
  const shell = async (id: string) => {
    const found = (await terminals?.list?.())?.find(item => item.id === id && !item.exited);
    if (!found || await exclusions.excludesNow(found.cwd)) throw httpError(404, '터미널을 찾을 수 없습니다. 새 터미널을 여세요.');
    return found;
  };
  /** A path inside a shared folder that is not itself in an excluded folder. */
  const sharedPath = async (cwd: unknown, path: unknown) => {
    if (typeof cwd !== 'string') throw httpError(404, FOLDER_NOT_FOUND);
    await listedFolder(cwd);
    if (typeof path === 'string' && path && await exclusions.excludesNow(join(cwd, path))) throw httpError(404, '파일을 찾을 수 없습니다.');
    return cwd;
  };
  /**
   * Sends an answer whose every entry was judged by the sharing list as it is when it goes out: built again when the list
   * changed meanwhile, since an entry looked at before the change may be private now.
   */
  const answerUnderOneList = async (res: Reply, build: () => Promise<unknown>): Promise<void> => {
    for (;;) {
      const before = listChanges;
      const answer = await build();
      if (listChanges === before) return json(res, 200, answer);
    }
  };
  /** Whether paths inside a shared folder are shared too, as the list stands now; each folder on the way is resolved once. */
  const sharedInside = (cwd: string) => {
    const folders = new Map<string, Promise<(name: string) => boolean>>();
    return async (path: string) => {
      const at = join(cwd, path), folder = dirname(at);
      if (!folders.has(folder)) folders.set(folder, exclusions.entriesOf(folder));
      return !(await folders.get(folder)!)(basename(at));
    };
  };
  const limit = (principal: RemotePrincipal) => {
    const now = Date.now();
    const rate = rates.get(principal.controllerId);
    if (!rate || now - rate.at > 60_000) rates.set(principal.controllerId, { count: 1, at: now });
    else if (++rate.count > mutationsPerMinute) throw httpError(429, '요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  };

  const events = (req: Request, res: Reply, principal: RemotePrincipal, patches: boolean) => {
    scope();
    let entry = streams.get(principal.controllerId);
    if (!entry) {
      entry = { stream: new SnapshotStream(() => view(principal)), clients: new Set() };
      streams.set(principal.controllerId, entry);
    }
    const current = entry;
    if (current.clients.size >= 8) throw httpError(503, '열린 원격 연결이 너무 많습니다.');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const client = new SseClient(res, () => {
      current.clients.delete(client);
      current.stream.detach(client);
      if (!current.clients.size && streams.get(principal.controllerId) === current) streams.delete(principal.controllerId);
    });
    current.clients.add(client);
    current.stream.attach(client, patches, 'retry: 2000\n\n');
    req.once('close', () => client.end());
  };

  /**
   * A conversation in the record: by id and where it works. Its title is its first message unless it was named,
   * so it is looked up as the record is read, never stored.
   */
  const about = (session: Session | undefined) => session ? { session: session.id, target: session.cwd } : {};
  /** The trigger a change was about, by name when the answer or the request names it. */
  const triggerName = (body: Record<string, unknown>, result: unknown) => {
    const answered = (result as { trigger?: { name?: unknown }; event?: { triggerName?: unknown } } | undefined);
    const name = answered?.trigger?.name ?? answered?.event?.triggerName ?? (body.trigger as { name?: unknown } | undefined)?.name ?? body.id;
    return typeof name === 'string' ? name.slice(0, 200) : undefined;
  };
  /** What was done to a trigger, in the words of its own change history. */
  const triggerChange = (operation: string, body: Record<string, unknown>) => operation === 'triggers.setEnabled' ? (body.enabled ? 'enable' : 'disable') : operation.slice('triggers.'.length);
  /** How an approval was answered; never what was answered. */
  const answerKind = (response: NonNullable<ReturnType<typeof approvalResponse>>) => typeof response === 'string' ? response : 'answers' in response ? 'answers' : response.action;
  /** `request` names the request when it is not the X-Tower-Request-Id sent with it: what is done once is recorded once. */
  type Note = (action: RemoteAction, fields?: Pick<RemoteChange, 'target' | 'detail' | 'session'>, request?: string) => void;
  // `note` records a change as soon as it is made, before the answer is judged for the controller: a change made
  // stays in the record even when what it touched stopped being shared meanwhile.
  const route = async (req: Request, res: Reply, principal: RemotePrincipal, url: URL, note: Note): Promise<void> => {
    const path = decodeURIComponent(url.pathname);
    const method = req.method;
    if (method === 'GET' && path === '/api/snapshot') return json(res, 200, view(principal));
    if (method === 'GET' && path === '/api/events') return events(req, res, principal, url.searchParams.get('patch') === '1');
    const protection = path.match(/^\/api\/sessions\/([^/]+)\/heartbeat-protection$/);
    if (method === 'GET' && protection) {
      const found = await confirm(protection[1]);
      if (!backend.api) throw httpError(503, '세션 보호 상태를 확인할 수 없습니다.');
      // A narrow local read after sharing admission: no rule, reason or request is exposed to the controller.
      const overview = await backend.api('permissions.overview', { cwd: found.cwd }) as PermissionOverview;
      if (!overview || !Array.isArray(overview.requests) || overview.lost) throw httpError(503, '세션 보호 상태를 확인할 수 없습니다.');
      const turns = backend.snapshot().runs.filter(run => run.sessionId === found.id);
      const latest = [...turns].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      const protectedState = heartbeatRunProtected(turns, latest) || turns.some(run => (run.status === 'running' || run.status === 'queued') && Boolean(run.approvals?.length)) || permissionProtected(overview.requests, [found.id]);
      await stillVisible(found.id);
      return json(res, 200, { protected: protectedState });
    }
    const detail = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (method === 'GET' && detail) {
      const found = await confirm(detail[1]);
      const position = (name: string) => { const value = url.searchParams.get(name); return value === null ? undefined : Number(value); };
      const [before, after] = [position('before'), position('after')];
      const pageSize = Number(url.searchParams.get('limit') || 100);
      if ([before, after].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0)) || (before !== undefined && after !== undefined) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw httpError(400, '올바르지 않은 페이지 요청입니다.');
      const page = await backend.detail(found.id, before, pageSize, after);
      if (!page) throw notFound();
      await stillVisible(found.id);
      return json(res, 200, remotePage(withChatImages({ ...page, session: found })));
    }
    const chatImage = path.match(/^\/api\/chat-images\/([^/]+)$/);
    if ((method === 'GET' || method === 'HEAD') && chatImage) {
      const ref = chatImageReference(chatImage[1]);
      const found = await confirm(ref.sessionId);
      const image = await readChatImage(found, ref.path);
      await exclusions.prepare([ref.path, image.path], { fresh: true });
      await stillVisible(found.id);
      if (scope().matcher.excludes(ref.path) || scope().matcher.excludes(image.path)) throw notFound();
      return sendChatImage(res, image, method === 'HEAD');
    }
    if (await attachmentUploadRoute(req, res, url, attachmentUploads, principal.controllerId, async target => {
      if (target.kind === 'chat') return { ...target, sessionId: (await confirm(target.sessionId)).id };
      return target;
    }, () => limit(principal))) return;
    const attachment = path.match(/^\/api\/attachments\/([^/]+)$/);
    if ((method === 'GET' || method === 'HEAD') && attachment) {
      if (!attachmentStores) throw notFound();
      const release = holdDownload(principal.controllerId, res);
      try { return await sendStoredAttachment(res, attachmentStores.chat, attachment[1], method === 'HEAD', async id => { await confirm(id); }); }
      finally { release(); }
    }
    // Workspace answers are checked against the sharing list again once they are ready: it may have changed
    // while a folder or file was being read.
    if (method === 'GET' && path === '/api/workspace/tree') {
      const at = url.searchParams.get('path') ?? '';
      const cwd = await sharedPath(url.searchParams.get('cwd'), at);
      const hidden = await exclusions.entriesOf(join(cwd, at));
      // Excluded folders inside a shared one are left out of its listing, and do not count toward its limit.
      const listed = await listWorkspaceTree(cwd, at, backend.snapshot(), entry => !hidden(basename(entry)));
      await sharedPath(cwd, at);
      const now = await exclusions.entriesOf(join(cwd, at));
      return json(res, 200, { entries: listed.entries.filter(entry => !now(entry.name)) });
    }
    if (method === 'GET' && path === '/api/workspace/file') {
      const cwd = await sharedPath(url.searchParams.get('cwd'), url.searchParams.get('path'));
      const file = await readWorkspaceFile(cwd, url.searchParams.get('path'), backend.snapshot());
      await sharedPath(cwd, url.searchParams.get('path'));
      return json(res, 200, file);
    }
    if (method === 'GET' && path === '/api/workspace/changes') {
      const signal = untilClosed(res);
      return answerUnderOneList(res, async () => {
        const cwd = await sharedPath(url.searchParams.get('cwd'), '');
        // A changed file in an excluded folder is left out before the list is cut, as in a folder's listing.
        const changes = await workspaceChanges(cwd, backend.snapshot(), { include: sharedInside(cwd), signal });
        await sharedPath(cwd, '');
        return changes;
      });
    }
    if (method === 'GET' && path === '/api/workspace/changes/file') {
      const at = url.searchParams.get('path'), from = url.searchParams.get('from'), signal = untilClosed(res);
      return answerUnderOneList(res, async () => {
        const cwd = await sharedPath(url.searchParams.get('cwd'), at);
        await sharedPath(cwd, from);
        const change = await workspaceFileChange(cwd, { path: at, from, base: url.searchParams.get('base') }, backend.snapshot(), { signal });
        await sharedPath(cwd, at);
        await sharedPath(cwd, from);
        return change;
      });
    }
    if (method === 'GET' && path === '/api/workspace/changes/edited') {
      const signal = untilClosed(res);
      return answerUnderOneList(res, async () => {
        const cwd = await sharedPath(url.searchParams.get('cwd'), '');
        const found = await confirm(url.searchParams.get('session') ?? '');
        const visible = visibleSessions(scope());
        const conversation = withSubagents(backend.snapshot().sessions, found.id).filter(item => visible.has(item.id));
        const edits = await editsInWorkspace(cwd, await conversationEdits(conversation, backend.detail, { signal }), backend.snapshot());
        const shared = sharedInside(cwd), paths: string[] = [];
        for (const item of edits.paths) if (await shared(item)) paths.push(item);
        await stillVisible(found.id);
        await sharedPath(cwd, '');
        return { ...edits, paths };
      });
    }
    if ((method === 'GET' || method === 'HEAD') && path === '/api/workspace/media') {
      // Held from the start, so a sharing-list change or disconnect while the file is checked or opened ends it too.
      const release = holdDownload(principal.controllerId, res);
      let media: WorkspaceMediaFile | undefined;
      try {
        const cwd = await sharedPath(url.searchParams.get('cwd'), url.searchParams.get('path'));
        media = await openWorkspaceMedia(cwd, url.searchParams.get('path'), backend.snapshot());
        await sharedPath(cwd, url.searchParams.get('path'));
        const sending = media;
        media = undefined;
        return await sendWorkspaceMedia(res, sending, req.headers.range, method === 'HEAD');
      } finally {
        await media?.handle.close();
        release();
      }
    }
    const terminal = path.match(/^\/api\/workspace\/terminals\/([0-9a-f-]{36})\/(events|input|resize|close)$/);
    if (method === 'GET' && path === '/api/workspace/terminals/all') {
      // The shells of this computer in folders it shares; `hidden` counts the others, which also count against its limit.
      const shells = ((await terminals?.list?.()) ?? []).filter(item => !item.exited);
      // Shells keep their folder with links resolved; the folders Tower lists are compared the same way.
      const view = remoteSnapshot(backend.snapshot(), scope());
      const shared = new Set(await Promise.all([...new Set([...view.sessions.map(item => item.cwd), ...(view.groups ?? []).map(item => item.cwd)])]
        .filter(cwd => cwd.startsWith('/')).map(cwd => realpath(cwd).catch(() => cwd))));
      const listed = [];
      for (const item of shells) if (shared.has(item.cwd) && !await exclusions.excludesNow(item.cwd)) listed.push(item);
      return json(res, 200, { terminals: listed.map(item => ({ id: item.id, cwd: item.cwd, openedAt: item.openedAt,
        origin: item.opener === principal.controllerId ? 'self' : item.opener === 'local' ? 'computer' : 'controller' })), hidden: shells.length - listed.length });
    }
    if (method === 'GET' && path === '/api/workspace/terminals') {
      const cwd = await sharedPath(url.searchParams.get('cwd'), '');
      const root = await realpath(cwd).catch(() => cwd);
      const shells = (await terminals?.list?.()) ?? [];
      await sharedPath(cwd, '');
      // Another controller is not named: which computers control this one is not a controller's business.
      return json(res, 200, { terminals: shells.filter(item => item.cwd === root && !item.exited).map(item => ({ id: item.id, openedAt: item.openedAt,
        origin: item.opener === principal.controllerId ? 'self' : item.opener === 'local' ? 'computer' : 'controller' })) });
    }
    if (method === 'GET' && terminal?.[2] === 'events') {
      if (!terminals) throw notFound();
      const cursor = req.headers['last-event-id'];
      if (Array.isArray(cursor)) throw httpError(400, '터미널 출력 위치가 올바르지 않습니다.');
      // Registered before the check, so a change to the sharing list from here on ends this stream.
      shellStreams.add(res);
      res.once('close', () => shellStreams.delete(res));
      await shell(terminal[1]);
      await terminals.attach(terminal[1], sseSink(res), cursor);
      return;
    }
    const autoPrompt = path.match(/^\/api\/auto-prompts\/([a-f\d-]+)(\/cancel)?$/i);
    if (method === 'GET' && autoPrompt && !autoPrompt[2] && UUID.test(autoPrompt[1])) {
      const job = backend.getAutoPrompt?.(autoPrompt[1]);
      const current = job && await jobVisible(job, principal);
      if (!job || !current) throw notFound();
      return json(res, 200, { job: remoteJob(job, principal.controllerId, current.matcher.revision) });
    }
    const compaction = path.match(/^\/api\/sessions\/([^/]+)\/compaction(\/cancel)?$/);
    if (method === 'GET' && compaction && !compaction[2]) {
      const found = await confirm(compaction[1]);
      if (!backend.compaction) throw notFound();
      const job = await backend.compaction('get', found.id);
      await stillVisible(found.id);
      return json(res, 200, { compaction: job });
    }
    if (method !== 'POST') throw notFound();
    // Tower operations a controlling computer may use; the worker answers with only what this computer shares. The
    // permission operations exist only for the controlling Tower this computer follows (the worker checks it again).
    const operation = path.match(/^\/api\/v1\/([a-z][a-zA-Z]*\.[a-zA-Z]+)$/)?.[1];
    if (operation) {
      const followed = FOLLOWED_OPERATIONS.has(operation) && followedHostOrigin(principal, await followedHost?.());
      if (!(REMOTE_PAGE_OPERATIONS.has(operation) || followed) || !backend.api) throw notFound();
      const write = isOperationName(operation) && OPERATIONS[operation].write;
      if (write) limit(principal);
      const body = await readJson(req, 1_000_000);
      // Tower's operations answer in words meant for whoever asked; an unexpected failure is not described. A refusal of
      // something done only here is not a refused link (a controller reads 401 and 403 from here that way), so it is
      // sent as a conflict.
      let result: unknown;
      try { result = await backend.api(operation, body, context(principal, write ? requestId(req) : undefined)); }
      catch (error) {
        const status = errorStatus(error);
        // Tower's own refusal keeps its message and disposition; another error is marked as before.
        if (status === 403 && error instanceof TowerError) throw Object.assign(new TowerError('conflict', error.message, { cause: error, ...(error.disposition ? { disposition: error.disposition } : {}) }), { shown: true });
        throw Object.assign(error as Error, status === 403 ? { statusCode: 409 } : {}, { shown: status !== 500 });
      }
      if (write && operation.startsWith('triggers.')) note('trigger', { target: triggerName(body, result), detail: triggerChange(operation, body) });
      return json(res, 200, { result });
    }
    // Keystrokes have their own per-shell budget.
    if (terminal?.[2] === 'input' || terminal?.[2] === 'resize') {
      if (!terminals) throw notFound();
      await shell(terminal[1]);
      const body = await readJson(req);
      if (terminal[2] === 'input') { if (Object.keys(body).some(key => key !== 'data')) throw httpError(400, '터미널 요청 형식이 올바르지 않습니다.'); await terminals.input(terminal[1], body.data); }
      else { if (Object.keys(body).some(key => key !== 'cols' && key !== 'rows')) throw httpError(400, '터미널 요청 형식이 올바르지 않습니다.'); await terminals.resize(terminal[1], body.cols, body.rows); }
      return json(res, 200, { ok: true });
    }
    limit(principal);
    if (terminal?.[2] === 'close') {
      if (!terminals) throw notFound();
      const { cwd } = await shell(terminal[1]);
      if (Object.keys(await readJson(req)).length) throw httpError(400, '터미널 요청 형식이 올바르지 않습니다.');
      await terminals.close(terminal[1]);
      note('terminal-close', { target: cwd });
      return json(res, 200, { ok: true });
    }
    if (path === '/api/workspace/terminals') {
      if (!terminals?.list) throw notFound();
      const body = await readJson(req);
      if (Object.keys(body).some(key => !['cwd', 'cols', 'rows'].includes(key))) throw httpError(400, '폴더와 터미널 크기만 지정할 수 있습니다.');
      const id = requestId(req);
      const cwd = await sharedPath(body.cwd, '');
      // A shell a controller opens must be one every controller can find and this computer can close.
      if (await terminals.list() === undefined) throw Object.assign(httpError(503, '그 컴퓨터의 터미널 호스트가 이전 버전이라 여기서 터미널을 열 수 없습니다. 그 컴퓨터에서 열린 터미널이 모두 닫히면 새 버전으로 바뀝니다.'), { disposition: 'not-admitted' });
      const root = await assertWorkspace(cwd, backend.snapshot());
      const opened = await terminals.create(root, body.cols, body.rows, { opener: principal.controllerId, requestId: id });
      note('terminal-open', { target: root });
      return json(res, 200, opened);
    }
    if (path === '/api/workspace/file') {
      const body = await readJson(req, 6 * MAX_WORKSPACE_FILE_BYTES + 16 * 1024);
      await sharedPath(body.cwd, body.path);
      const saved = await saveWorkspaceFile(body, backend.snapshot());
      // A save sent again finds its content already there: nothing changed this time.
      if (!wroteNothing(saved)) note('file', { target: join(body.cwd as string, saved.path) });
      return json(res, 200, saved);
    }
    if (path === '/api/workspace/directory') {
      const body = await readJson(req);
      const cwd = await sharedPath(body.cwd, body.path);
      // A folder made by a request sent again after its answer was lost is already there: that is success.
      try { const made = await createWorkspaceDirectory(body, backend.snapshot()); note('directory', { target: join(cwd, made.path) }); return json(res, 200, made); }
      catch (error) {
        if (errorStatus(error) === 409 && typeof body.path === 'string' && await stat(join(cwd, body.path)).then(info => info.isDirectory(), () => false)) return json(res, 200, { path: body.path });
        throw error;
      }
    }
    if (path === '/api/sessions') {
      const input = parseCreateSession(await readJson(req));
      const id = requestId(req);
      await folderAllowed(input.cwd);
      if (!backend.createSession) throw httpError(503, '새 세션을 생성할 수 없습니다.');
      const result = await backend.createSession(input, working(principal, req, id));
      note('session', about(result.session));
      // A retry answers with what the first request made; that must still be shared.
      if (await exclusions.excludesNow(result.session.cwd)) throw notFound();
      return json(res, 202, { session: remoteSession(result.session), run: remoteRun(result.run) });
    }
    const message = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (message) {
      const found = await confirm(message[1]);
      const body = parseMessage(await readJson(req, ATTACHMENT_BODY_BYTES));
      const admitted = working(principal, req, requestId(req));
      // This marker only reduces authority: an automated correction is never an owner instruction.
      if (req.headers['x-tower-heartbeat-corrective'] === '1') admitted.origin = { kind: 'agent', controllerId: principal.controllerId };
      const created = await backend.enqueue(found.id, body.prompt, body.attachments, admitted);
      note('message', about(found));
      await stillVisible(found.id);
      return json(res, 202, { run: remoteRun(created) });
    }
    const title = path.match(/^\/api\/sessions\/([^/]+)\/title$/);
    if (title) {
      const found = await confirm(title[1]);
      const value = normalizeSessionTitle((await readJson(req)).title);
      if (!backend.setTitle) throw httpError(503, '제목을 저장할 수 없습니다.');
      const updated = await backend.setTitle(found.id, value);
      if (!updated) throw notFound();
      note('title', about(updated));
      await stillVisible(found.id);
      return json(res, 200, { session: remoteSession(updated) });
    }
    const closed = path.match(/^\/api\/sessions\/([^/]+)\/(close|reopen)$/);
    if (closed) {
      const found = await confirm(closed[1]);
      await readJson(req);
      if (!backend.setClosed) throw httpError(503, '세션 표시 상태를 저장할 수 없습니다.');
      const updated = await backend.setClosed(found.id, closed[2] === 'close');
      if (!updated) throw notFound();
      note(closed[2] === 'close' ? 'close' : 'reopen', about(updated));
      await stillVisible(found.id);
      return json(res, 200, { session: remoteSession(updated) });
    }
    if (compaction) {
      const found = await confirm(compaction[1]);
      if (Object.keys(await readJson(req)).length) throw httpError(400, '압축 요청의 본문은 비워 두세요.');
      if (!backend.compaction) throw httpError(503, '세션을 압축할 수 없습니다.');
      if (compaction[2]) {
        const job = await backend.compaction('cancel', found.id, context(principal));
        note('compact-cancel', about(found));
        return json(res, 200, { compaction: job });
      }
      // The new session opens in the conversation's folder, which must still be shared; the worker looks again before creating it.
      await folderAllowed(found.cwd);
      const job = await backend.compaction('start', found.id, context(principal, requestId(req)));
      note('compact', about(found));
      await stillVisible(found.id);
      return json(res, 202, { compaction: job });
    }
    const acknowledge = path.match(/^\/api\/sessions\/([^/]+)\/acknowledge$/);
    if (acknowledge) {
      const found = await confirm(acknowledge[1]);
      await readJson(req);
      if (!backend.acknowledgeOutcome) throw httpError(503, '세션 상태를 저장할 수 없습니다.');
      const updated = await backend.acknowledgeOutcome(found.id);
      if (!updated) throw notFound();
      note('acknowledge', about(updated));
      await stillVisible(found.id);
      return json(res, 200, { session: remoteSession(updated) });
    }
    const approval = url.pathname.match(/^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/);
    if (approval) {
      const found = await run(decodeURIComponent(approval[1]));
      const response = approvalResponse(await readJson(req));
      if (response === undefined) throw httpError(400, '승인 응답 형식이 올바르지 않습니다. 실행 내용은 변경할 수 없습니다.');
      if (!backend.respondToApproval) throw httpError(503, '이 실행기의 승인 요청을 처리할 수 없습니다.');
      const answered = await backend.respondToApproval(found.id, decodeURIComponent(approval[2]), response);
      note('approval', { ...about(backend.session?.(found.sessionId)), detail: answerKind(response) });
      await stillVisible(found.sessionId);
      return json(res, 200, { run: remoteRun(answered) });
    }
    const denied = url.pathname.match(DENIED_RETRY_PATH);
    if (denied) {
      // The controller marks what its owner's own page asked; without the mark it may be an agent there.
      if (req.headers[OWNER_PAGE_CHECKED] !== '1') throw httpError(403, DENIED_RETRY_OWNER_ONLY);
      const found = await run(decodeURIComponent(denied[1]));
      if (Object.keys(await readJson(req)).length) throw httpError(400, '재시도 승인 요청의 본문은 비워 두세요.');
      if (!backend.approveDenied) throw httpError(503, '이 실행기의 승인 요청을 처리할 수 없습니다.');
      const answered = await backend.approveDenied(found.id, decodeURIComponent(denied[2]));
      note('approval', { ...about(backend.session?.(found.sessionId)), detail: 'retry' });
      await stillVisible(found.sessionId);
      return json(res, 200, { run: remoteRun(answered) });
    }
    const runAction = path.match(/^\/api\/runs\/([^/]+)\/(steer|resume|cancel|dismiss)$/);
    if (runAction) {
      const found = await run(runAction[1]);
      const body = await readJson(req);
      if (runAction[2] === 'steer') {
        // The only thing a controller may add is the one turn it judged the message against.
        const keys = Object.keys(body);
        if (keys.some(key => key !== 'targetRunId') || (keys.length && (typeof body.targetRunId !== 'string' || !body.targetRunId))) throw httpError(400, '끼워넣기 요청의 내용은 변경할 수 없습니다.');
        if (!backend.steerRun) throw httpError(503, '이 실행기는 요청 끼워넣기를 지원하지 않습니다.');
        const steered = await backend.steerRun(found.id, keys.length ? { targetRunId: body.targetRunId as string } : undefined);
        note('steer', about(backend.session?.(found.sessionId)));
        await stillVisible(found.sessionId);
        return json(res, 200, { run: remoteRun(steered) });
      }
      if (runAction[2] === 'resume') {
        if (!backend.resumeRun) throw httpError(503, '이 실행기는 한도 대기 작업을 지원하지 않습니다.');
        const resumed = await backend.resumeRun(found.id);
        note('resume', about(backend.session?.(found.sessionId)));
        await stillVisible(found.sessionId);
        return json(res, 200, { run: remoteRun(resumed) });
      }
      if (runAction[2] === 'cancel') { await backend.cancel(found.id); note('cancel', about(backend.session?.(found.sessionId))); return json(res, 200, { ok: true }); }
      if (!backend.dismiss) throw httpError(503, '실패 기록을 지울 수 없습니다.');
      await backend.dismiss(found.id);
      note('dismiss', about(backend.session?.(found.sessionId)));
      return json(res, 200, { ok: true });
    }
    if (path === '/api/auto-prompts') {
      const request = parseAutoPrompt(await readJson(req, ATTACHMENT_BODY_BYTES));
      if (request.cwd) await listedFolder(request.cwd);
      if (!backend.startAutoPrompt) throw httpError(503, 'Auto Prompt를 현재 사용할 수 없습니다.');
      const job = await backend.startAutoPrompt(request, working(principal, req, request.requestId.toLowerCase()));
      note('auto-prompt', { target: job.cwd ?? job.decision?.cwd }, request.requestId.toLowerCase());
      // A retry of a finished request answers with that job; it is shown only while everything it touched is shared.
      const current = await jobVisible(job, principal);
      if (!current) throw notFound();
      return json(res, 202, { job: remoteJob(job, principal.controllerId, current.matcher.revision) });
    }
    if (autoPrompt && autoPrompt[2] && UUID.test(autoPrompt[1])) {
      if (Object.keys(await readJson(req)).length) throw httpError(400, '취소 요청 본문은 비워 두세요.');
      const job = backend.getAutoPrompt?.(autoPrompt[1]);
      if (!job || !await jobVisible(job, principal)) throw notFound();
      if (!backend.cancelAutoPrompt) throw httpError(503, 'Auto Prompt를 현재 사용할 수 없습니다.');
      const cancelled = await backend.cancelAutoPrompt(job.id);
      note('auto-prompt-cancel', { target: cancelled.cwd ?? cancelled.decision?.cwd }, `cancel:${job.id}`);
      const after = await jobVisible(cancelled, principal);
      if (!after) throw notFound();
      return json(res, 200, { job: remoteJob(cancelled, principal.controllerId, after.matcher.revision) });
    }
    if (path === '/api/repositories') {
      const body = await readJson(req, 8192);
      if (typeof body.cwd !== 'string' || !['pull', 'push', 'refresh'].includes(body.action as string) || Object.keys(body).some(key => key !== 'cwd' && key !== 'action')) throw httpError(400, '프로젝트 폴더와 작업(pull, push, refresh)을 지정하세요.');
      await folderAllowed(body.cwd);
      // A pull or push changes the whole repository, so its root must be known and shared before anything runs.
      const known = backend.snapshot().repositories?.find(item => item.cwd === body.cwd);
      if (body.action !== 'refresh' && (!known || await exclusions.excludesNow(known.root))) throw httpError(404, FOLDER_NOT_FOUND);
      if (!backend.repositoryAction) throw httpError(503, 'Git 상태를 확인할 수 없습니다.');
      const status = await backend.repositoryAction(body.cwd, body.action as RepositoryAction);
      // A pull or push that failed is answered, not thrown, and changed nothing.
      const done = status.lastAction;
      if (done && body.action !== 'refresh' && done.kind === body.action && done.ok) note('repository', { target: body.cwd, detail: done.kind });
      // The repository can reach beyond the folder asked about; its root must be shared too.
      if (await exclusions.excludesNow(status.root)) throw httpError(404, FOLDER_NOT_FOUND);
      return json(res, 200, { repository: remoteRepository(status) });
    }
    if (path === '/api/groups') {
      // Pins and screen hiding belong to whoever is looking; a controller keeps its own. Only the name is shared.
      const body = await readJson(req);
      if (Object.keys(body).some(key => key !== 'cwd' && key !== 'title') || typeof body.cwd !== 'string' || body.title === undefined) throw httpError(400, '폴더 이름만 바꿀 수 있습니다.');
      await folderAllowed(body.cwd);
      if (!backend.setGroup) throw httpError(503, '폴더 그룹을 저장할 수 없습니다.');
      const group = await backend.setGroup({ cwd: body.cwd, title: normalizeSessionTitle(body.title) });
      note('folder-name', { target: group.cwd });
      return json(res, 200, { group: { cwd: group.cwd, title: group.title, pinned: group.pinned } });
    }
    throw notFound();
  };

  return {
    async handle(req: Request, response: ServerResponse | Http2ServerResponse, principal: RemotePrincipal): Promise<void> {
      const res = response as Reply;
      try {
        await prepare();
        // A request sent again carries the same ID, and is recorded once.
        const sent = req.headers[REQUEST_ID_HEADER];
        const request = typeof sent === 'string' && UUID.test(sent) ? sent.toLowerCase() : undefined;
        await route(req, res, principal, new URL(req.url || '/', 'http://remote.invalid'), (action, fields = {}, named = request) => {
          audit?.record({ controllerId: principal.controllerId, action, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) }, named);
        });
      } catch (error) {
        const status = errorStatus(error);
        const message = error instanceof Error && (status < 500 || status === 503 || status === 507 || (error as { shown?: boolean }).shown) ? error.message : '요청을 처리하지 못했습니다.';
        if (!res.headersSent) json(res, status, errorAnswer(error, message));
        else res.end();
      }
    },
    /** Ends every stream a controller holds, such as when its link closes. */
    disconnect,
    dispose(): void {
      unsubscribe();
      exclusions.off('change', listChanged);
      exclusions.off('resolved', publish);
      clearInterval(heartbeat);
      clearInterval(recheck);
      if (scheduled) clearTimeout(scheduled);
      for (const id of [...streams.keys()]) disconnect(id);
      for (const active of downloads.values()) for (const res of active) res.destroy();
      downloads.clear();
      for (const res of shellStreams) res.end();
      shellStreams.clear();
    },
  };
}
export type RemoteRouter = ReturnType<typeof createRemoteRouter>;
