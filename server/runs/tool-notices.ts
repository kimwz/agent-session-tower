import { randomUUID } from 'node:crypto';
import type { Run } from '../../shared/types.js';
import { towerInstructionsBlock } from '../sessions/parser.js';
import type { LiveTurns } from './live-turns.js';
import type { RunTable } from './run-table.js';
import type { RunView } from './run-view.js';
import type { RunTools } from './session-mcp.js';
import { SteeringError } from './steering.js';

/**
 * Private notices about a turn's tools (the owner connected a secret to its conversation) for every running turn that has
 * the secret broker, whoever started it. They go into the running turn only, never as a new run or visible history, and an
 * uncertain send is never repeated.
 */
export class ToolNotices {
  private readonly pending = new Map<string, string>();
  private readonly sendingIds = new Set<string>();
  /**
   * Turns whose tools included the secret broker when they were composed. Asking the resolver again could answer
   * otherwise (a calling turn pruned from history) while the credential the turn holds still works.
   */
  private readonly brokers = new Set<string>();
  constructor(private readonly table: RunTable, private readonly live: LiveTurns, private readonly view: RunView, private readonly updating: () => boolean) {}

  /** Records a turn's tools as they were composed for its provider; turns that ended are forgotten here. */
  composed(run: Run, tools: RunTools): void {
    for (const id of this.brokers) {
      const status = this.table.runs.get(id)?.status;
      if (status !== 'queued' && status !== 'running') this.brokers.delete(id);
    }
    if (tools.servers?.tower_secrets) this.brokers.add(run.id); else this.brokers.delete(run.id);
  }

  /** A turn an earlier worker composed goes on with the secret broker it was given. */
  restored(runId: string): void { this.brokers.add(runId); }

  /** Being sent now: a handoff waits for an uncertain hidden send to settle. */
  get sending(): number { return this.sendingIds.size; }

  clear(): void { this.pending.clear(); }

  /** An explicit owner connection targets one session; never creates or resumes a provider turn. */
  notify(instructions: string, sessionId: string): void {
    // While Tower switches workers it waits like every start, and goes out if this worker stays after all (see `flush`).
    if (!sessionId || this.table.stopping) return;
    for (const run of this.table.runs.values()) {
      if (run.status !== 'running' || run.steering || run.sessionId !== sessionId) continue;
      if (this.eligible(run)) this.pending.set(run.id, instructions);
    }
    // Coalesce changes committed in the same tick before touching the native transport.
    queueMicrotask(() => this.flush());
  }

  private eligible(run: Run): boolean {
    const session = this.view.session(run.sessionId);
    return Boolean(session && !session.closed && !run.ownerStopped && this.brokers.has(run.id));
  }

  flush(): void {
    for (const [id, text] of this.pending) {
      const run = this.table.runs.get(id);
      if (!run || run.status !== 'running' || !this.eligible(run)) { this.pending.delete(id); continue; }
      if (this.table.stopping || this.updating() || this.sendingIds.has(id) || run.approvals?.length) continue;
      if (this.table.all().some(other => other.sessionId === run.sessionId && (this.table.admitting.has(other.id) || other.steering?.state === 'sending'))) continue;
      // Only Tower-owned native writers receive private instructions; desktop bridges own their own context.
      const turn = this.live.get(id);
      if (!turn?.canSteer() || turn.provider === 'codex-app') continue;
      this.pending.delete(id); this.sendingIds.add(id);
      const messageId = randomUUID();
      const prompt = towerInstructionsBlock(text);
      const send = async () => {
        if (run.status !== 'running' || this.table.stopping || this.updating() || !this.eligible(run) || !turn.canSteer()) throw new SteeringError('Private notice target is no longer available.', 'rejected');
        await turn.steer({ id: messageId, prompt, notice: true });
      };
      void send().catch(error => {
        if (error instanceof SteeringError && error.disposition === 'rejected' && run.status === 'running' && !this.table.stopping && this.eligible(run)) {
          if (!this.pending.has(id)) this.pending.set(id, text);
        } else {
          // An uncertain message may already be in the turn: do not resend it or log provider text.
          console.warn('Tower could not confirm a private secret-connection notice; credentials remain discoverable when needed.');
        }
      }).finally(() => {
        this.sendingIds.delete(id);
        // A turn that has nothing left can close its input now.
        this.live.get(id)?.finishInput?.();
      });
    }
  }
}
