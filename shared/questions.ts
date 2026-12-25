import type { AgentQuestion } from './types.js';

/*
 * Questions Codex asks while it goes on working. Nothing waits for them: the answer is an ordinary message that names its
 * question, so it reads the same to the agent, in the history and on every computer.
 */

/** The tool Codex records them as; its live message carries them in `questions`. */
export const QUESTION_TOOL = 'request_user_input_async';
export const MAX_QUESTIONS = 10;
export const MAX_OPTIONS = 12;
export const MAX_TITLE_CHARS = 2000;
export const MAX_OPTION_CHARS = 300;

function plainText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The questions in what a provider sent or recorded, within bounds; undefined when it asks nothing. */
export function agentQuestions(value: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const questions = value.slice(0, MAX_QUESTIONS).flatMap((item): AgentQuestion[] => {
    const title = plainText(item?.title, MAX_TITLE_CHARS);
    const options = Array.isArray(item?.options) ? [...new Set<string>(item.options.slice(0, MAX_OPTIONS).map((option: unknown) => plainText(option, MAX_OPTION_CHARS)).filter(Boolean))] : [];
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
