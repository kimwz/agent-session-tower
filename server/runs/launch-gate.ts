import type { Run } from '../../shared/types.js';
import type { PermissionContinuations } from './permission-continuation.js';
import type { RetentionGate } from './retention-gate.js';
import type { RunTable } from './run-table.js';
import { UPDATE_WAIT, type UpdateDrain } from './update-drain.js';

/**
 * What may keep a queued run from starting, whatever it starts in: a process of its own, the open Codex app or a kept
 * Claude process. Preparing a start awaits, so whoever starts one asks again at every step (`look`), and once more
 * without awaiting in the step that starts it (`refused`).
 */
export class LaunchGate {
  private gate?: (run: Run) => string | undefined;
  private prepare?: (run: Run) => Promise<void>;
  constructor(private readonly table: RunTable, private readonly retention: RetentionGate, private readonly permissions: PermissionContinuations, private readonly drain: UpdateDrain) {}

  /**
   * A reason `gate` gives means that a run never starts and ends as cancelled. `prepare` looks again at what the gate
   * needs, after the last asynchronous step before a provider starts; the gate then answers at once.
   */
  set(gate: (run: Run) => string | undefined, prepare?: (run: Run) => Promise<void>): void { this.gate = gate; this.prepare = prepare; }

  async look(run: Run): Promise<void> {
    // best-effort: a look that fails leaves the gate with what it knows; a folder it cannot tell about counts as private.
    if (run.status === 'queued') await this.prepare?.(run).catch(() => {});
    await this.permissions.verifyBeforeLaunch(run);
  }

  /** Ends a run that may never start. */
  cancelled(run: Run): boolean {
    const reason = this.gate?.(run);
    if (reason) this.table.finish(run, 'cancelled', reason);
    return Boolean(reason);
  }

  /** Whether the run may not start now, as its page then says. */
  refused(run: Run): boolean {
    if (this.table.held() || this.retention.delays(run)) return true;
    if (run.status !== 'queued') return false;
    // A switch to the new worker began while this turn was being prepared: it waits for the new worker.
    if (this.drain.active) { this.table.waits(run, UPDATE_WAIT); return true; }
    return this.cancelled(run);
  }
}
