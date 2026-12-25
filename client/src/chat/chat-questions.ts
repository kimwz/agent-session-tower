import type { AgentQuestion, AskedQuestions, ChatMessage, Run } from '../../../shared/types';
import { answerText, QUESTION_TOOL, questionId, questionsText, takeAnswered, answersNothing } from '../../../shared/questions';
import { REQUEST_TOKEN_HEADER } from '../../../shared/app-identity';
import { api } from '../common/lib';
import { nodeHeaders, nodeOf, pathFor, scopedId, settleRequest } from '../remote/scope';
import { getComposerState } from './chat-drafts';

/** A question that is not open: its answer, when this page can see it, or on its way. */
export interface QuestionState { answer?: string; sending?: boolean }

const answerKey = (sessionId: string, question: string) => `${sessionId}\n${question}`;
/** Answers on their way, also of a conversation that was closed meanwhile and is opened again. */
let sending: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
export const sendingAnswers = (): ReadonlySet<string> => sending;
export function subscribeSending(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function show(next: ReadonlySet<string>) { sending = next; for (const listener of listeners) listener(); }

/**
 * Codex answers each question call with a receipt, which is no work to show, or with why it did not ask. The reasons come in
 * any words, so only the receipt that accepts the call means it was asked; until there is one, it is taken as asked. One
 * that was not asked is a tool call like any other, unless a search opened the conversation at it.
 */
export function settledQuestions(messages: readonly ChatMessage[], foundId?: string): readonly ChatMessage[] {
  const asked = new Set(messages.flatMap(message => message.questions && message.callId ? [message.callId] : []));
  if (!asked.size) return messages;
  const ofQuestion = (message: ChatMessage) => message.callId !== undefined && asked.has(message.callId);
  const notAsked = new Set(messages.filter(message => ofQuestion(message) && message.toolName === 'result' && !/"accepted"\s*:\s*true/.test(message.text)).map(message => message.callId));
  return messages.flatMap(message => {
    if (!ofQuestion(message)) return [message];
    if (!notAsked.has(message.callId)) return message.questions ? [message] : [];
    if (!message.questions) return [message];
    return [{ ...message, ...(message.id === foundId ? {} : { role: 'tool' as const, toolName: QUESTION_TOOL }), questions: undefined }];
  });
}

const asMessage = ({ id, askedAt, questions }: AskedQuestions): ChatMessage => ({ id, role: 'assistant', text: questionsText(questions), timestamp: askedAt, questions });

/**
 * The loaded history with its questions settled, and at the end those only the run list has: what was asked since, until
 * the history holds it, and what the latest turn asked before the loaded page began while it still waits for an answer.
 * `asked` has every one asked before the page too, answered or of an earlier turn: an answer on the page may be theirs,
 * and not the next question's of the same title.
 */
export function withAsked(history: readonly ChatMessage[], runs: readonly Run[], delivered: ReadonlySet<string>, foundId?: string): { shown: readonly ChatMessage[]; asked: readonly ChatMessage[] } {
  const messages = settledQuestions(history, foundId), known = new Set(history.map(message => message.id));
  const first = history.length ? Date.parse(history[0].timestamp) : -Infinity, last = history.length ? Date.parse(history[history.length - 1].timestamp) : -Infinity;
  const turn = runs.filter(run => run.startedAt && !run.steering).sort((a, b) => Date.parse(b.startedAt!) - Date.parse(a.startedAt!))[0];
  const asked = runs.flatMap(run => run.asked ?? []).filter(item => !known.has(item.id) && known.add(item.id)).sort((a, b) => Date.parse(a.askedAt) - Date.parse(b.askedAt));
  const before = asked.filter(item => Date.parse(item.askedAt) < first).map(asMessage), latest = new Set(turn?.asked?.map(item => item.id));
  const states = before.length ? questionStates('', [...before, ...messages], runs, delivered, new Set(), {}) : undefined;
  const waiting = before.filter(message => latest.has(message.id) && message.questions!.some((_, index) => !states!.has(questionId(message.id, index))));
  const since = asked.filter(item => Date.parse(item.askedAt) >= last).map(asMessage);
  const shown = waiting.length + since.length ? [...messages, ...waiting, ...since] : messages;
  return { shown, asked: waiting.length < before.length ? [...before, ...messages, ...since] : shown };
}

/**
 * The questions that are answered or being answered: only what an answer names is locked (see takeAnswered). `delivered`
 * are the runs whose message the history already shows, `sent` the run each answer sent here became, by question, which
 * counts until the run list has that run.
 */
export function questionStates(sessionId: string, messages: readonly ChatMessage[], runs: readonly Run[], delivered: ReadonlySet<string>, sending: ReadonlySet<string>, sent: Readonly<Record<string, string>>): Map<string, QuestionState> {
  const states = new Map<string, QuestionState>();
  const open: { id: string; question: AgentQuestion; at: number }[] = [];
  const settle = (text: string, at = Infinity) => {
    const asked = open.filter(item => item.at <= at);
    for (const { item, answer } of takeAnswered(asked, text)) { states.set(item.id, { answer }); open.splice(open.indexOf(item), 1); }
  };
  if (!messages.some(message => message.questions)) return states;
  // Sent again after a usage limit, a message stands in the history twice and answers once.
  const repeated = runs.filter(run => run.scheduled?.resume === 'limit' && delivered.has(run.id)).map(run => run.prompt.trim()), said = new Set<string>();
  // By time, since an open question of an earlier page stands at the end.
  for (const message of [...messages].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))) {
    if (message.role === 'user') {
      const text = message.text.trim(), again = said.has(text) ? repeated.indexOf(text) : -1;
      said.add(text);
      if (again < 0) settle(message.text); else repeated.splice(again, 1);
    } else message.questions?.forEach((question, index) => open.push({ id: questionId(message.id, index), question, at: Date.parse(message.timestamp) }));
  }
  if (!open.length) return states;
  for (const run of [...runs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) if (!delivered.has(run.id) && !answersNothing(run)) settle(run.prompt, Date.parse(run.createdAt));
  for (const { id } of open) {
    if (sending.has(answerKey(sessionId, id))) states.set(id, { sending: true });
    else if (sent[id] !== undefined && !runs.some(run => run.id === sent[id])) states.set(id, {});
  }
  return states;
}

/**
 * Sends the answer as the conversation's next message, as the composer would with its model and effort: Tower queues it,
 * or inserts it into the running turn, by its usual judgment. What is written in the composer stays. `taken` hears the
 * run it became before the answer stops being on its way, so the question is not open in between.
 */
export async function sendAnswer(sessionId: string, id: string, question: AgentQuestion, answer: string, token: string, taken: (runId: string) => void): Promise<void> {
  const key = answerKey(sessionId, id), node = nodeOf(sessionId), request = `answer:${key}`;
  if (sending.has(key)) return;
  show(new Set([...sending, key]));
  try {
    const { model, effort } = getComposerState(sessionId).draft;
    const body = JSON.stringify({ prompt: answerText(question, answer), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    const headers = nodeHeaders(node, { 'Content-Type': 'application/json', [REQUEST_TOKEN_HEADER]: token }, request, body);
    const { run } = await api<{ run: Run }>(pathFor(sessionId, local => `/api/sessions/${encodeURIComponent(local)}/messages`), { method: 'POST', headers, body });
    settleRequest(node, request);
    taken(scopedId(node, run.id));
  } catch (error) { settleRequest(node, request, error); throw error; }
  finally { show(new Set([...sending].filter(item => item !== key))); }
}
