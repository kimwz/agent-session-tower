import type { HeartbeatAdmission } from '../../shared/master.js';
import type { RunHostTodo, RunOrigin, RunSender, RunSenderMaster } from '../../shared/types.js';

/**
 * Who is asking, set by the entry point that authenticated the request and never read from its body.
 * A remote controller's requests carry its origin and a request ID that makes a retry run only once; this computer's own
 * pages send one too, with messages and new sessions only (server/runs/own-requests.ts).
 */
export interface RequestContext {
  heartbeat?: HeartbeatAdmission;
  origin?: RunOrigin;
  requestId?: string;
  /** The verified master sent this (see RunSender); shown on the run, never trusted for anything. */
  sender?: RunSender;
  /** Which master's own tool call this is (MASTER_SENDER_HEADER), only with a verified master caller. */
  senderMaster?: RunSenderMaster;
  /** The controller's todo this work is for (HOST_TODO_HEADER); only a paired controller's request has one. */
  hostTodo?: RunHostTodo;
  /** Unverified local reporting credential. Only the execution worker may resolve it. */
  callerCapability?: string;
}

export const REQUEST_ID_HEADER = 'x-tower-request-id';
