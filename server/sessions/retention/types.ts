import type { Provider } from '../../../shared/types.js';
import type { RetentionCandidate, RetentionRecord } from './policy.js';
export interface RetentionSourceFile { path: string; originalPath?: string; provenance?: 'native-archive' | 'cold-original'; root: string; nativeId: string; provider: Provider }
export type { RetentionCandidate, RetentionFileManifest, RetentionManifest, RetentionPhase, RetentionJournalEntry, RetentionMember, RetentionNode, RetentionRelationship, RetentionCapability, RetentionOverview } from '../../../shared/retention.js';
import type { RetentionManifest, RetentionCapability, RetentionMember } from '../../../shared/retention.js';
/** Why an archived conversation stays where it is; the owner reads these (`RetentionService.restoreSession`). */
export const RESTORE_REFUSED = {
  occupied: 'Another record with other content is in its place; both were kept.',
  missing: 'Its stored original is missing.',
  active: 'It or a conversation above it is still at work; try again once that is done.',
  unclear: 'The records disagree on which conversation it belongs to.',
  unread: 'The session records are not fully read yet; try again shortly.',
};
/** The reasons that no waiting changes: such a conversation is `gone` for whoever asks for it by itself, again and again. */
export const RESTORE_NEVER: ReadonlySet<string> = new Set([RESTORE_REFUSED.occupied, RESTORE_REFUSED.missing]);
export interface RetentionOperationContext {
  operationId: string;
  managedCold(): RetentionMember[];
  /** Local durable ownership only; imported transcript journals never enter this ledger. */
  journalMembers(): RetentionMember[];
  fresh(): Promise<import('./policy.js').RetentionObservation>;
  commitMember(member: RetentionMember): Promise<void>;
}
/** Tower admission is held throughout effects; providers preserve their original cold records. */
export interface RetentionLease {
  revalidate(): Promise<boolean>;
  preserveOwnership(): Promise<void>;
  moveCold(): Promise<RetentionMember[]>;
  sources(members: RetentionMember[]): Promise<RetentionSourceFile[]>;
  release(): Promise<void>;
}
export interface RetentionAdapter {
  capability(provider: Provider): RetentionCapability;
  reserve(candidate: RetentionCandidate, records: RetentionRecord[], context: RetentionOperationContext): Promise<RetentionLease | undefined>;
  files(records: RetentionRecord[]): Promise<RetentionSourceFile[]>;
  inspectCold(members: RetentionMember[]): Promise<{ complete: boolean; members: RetentionMember[]; issues: string[] }>;
  restore?(manifest: RetentionManifest, operationId: string, members: RetentionMember[], context: RetentionOperationContext): Promise<RetentionMember[]>;
}
