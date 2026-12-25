import type { Run, Session } from '../../shared/types.js';
import { FINISHED } from './run-records.js';
import type { RunTable } from './run-table.js';
import type { LiveTurn } from './turn-host.js';

/**
 * The turns alive now, by the run each serves, whoever runs them. A conversation has one at a time: from the moment one
 * is prepared until its provider is gone, nothing else starts there.
 */
export class LiveTurns {
  private readonly turns = new Map<string, LiveTurn>();
  /** The conversations a turn is being prepared for; one registered here since holds its conversation itself. */
  readonly preparing = new Set<string>();
  /** A run whose Claude process went on to serve another run, while that process lives. */
  private readonly handedOver = new Map<string, string>();
  /** Conversations, by run, that wait for the end of a process no turn has any more, which may still write in them (see HostedTurns). */
  readonly lingering = new Map<string, string>();
  /** When the last turn seen to its end here ended, by conversation. */
  private readonly endedAt = new Map<string, number>();

  constructor(private readonly table: RunTable) {}

  get size(): number { return this.turns.size; }
  get(runId: string): LiveTurn | undefined { return this.turns.get(runId); }
  entries(): [runId: string, turn: LiveTurn][] { return [...this.turns]; }
  /** What the Codex app was given and has not started. */
  submitted(): [runId: string, turn: LiveTurn][] { return this.entries().filter(([id, turn]) => turn.provider === 'codex-app' && this.table.runs.get(id)?.status === 'queued'); }

  add(runId: string, turn: LiveTurn): void { this.turns.set(runId, turn); }
  /** A turn an earlier worker left goes on: `runIds` are the runs its process has served, the last one now. */
  restore(runIds: readonly string[], turn: LiveTurn): void {
    const serving = runIds.at(-1)!;
    this.turns.set(serving, turn);
    for (const id of runIds.slice(0, -1)) this.handedOver.set(id, serving);
  }
  /** Its provider is gone, and what it held serves nothing any more. */
  remove(runId: string): void {
    this.turns.delete(runId);
    for (const [from, to] of this.handedOver) if (to === runId) this.handedOver.delete(from);
  }

  occupied(): string[] { return [...this.preparing, ...this.lingering.values(), ...[...this.turns.values()].map(turn => turn.sessionId)]; }
  occupies(sessionId: string): boolean { return this.occupied().includes(sessionId); }

  /** The Claude process kept for background work after its last run ended (see ClaudeTurn), as that run. */
  kept(sessionId: string): Run | undefined {
    for (const [id, turn] of this.turns) if (turn.sessionId === sessionId) { const run = this.table.runs.get(id); if (run && FINISHED.has(run.status)) return run; }
    return undefined;
  }

  /** Whether a Claude process is kept for background work after its run ended (see ClaudeTurn). */
  keepsProcess(): boolean {
    return this.entries().some(([id]) => { const run = this.table.runs.get(id); return run && FINISHED.has(run.status) && run.backgroundWait; });
  }
  /** Whether the process a run's credentials were issued to still lives (they are kept while it does); one told to stop still takes a moment to go. */
  holdsProcess(runId: string): boolean {
    const turn = this.get(this.served(runId));
    return turn !== undefined && !turn.stopping?.();
  }

  /** The run the process started for `runId` serves now: every credential it was given is followed straight to it. */
  served(runId: string): string { return this.handedOver.get(runId) ?? runId; }
  /** The process of `from`, whose run ended, goes on under `to`. */
  handOver(from: string, to: string): void { this.move(from, to); this.handedOver.set(from, to); }
  /** `to` never reached it. */
  giveBack(from: string, to: string): void { this.move(to, from); this.handedOver.delete(from); }
  private move(from: string, to: string): void {
    const turn = this.turns.get(from)!;
    this.turns.delete(from); this.turns.set(to, turn);
    const [last, next] = [from, to].map(id => this.table.runs.get(id));
    if (last?.turn && next) { next.turn = last.turn; delete last.turn; this.table.touch(from, to); }
    for (const [id, serving] of this.handedOver) if (serving === from) this.handedOver.set(id, to);
  }

  /** A turn here was seen to its end: what native history still says of it is old. */
  ended(sessionId: string): void {
    this.endedAt.delete(sessionId); this.endedAt.set(sessionId, Date.now());
    if (this.endedAt.size > 1000) this.endedAt.delete(this.endedAt.keys().next().value!);
  }
  /** Whether someone works in the conversation, by its native history. */
  isWorking(session: Session): boolean {
    if (session.status !== 'working') return false;
    const endedAt = this.endedAt.get(session.id);
    return endedAt === undefined || Date.parse(session.updatedAt) > endedAt;
  }
  /** Whether someone else may be writing in the conversation: by its native history, or because a Codex app holds it. */
  writtenElsewhere(session: Session | undefined): boolean {
    return Boolean(session && (this.isWorking(session) || (session.provider === 'codex' && session.activeProcess)));
  }

  /** What a new request for the conversation waits for, for its page. */
  waitReason(session: Session): string {
    if (this.isWorking(session)) return 'Waiting for the current turn to finish before resuming this conversation.';
    if (this.kept(session.id)) return 'Waiting: this conversation\'s Claude process still runs background work it started, and this request cannot go into it; it starts once that work ends.';
    if (session.provider === 'codex' && session.activeProcess) return 'Codex 앱이 이 세션의 쓰기 권한을 보유하고 있습니다. 기존 앱 서버에 연결할 수 있을 때 전달하거나, 원래 세션의 연결이 종료되면 재개합니다.';
    if (this.occupies(session.id)) return 'Waiting for the previous instruction in this conversation.';
    return 'Queued — preparing to resume this conversation.';
  }
}
