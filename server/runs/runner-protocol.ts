import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { AutoPromptJob, Run, Session, SessionDetail } from '../../shared/types.js';
import type { WorkerStorageStatus } from '../../shared/storage.js';
import type { TriggerOverview } from '../../shared/triggers.js';
import type { SecretShareNotice } from '../../shared/secrets.js';
import type { ProcessIdentity } from '../instance/process-start.js';
import { privateFolder } from '../ipc/host.js';

export const RUNNER_PROTOCOL = 1;
export const MAX_RPC_BYTES = 40 * 1024 * 1024;
/**
 * The oldest worker the web works with in full. A worker keeps running until it is idle, so an updated web can meet one
 * older than this: that one is only asked for `OLD_WORKER_OPERATIONS` until it hands over (`DurableRunManager.call`).
 */
export const MIN_WORKER_VERSION = '1.181.0';
/** Reads, stops, approval answers, storage repair and the handover itself: what every worker still in use does alike. */
export const OLD_WORKER_OPERATIONS: ReadonlySet<string> = new Set(['snapshot', 'sessionHistory', 'cancel', 'cancelAutoPrompt', 'compactionGet', 'compactionCancel', 'respondToApproval',
  'storageRetry', 'storageRecovery', 'requestHandoff', 'forceHandoff']);
/**
 * Optional operations this worker build serves. A web asks only about those newer than `MIN_WORKER_VERSION`; the rest
 * stay listed for an older web that an undone update leaves on this worker, which checks each one before it calls.
 */
export const RUNNER_CAPABILITIES = ['heartbeatAdmission', 'sessionHistory', 'origins', 'handoff', 'triggers', 'toolCapabilities', 'remoteOrigins', 'remoteTriggers', 'publicAgents', 'autoPromptTargets', 'steerTargets', 'subscriptionOnly', 'skills', 'towerSkills', 'skillTargets', 'forceUpdate', 'backup', 'models', 'delegation', 'masterWorker', 'secrets', 'attachmentReferences', 'workerClosed', 'retention', 'compaction', 'storage', 'secretSharing', 'secretExclusions', 'secretValueView', 'managedSettings', 'secretMachines', 'masterOrigin', 'slackSummary', 'sessionSearch', 'deniedRetry', 'limitResume', 'hostTodo', 'takeBack', 'backgroundTasks', 'turnHost'] as const;
export type RunnerCapability = typeof RUNNER_CAPABILITIES[number];
/** One page of a native conversation, read by the worker that already indexes native history. */
export type SessionHistoryPage = Pick<SessionDetail, 'messages' | 'hasMore' | 'nextBefore' | 'nextAfter' | 'previousUser' | 'skipped'>;
export interface RunnerSnapshot {
  instance: string;
  /** The worker's own process, so the web can prove later that it ended. Absent from workers that predate it. */
  process?: ProcessIdentity;
  storage?: WorkerStorageStatus;
  /** Present while the worker has not restored its runs and Auto Prompt jobs: the lists here are not yet its real ones. */
  restoring?: true;
  revision: number;
  runs: Run[];
  sessions: Session[];
  /** The provider's own IDs of the sessions listed under another one; older workers name every session's. */
  nativeIds: Record<string, string>;
  /** The execution worker owns closure writes when workerClosed is advertised. */
  closedIds?: string[];
  /** Sessions with a pending archive request (retention's archiveWhenIdle); absent from workers that predate it. */
  archiveRequestedIds?: string[];
  /** Why an archived conversation asked back could not come, by session; absent from workers that predate it. */
  restoreProblems?: Record<string, string>;
  settled: string[];
  autoPrompts: AutoPromptJob[];
  /** Absent from workers that predate version reporting. */
  version?: string;
  /** Absent from workers that predate optional operations. */
  capabilities?: string[];
  /** Present only on a worker started by a predecessor's handoff; it matches that predecessor's record. */
  handoff?: string;
  triggers?: TriggerOverview;
  /** Coordinator conversations (Slack, GitHub). Absent from workers that cannot serve remote controllers. */
  coordinators?: string[];
  /** Running turns that end with this worker, which a handover waits for; the others go on under the next one. With `turnHost`. */
  endingTurns?: number;
  /** Whether the handover waits for something, rather than being a matter of seconds. With `turnHost`. */
  heldUp?: boolean;
  /** While the owner's forced update waits for running turns to wrap up. */
  updateDrain?: UpdateDrainStatus;
  /**
   * Secret uses the reviewer refused lately, for the web's owner notifications only; never part of a page or peer view.
   * Absent from workers that predate it and while none were refused.
   */
  secretBlocks?: SecretBlockNotice[];
  /** Secret requests of computers that follow this Tower, for the owner's share notifications only (like `secretBlocks`). */
  secretShares?: SecretShareNotice[];
}
/** One refused secret use: the owner is told once per `key`, with the session and the reason. Values never appear. */
export interface SecretBlockNotice { key: string; sessionId: string; at: number; reason: string; secrets: string[] }
export interface UpdateDrainStatus { startedAt: string; deadline: string; running: number }
/** How long a forced update lets running turns wrap up before stopping them. */
export const FORCE_UPDATE_DEADLINE_MS = 10 * 60 * 1000;
/** How long after the deadline a forced update may still wait to hand off before new turns start here again. */
export const FORCE_UPDATE_GIVE_UP_MS = 10 * 60 * 1000;
export interface RunnerReply {
  protocol: number;
  stateDir: string;
  instance: string;
  snapshot?: RunnerSnapshot;
  result?: unknown;
  /** `code`: a refusal's own name (such as `view-locked`) that the web answers with; only a TowerError's lowercase one. */
  error?: { message: string; statusCode: number; disposition?: string; code?: string; commitDisposition?: 'committed' | 'not-committed' | 'unknown'; admission?: { commandId: string; sha256: string } };
}

/** Pure calculation for fixture teardown: never recreates a deleted state directory. */
export function runnerDirectoryForCanonicalState(canonical: string): string {
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return join('/tmp', `tower-runner-${process.getuid?.() ?? 'user'}-${hash}`);
}

/** Short UDS paths work on macOS; an owner-only directory protects socket and token. */
export async function runnerPaths(stateDir: string) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const canonical = await realpath(stateDir);
  const directory = runnerDirectoryForCanonicalState(canonical);
  await privateFolder(directory);
  return { stateDir: canonical, directory, socket: join(directory, 'rpc.sock'), token: join(directory, 'token'), runtime: join(canonical, 'runner-runtime') };
}
