import { useSyncExternalStore } from 'react';

const TICK_MS = 30_000;
let ticks = 0;
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

/** One timer for everyone who listens, running only while someone does. */
export function subscribeClock(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => { ticks++; for (const tell of [...listeners]) tell(); }, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

/**
 * Draws the caller again every 30 seconds. A card that is drawn only when its data changes would otherwise go on
 * saying "3분 전" for as long as nothing happens.
 */
export function useClock(): void { useSyncExternalStore(subscribeClock, () => ticks, () => ticks); }
