import { MASTER_MESSAGE_MARK, REPORT_MARK, TOWER_NOTICE } from '../../shared/task-notification.js';
import { isAbsolute } from 'node:path';
import type { Run, Session } from '../../shared/types.js';
import { TowerError, type ErrorKind, type TowerErrorOptions } from '../../shared/errors.js';

/** What a run record is and how it ends, shared by the run manager and its parts. */
export class RunError extends TowerError {
  /** Nothing was accepted and the same request may succeed a little later (a full queue, a save that failed). */
  retryable?: boolean;
  commitDisposition?: 'committed' | 'not-committed' | 'unknown';
  constructor(message: string, kind: ErrorKind = 'invalid', options: TowerErrorOptions = {}) { super(kind, message, options); }
}
export function notAdmitted(error: RunError): RunError { if (error.disposition === 'uncertain') return error; error.retryable = true; error.commitDisposition = 'not-committed'; return error; }

export const MAX_PROMPT = 32_000;
export const MAX_OUTPUT = 64_000;
/** Instructions waiting at once, and continuations set for later. */
export const MAX_QUEUED = 32;
/** This many turns in a row that a usage limit ended before they got anywhere: Tower stops trying by itself. */
export const MAX_LIMITS = 5;

export const FINISHED = new Set<Run['status']>(['completed', 'error', 'cancelled']);
/** Whether a queued run's time has come. */
export const due = (run: Run, now = Date.now()) => !run.scheduled || Date.parse(run.scheduled.at) <= now;
/** When a run finished, for keeping the most recently finished ones. */
export const finishedTime = (run: Run) => Date.parse(run.finishedAt ?? run.createdAt) || 0;
/**
 * Whether a run is the owner speaking to its conversation, spoken or written. Tower's reports and notices, its
 * continuations and permission decision records (which it files as the owner's), work other turns sent, and messages
 * other masters sent (marked by the worker, `senderMaster`) are not.
 */
export function ownerMessage(run: Run): boolean {
  return !run.delegation && !run.senderMaster && !run.heartbeat && !run.scheduled && !run.permissionNotice && !run.permissionRequestIds?.length && !run.updateWrapUp
    && (!run.origin || run.origin.kind === 'owner') && ![TOWER_NOTICE, REPORT_MARK, MASTER_MESSAGE_MARK].some(mark => run.prompt.startsWith(mark));
}

/** A run as anything outside the worker sees it: without its hidden instructions, the ID of the request that made it, and where its turn runs. */
export function shown(run: Run): Run { const { instructions: _hidden, request: _request, turn: _turn, app: _app, ...rest } = run; return { ...rest }; }
/** Adds to what a run shows; only the last of it is kept. */
export function addOutput(run: Run, text: string): void { run.output = (run.output + text).slice(-MAX_OUTPUT); }
/** A run as a note of its turn's journal has it: without what was asked, which decides nothing there. */
export const noted = ({ prompt: _prompt, instructions: _instructions, attachments: _attachments, ...run }: Run): Run => run as Run;
/**
 * A run with what its turn wrote on a `copy` of it while it was rebuilt; the copy itself, if the run is gone. The turn's
 * journal has everything from its start, so that takes the place of whatever was last saved.
 */
export function asWritten(run: Run | undefined, copy: Run, fields: readonly (keyof Run)[]): Run {
  if (run) for (const field of fields) if (copy[field] === undefined) delete (run as Partial<Run>)[field]; else Object.assign(run, { [field]: copy[field] });
  return run ?? copy;
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** A conversation Tower may send a turn to; there is nothing native to look at of one being created. */
export function assertResumable(session: Session | undefined, creating = false): asserts session is Session {
  if (!session) throw new RunError('Session no longer exists. Refresh and select another session.', 'not-found');
  if (creating) return;
  if (!session.resumable) throw new RunError('This session cannot be resumed by its provider.');
  if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(session.nativeId)) throw new RunError('The native session ID is invalid.');
  if (!isAbsolute(session.cwd)) throw new RunError('The session has no valid working directory.');
}
/** Why a turn ended before its provider got the prompt (see TurnHost.runSaved). */
export const startNotSaved = (error: unknown, what = 'start of this turn'): string => `Cannot save the ${what}, so no message was submitted: ${errorMessage(error)}`;

/** A receipt is required before this request may launch or be retried. */
export class RunAdmissionUncertain extends RunError {
  declare readonly commitDisposition: 'unknown' | 'committed';
  constructor(message: string, readonly identity: { commandId: string; sha256: string }, disposition: 'unknown' | 'committed' = 'unknown', cause?: unknown) {
    super(message, 'unavailable', { disposition: 'uncertain', cause });
    this.commitDisposition = disposition;
    this.retryable = false;
  }
}
export function admissionUncertain(error: unknown): boolean {
  const value = error as { disposition?: string } | null;
  return value?.disposition === 'uncertain' || value?.disposition === 'unknown' || value?.disposition === 'committed';
}
