import { TowerError } from '../../shared/errors.js';
/** A rejected input is safe to leave queued; an uncertain input must never be resent automatically. */
export class SteeringError extends TowerError {
  declare readonly disposition: 'rejected' | 'uncertain';
  constructor(message: string, disposition: 'rejected' | 'uncertain') { super('conflict', message, { disposition }); }
}

export interface SteeringInput {
  id: string;
  prompt: string;
  imagePaths?: readonly string[];
}

/**
 * How Claude is given an inserted run (see ClaudeControl.steer). A message someone sent moves the turn's foreground work
 * aside, so the turn takes it at once, and is answered as the run's own. Tower's words (update wrap-up, permission
 * decisions) wait for the step underway, and answering them makes no failed turn a success.
 */
export function insertedAs(run: { updateWrapUp?: true; permissionNotice?: unknown }): { background: boolean; notice: boolean } {
  const notice = Boolean(run.updateWrapUp || run.permissionNotice);
  return { background: !notice, notice };
}
