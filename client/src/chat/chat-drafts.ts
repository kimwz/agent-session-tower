import type { Run } from '../../../shared/types';
import { dropDraft, MAX_DRAFT_AGE_MS, onDraftTaken, returnDraft, saveDraft, takeDraft } from '../common/draft-storage';
import { nodeOf, requestFingerprint, resumeRequest, settleRequest, type PendingRequest } from '../remote/scope';
import { savedAttachmentDraft, type DraftAttachment } from './chat-attachments';

export interface ChatDraft { prompt: string; attachments: DraftAttachment[]; model?: string; effort?: string }
/**
 * A request sent without its outcome being known. Only a request to a joined computer names itself (`request`), so only
 * there is sending it again certain to run once; on this computer the conversation is looked at instead (`confirmSend`).
 */
export interface SentRequest {
  at: number;
  /** Fingerprint of the text, which the conversation's run repeats. */
  text: string;
  /** How many files went with it. */
  files: number;
  /** When the conversation's newest request known then was made, by the clock of the computer it runs on. */
  after?: string;
  request?: PendingRequest;
}
interface ComposerState {
  draft: ChatDraft;
  stage?: 'preparing' | 'sending';
  error: string;
  /** The request on its way. */
  sending?: SentRequest;
  /** One sent earlier that may have been accepted. */
  unconfirmed?: SentRequest;
  /** The draft came back after a reload; `files` names what was attached, which is not kept. */
  restored?: { files: string[] };
}
const emptyDraft = (model?: string, effort?: string): ChatDraft => ({ prompt: '', attachments: [], ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
const emptyState: ComposerState = { draft: emptyDraft(), error: '' };
const states = new Map<string, ComposerState>();
const listeners = new Map<string, Set<() => void>>();

/** Under what name a conversation's message to a joined computer keeps its request ID. */
export const messageKey = (id: string) => `message:${id}`;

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

interface KeptChat { prompt: string; model?: string; effort?: string; files?: string[]; sent?: SentRequest }
const fileNames = ({ draft, restored }: ComposerState) => [...(restored?.files ?? []), ...draft.attachments.map(file => file.name)];
const unwritten = (draft: ChatDraft) => !draft.prompt.trim() && !draft.attachments.length;
/** What a reload brings back: the words and choices, the names of the files, and the request that may be under way. */
function keptValue(state: ComposerState): KeptChat | undefined {
  const { prompt, model, effort } = state.draft, files = fileNames(state), sent = state.sending ?? state.unconfirmed;
  if (!prompt.trim() && !files.length) return undefined;
  return { prompt, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(files.length ? { files } : {}), ...(sent ? { sent } : {}) };
}
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
function restore(id: string) {
  if (states.has(id)) return;
  const saved = takeDraft(id) as Partial<KeptChat> | undefined;
  if (typeof saved?.prompt !== 'string') return;
  const draft: ChatDraft = { ...emptyDraft(text(saved.model), text(saved.effort)), prompt: saved.prompt };
  const files = Array.isArray(saved.files) ? saved.files.filter(name => typeof name === 'string') : [];
  const sent = saved.sent && Date.now() - saved.sent.at < MAX_DRAFT_AGE_MS ? saved.sent : undefined;
  if (sent?.request) resumeRequest(nodeOf(id), messageKey(id), sent.request);
  show(id, { draft, error: '', restored: { files }, ...(sent ? { unconfirmed: sent } : {}) });
}
onDraftTaken(id => {
  const value = states.has(id) && keptValue(getComposerState(id));
  if (value) returnDraft(id, value);
});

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
  // Once emptied, the composer has nothing left to say about what it held.
  const emptied = unwritten(draft) && !unwritten(current.draft);
  update(id, { ...current, draft, ...(restored && !emptied ? { restored } : {}), ...(unconfirmed && !emptied ? { unconfirmed } : {}) });
}
export function setComposerError(id: string, error: string) { update(id, { ...getComposerState(id), error }); }

/** Retrying restores the submitted model and effort, including the absence of an override. */
export function draftFromRun(run: Run): ChatDraft {
  return { prompt: run.prompt, attachments: (run.attachments || []).map(savedAttachmentDraft), ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}) };
}

export function startComposerSend(id: string): ChatDraft | undefined {
  const current = getComposerState(id);
  if (current.stage) return;
  update(id, { ...current, stage: current.draft.attachments.some(attachment => attachment.file) ? 'preparing' : 'sending', error: '' });
  return current.draft;
}
/** `sent` is kept before the request leaves, so a page closed while it is under way knows it may have arrived. */
export function markComposerSending(id: string, sent?: SentRequest) { update(id, { ...getComposerState(id), stage: 'sending', ...(sent ? { sending: sent } : {}) }); }
/** `lost`: the send failed without saying whether it was accepted. */
export function finishComposerSend(id: string, submitted: ChatDraft, error = '', lost?: SentRequest) {
  const { stage: _stage, sending: _sending, restored, unconfirmed, ...current } = getComposerState(id);
  if (!error && current.draft === submitted) { update(id, { draft: emptyDraft(submitted.model, submitted.effort), error }); return; }
  const open = error ? lost ?? unconfirmed : undefined;
  update(id, { ...current, error, ...(error && restored ? { restored } : {}), ...(open ? { unconfirmed: open } : {}) });
}

export function sentRequest(id: string, message: string, files: number, runs: readonly Run[], request?: PendingRequest): SentRequest {
  const after = runs.reduce<string | undefined>((last, run) => run.sessionId === id && (!last || Date.parse(run.createdAt) > Date.parse(last)) ? run.createdAt : last, undefined);
  return { at: Date.now(), text: requestFingerprint(message), files, ...(after ? { after } : {}), ...(request ? { request } : {}) };
}
const unchanged = ({ draft, unconfirmed }: ComposerState) => !!unconfirmed && requestFingerprint(draft.prompt.trim()) === unconfirmed.text;
/**
 * The conversation shows the request whose answer never came: it was accepted, so its copy leaves the composer before it
 * is sent a second time.
 */
export function confirmSend(id: string, runs: readonly Run[]): void {
  const state = getComposerState(id), sent = state.unconfirmed;
  if (!sent || state.stage) return;
  if (!runs.some(run => run.sessionId === id && requestFingerprint(run.prompt.trim()) === sent.text && (run.attachments?.length ?? 0) === sent.files
    && (!sent.after || Date.parse(run.createdAt) > Date.parse(sent.after)))) return;
  const { unconfirmed: _unconfirmed, restored: _restored, ...current } = state;
  settleRequest(nodeOf(id), messageKey(id));
  update(id, unchanged(state) ? { draft: emptyDraft(state.draft.model, state.draft.effort), error: '' } : current);
}

/** What the owner should know about a draft that came back after a reload, if anything. */
export function restoredNotice(state: ComposerState): { files: string[]; sent?: 'once' | 'unknown' } | undefined {
  if (!state.restored || state.stage) return undefined;
  const { files } = state.restored;
  const sent = unchanged(state) ? state.unconfirmed!.request && !state.unconfirmed!.files ? 'once' : 'unknown' : undefined;
  return files.length || sent ? { files, ...(sent ? { sent } : {}) } : undefined;
}
export function dismissRestoredNotice(id: string) {
  const { restored: _restored, ...current } = getComposerState(id);
  update(id, current);
}
