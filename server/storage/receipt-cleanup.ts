import type { StorageClient } from './client.js';

/** How long a receipt is kept. A domain looks its lost write up within the life of the worker that sent it. */
export const RECEIPT_RETENTION_MS = 7 * 86_400_000;
/** One batch: about this many rows, and no further one once the thread has worked this long on it. */
const BATCH_ROWS = 2_000;
const BATCH_BUDGET_MS = 50;
/** Between two batches, and at least this many times what the last one took: a slow disk gets longer pauses. */
const PAUSE_MS = 1_000;
const PAUSE_FACTOR = 20;
/** After the last old receipt, or a batch that failed. */
const PASS_INTERVAL_MS = 3_600_000;
/** While the worker hands over or its storage is held. */
const HELD_INTERVAL_MS = 30_000;
/** A worker that just started has better things to do. */
const FIRST_PASS_DELAY_MS = 60_000;

export interface ReceiptCleanupOptions {
  storage: Pick<StorageClient, 'unsettledWrite' | 'pruneReceipts'> & { status(): { pending: number } };
  /** Whether the worker may write now: false, or a refusal, while its storage is held. */
  ready: () => Promise<boolean>;
  now?: () => number;
  onError: (error: unknown) => void;
}

/**
 * Keeps operation_receipts from growing for ever: every write leaves a receipt, and only a write whose outcome was lost
 * is ever looked up again. So a receipt goes once it is seven days old, and only while no domain has such a write. No
 * command is sent again with the ID of an earlier worker: IDs are random and live in memory. The one ID kept on disk,
 * a permission commit's, holds the storage from the start until it is settled (`ready`).
 *
 * The pages stay in the file for later rows; making it smaller would need a VACUUM, which holds every command.
 */
export class ReceiptCleanup {
  #timer?: NodeJS.Timeout;
  #stopped = false;
  #held = false;
  #batch: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: ReceiptCleanupOptions) {}

  start(delayMs = FIRST_PASS_DELAY_MS): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => { void this.step().then(pause => this.start(pause)); }, delayMs);
    this.#timer.unref();
  }

  /** For good. A batch already sent ends before the storage closes: the storage answers in order. */
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  /** The worker prepares its handoff: no batch is sent any more, and one already sent has ended once this settles. */
  async hold(): Promise<void> {
    this.#held = true;
    await this.#batch;
  }
  release(): void { this.#held = false; }

  /** One batch when it may run now. Answers how long to wait before the next step. */
  async step(): Promise<number> {
    const { storage, ready, now = Date.now, onError } = this.options;
    // best-effort: a refusal is the held storage's own report; here it only postpones the batch
    if (!await ready().catch(() => false) || this.#held) return HELD_INTERVAL_MS;
    // Nothing is awaited from here to the request, so what was just asked still holds when it is sent.
    if (this.#stopped || storage.unsettledWrite) return PASS_INTERVAL_MS;
    if (storage.status().pending) return PAUSE_MS;
    const started = performance.now();
    try {
      const batch = storage.pruneReceipts({ before: new Date(now() - RECEIPT_RETENTION_MS), limit: BATCH_ROWS, budgetMs: BATCH_BUDGET_MS });
      this.#batch = batch.catch(() => {}); // best-effort: reported below; here only its end matters
      const { more } = await batch;
      return more ? Math.max(PAUSE_MS, PAUSE_FACTOR * (performance.now() - started)) : PASS_INTERVAL_MS;
    } catch (error) {
      onError(error);
      return PASS_INTERVAL_MS;
    }
  }
}
