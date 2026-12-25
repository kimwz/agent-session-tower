import { isAbsolute } from 'node:path';
import type { AskedQuestions, Run, RunDelegation, Session } from '../../shared/types.js';
import { attachmentMetadata } from '../stores/attachments.js';
import { validEffort, validModelId } from '../providers/models.js';
import { PROVIDERS } from '../providers/discovery.js';
import type { SessionOrigin } from './origin.js';
import { isSavedDenials } from './denials.js';

/** Nothing restored from disk is trusted: these guards decide what may re-enter the queue. */
export const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

export function isSavedDelegation(value: unknown): value is RunDelegation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<RunDelegation>;
  return typeof item.parentRunId === 'string' && UUID.test(item.parentRunId) && typeof item.rootRunId === 'string' && UUID.test(item.rootRunId)
    && (item.publicChain === undefined || typeof item.publicChain === 'boolean');
}

export interface CreatedSession {
  session: Session;
  runId: string;
  confirmed: boolean;
  seenNative?: boolean;
  title?: string;
  /** Absent in records written before provenance existed; the worker fills it once at startup. */
  origin?: SessionOrigin;
}

/** Looks at the shape alone: the bounds of the Tower that saved it may have been others. */
function isSavedAsked(value: unknown): value is AskedQuestions[] {
  return Array.isArray(value) && value.every(asked => typeof asked?.id === 'string' && typeof asked.askedAt === 'string' && Number.isFinite(Date.parse(asked.askedAt))
    && Array.isArray(asked.questions) && asked.questions.every((question: Partial<AskedQuestions['questions'][number]> | null) => typeof question?.title === 'string'
      && (question.options === undefined || Array.isArray(question.options) && question.options.every(option => typeof option === 'string'))));
}

export function isSavedRun(value: unknown): value is Run {
  if (!value || typeof value !== 'object') return false;
  const run = value as Partial<Run>;
  return typeof run.id === 'string' && typeof run.sessionId === 'string' && typeof run.prompt === 'string'
    && typeof run.createdAt === 'string' && typeof run.output === 'string'
    && (run.model === undefined || validModelId(run.model))
    && (run.effort === undefined || validEffort(run.effort))
    && (run.codexApprovalsReviewer === undefined || ['user', 'auto_review'].includes(run.codexApprovalsReviewer))
    && (run.autoPromptId === undefined || UUID.test(run.autoPromptId))
    && (run.delegation === undefined || isSavedDelegation(run.delegation))
    && (run.steering === undefined || isSavedSteering(run.steering, run))
    && (run.ownerStopped === undefined || run.ownerStopped === true)
    && (run.denied === undefined || isSavedDenials(run.denied))
    && (run.permissionRequestedAt === undefined || (typeof run.permissionRequestedAt === 'string' && Number.isFinite(Date.parse(run.permissionRequestedAt))))
    && (run.permissionDecisionRevisions === undefined || (typeof run.permissionDecisionRevisions === 'object' && run.permissionDecisionRevisions !== null && Object.entries(run.permissionDecisionRevisions).every(([id, revision]) => UUID.test(id) && typeof revision === 'string')))
    && (run.permissionRequestIds === undefined || (Array.isArray(run.permissionRequestIds) && run.permissionRequestIds.every(id => typeof id === 'string' && UUID.test(id))))
    && (run.permissionNotice === undefined || (typeof run.permissionNotice === 'object' && run.permissionNotice !== null && typeof run.permissionNotice.targetRunId === 'string' && UUID.test(run.permissionNotice.targetRunId)))
    && (run.scheduled === undefined || isSavedSchedule(run.scheduled, run))
    && (run.asked === undefined || isSavedAsked(run.asked))
    && (run.attachments === undefined || (Array.isArray(run.attachments) && run.attachments.length <= 10 && run.attachments.every(item => attachmentMetadata(item))))
    && ['queued', 'running', 'completed', 'error', 'cancelled'].includes(run.status ?? '');
}

export function isSavedSteering(value: unknown, run: Partial<Run>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const steering = value as Partial<NonNullable<Run['steering']>>;
  const timestamp = (candidate: unknown): candidate is string => typeof candidate === 'string' && Number.isFinite(Date.parse(candidate));
  return typeof steering.targetRunId === 'string' && UUID.test(steering.targetRunId) && steering.targetRunId !== run.id
    && ['sending', 'delivered', 'uncertain'].includes(steering.state ?? '') && timestamp(steering.requestedAt)
    && (steering.deliveredAt === undefined || timestamp(steering.deliveredAt))
    && (steering.state !== 'delivered' || steering.deliveredAt !== undefined)
    && run.status !== 'queued';
}

export function isSavedSchedule(value: unknown, run: Partial<Run>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const scheduled = value as Partial<NonNullable<Run['scheduled']>>;
  return typeof scheduled.at === 'string' && Number.isFinite(Date.parse(scheduled.at))
    && typeof scheduled.afterRunId === 'string' && UUID.test(scheduled.afterRunId) && scheduled.afterRunId !== run.id
    && (scheduled.backgroundRecoveryAttempt === undefined || (Number.isInteger(scheduled.backgroundRecoveryAttempt) && scheduled.backgroundRecoveryAttempt >= 1 && scheduled.backgroundRecoveryAttempt <= 3))
    && (scheduled.resume === undefined || scheduled.resume === 'update' || scheduled.resume === 'permission')
    && run.steering === undefined && !run.attachments?.length;
}

export function isCreatedSession(value: unknown): value is CreatedSession {
  if (!value || typeof value !== 'object') return false;
  const created = value as Partial<CreatedSession>;
  const session = created.session;
  return typeof created.runId === 'string' && typeof created.confirmed === 'boolean' && !!session
    && PROVIDERS.includes(session.provider) && typeof session.id === 'string' && session.id.startsWith(`${session.provider}:`)
    && typeof session.nativeId === 'string' && (!created.confirmed || UUID.test(session.nativeId))
    && typeof session.cwd === 'string' && isAbsolute(session.cwd)
    && typeof session.title === 'string' && typeof session.createdAt === 'string' && typeof session.updatedAt === 'string'
    && typeof session.lastMessage === 'string' && (created.title === undefined || typeof created.title === 'string');
}
