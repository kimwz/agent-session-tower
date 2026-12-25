/*
 * Unsent words kept in this browser, so a reload (a new version, a phone that let the page go) does not lose them.
 * A draft is kept twice: as this tab's own copy, which no other tab sees, and as the browser's last-written one, which a
 * new tab or a phone app that was started again goes on with. Two tabs on one conversation so keep their own words, and
 * reading a draft never takes it from the tab that wrote it.
 */
const PREFIX = 'agent-session-tower.draft:';
/** As long as a joined computer remembers a request ID (REMOTE_REQUEST_RETENTION_MS), so none is sent after that. */
export const MAX_DRAFT_AGE_MS = 7 * 86_400_000;
export const MAX_DRAFTS = 30;
/** A request holds up to 32,000 characters, kept twice while a waiting message joins them; anything far beyond that is not a draft written here. */
export const MAX_DRAFT_CHARS = 160_000;

interface KeptDraft { at: number; value?: unknown }

function storage(kind: 'localStorage' | 'sessionStorage'): Storage | undefined {
  // best-effort: a browser that refuses storage keeps drafts for the open page only.
  try { return typeof window === 'undefined' ? undefined : window[kind]; } catch { return undefined; }
}
const draftKeys = (store: Storage) => Array.from({ length: store.length }, (_, index) => store.key(index)).filter(key => key?.startsWith(PREFIX)) as string[];

function parsed(text: string | null | undefined): KeptDraft | undefined {
  // best-effort: a damaged draft counts as none.
  try { const saved = JSON.parse(text ?? 'null') as Partial<KeptDraft> | null; return typeof saved?.at === 'number' ? saved as KeptDraft : undefined; } catch { return undefined; }
}
function write(store: Storage, key: string, text: string): boolean {
  // best-effort: a full or refusing storage is answered by the caller.
  try { store.setItem(key, text); return true; } catch { return false; }
}

/** The browser's drafts still worth keeping, oldest first; expired and damaged ones are removed on the way. */
function sharedKeys(store: Storage): string[] {
  const drafts: Array<{ key: string; at: number }> = [];
  for (const key of draftKeys(store)) {
    const at = parsed(store.getItem(key))?.at;
    if (at === undefined || Date.now() - at > MAX_DRAFT_AGE_MS) store.removeItem(key); else drafts.push({ key, at });
  }
  return drafts.sort((a, b) => a.at - b.at).map(draft => draft.key);
}
/** When the browser has no room, the oldest other drafts go first. */
function share(store: Storage, key: string, text: string): boolean {
  if (store.getItem(key) === null) for (const old of sharedKeys(store).slice(0, -(MAX_DRAFTS - 1))) store.removeItem(old);
  if (write(store, key, text)) return true;
  for (const old of sharedKeys(store)) {
    if (old === key) continue;
    store.removeItem(old);
    if (write(store, key, text)) return true;
  }
  return false;
}

export function saveDraft(id: string, value: unknown): void {
  const key = PREFIX + id, text = JSON.stringify({ at: Date.now(), value } satisfies KeptDraft);
  if (text.length > MAX_DRAFT_CHARS) { dropDraft(id); return; }
  const own = storage('sessionStorage'), shared = storage('localStorage');
  const kept = !!own && write(own, key, text);
  // An earlier state of the words is not left to be read instead of the shared copy.
  if (own && !kept) own.removeItem(key);
  if (!(shared && share(shared, key, text)) && !kept && (own || shared)) console.warn('This draft could not be kept in the browser and is lost if the page reloads.');
}

/** The draft of `id`: this tab's own, else the browser's last-written one, which is this tab's too from here on. */
export function readDraft(id: string): unknown {
  const key = PREFIX + id, own = storage('sessionStorage'), shared = storage('localStorage');
  const mine = parsed(own?.getItem(key));
  if (mine) return mine.value;
  if (!shared || !sharedKeys(shared).includes(key)) return undefined;
  const text = shared.getItem(key)!;
  if (own) write(own, key, text);
  return parsed(text)?.value;
}

/** Sent, or emptied. Another tab's words, which the shared copy may hold by now, stay. */
export function dropDraft(id: string): void {
  const key = PREFIX + id, own = storage('sessionStorage'), shared = storage('localStorage');
  const mine = parsed(own?.getItem(key));
  own?.removeItem(key);
  // Without a copy of its own (the browser refuses them), the shared one is all this tab had.
  if (!own || mine && JSON.stringify(parsed(shared?.getItem(key))?.value) === JSON.stringify(mine.value)) shared?.removeItem(key);
}

/** Leaves none of the browser's drafts, nor this tab's. */
export function clearDrafts(): void {
  for (const store of [storage('sessionStorage'), storage('localStorage')]) if (store) for (const key of draftKeys(store)) store.removeItem(key);
}
