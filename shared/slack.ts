import type { Provider } from './types.js';

export interface SlackRule {
  id: string;
  name: string;
  enabled: boolean;
  condition: string;
  instructions: string;
  replyInstructions: string;
  provider: Provider;
  model?: string;
  cwd?: string;
  /** Owner pre-authorization: delegating with this rule permits one truthful result reply. Slack replies and reactions need no authorization; this binds the report to the task. */
  autoReply?: boolean;
}
/** A file on a Slack message, as metadata only: its bytes are read with the account's token when a turn needs them. */
export interface SlackFile { id: string; name: string; mimetype: string; size: number }
export interface SlackMessage { user: string; text: string; ts: string; files?: SlackFile[] }
export interface SlackMention {
  id: string;
  teamId: string;
  channel: string;
  user: string;
  ts: string;
  threadTs: string;
  text: string;
  /** GitHub: a pull request that asked for a review; replies are posted as reviews, with the verdicts allowed then. */
  review?: { verdicts: 'comment' | 'any' };
}
/**
 * A later message in the thread of a conversation that already began. A message that mentions the owner is followed
 * as it is; any other is followed when a fast judgment finds it asks something of the owner.
 */
export interface SlackFollowUp {
  ts: string;
  user: string;
  text: string;
  mentioned?: boolean;
  /** received: waiting for a judgment; pending: waiting to reach the conversation; delivering: claimed before handing it over. */
  status: 'received' | 'pending' | 'delivering' | 'delivered' | 'skipped' | 'error' | 'uncertain';
  receivedAt: string;
  /** How likely the judgment found it is for the owner, 0–1. */
  addressed?: number;
  /** Why it was skipped or failed. */
  reason?: string;
  runId?: string;
  deliveredAt?: string;
}
export type SlackWorkflowState = 'received' | 'matching' | 'ignored' | 'dispatching' | 'running' | 'composing' | 'sending' | 'completed' | 'error' | 'admission-uncertain' | 'reply-uncertain';
export interface SlackWorkflow {
  id: string;
  mode?: 'conversation';
  /** How work this conversation delegates is approved, fixed when it began (GitHub coordinators). */
  approvals?: 'auto' | 'owner';
  conversationClaimed?: boolean;
  delegatedTasks?: Array<{ requestKey: string; requestId: string; prompt: string; provider: Provider; model?: string; cwd?: string; submitted?: boolean; submissionError?: string; delegatedRunId?: string; createdSessionId?: string; delegatedFinished?: boolean; notificationClaimed?: boolean; notifiedRunId?: string; notificationError?: string }>;
  replies?: Array<{ requestKey: string; text: string; status: 'proposed' | 'sending' | 'sent' | 'uncertain'; approvedAt?: string; ts?: string }>;
  ownerConditionalReply?: { mode?: 'composed'; ruleId?: string; requestIds?: string[]; instruction?: string; requestId: string; requestKey: string; text: string; status: 'pending' | 'sent' | 'blocked' | 'cancelled' | 'uncertain'; authorizedAt: string; evidence?: string };
  ownerReplySelection?: { requestKey: string; text: string };
  /**
   * Slack conversations only. The owner told Tower not to send (`true`), or an owner message could not be understood
   * (`unclear`, until one is): no reply goes out, nor does a rule's automatic report, until the owner gives a send
   * permission or approves a reply.
   */
  repliesHeld?: true | 'unclear';
  /** `ts` names a later thread message the reaction went on; the request message otherwise. */
  reactions?: Array<{ name: string; action: 'add' | 'remove'; at: string; ts?: string }>;
  /**
   * Tower's own working reaction on the request and on later messages it took up (Slack conversations only).
   * add: to put on, or whether it went on is uncertain; on: put on, or putting it on failed; off: taken off, or the
   * attempt failed (error).
   */
  workingMarks?: Array<{ ts: string; name: string; state: 'add' | 'on' | 'off'; error?: string }>;
  /** Later thread messages, oldest first (Slack conversations only). */
  followUps?: SlackFollowUp[];
  mention: SlackMention;
  status: SlackWorkflowState;
  createdAt: string;
  updatedAt: string;
  rules: SlackRule[];
  rule?: SlackRule;
  thread?: SlackMessage[];
  prompt?: string;
  autoPromptId?: string;
  runId?: string;
  sessionId?: string;
  reason?: string;
  reply?: string;
  replyTs?: string;
  error?: string;
}
export interface SlackPublicStatus {
  tone?: SlackToneGuide;
  language?: 'ko' | 'en';
  allowSelfMentions?: boolean;
  /** The emoji Tower puts on a message while working on it; unset turns it off. */
  workingReaction?: string;
  connected: boolean;
  enabled: boolean;
  status: string;
  account?: { teamId: string; userId: string; teamName?: string; userName?: string };
  error?: string;
  rules: SlackRule[];
  events: SlackWorkflow[];
}

/**
 * One conversation as lists show it: what cards, read marks and hiding finished sessions need, without any message
 * body. The whole record is read on its own when it is opened.
 */
export interface SlackWorkflowSummary extends Pick<SlackWorkflow, 'id' | 'mode' | 'status' | 'sessionId' | 'runId' | 'autoPromptId' | 'createdAt' | 'reason' | 'error'> {
  /** `slackCompletionRevision` of the whole record. */
  revision: string;
  /** `slackActivityAt` of the whole record. */
  activityAt: string;
  /** The mention without Slack's markup, cut to a card's title; empty when nothing else was written. */
  title: string;
  mention: Omit<SlackMention, 'id' | 'text' | 'review'>;
  rule?: Pick<SlackRule, 'name'>;
  /** A reply reached Slack. */
  replied?: true;
  /** How many replies the conversation has proposed or sent. */
  replyCount?: number;
  /** The start of the latest reply; `replyCut` when there is more of it, and `replyTs` tells one sent reply from the next. */
  reply?: string;
  replyTs?: string;
  replyCut?: true;
  /** Finished delegated work that has a session of its own; other delegated work is not listed. */
  delegatedTasks?: Array<{ createdSessionId: string; delegatedFinished: true }>;
}
/** The connection with every conversation summarized. */
export interface SlackStatusSummary extends Omit<SlackPublicStatus, 'events'> { events: SlackWorkflowSummary[] }

const TITLE_LENGTH = 160;
/** Every page holds the excerpt of every conversation, so it stays short. */
export const SLACK_REPLY_EXCERPT = 50;
/** Follow-ups the conversation took up or is taking up; unjudged, skipped and failed ones are not its activity. */
const takenUp = new Set<SlackFollowUp['status']>(['pending', 'delivering', 'delivered', 'uncertain']);

/** When the conversation last had something new: its mention, or the latest later message it took up. */
export function slackActivityAt(workflow: SlackWorkflow): string {
  return (workflow.followUps ?? []).reduce((latest, followUp) => takenUp.has(followUp.status) && followUp.receivedAt > latest ? followUp.receivedAt : latest, workflow.createdAt);
}

/**
 * Names the result of a finished conversation, empty while there is none. Run identity changes on each completed
 * coordinator turn; incidental setting/selection saves do not. Browsers keep these values as their read marks: another
 * way of computing them would show every finished conversation as unread again.
 */
export function slackCompletionRevision(workflow: SlackWorkflow): string {
  if (workflow.status !== 'completed') return '';
  const content = JSON.stringify([workflow.runId || workflow.createdAt, workflow.reason || '', workflow.replies?.length ? '' : workflow.reply || '', (workflow.replies || []).map(reply => [reply.requestKey, reply.text])]);
  let hash = 2166136261;
  for (let i = 0; i < content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i), 16777619);
  return `${workflow.runId || workflow.createdAt}:${hash >>> 0}`;
}

export function summarizeSlackWorkflow(workflow: SlackWorkflow): SlackWorkflowSummary {
  const { teamId, channel, user, ts, threadTs, text } = workflow.mention;
  const finished = (workflow.delegatedTasks ?? []).flatMap(task => task.createdSessionId && task.delegatedFinished ? [{ createdSessionId: task.createdSessionId, delegatedFinished: true as const }] : []);
  // Not cut inside an emoji, which would leave half of it.
  const excerpt = workflow.reply?.slice(0, SLACK_REPLY_EXCERPT).replace(/[\uD800-\uDBFF]$/, '');
  return {
    id: workflow.id, mode: workflow.mode, status: workflow.status, sessionId: workflow.sessionId, runId: workflow.runId, revision: slackCompletionRevision(workflow), autoPromptId: workflow.autoPromptId,
    createdAt: workflow.createdAt, activityAt: slackActivityAt(workflow),
    title: text.replace(/<@[^>]+>/g, '').replace(/<([^>|]+)\|([^>]+)>/g, '$2').replace(/\s+/g, ' ').trim().slice(0, TITLE_LENGTH),
    mention: { teamId, channel, user, ts, threadTs },
    ...(workflow.rule ? { rule: { name: workflow.rule.name } } : {}),
    reason: workflow.reason, error: workflow.error,
    ...(workflow.replyTs || workflow.replies?.some(reply => reply.status === 'sent') ? { replied: true } : {}),
    ...(workflow.replies?.length ? { replyCount: workflow.replies.length } : {}),
    ...(excerpt ? { reply: excerpt, ...(workflow.replyTs ? { replyTs: workflow.replyTs } : {}), ...(excerpt.length < workflow.reply!.length ? { replyCut: true } : {}) } : {}),
    ...(finished.length ? { delegatedTasks: finished } : {}),
  };
}

export function summarizeSlackStatus(status: SlackPublicStatus): SlackStatusSummary {
  return { ...status, events: status.events.map(summarizeSlackWorkflow) };
}

export interface SlackToneGuide { guide: string; enabled: boolean; status: 'idle' | 'collecting' | 'ready' | 'error'; sampleCount?: number; updatedAt?: string; error?: string }
