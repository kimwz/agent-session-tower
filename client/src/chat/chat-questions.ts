import type { AgentQuestion, ChatMessage, Run } from '../../../shared/types';
import { answerText, answerTo, QUESTION_TOOL, questionId, questionsText } from '../../../shared/questions';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { api } from '../common/lib';
import { nodeHeaders, nodeOf, pathFor, scopedId, settleRequest } from '../remote/scope';
import { acknowledgeSession, parseReadState, type ReadState } from '../sessions/session-read-state';
import { getComposerState } from './chat-drafts';

/** A question that is not open: its answer, when this page can see it, or on its way. */
export interface QuestionState { answer?: string; sending?: boolean }
interface SentAnswers {
  /** The run each answer sent from this browser became, by question; kept like read marks. */
  sent: ReadState;
  sending: ReadonlySet<string>;
}

const ANSWERS_KEY = 'agent-session-tower.answered-questions.v1';
const answerKey = (sessionId: string, question: string) => `${sessionId}\n${question}`;
let answers: SentAnswers | undefined;
const listeners = new Set<() => void>();

function storedAnswers(): ReadState {
  // best-effort: without storage the open page still knows, and the history tells after a reload.
  try { return parseReadState(window.localStorage.getItem(ANSWERS_KEY)); } catch { return {}; }
}
export function sentAnswers(): SentAnswers { return answers ??= { sent: storedAnswers(), sending: new Set() }; }
export function subscribeAnswers(listener: () => void): () => void {
  // Another tab's answers count here as well.
  const stored = (event: StorageEvent) => { if (event.key === ANSWERS_KEY) { answers = { ...sentAnswers(), sent: storedAnswers() }; listener(); } };
  listeners.add(listener);
  window.addEventListener('storage', stored);
  return () => { listeners.delete(listener); window.removeEventListener('storage', stored); };
}
function show(next: SentAnswers) { answers = next; for (const listener of listeners) listener(); }
function keep(change: (sent: ReadState) => ReadState) {
  const sent = change(storedAnswers());
  // best-effort: see storedAnswers.
  try { window.localStorage.setItem(ANSWERS_KEY, JSON.stringify(sent)); } catch { /* This page keeps it in memory. */ }
  return change(sentAnswers().sent);
}

const refused = (receipt: string) => /^\s*(?:failed|error|unknown|unsupported|aborted)\b/i.test(receipt) || /"accepted"\s*:\s*false/.test(receipt);

/** Codex answers each question call with a receipt, which is no work to show, or with why it did not ask. */
export function settledQuestions(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  const asked = new Set(messages.flatMap(message => message.questions && message.callId ? [message.callId] : []));
  if (!asked.size) return messages;
  const ofQuestion = (message: ChatMessage) => message.callId !== undefined && asked.has(message.callId);
  const notAsked = new Set(messages.filter(message => ofQuestion(message) && message.toolName === 'result' && refused(message.text)).map(message => message.callId));
  return messages.flatMap(message => {
    if (!ofQuestion(message)) return [message];
    if (!notAsked.has(message.callId)) return message.questions ? [message] : [];
    return [message.questions ? { ...message, role: 'tool' as const, toolName: QUESTION_TOOL, questions: undefined } : message];
  });
}

/** The loaded history with the questions its turns asked since, until it holds them itself. */
export function withAsked(messages: readonly ChatMessage[], runs: readonly Run[]): readonly ChatMessage[] {
  const known = new Set(messages.map(message => message.id)), last = messages.length ? Date.parse(messages[messages.length - 1].timestamp) : -Infinity;
  const live = runs.flatMap(run => run.asked ?? []).filter(asked => Date.parse(asked.askedAt) >= last && !known.has(asked.id) && known.add(asked.id))
    .sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt));
  return live.length ? [...messages, ...live.map(asked => ({ id: asked.id, role: 'assistant' as const, text: questionsText(asked.questions), timestamp: asked.askedAt, questions: asked.questions }))] : messages;
}

/** Whether a message ended before the agent had it, so what it answered is still open. */
export const unsentAnswer = (run: Run): boolean => (run.status === 'cancelled' || run.status === 'error') && !run.startedAt;

/**
 * The questions that are answered or being answered. An answer names its question, so only that one is locked; asked
 * twice in the same words, the later one is meant. `delivered` are the runs whose message the history already shows.
 */
export function questionStates(sessionId: string, messages: readonly ChatMessage[], runs: readonly Run[], delivered: ReadonlySet<string>, { sent, sending }: SentAnswers): Map<string, QuestionState> {
  const states = new Map<string, QuestionState>();
  const open: { id: string; question: AgentQuestion; at: number }[] = [];
  const settle = (text: string, at = Infinity) => {
    const answered = new Set<string>();
    for (let index = open.length - 1; index >= 0; index--) {
      const { id, question, at: asked } = open[index];
      const answer = asked > at || answered.has(question.title) ? undefined : answerTo(question, text);
      if (answer === undefined) continue;
      answered.add(question.title);
      states.set(id, { answer });
      open.splice(index, 1);
    }
  };
  for (const message of messages) {
    if (message.role === 'user') settle(message.text);
    else message.questions?.forEach((question, index) => open.push({ id: questionId(message.id, index), question, at: Date.parse(message.timestamp) }));
  }
  if (!open.length) return states;
  for (const run of [...runs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) if (!delivered.has(run.id) && !unsentAnswer(run)) settle(run.prompt, Date.parse(run.createdAt));
  const unsent = new Set(runs.filter(unsentAnswer).map(run => run.id));
  for (const { id } of open) {
    const key = answerKey(sessionId, id);
    if (sending.has(key)) states.set(id, { sending: true });
    else if (sent[key] !== undefined && !unsent.has(sent[key])) states.set(id, {});
  }
  return states;
}

/** An answer that was stopped before it went out leaves its question open, also once its run is no longer listed. */
export function forgetUnsentAnswers(sessionId: string, runs: readonly Run[]): void {
  const unsent = new Set(runs.filter(unsentAnswer).map(run => run.id)), prefix = answerKey(sessionId, '');
  const gone = ([key, run]: [string, string]) => key.startsWith(prefix) && unsent.has(run);
  if (!unsent.size || !Object.entries(sentAnswers().sent).some(gone)) return;
  show({ ...sentAnswers(), sent: keep(sent => Object.fromEntries(Object.entries(sent).filter(entry => !gone(entry)))) });
}

/**
 * Sends the answer as the conversation's next message, as the composer would with its model and effort: Tower queues it,
 * or inserts it into the running turn, by its usual judgment. What is written in the composer stays.
 */
export async function sendAnswer(sessionId: string, id: string, question: AgentQuestion, answer: string, token: string): Promise<void> {
  const key = answerKey(sessionId, id), node = nodeOf(sessionId), request = `answer:${key}`;
  if (sentAnswers().sending.has(key)) return;
  show({ ...sentAnswers(), sending: new Set([...sentAnswers().sending, key]) });
  let sent = sentAnswers().sent;
  try {
    const { model, effort } = getComposerState(sessionId).draft;
    const body = JSON.stringify({ prompt: answerText(question, answer), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    const headers = nodeHeaders(node, { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, request, body);
    const { run } = await api<{ run: Run }>(pathFor(sessionId, local => `/api/sessions/${encodeURIComponent(local)}/messages`), { method: 'POST', headers, body });
    settleRequest(node, request);
    sent = keep(current => acknowledgeSession(current, key, scopedId(node, run.id)));
  } catch (error) { settleRequest(node, request, error); throw error; }
  finally { show({ sent, sending: new Set([...sentAnswers().sending].filter(item => item !== key)) }); }
}
