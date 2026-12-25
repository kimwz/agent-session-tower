import { agentQuestions } from '../../shared/questions.js';
import type { Run } from '../../shared/types.js';

/** The history keeps every question; a run only the latest, for pages and notifications until the history is read. */
export const MAX_ASKED = 5;
const MAX_ID_CHARS = 200;

/** Notes what a completed message of this turn asks. False when that is nothing, or known already. */
export function addAsked(run: Run, id: string, value: unknown, now: () => number = Date.now): boolean {
  const questions = agentQuestions(value);
  if (!questions || !id || id.length > MAX_ID_CHARS || run.asked?.some(asked => asked.id === id)) return false;
  run.asked = [...(run.asked ?? []), { id, askedAt: new Date(now()).toISOString(), questions }].slice(-MAX_ASKED);
  return true;
}
