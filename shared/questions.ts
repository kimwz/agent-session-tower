import type { AgentQuestion, Run } from './types.js';

/*
 * Questions Codex asks while it goes on working. Nothing waits for them: the answer is an ordinary message that names its
 * question, so it reads the same to the agent, in the history and on every computer.
 */

/** The tool Codex records them as; its live message carries them in `questions`. */
export const QUESTION_TOOL = 'request_user_input_async';
export const MAX_QUESTIONS = 10;
export const MAX_OPTIONS = 12;
/** Of a question and of each option: an option is sent as the answer, so none anyone would write is cut. */
export const MAX_TEXT_CHARS = 2000;

function plainText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…` : text;
}

/** The questions in what a provider sent or recorded, within bounds; undefined when it asks nothing. */
export function agentQuestions(value: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const questions = value.slice(0, MAX_QUESTIONS).flatMap((item): AgentQuestion[] => {
    const title = plainText(item?.title);
    const options = Array.isArray(item?.options) ? [...new Set<string>(item.options.slice(0, MAX_OPTIONS).map(plainText).filter(Boolean))] : [];
    return title ? [{ title, ...(options.length ? { options } : {}) }] : [];
  });
  return questions.length ? questions : undefined;
}

/** The questions as Codex writes them in the text of their message. */
export function questionsText(questions: readonly AgentQuestion[]): string {
  return questions.map(question => [question.title, ...(question.options ?? []).map(option => `- ${option}`)].join('\n')).join('\n\n');
}

/** `message` is the ID of the message that asks, the same live and in the history. */
export const questionId = (message: string, index: number): string => `${message}:${index}`;

export const answerText = (question: AgentQuestion, answer: string): string => `"${question.title}" → "${answer}"`;

/** The answer `text` gives to this question, if it gives one. */
export function answerTo(question: AgentQuestion, text: string): string | undefined {
  const start = `"${question.title}" → "`, message = text.replace(/\r\n?/g, '\n'), at = message.indexOf(start);
  if (at < 0) return undefined;
  const rest = message.slice(at + start.length), end = rest.search(/"(?=\n|$)/);
  return end < 0 ? undefined : rest.slice(0, end);
}

/**
 * Takes the questions `text` answers out of `open`, which is in the order they were asked. An answer names its question by
 * the title alone: asked more than once in the same words, the latest that offers this very answer is meant, else the latest.
 */
export function takeAnswered<T extends { question: AgentQuestion }>(open: T[], text: string): { item: T; answer: string }[] {
  const taken = new Map<string, { item: T; answer: string }>();
  for (const item of open) {
    const answer = answerTo(item.question, text);
    if (answer === undefined) continue;
    const before = taken.get(item.question.title);
    if (!before || item.question.options?.includes(answer) || !before.item.question.options?.includes(answer)) taken.set(item.question.title, { item, answer });
  }
  for (const { item } of taken.values()) open.splice(open.indexOf(item), 1);
  return [...taken.values()];
}

/**
 * Whether a run's message answers nothing: it ended before the agent had it, so what it answered is still open, or it
 * goes on after a usage limit and at most repeats a message that counts already.
 */
export const answersNothing = (run: Run): boolean => run.scheduled?.resume === 'limit' || ((run.status === 'cancelled' || run.status === 'error') && !run.startedAt);
