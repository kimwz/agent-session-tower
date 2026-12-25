import type { AutoPromptJob, ProjectGroup, Run, Session, SessionDetail, Snapshot } from '../../../shared/types';
import type { RepositoryStatus } from '../../../shared/repositories';

/*
 * Items of a joined computer keep their own ids on that computer. In this page they are named by the computer
 * too, `@<node>/<id>`, so two computers with the same folder or session id never meet in one list, one canvas
 * frame or one saved preference. Everything of this computer keeps its plain id, as before.
 */
const SCOPED = /^@([a-f0-9]{32})\/([\s\S]+)$/;

export function scopedId(node: string | undefined, id: string): string { return node ? `@${node}/${id}` : id; }
export function splitScopedId(value: string): { node?: string; id: string } {
  const match = SCOPED.exec(value);
  return match ? { node: match[1], id: match[2] } : { id: value };
}
export const nodeOf = (value: string | undefined): string | undefined => value ? SCOPED.exec(value)?.[1] : undefined;
/** The id or folder as that computer knows it. */
export const localPart = (value: string): string => splitScopedId(value).id;

/** A path of this Tower's API that reaches `node` through its link, or this computer when there is none. */
export function nodePath(node: string | undefined, path: string): string {
  return node ? `/api/nodes/${node}/${path.slice('/api/'.length)}` : path;
}
/** The API path for something named by a scoped id: `build` receives the id that computer knows. */
export function pathFor(scoped: string, build: (id: string) => string): string {
  const { node, id } = splitScopedId(scoped);
  return nodePath(node, build(id));
}

/** A workspace API path for a folder named by a scoped key: the folder's own computer, with its own path. */
export function workspacePath(cwd: string, path: string, query: Record<string, string> = {}): string {
  const { node, id } = splitScopedId(cwd);
  return `${nodePath(node, path)}?${new URLSearchParams({ cwd: id, ...query })}`;
}

/** A time-ordered UUID, which names a request that must not run twice; another computer requires one. */
export function requestId(now = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let time = now;
  for (let index = 5; index >= 0; index--) { bytes[index] = time % 256; time = Math.floor(time / 256); }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** When `id` was made. */
export const requestIssuedAt = (id: string): number => Number.parseInt(id.replace('-', '').slice(0, 12), 16);
/** A request whose outcome is not known yet: its ID, and the fingerprint of the body it was sent with. */
export interface PendingRequest { id: string; body: string }
const attempts = new Map<string, PendingRequest & { uncertain?: true }>();
const attemptKey = (node: string | undefined, key: string) => `${node ?? ''}\u0000${key}`;
/** Tells changed content from the same content; the computer it goes to compares what it received in full. */
export function requestFingerprint(content: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let index = 0; index < content.length; index++) {
    const code = content.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${content.length}.${(b >>> 0).toString(16)}.${(a >>> 0).toString(16)}`;
}
/**
 * Headers for a request that creates work on `node`, or on this computer. The same request (`key` and `body`) keeps its ID
 * until it is settled, so sending it again after an unknown outcome does not run it twice; changed content is a new request.
 */
export function nodeHeaders(node: string | undefined, headers: Record<string, string>, key?: string, body?: string): Record<string, string> {
  if (!key) return node ? { ...headers, 'X-Tower-Request-Id': requestId() } : headers;
  const scoped = attemptKey(node, key);
  const known = attempts.get(scoped);
  const fingerprint = requestFingerprint(body ?? '');
  const attempt = known?.body === fingerprint ? known : { id: requestId(), body: fingerprint };
  attempts.set(scoped, attempt);
  return { ...headers, 'X-Tower-Request-Id': attempt.id };
}
/** The request under `key` that is not settled, for keeping beside what was sent. */
export function pendingRequest(node: string | undefined, key: string): PendingRequest | undefined {
  const known = attempts.get(attemptKey(node, key));
  return known && { id: known.id, body: known.body };
}
/** Takes up a request an earlier load of this page sent without learning its outcome: sent again unchanged, it keeps its ID. */
export function resumeRequest(node: string | undefined, key: string, request: PendingRequest): void {
  if (!attempts.has(attemptKey(node, key))) attempts.set(attemptKey(node, key), { ...request, uncertain: true });
}
/**
 * Records how a request ended. Success, or a refusal before anything ran, settles it: the next send is new.
 * Any other failure may have run it, and once that is possible the ID is kept until a send succeeds, even if a
 * later attempt is refused. This computer saying that it cannot tell settles it too: the owner has been told to look
 * first, and sending again here has never waited for a reload.
 */
export function settleRequest(node: string | undefined, key: string, error?: unknown): void {
  const scoped = attemptKey(node, key);
  const known = attempts.get(scoped);
  if (error === undefined || !node && outcomeUnknownThere(error)) { attempts.delete(scoped); return; }
  if (!refusedBeforeRunning(error)) { if (known) known.uncertain = true; return; }
  if (!known?.uncertain) attempts.delete(scoped);
}
/** Forgets a request's ID: the next send is a new request. */
export function forgetRequest(node: string | undefined, key: string): void { attempts.delete(attemptKey(node, key)); }
/** Forgets every request's ID, for a page whose owner signs out without leaving it. */
export function forgetRequests(): void { attempts.clear(); }
/** Whether an error says the request was not accepted, so a new one may be sent. */
export function refusedBeforeRunning(error: unknown): boolean {
  const { disposition, status = 0 } = (error ?? {}) as { disposition?: string; status?: number };
  if (disposition === 'uncertain') return false;
  return disposition === 'not-admitted' || (status >= 400 && status < 500);
}
/**
 * Whether that computer itself answered that it cannot tell if an earlier send ran (a conflict; a connection lost on the
 * way is not one). The same ID gets the same answer from then on, and the owner has been told to look first.
 */
export function outcomeUnknownThere(error: unknown): boolean {
  const { disposition, status } = (error ?? {}) as { disposition?: string; status?: number };
  return disposition === 'uncertain' && status === 409;
}

export function scopeSession(node: string, session: Session): Session {
  return { ...session, id: scopedId(node, session.id), cwd: session.cwd ? scopedId(node, session.cwd) : '', node,
    ...(session.parentId ? { parentId: scopedId(node, session.parentId) } : {}) };
}
export function scopeRun(node: string, run: Run): Run {
  return { ...run, id: scopedId(node, run.id), sessionId: scopedId(node, run.sessionId), node,
    ...(run.scheduled ? { scheduled: { ...run.scheduled, afterRunId: scopedId(node, run.scheduled.afterRunId) } } : {}),
    ...(run.steering ? { steering: { ...run.steering, targetRunId: scopedId(node, run.steering.targetRunId) } } : {}),
    ...(run.attachments ? { attachments: run.attachments.map(attachment => ({ ...attachment, id: scopedId(node, attachment.id) })) } : {}) };
}
export function scopeJob(node: string, job: AutoPromptJob): AutoPromptJob {
  return { ...job, id: scopedId(node, job.id), node,
    ...(job.cwd ? { cwd: scopedId(node, job.cwd) } : {}),
    ...(job.sessionId ? { sessionId: scopedId(node, job.sessionId) } : {}),
    ...(job.decision ? { decision: { ...job.decision, cwd: scopedId(node, job.decision.cwd), ...(job.decision.sessionId ? { sessionId: scopedId(node, job.decision.sessionId) } : {}) } } : {}) };
}
export function scopeGroup(node: string, group: ProjectGroup): ProjectGroup { return { ...group, cwd: scopedId(node, group.cwd) }; }
export function scopeRepository(node: string, status: RepositoryStatus): RepositoryStatus { return { ...status, cwd: scopedId(node, status.cwd) }; }
export function scopeDetail(node: string | undefined, detail: SessionDetail): SessionDetail {
  return node ? { ...detail, session: scopeSession(node, detail.session), messages: detail.messages.map(message => ({ ...message, ...(message.images ? { images: message.images.map(image => ({ ...image, url: nodePath(node, image.url) })) } : {}) })) } : detail;
}

/** A joined computer's snapshot, named for this page. */
export function scopeSnapshot(node: string, snapshot: Snapshot): Snapshot {
  return { ...snapshot,
    sessions: snapshot.sessions.map(session => scopeSession(node, session)),
    runs: snapshot.runs.map(run => scopeRun(node, run)),
    ...(snapshot.autoPrompts ? { autoPrompts: snapshot.autoPrompts.map(job => scopeJob(node, job)) } : {}),
    ...(snapshot.groups ? { groups: snapshot.groups.map(group => scopeGroup(node, group)) } : {}),
    ...(snapshot.repositories ? { repositories: snapshot.repositories.map(status => scopeRepository(node, status)) } : {}),
  };
}
