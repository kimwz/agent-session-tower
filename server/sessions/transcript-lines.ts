import { MAX_LINE } from './parser.js';

/** Splits a transcript's chunks, read forward, into its lines. One longer than MAX_LINE holds no chat and is passed over. */
export class TranscriptLines {
  private fragments: Buffer[] = [];
  private pending = 0;
  private oversized = false;
  private lineStart: number;
  /** `position` is where the first chunk starts; afterwards, where the chunks read so far end. */
  constructor(public position: number) { this.lineStart = position; }

  /** Hands each line that ends in `data` to `read`, with the position it starts at. The last, unfinished one is kept. */
  push(data: Buffer, read: (line: Buffer, start: number) => void): void {
    let from = 0;
    for (let newline = data.indexOf(10); newline !== -1; newline = data.indexOf(10, from)) {
      if (!this.oversized && this.pending + newline - from <= MAX_LINE) {
        const end = data.subarray(from, newline);
        read(this.pending ? Buffer.concat([...this.fragments, end]) : end, this.lineStart);
      }
      this.fragments = []; this.pending = 0; this.oversized = false;
      from = newline + 1;
      this.lineStart = this.position + from;
    }
    const rest = data.subarray(from);
    if (!this.oversized && rest.length) {
      this.pending += rest.length;
      if (this.pending > MAX_LINE) { this.fragments = []; this.oversized = true; } else this.fragments.push(rest);
    }
    this.position += data.length;
  }

  /**
   * Where a later read goes on: at the line being read, or inside one too long to hold chat, whose rest then reads as a
   * malformed line.
   */
  get resume(): number { return this.oversized ? this.position : this.lineStart; }
}
