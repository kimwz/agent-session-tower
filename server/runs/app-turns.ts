import type { Run } from '../../shared/types.js';
import { AppTurn } from './bridge-turn.js';
import type { Inserts } from './inserts.js';
import type { LiveTurns } from './live-turns.js';
import type { RestoredAs } from './run-history.js';
import { FINISHED } from './run-records.js';
import type { Outlived, RunTable } from './run-table.js';
import type { TurnHost } from './turn-host.js';

/**
 * The requests an earlier worker gave to the open Codex app. The app has them, runs them and keeps what came of them, so
 * whoever was there meanwhile, or nobody, each is found again by the ID it was sent with, and its run ends once, as if
 * its worker had never changed. Nothing is sent to the app a second time.
 */
export class AppTurns implements Outlived {
  constructor(private readonly host: TurnHost, private readonly parts: { table: RunTable; live: LiveTurns; inserts: Inserts }) {}

  /**
   * How saved runs come back whose request the app may have; one that surely never went out waits in the queue again. The
   * conversation was not interrupted, so what was queued behind goes on waiting for its place there.
   */
  restoredAs(rows: readonly Run[]): ReadonlyMap<string, RestoredAs> {
    const as = new Map<string, RestoredAs>();
    for (const run of rows) {
      if (!run.app || FINISHED.has(run.status) || !this.host.options.openCodexBridge) continue;
      if (run.app.after === undefined) { as.set(run.id, 'unsent'); continue; }
      for (const row of rows) if (row.sessionId === run.sessionId && !FINISHED.has(row.status)) as.set(row.id, row.app?.after !== undefined || row.steering?.targetRunId === run.id ? 'going on' : 'unsent');
    }
    return as;
  }

  /** Goes on with them. The app is asked from here on, however long it takes to answer; until then a run shows what was known of it. */
  takeOver(): void {
    const { table, live, inserts } = this.parts;
    for (const run of table.all()) {
      if (FINISHED.has(run.status) || run.app?.after === undefined) continue;
      const turn = new AppTurn(this.host, run, this.host.getSession(run.sessionId)?.id ?? run.sessionId);
      live.restore([run.id], turn);
      for (const insert of table.all()) if (insert.steering?.targetRunId === run.id && insert.steering.state === 'sending') inserts.resume(insert, turn, turn.took(insert.id));
      turn.attach();
    }
  }
}
