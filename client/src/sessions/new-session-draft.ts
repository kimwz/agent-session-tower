import type { Provider } from '../../../shared/types';
import { dropDraft, readDraft, saveDraft } from '../common/draft-storage';
import { forgetRequest, nodeHeaders, pendingRequest, requestFingerprint, resumeRequest } from '../remote/scope';
import { stillUnconfirmed, type Unconfirmed } from '../remote/unconfirmed';

/** Where a new session runs and with what. `cwd` is that computer's own path. */
export interface SessionTarget { machine?: string; provider: Provider; cwd: string; model?: string; effort?: string }
export interface SessionRequest extends SessionTarget { title: string; prompt: string }
/** A session that was being started. `body` is the fingerprint of what was sent to `machine`. */
export interface SentSession extends Unconfirmed { machine?: string; body: string }

/** A folder's own button keeps a draft of its own, so it never opens words written for another folder. */
export const sessionDraftKey = (folder?: string) => folder ? `new-session:${folder}` : 'new-session';

/** Kept with the whole target, so the words never come back for another computer or folder. */
export function keepSession(key: string, session: SessionRequest, sent?: SentSession): void {
  if (session.title.trim() || session.prompt.trim()) saveDraft(key, { ...session, ...(sent ? { sent } : {}) }); else dropDraft(key);
}
export function keptSession(key: string): { session: SessionRequest; sent?: SentSession } | undefined {
  const saved = readDraft(key) as SessionRequest & { sent?: SentSession } | undefined;
  if (typeof saved?.title !== 'string' || typeof saved.prompt !== 'string' || typeof saved.cwd !== 'string') return undefined;
  const { sent, ...session } = saved;
  return { session, sent: stillUnconfirmed(sent) };
}

function sessionBody({ provider, cwd, prompt, title, model, effort }: SessionRequest): string {
  return JSON.stringify({ provider, cwd: cwd.trim(), prompt: prompt.trim(), ...(title.trim() ? { title: title.trim() } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
}
/** Whether starting `session` now would repeat the start whose outcome is not known. */
export const sameStart = (sent: SentSession | undefined, session: SessionRequest) => !!sent && sent.machine === session.machine && sent.body === requestFingerprint(sessionBody(session));

/** Request IDs belong to what is started, not to the button it was opened with. */
const requestKey = (body: string) => `new-session:${body}`;
/** What to send to start `session`. The same session started again after an unknown outcome keeps its request ID, so it starts at most once. */
export function startOf(session: SessionRequest, earlier: SentSession | undefined, headers: Record<string, string>): { key: string; body: string; headers: Record<string, string>; sent: SentSession } {
  const { machine } = session, body = sessionBody(session), fingerprint = requestFingerprint(body), key = requestKey(fingerprint);
  if (earlier?.request) resumeRequest(earlier.machine, requestKey(earlier.body), earlier.request);
  const named = nodeHeaders(machine, headers, key, body), request = pendingRequest(machine, key);
  return { key, body, headers: named, sent: { at: Date.now(), ...(machine ? { machine } : {}), body: fingerprint, ...(request ? { request } : {}) } };
}
/** The owner is done with a start whose outcome was unknown: the same words are a new session from here on. */
export function forgetStart(sent: SentSession | undefined): void {
  if (sent?.machine) forgetRequest(sent.machine, requestKey(sent.body));
}
