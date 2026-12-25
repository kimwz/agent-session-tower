import type { Attachment, Run } from '../../../shared/types';
import { MAX_ATTACHMENTS } from '../../../shared/attachments';
import { clearDrafts, dropDraft, readDraft, saveDraft } from '../common/draft-storage';
import { translate as t } from '../i18n/i18n';
import { forgetRequest, forgetRequests, nodeHeaders, nodeOf, pendingRequest, refusedBeforeRunning, requestFingerprint, resumeRequest, settleRequest } from '../remote/scope';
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
  stage?: 'preparing' | 'sending' | 'taking';
  error: string;
  /** The request on its way. */
  sending?: SentMessage;
  /** One sent earlier that may have been accepted. */
  unconfirmed?: SentMessage;
  /** The draft came back after a reload; `files` names what was attached from this device, which is not kept. */
  restored?: { files: string[] };
  /** While `taking`: the draft holds a message still waiting as `run`, `before` is what it held, `asks` how often the message was asked back. */
  taking?: { run: string; before: ComposerState; asks: number };
}
/** As much as one request holds. */
export const MAX_PROMPT = 32_000;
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

/** `files` names what is only on this device; `saved` is on the computer already, so it can go with the words again. */
interface KeptChat { prompt: string; model?: string; effort?: string; files?: string[]; saved?: Attachment[]; sent?: SentMessage; taking?: { run: string; before?: KeptChat } }
const choiceOf = ({ model = '', effort = '' }: Pick<ChatDraft, 'model' | 'effort'>) => `${model} ${effort}`;
/** The files of a draft by name, with those a reload lost until the owner says otherwise. */
const fileNames = ({ draft, restored }: ComposerState) => [...new Set([...restored?.files ?? [], ...draft.attachments.map(file => file.name)])];
const unwritten = (draft: ChatDraft) => !draft.prompt.trim() && !draft.attachments.length;
/** What a reload brings back: the words and choices, the files or their names, and the request that may be under way. */
function keptValue(state: ComposerState): KeptChat | undefined {
  const { draft: { prompt, model, effort, attachments }, taking } = state, sent = state.sending ?? state.unconfirmed;
  const saved = attachments.flatMap(({ attachmentId, name, mimeType, size }) => attachmentId ? [{ id: attachmentId, name, mimeType, size }] : []);
  const files = fileNames({ ...state, draft: { prompt, attachments: attachments.filter(file => !file.attachmentId) } });
  if (!prompt.trim() && !files.length && !saved.length) return undefined;
  const before = taking && keptValue(taking.before);
  return { prompt, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(files.length ? { files } : {}), ...(saved.length ? { saved } : {}), ...(sent ? { sent } : {}),
    ...(taking ? { taking: { run: taking.run, ...(before ? { before } : {}) } } : {}) };
}
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
function keptState(kept: Partial<KeptChat> | undefined): ComposerState | undefined {
  if (typeof kept?.prompt !== 'string') return undefined;
  const attachments = Array.isArray(kept.saved) ? kept.saved.filter(file => text(file?.id) && text(file.name)).map(savedAttachmentDraft) : [];
  const draft: ChatDraft = { ...emptyDraft(text(kept.model), text(kept.effort)), prompt: kept.prompt, attachments };
  const files = Array.isArray(kept.files) ? kept.files.filter(name => typeof name === 'string') : [];
  const sent = stillUnconfirmed(kept.sent), run = text(kept.taking?.run);
  return { draft, error: '', restored: { files }, ...(sent ? { unconfirmed: sent } : {}),
    // The page may have asked for it just before it went.
    ...(run ? { stage: 'taking', taking: { run, before: keptState(kept.taking?.before) ?? emptyState, asks: 1 } } : {}) };
}
function restore(id: string) {
  if (states.has(id)) return;
  const state = keptState(readDraft(id) as Partial<KeptChat> | undefined);
  if (state) show(id, state);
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

/** What `run` asked, with its model and effort, or without where none was chosen. */
function draftFromRun(run: Run): ChatDraft {
  return { prompt: run.prompt, attachments: (run.attachments || []).map(savedAttachmentDraft), ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}) };
}

/**
 * Puts what `run` asked back in the composer, with its model and effort or the absence of a choice. It is asked anew:
 * whatever was sent before, also this very request, is not what is sent next.
 */
export function writeAgain(id: string, run: Run) {
  forgetRequest(nodeOf(id), messageKey(id));
  update(id, { draft: draftFromRun(run), error: '' });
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

const sameFiles = (a: readonly string[], b: readonly string[]) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());
/** Whether the composer still holds what was sent. */
function unchanged(state: ComposerState): boolean {
  const { draft, unconfirmed } = state;
  return !!unconfirmed && requestFingerprint(draft.prompt.trim()) === unconfirmed.text && sameFiles(fileNames(state), unconfirmed.files);
}
/** Whether `run` can be what was sent: its words and choice, made since. */
const madeBy = (run: Run, sent: SentMessage) => requestFingerprint(run.prompt.trim()) === sent.text && choiceOf(run) === sent.choice && (!sent.after || Date.parse(run.createdAt) > Date.parse(sent.after));
/**
 * The conversation shows the request whose answer never came: it was accepted, so its copy leaves the composer before it
 * is sent a second time. A draft changed since stays, and so does one with files: another tab may have sent the same words
 * with other files of the same name.
 */
export function confirmSend(id: string, runs: readonly Run[]): void {
  const { unconfirmed: sent, ...current } = getComposerState(id);
  if (!sent || sent.files.length || current.stage) return;
  if (!runs.some(run => run.sessionId === id && madeBy(run, sent) && !run.attachments?.length)) return;
  settleRequest(nodeOf(id), messageKey(id));
  update(id, unchanged(getComposerState(id)) ? { draft: emptyDraft(current.draft.model, current.draft.effort), error: '' } : current);
}

/**
 * Puts a message that still waits into the composer, before what is written there, to be asked back (`takeBack`). It is
 * kept first, so from here on neither a lost answer nor a closed page loses its words or the earlier ones.
 */
export function startTakeBack(id: string, run: Run): void {
  const { stage, ...held } = getComposerState(id), before: ComposerState = { ...held, error: '' };
  if (stage) return;
  const taken = draftFromRun(run);
  // Left there by a send whose answer was lost, it is this very message. Anything else is another, however alike it looks.
  const again = unchanged(before) && madeBy(run, before.unconfirmed!) && sameFiles(before.unconfirmed!.files, taken.attachments.map(file => file.name))
    && before.draft.attachments.length <= taken.attachments.length;
  const written = again ? emptyDraft() : before.draft;
  const prompt = [taken.prompt, written.prompt].filter(words => words.trim()).join('\n\n');
  const attachments = [...taken.attachments, ...written.attachments.filter(file => !taken.attachments.some(item => item.key === file.key))];
  if (prompt.length > MAX_PROMPT || attachments.length > MAX_ATTACHMENTS) {
    setComposerError(id, t('입력칸에 쓰던 내용과 합치면 {0}자나 파일 {1}개를 넘습니다. 입력칸을 비운 뒤 다시 눌러 주세요.', { 0: MAX_PROMPT.toLocaleString(), 1: MAX_ATTACHMENTS }));
    return;
  }
  update(id, { draft: { ...taken, prompt, attachments }, stage: 'taking', error: '', ...(before.restored && !again ? { restored: before.restored } : {}), taking: { run: run.id, before, asks: 0 } });
}
/** Asks for the message with `ask`. False while nobody can tell what became of it: asked again, it gets the same answer. */
export async function takeBack(id: string, ask: (run: string) => Promise<unknown>): Promise<boolean> {
  const state = getComposerState(id), run = state.taking?.run;
  if (!run) return true;
  update(id, { ...state, taking: { ...state.taking!, asks: state.taking!.asks + 1 } });
  let failure: { status?: number; disposition?: string; message?: string } | undefined;
  try { await ask(run); } catch (error) { failure = error as Error; }
  const { taking, stage: _stage, ...current } = getComposerState(id);
  if (taking?.run !== run) return true;
  const once = taking.asks === 1, error = failure?.message ?? '';
  // Gone after it was asked for before: nothing says that it ran, so its words stay.
  if (!failure || failure.status === 404 && !once) {
    // Sent again, the same words are a new request: a joined computer would answer the old one with the message taken back.
    forgetRequest(nodeOf(id), messageKey(id));
    update(id, { ...current, error: '' });
    return true;
  }
  // It has begun, or this one time it was asked for did not get there.
  if (failure.status === 409 && !failure.disposition || once && refusedBeforeRunning(failure)) { update(id, { ...taking.before, error }); return true; }
  setComposerError(id, error);
  return false;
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
