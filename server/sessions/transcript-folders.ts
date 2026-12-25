import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { compressedTranscript } from './transcript-file.js';

const MAX_DEPTH = 6;
/** A folder changed this lately may change again without its time showing it, on file systems with coarse times. */
const SETTLED_MS = 2_000;
/** A folder is listed again after this long even when it says it did not change, for file systems that do not say. */
const RELIST_MS = 60_000;
/** How many files or folders are checked before the event loop gets a turn (see `slices`). */
const SLICE = 500;

interface Listing { ino: number; mtimeMs: number; at: number; settled: boolean; entries: { path: string; folder: boolean }[] }

/**
 * Call before each check of a file or folder and await what it returns. The whole history is checked every 1.5 seconds, and
 * nearly always from the file system's memory, where an asynchronous check costs many times the check itself: it is
 * done synchronously, with a turn for everything else in between. All who check at the same time share one, and wait together.
 */
export function slices(): () => Promise<void> | undefined {
  let checked = 0, turn: Promise<void> | undefined;
  return () => turn ?? (++checked % SLICE === 0 ? turn = setImmediate().then(() => { turn = undefined; }) : undefined);
}

/**
 * Finds the transcripts below one history folder. A history has thousands of folders and hardly any of them changes, so a
 * folder is listed again only after its own time did, which adding, removing or renaming an entry sets. `compressed`
 * finds Codex's compressed transcripts too (transcript-file.ts), except one whose `.jsonl` is beside it: Codex writes
 * that when the conversation goes on, and it is the live one.
 */
export class TranscriptFolders {
  private listings = new Map<string, Listing>();
  constructor(private readonly root: string, private readonly options: { compressed?: boolean } = {}) {}

  /** `unreadable` hears of each folder that could not be listed, a missing one included: the files found may be incomplete. */
  async find(unreadable?: (path: string) => void, pause = slices()): Promise<string[]> {
    const files: string[] = [];
    // Only folders that are still there are kept.
    const listings = new Map<string, Listing>();
    const visit = async (path: string, depth: number): Promise<void> => {
      await pause();
      let listing: Listing;
      try { listing = this.listing(path); } catch { unreadable?.(path); return; }
      listings.set(path, listing);
      for (const entry of listing.entries) {
        if (!entry.folder) files.push(entry.path);
        else if (depth < MAX_DEPTH) await visit(entry.path, depth + 1);
      }
    };
    await visit(this.root, 0);
    this.listings = listings;
    return files;
  }

  private listing(path: string): Listing {
    // Read before the entries, so one added while they are listed is seen as a change the next time.
    const { ino, mtimeMs } = statSync(path);
    const now = Date.now();
    const known = this.listings.get(path);
    if (known?.settled && known.ino === ino && known.mtimeMs === mtimeMs && now - known.at < RELIST_MS) return known;
    const found = readdirSync(path, { withFileTypes: true });
    const plain = new Set(found.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => entry.name));
    const entries: Listing['entries'] = [];
    for (const entry of found) {
      // Symlinks are not followed out of the explicitly selected session roots.
      if (entry.isDirectory()) entries.push({ path: join(path, entry.name), folder: true });
      else if (entry.isFile() && (plain.has(entry.name) || (this.options.compressed && compressedTranscript(entry.name) && !plain.has(entry.name.slice(0, -4))))) entries.push({ path: join(path, entry.name), folder: false });
    }
    return { ino, mtimeMs, at: now, settled: now - mtimeMs > SETTLED_MS, entries };
  }
}
