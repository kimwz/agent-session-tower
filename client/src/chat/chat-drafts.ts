import type { Run } from '../../../shared/types';
import { clearDrafts, dropDraft, readDraft, saveDraft } from '../common/draft-storage';
import { forgetRequest, forgetRequests, nodeHeaders, nodeOf, pendingRequest, requestFingerprint, resumeRequest, settleRequest } from '../remote/scope';
import { leftUnconfirmed, stillUnconfirmed, type Unconfirmed } from '../remote/unconfirmed';
import { savedAttachmentDraft, type DraftAttachment } from './chat-attachments';

export interface ChatDraft { prompt: string; attachments: DraftAttachment[]; model?: string; effort?: string }
/** A message on its way or without an answer; its conversation may show that it arrived (`confirmSend`). */
interface SentMessage extends Unconfirmed {
  /** Fingerprint of the text, which the conversation's run repeats. */
  text: string;
  /** The names of the files that went with it. */
  files: string[];
  /** The model and effort it asked for: with others, the same words are another request. */
  choice: string;
  /** When the conversation's newest request known then was made, by the clock of the computer it runs on. */
  after?: string;
}
interface ComposerState {
  draft: ChatDraft;
  stage?: 'preparing' | 'sending';
  error: string;
  /** The request on its way. */
  sending?: SentMessage;
  /** One sent earlier that may have been accepted. */
  unconfirmed?: SentMessage;
  /** The draft came back after a reload; `files` names what was attached, which is not kept. */
  restored?: { files: string[] };
}
const emptyDraft = (model?: string, effort?: string): ChatDraft => ({ prompt: '', attachments: [], ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
const emptyState: ComposerState = { draft: emptyDraft(), error: '' };
const states = new Map<string, ComposerState>();
const listeners = new Map<string, Set<() => void>>();

/** Under what name a conversation's message keeps its request ID. */
const messageKey = (id: string) => `message:${id}`;

export function getComposerState(id: string): ComposerState { return states.get(id) || emptyState; }
function show(id: string, state: ComposerState) {
  states.set(id, state);
  listeners.get(id)?.forEach(listener => listener());
}
function update(id: string, state: ComposerState) {
  show(id, state);
  const value = keptValue(state);
  if (value) saveDraft(id, value); else dropDraft(id);
}

interface KeptChat { prompt: string; model?: string; effort?: string; files?: string[]; sent?: SentMessage }
const choiceOf = ({ model = '', effort = '' }: Pick<ChatDraft, 'model' | 'effort'>) => `${model} ${effort}`;
const attachedNames = ({ draft }: ComposerState) => draft.attachments.map(file => file.name);
const unwritten = (draft: ChatDraft) => !draft.prompt.trim() && !draft.attachments.length;
/** What a reload brings back: the words and choices, the names of the files, and the request that may be under way. */
function keptValue(state: ComposerState): KeptChat | undefined {
  const { prompt, model, effort } = state.draft, files = [...new Set([...(state.restored?.files ?? []), ...attachedNames(state)])], sent = state.sending ?? state.unconfirmed;
  if (!prompt.trim() && !files.length) return undefined;
  return { prompt, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(files.length ? { files } : {}), ...(sent ? { sent } : {}) };
}
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
function restore(id: string) {
  if (states.has(id)) return;
  const saved = readDraft(id) as Partial<KeptChat> | undefined;
  if (typeof saved?.prompt !== 'string') return;
  const draft: ChatDraft = { ...emptyDraft(text(saved.model), text(saved.effort)), prompt: saved.prompt };
  const files = Array.isArray(saved.files) ? saved.files.filter(name => typeof name === 'string') : [];
  const sent = stillUnconfirmed(saved.sent);
  show(id, { draft, error: '', restored: { files }, ...(sent ? { unconfirmed: sent } : {}) });
}
/** Signing out leaves none of the owner's words, in the browser or in this page, which would write them back; the same words later are a new request. */
export function forgetDrafts(): void {
  clearDrafts();
  forgetRequests();
  states.clear();
  for (const subscribers of listeners.values()) subscribers.forEach(listener => listener());
}

/** The composer now shows `id`, with the draft an earlier load of the page left for it. */
export function subscribeComposer(id: string, listener: () => void) {
  restore(id);
  const subscribers = listeners.get(id) || new Set<() => void>();
  subscribers.add(listener); listeners.set(id, subscribers);
  return () => { subscribers.delete(listener); if (!subscribers.size) listeners.delete(id); };
}
/** Effort is a per-request flag, so a fresh composer continues with the session's last requested effort instead of the default. */
export function restoreComposerEffort(id: string, runs: Run[], supported: (effort: string) => string | undefined) {
  if (states.has(id)) return;
  const latest = runs.filter(run => run.sessionId === id).reduce<Run | undefined>((last, run) => !last || run.createdAt > last.createdAt ? run : last, undefined);
  const effort = latest?.effort && supported(latest.effort);
  if (effort) update(id, { draft: emptyDraft(undefined, effort), error: '' });
}
export function setComposerDraft(id: string, draft: ChatDraft) {
  const { restored, unconfirmed, ...current } = getComposerState(id);
  // Once emptied, the composer has nothing left to say about what it held, and the same words later are a new request.
  const emptied = unwritten(draft) && !unwritten(current.draft);
  if (emptied) forgetRequest(nodeOf(id), messageKey(id));
  update(id, { ...current, draft, ...(restored && !emptied ? { restored } : {}), ...(unconfirmed && !emptied ? { unconfirmed } : {}) });
}
export function setComposerError(id: string, error: string) { update(id, { ...getComposerState(id), error }); }

/**
 * Puts what `run` asked back in the composer, with its model and effort or the absence of a choice. It is asked anew:
 * whatever was sent before, also this very request, is not what is sent next.
 */
export function writeAgain(id: string, run: Run) {
  forgetRequest(nodeOf(id), messageKey(id));
  update(id, { draft: { prompt: run.prompt, attachments: (run.attachments || []).map(savedAttachmentDraft), ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}) }, error: '' });
}

export function startComposerSend(id: string): ChatDraft | undefined {
  const current = getComposerState(id);
  if (current.stage) return;
  update(id, { ...current, stage: current.draft.attachments.some(attachment => attachment.file) ? 'preparing' : 'sending', error: '' });
  return current.draft;
}
export function markComposerSending(id: string, sent?: SentMessage) {
  const { restored, ...current } = getComposerState(id);
  // Sent without the files an earlier load lost: from here on the draft is what went out.
  update(id, { ...current, stage: 'sending', ...(sent ? { sending: sent } : {}), ...(restored ? { restored: sent ? { files: [] } : restored } : {}) });
}
/**
 * The headers to send `body`, made from `submitted`, with. The request is kept before it leaves, so a page closed while it
 * is under way knows that it may have arrived.
 */
export function sendingHeaders(id: string, submitted: ChatDraft, body: string, runs: readonly Run[], headers: Record<string, string>): Record<string, string> {
  const node = nodeOf(id), key = messageKey(id), earlier = getComposerState(id).unconfirmed?.request;
  if (earlier) resumeRequest(node, key, earlier);
  const named = nodeHeaders(node, headers, key, body), request = pendingRequest(node, key);
  const after = runs.reduce<string | undefined>((last, run) => run.sessionId === id && (!last || Date.parse(run.createdAt) > Date.parse(last)) ? run.createdAt : last, undefined);
  markComposerSending(id, { at: Date.now(), text: requestFingerprint(submitted.prompt.trim()), files: submitted.attachments.map(file => file.name), choice: choiceOf(submitted), ...(after ? { after } : {}), ...(request ? { request } : {}) });
  return named;
}
/** `error` is what the owner reads, `failure` what the send ended in. */
export function finishComposerSend(id: string, submitted: ChatDraft, error = '', failure?: unknown) {
  const { stage: _stage, sending, restored, unconfirmed, ...current } = getComposerState(id);
  if (sending || !error) settleRequest(nodeOf(id), messageKey(id), error ? failure ?? new Error(error) : undefined);
  if (!error && current.draft === submitted) { update(id, { draft: emptyDraft(submitted.model, submitted.effort), error }); return; }
  const open = error ? leftUnconfirmed(failure, sending, unconfirmed) : undefined;
  update(id, { ...current, error, ...(error && restored ? { restored } : {}), ...(open ? { unconfirmed: open } : {}) });
}

const sameFiles = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
/** Whether the composer still holds what was sent. After a reload the files are the ones that went with it until others are attached. */
function unchanged(state: ComposerState): boolean {
  const { draft, unconfirmed, restored } = state;
  return !!unconfirmed && requestFingerprint(draft.prompt.trim()) === unconfirmed.text && sameFiles(draft.attachments.length ? attachedNames(state) : restored?.files ?? [], unconfirmed.files);
}
/**
 * The conversation shows the request whose answer never came: it was accepted, so its copy leaves the composer before it
 * is sent a second time. A draft changed since stays, and so does one with files: another tab may have sent the same words
 * with other files of the same name.
 */
export function confirmSend(id: string, runs: readonly Run[]): void {
  const { unconfirmed: sent, ...current } = getComposerState(id);
  if (!sent || sent.files.length || current.stage) return;
  if (!runs.some(run => run.sessionId === id && requestFingerprint(run.prompt.trim()) === sent.text && choiceOf(run) === sent.choice && !run.attachments?.length
    && (!sent.after || Date.parse(run.createdAt) > Date.parse(sent.after)))) return;
  settleRequest(nodeOf(id), messageKey(id));
  update(id, unchanged(getComposerState(id)) ? { draft: emptyDraft(current.draft.model, current.draft.effort), error: '' } : current);
}

/** What the owner should know about the draft that came back to `id` after a reload, if anything. */
export function restoredNotice(id: string, state: ComposerState): { files: string[]; sent?: 'once' | 'unknown' } | undefined {
  if (!state.restored || state.stage) return undefined;
  const { files } = state.restored;
  const { unconfirmed, draft } = state;
  const sent = unconfirmed && unchanged(state) ? nodeOf(id) && unconfirmed.request && !unconfirmed.files.length && unconfirmed.choice === choiceOf(draft) ? 'once' : 'unknown' : undefined;
  return files.length || sent ? { files, ...(sent ? { sent } : {}) } : undefined;
}
export function dismissRestoredNotice(id: string) {
  const { restored: _restored, ...current } = getComposerState(id);
  update(id, current);
}
