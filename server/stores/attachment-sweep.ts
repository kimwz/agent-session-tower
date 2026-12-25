/** Deletes what nobody refers to from one attachment store, once a minute until it is paused; it starts paused. */
export class AttachmentSweep {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  constructor(private readonly name: string, private readonly sweep: () => Promise<void>) {}

  resume(): void { this.timer ??= setInterval(() => { void this.run(); }, 60_000).unref(); }

  /** The state lock cannot be released while this store still deletes published originals. */
  async pause(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One sweep at a time; none while paused. */
  run(): Promise<void> {
    if (!this.timer) return Promise.resolve();
    return this.running ??= this.sweep().catch(error => console.error(`${this.name} attachment cleanup failed:`, error)).finally(() => { this.running = undefined; });
  }
}
