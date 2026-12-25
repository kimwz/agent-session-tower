import { MAX_DRAFT_AGE_MS } from '../common/draft-storage';
import { outcomeUnknownThere, refusedBeforeRunning, requestIssuedAt, type PendingRequest } from './scope';

/**
 * A request sent without its outcome being known, kept with the draft it was sent from. Only a request to a joined
 * computer names itself (`request`), so only there is sending it again unchanged certain to run once.
 */
export interface Unconfirmed { at: number; request?: PendingRequest }

/** What stays uncertain after sending ended in `error`. `sent` is missing when the request never left. */
export function leftUnconfirmed<Sent extends Unconfirmed>(error: unknown, sent: Sent | undefined, earlier: Sent | undefined): Sent | undefined {
  // A refusal says nothing about an earlier try, which may still have run.
  if (!sent || refusedBeforeRunning(error)) return earlier;
  // That computer gives this ID the same answer from now on; a reload lets the owner, told to look first, send it anew.
  return outcomeUnknownThere(error) ? { ...sent, request: undefined } : sent;
}

/** Ends with the joined computer's memory of the request ID, however recently it was sent again or the draft around it saved. */
export const stillUnconfirmed = <Sent extends Unconfirmed>(sent: Sent | undefined): Sent | undefined =>
  sent && Date.now() - (sent.request ? requestIssuedAt(sent.request.id) : sent.at) < MAX_DRAFT_AGE_MS ? sent : undefined;
