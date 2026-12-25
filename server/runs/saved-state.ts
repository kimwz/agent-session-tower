import { isAbsolute } from 'node:path';
import type { AskedQuestions, Run, RunDelegation, RunHostTodo, Session } from '../../shared/types.js';
import { attachmentMetadata } from '../stores/attachments.js';
import { validEffort, validModelId } from '../providers/models.js';
import { PROVIDERS } from '../providers/discovery.js';
import { MAX_LIMITS } from './run-records.js';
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

export function isSavedHostTodo(value: unknown): value is RunHostTodo {
  const item = value as Partial<RunHostTodo> | null | undefined;
  return typeof item?.assignment === 'string' && UUID.test(item.assignment) && typeof item.todo === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.todo)
    && (item.runId === undefined || typeof item.runId === 'string' && UUID.test(item.runId));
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
    && (run.hostTodo === undefined || isSavedHostTodo(run.hostTodo))
    && (run.steering === undefined || isSavedSteering(run.steering, run))
    && (run.ownerStopped === undefined || run.ownerStopped === true)
    && (run.takenBack === undefined || run.takenBack === true)
    && (run.denied === undefined || isSavedDenials(run.denied))
    && (run.permissionRequestedAt === undefined || (typeof run.permissionRequestedAt === 'string' && Number.isFinite(Date.parse(run.permissionRequestedAt))))
    && (run.permissionDecisionRevisions === undefined || (typeof run.permissionDecisionRevisions === 'object' && run.permissionDecisionRevisions !== null && Object.entries(run.permissionDecisionRevisions).every(([id, revision]) => UUID.test(id) && typeof revision === 'string')))
    && (run.permissionRequestIds === undefined || (Array.isArray(run.permissionRequestIds) && run.permissionRequestIds.every(id => typeof id === 'string' && UUID.test(id))))
    && (run.permissionNotice === undefined || (typeof run.permissionNotice === 'object' && run.permissionNotice !== null && typeof run.permissionNotice.targetRunId === 'string' && UUID.test(run.permissionNotice.targetRunId)))
    && (run.scheduled === undefined || isSavedSchedule(run.scheduled, run))
    && (run.asked === undefined || isSavedAsked(run.asked))
    && isSavedAttachments(run.attachments)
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

/**
 * A continuation after a usage limit as its row keeps it. A version from before it refuses to load any run when one has a
 * `resume` or files it does not expect; after an undone update it reads this as an agent's own wakeup instead. With files
 * it would send the request without them: their row says a time long past, which that version ends as missed and says so.
 */
type SavedSchedule = Omit<NonNullable<Run['scheduled']>, 'limits'> & { usageLimit?: { limits?: number; files?: { at: string; attachments: NonNullable<Run['attachments']> } } };

export function savedLimit<T extends Pick<Run, 'scheduled' | 'attachments'>>(run: T): T {
  if (run.scheduled?.resume !== 'limit') return run;
  const { attachments, ...rest } = run, { resume: _resume, limits, ...scheduled } = run.scheduled;
  const files = attachments?.length ? { at: scheduled.at, attachments } : undefined;
  return { ...rest, scheduled: { ...scheduled, ...(files ? { at: new Date(0).toISOString() } : {}), usageLimit: { ...(limits ? { limits } : {}), ...(files ? { files } : {}) } } as SavedSchedule } as T;
}

export function unsavedLimit(run: Run): Run {
  const { usageLimit, ...scheduled } = (run.scheduled ?? {}) as SavedSchedule;
  if (!usageLimit) return run;
  const { limits, files } = usageLimit;
  return { ...run, ...(files ? { attachments: files.attachments } : {}), scheduled: { ...scheduled, ...(files ? { at: files.at } : {}), resume: 'limit', ...(limits ? { limits } : {}) } };
}

function isSavedLimit(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { limits, files } = value as NonNullable<SavedSchedule['usageLimit']>;
  return (limits === undefined || (Number.isInteger(limits) && limits >= 1 && limits < MAX_LIMITS))
    && (files === undefined || (!!files && Number.isFinite(Date.parse(files.at)) && Array.isArray(files.attachments) && isSavedAttachments(files.attachments)));
}

const isSavedAttachments = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.length <= 10 && value.every(item => attachmentMetadata(item)));

export function isSavedSchedule(value: unknown, run: Partial<Run>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const scheduled = value as Partial<SavedSchedule>;
  return typeof scheduled.at === 'string' && Number.isFinite(Date.parse(scheduled.at))
    && typeof scheduled.afterRunId === 'string' && UUID.test(scheduled.afterRunId) && scheduled.afterRunId !== run.id
    && (scheduled.backgroundRecoveryAttempt === undefined || (Number.isInteger(scheduled.backgroundRecoveryAttempt) && scheduled.backgroundRecoveryAttempt >= 1 && scheduled.backgroundRecoveryAttempt <= 3))
    && (scheduled.resume === undefined || scheduled.resume === 'update' || scheduled.resume === 'permission')
    && (scheduled.usageLimit === undefined || (scheduled.resume === undefined && isSavedLimit(scheduled.usageLimit)))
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
