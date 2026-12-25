/** How a channel's conversations are found among Tower's runs, and how their turns are admitted. */
import type { Run, RunOrigin } from '../../shared/types.js';
import type { RunManager } from '../runs/manager.js';
import type { SlackWorkflow } from '../../shared/slack.js';
import type { ConversationOptions } from './conversations.js';

type Runs = Pick<RunManager, 'list'>;
interface Conversations { workflows(): ReadonlyArray<Pick<SlackWorkflow, 'id' | 'mode' | 'sessionId'>> }
const conversations = (coordinator: Conversations) => coordinator.workflows().filter(item => item.mode === 'conversation');

/** Every conversation's session, including the one a conversation still waiting to record it was given. */
export function coordinatorSessionIds(coordinator: Conversations, runs: Runs): string[] {
  let all: Run[] | undefined;
  return [...new Set(conversations(coordinator).flatMap(item => item.sessionId ? [item.sessionId] : (all ??= runs.list()).filter(run => run.autoPromptId === item.id).map(run => run.sessionId)))];
}

/** The conversation a session is: its own, or the one whose run made it. */
export function workflowOfSession(coordinator: Conversations, runs: Runs, sessionId: string): string | undefined {
  // list(id) keeps the copying to this session's runs; the filter also holds for stand-ins that ignore it.
  const own = new Set(runs.list(sessionId).filter(run => run.sessionId === sessionId).map(run => run.autoPromptId));
  return conversations(coordinator).find(item => item.sessionId === sessionId || own.has(item.id))?.id;
}

/** What the coordinator reads of Tower's runs. */
export function conversationRuns(runs: Pick<RunManager, 'list' | 'followed'>): Required<Pick<ConversationOptions, 'findConversation' | 'getSessionRuns' | 'getRun'>> {
  return {
    findConversation: id => { const run = runs.list().find(run => run.autoPromptId === id); return run && { sessionId: run.sessionId, runId: run.id }; },
    getSessionRuns: id => runs.list(id).filter(run => run.sessionId === id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    getRun: id => runs.followed(id),
  };
}

/** Whatever a conversation starts carries words from outside, so all of it is admitted as untrusted. */
export const conversationAdmission = (origin: RunOrigin) => ({ origin, untrustedInput: true as const });
/** A conversation's own turn. It holds Tower's policy, so it never runs without its instructions. */
export const turnAdmission = (origin: RunOrigin, autoPromptId: string, instructions?: string) =>
  ({ autoPromptId, ...conversationAdmission(origin), ...(instructions ? { instructions: { text: instructions, required: true } } : {}) });
