import type { SlackWorkflowSummary } from '../../../shared/slack';
import { slackWorkflowWorking } from './slack-monitor';

export const SLACK_READ_KEY = 'tower.slack-read.v1';
export type SlackReadState = Record<string, string>;
export function slackCardState(event: Pick<SlackWorkflowSummary, 'status' | 'replied'>, unread: boolean): 'working' | 'unread' | 'replied' | '' {
  if (slackWorkflowWorking(event)) return 'working';
  if (unread) return 'unread';
  return event.replied ? 'replied' : '';
}
export function readSlackState(value: string | null): SlackReadState {
  try {
    const parsed: unknown = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.fromEntries(Object.entries(parsed).filter(([, revision]) => typeof revision === 'string')) : {};
  } catch { return {}; }
}

/**
 * Whether everything a finished conversation shows besides its chat is on screen: the replies it proposed arrive on
 * their own, above the chat. `shown` is the revision whose replies are there.
 */
export function slackProposalsShown(workflow: Pick<SlackWorkflowSummary, 'replyCount' | 'revision'> | undefined, shown: string): boolean {
  return !workflow?.replyCount || shown === workflow.revision;
}
