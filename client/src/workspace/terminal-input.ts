/**
 * What is typed in a tab, handed to its connection in short batches. Keys typed while no connection listens wait for
 * the next one, unless the last one may have left something out: what follows a lost key would run as another command
 * than the one typed, so nothing more is taken until the next connection listens, and what was lost is not sent again.
 */
export class TypedInput {
  private pending = '';
  private timer?: ReturnType<typeof setTimeout>;
  private connection?: { input(data: string): void };
  /** Something typed may not have reached the shell, and no connection has listened since. */
  dropping = false;

  type(data: string): void {
    if (this.dropping) return;
    this.pending += data;
    this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(); }, 15);
  }
  listening(connection: { input(data: string): void }): void { this.connection = connection; this.dropping = false; this.flush(); }
  /** `undelivered`: something this connection was given may not have reached the shell. */
  lost(undelivered: boolean): void {
    this.connection = undefined;
    if (undelivered) { this.dropping = true; this.pending = ''; }
  }
  /** The tab or its shell ended. */
  end(): void { this.lost(true); clearTimeout(this.timer); }

  private flush(): void {
    if (!this.connection || !this.pending) return;
    const data = this.pending;
    this.pending = '';
    this.connection.input(data);
  }
}

/** Preserve Unicode characters and order within the server's 16 KiB input limit. */
export function terminalInputChunks(data: string, limit = 16 * 1024): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const character of data) {
    const size = encoder.encode(character).length;
    if (bytes + size > limit && chunk) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character; bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

// Replies xterm.js writes on the program's behalf: device attributes, status and cursor
// reports, mode reports, window reports, and OSC/DCS query answers.
const TERMINAL_REPORT = /^(?:\x1b\[[?>=]?[\d;]*[cnR]|\x1b\[\??[\d;]*\$y|\x1b\[[\d;]*t|\x1b\][\d;]*;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/** True for automatic terminal replies, never for text or keys a person typed. */
export function isTerminalReport(data: string): boolean { return TERMINAL_REPORT.test(data); }
