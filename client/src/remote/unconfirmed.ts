import { MAX_DRAFT_AGE_MS } from '../common/draft-storage';
import { outcomeUnknownThere, refusedBeforeRunning, requestIssuedAt, type PendingRequest } from './scope';

/**
 * A request sent without its outcome being known, kept with the draft it was sent from. `request` names it, so sending it
 * again unchanged does not run it twice. Only a joined computer keeps those names for days, so only there is that promised;
 * this computer knows one for as long as it keeps the run it made.
 */
export interface Unconfirmed { at: number; request?: PendingRequest }

/** What stays uncertain after sending ended in `error`. `sent` is missing when the request never left. */
export function leftUnconfirmed<Sent extends Unconfirmed>(error: unknown, sent: Sent | undefined, earlier: Sent | undefined): Sent | undefined {
  // A refusal says nothing about an earlier try, which may still have run.
  if (!sent || refusedBeforeRunning(error)) return earlier;
  // That computer gives this ID the same answer from now on; a reload lets the owner, told to look first, send it anew.
  return outcomeUnknownThere(error) ? { ...sent, request: undefined } : sent;
}

/** Ends with a joined computer's memory of the request ID, however recently it was sent again or the draft around it saved. */
export const stillUnconfirmed = <Sent extends Unconfirmed>(sent: Sent | undefined): Sent | undefined =>
  sent && Date.now() - (sent.request ? requestIssuedAt(sent.request.id) : sent.at) < MAX_DRAFT_AGE_MS ? sent : undefined;
