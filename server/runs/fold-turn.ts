import type { JournalEntry } from '../turns/journal.js';
import { foldJournal } from '../turns/journaled.js';
import { claudeTurnOf } from './claude-turn.js';
import { codexTurnOf } from './codex-turn.js';
import type { RestoredTurn, TurnOptions } from './turn-host.js';

/**
 * Makes a turn from its journal, whoever its provider is, up to and including the last of its `steps` (see `foldJournal`).
 * What its journal begins with is of a kind of its provider's own.
 */
export function foldTurn(journal: AsyncIterator<JournalEntry>, steps: number, options: TurnOptions): Promise<RestoredTurn | undefined> {
  return foldJournal<RestoredTurn>(journal, steps, note => claudeTurnOf(note, options) ?? codexTurnOf(note));
}
