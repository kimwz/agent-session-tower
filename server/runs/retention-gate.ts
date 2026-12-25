import type { RetentionMember } from '../../shared/retention.js';
import type { Run, Session } from '../../shared/types.js';
import { resolveRetentionLineage } from '../sessions/retention/ancestry.js';
import { notAdmitted, RunError } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { RunView } from './run-view.js';

const WAIT_MS = 30_000;
const unavailable = (message: string) => notAdmitted(new RunError(message, 'unavailable'));
const unfinished = () => unavailable('Session cold storage maintenance has not finished; retry after it finishes.');

/**
 * Keeps moving a conversation to cold storage and running it apart: a conversation with work, or whose descendants have
 * it, cannot be reserved for the move, and nothing is admitted or started in one that is reserved or cold.
 */
export class RetentionGate {
  private readonly reserved = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private members: readonly RetentionMember[] = [];
  private launchers: ReadonlyMap<string, readonly string[]> = new Map();
  private coldIds: ReadonlySet<string> = new Set();
  private restore?: (id: string) => Promise<void>;

  /** `occupied`: the conversations a turn is being prepared for or lives in. */
  constructor(private readonly table: RunTable, private readonly view: RunView, private readonly occupied: () => Iterable<string>) {}

  setLineage(members: readonly RetentionMember[], launchers: ReadonlyMap<string, readonly string[]> = new Map()): void {
    this.members = structuredClone(members); this.launchers = new Map(launchers);
  }
  setCold(ids: Iterable<string>, restore?: (id: string) => Promise<void>): void {
    this.coldIds = new Set([...ids].map(id => this.view.nativeId(id))); this.restore = restore;
  }
  cold(nativeId: string): boolean { return this.coldIds.has(nativeId); }
  held(id: string): boolean { return this.reserved.has(this.view.nativeId(id)); }
  reservedIds(): ReadonlySet<string> { return new Set(this.reserved); }

  /** Reserves the conversations and every Claude ancestor of theirs; undefined when any of them has work. */
  reserve(ids: readonly string[]): (() => void) | undefined {
    const keys = new Set(ids.map(id => this.view.nativeId(id)));
    const cold = new Map<string, RetentionMember>();
    const parents = new Map<string, Set<string>>();
    const edge = (id: string, parent: string) => { const known = parents.get(id) ?? new Set<string>(); known.add(parent); parents.set(id, known); };
    for (const member of this.members) {
      for (const alias of [member.sessionId, `${member.provider}:${member.nativeId}`]) {
        if (member.state === 'cold') cold.set(alias, member);
        if (member.parentId) edge(alias, member.parentId);
      }
      for (const relation of member.relationships || []) for (const alias of [relation.id, `${relation.provider}:${relation.nativeId}`]) edge(alias, relation.parentId);
    }
    const pending = [...keys], seen = new Set<string>(), hot = new Map<string, Session>();
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const session = this.view.session(id), stored = cold.get(id), node = session || stored;
      if (session) hot.set(session.id, session);
      if (node?.provider !== 'claude') continue;
      if (node.parentId) pending.push(node.parentId);
      for (const alias of [id, session?.id, stored?.sessionId, `${node.provider}:${node.nativeId}`]) if (alias) pending.push(...parents.get(alias) || [], ...this.launchers.get(alias) || []);
    }
    const lineage = resolveRetentionLineage([...hot.values()], this.members, this.launchers);
    const nodeFor = (id: string) => lineage.nodes.get(lineage.aliases.get(id) ?? id);
    // A lost hot exec edge and each cold intermediate use the same policy-only proof.
    // Reserve every reachable Claude ancestor even when its historical role is unknown.
    for (const id of [...keys]) {
      const visited = new Set<string>(); let node = nodeFor(id);
      while (node?.provider === 'claude' && node.parentId && !visited.has(node.parentId)) {
        visited.add(node.parentId); keys.add(this.view.nativeId(node.parentId)); node = nodeFor(node.parentId);
      }
    }
    if ([...keys].some(id => this.reserved.has(id)) || [...this.occupied()].some(id => keys.has(this.view.nativeId(id)))) return undefined;
    if (this.table.all().some(run => keys.has(this.view.nativeId(run.sessionId))
      && (run.status === 'queued' || run.status === 'running' || run.approvals?.length || run.backgroundWait || !this.table.settled.has(run.id)))) return undefined;
    for (const id of keys) this.reserved.add(id);
    let released = false;
    return () => { if (released) return; released = true; for (const id of keys) this.reserved.delete(id); for (const notify of this.waiters) notify(); this.table.wake(); };
  }

  /** Whether a request for this conversation has to `enter` first. Asked again after it, as a move can begin in between. */
  shut(id: string): boolean { return this.held(id) || this.cold(this.view.nativeId(id)); }

  /** Waits until the conversation is not being moved, and brings it back when it is cold. */
  async enter(id: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (this.shut(id)) {
      if (this.table.storageHeld) throw unavailable('Storage is unavailable; no instructions were admitted.');
      if (!this.table.started || this.table.stopping) throw unavailable('The task runner is not accepting instructions.');
      if (this.held(id)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw unfinished();
        await new Promise<void>((resolve, reject) => {
          const notify = () => { clearTimeout(timer); this.waiters.delete(notify); resolve(); };
          const timer = setTimeout(() => { this.waiters.delete(notify); reject(unfinished()); }, remaining);
          this.waiters.add(notify);
        });
      } else {
        await this.restore?.(id);
        if (this.cold(this.view.nativeId(id)) && !this.held(id)) throw unavailable('Session cold storage restore did not complete.');
      }
    }
  }

  /** Whether a queued run waits for the move of its conversation; its page then says so. */
  delays(run: Run): boolean {
    if (!this.held(run.sessionId)) return false;
    this.table.waits(run, 'Waiting for session cold storage maintenance.'); return true;
  }
}
