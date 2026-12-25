import { tabId } from './tab-id';

/*
 * Unsent words kept in this browser, so a reload (a new version, a phone that let the page go) does not lose them.
 * Every tab writes a copy of its own, so two tabs on one conversation never replace each other's. A tab that has none
 * takes over the newest one left by another (a closed tab, a phone app that was started again); a tab still showing the
 * draft it lost that way puts it back.
 */
const PREFIX = 'agent-session-tower.draft:';
/** As long as a joined computer remembers a request ID (REMOTE_REQUEST_RETENTION_MS), so none is sent after that. */
export const MAX_DRAFT_AGE_MS = 7 * 86_400_000;
export const MAX_DRAFTS = 30;
/** A request holds up to 32,000 characters; anything far beyond that is not a draft written here. */
export const MAX_DRAFT_CHARS = 80_000;

interface KeptDraft { key: string; tab: string; id: string; at: number; text: string; value: unknown }

function storage(): Storage | undefined {
  // best-effort: a browser that refuses storage keeps drafts for the open page only.
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}
const keyOf = (id: string) => `${PREFIX}${tabId()}:${id}`;

/** Every draft still worth keeping, oldest first; expired and unreadable ones are removed on the way. */
function kept(store: Storage): KeptDraft[] {
  const drafts: KeptDraft[] = [];
  for (const key of Array.from({ length: store.length }, (_, index) => store.key(index))) {
    if (!key?.startsWith(PREFIX)) continue;
    const text = store.getItem(key) ?? '';
    const name = key.slice(PREFIX.length), split = name.indexOf(':');
    let saved: { at?: unknown; value?: unknown } | null = null;
    // best-effort: a damaged draft is removed below like an expired one.
    try { saved = JSON.parse(text) as { at?: unknown; value?: unknown } | null; } catch { saved = null; }
    if (typeof saved?.at !== 'number' || Date.now() - saved.at > MAX_DRAFT_AGE_MS) { store.removeItem(key); continue; }
    drafts.push({ key, tab: name.slice(0, split), id: name.slice(split + 1), at: saved.at, text, value: saved.value });
  }
  return drafts.sort((a, b) => a.at - b.at);
}

function write(store: Storage, key: string, text: string): boolean {
  // best-effort: a full or refusing storage is answered by the caller.
  try { store.setItem(key, text); return true; } catch { return false; }
}

/** Keeps `value` as this tab's draft for `id`. When the browser has no room, the oldest other drafts go first. */
export function saveDraft(id: string, value: unknown): void {
  const store = storage();
  if (!store) return;
  const key = keyOf(id), text = JSON.stringify({ at: Date.now(), value });
  if (text.length > MAX_DRAFT_CHARS) { store.removeItem(key); return; }
  if (store.getItem(key) === null) for (const draft of kept(store).slice(0, -(MAX_DRAFTS - 1))) store.removeItem(draft.key);
  if (write(store, key, text)) return;
  for (const draft of kept(store)) {
    if (draft.key === key) continue;
    store.removeItem(draft.key);
    if (write(store, key, text)) return;
  }
  console.warn('This draft could not be kept in the browser and is lost if the page reloads.');
}

/** Puts back a draft another tab took. It takes no room from other drafts, so two tabs never push each other's out in turn. */
export function returnDraft(id: string, value: unknown): void {
  const store = storage();
  if (store) write(store, keyOf(id), JSON.stringify({ at: Date.now(), value }));
}

export function dropDraft(id: string): void { storage()?.removeItem(keyOf(id)); }

/** The draft kept for `id`: this tab's own, else the newest left by another tab, which is this tab's from here on. */
export function takeDraft(id: string): unknown {
  const store = storage();
  if (!store) return undefined;
  const drafts = kept(store).filter(draft => draft.id === id);
  const own = drafts.find(draft => draft.tab === tabId());
  if (own) return own.value;
  const left = drafts.at(-1), took = `${PREFIX}${id}`;
  // Once only: a tab that is still open keeps its copy, which would come back here after this tab has sent the text.
  if (!left || window.sessionStorage.getItem(took)) return undefined;
  if (!write(window.sessionStorage, took, '1') || !write(store, keyOf(id), left.text)) return left.value;
  store.removeItem(left.key);
  return left.value;
}

/** Tells this tab that another one took a draft of its own. */
export function onDraftTaken(listener: (id: string) => void): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('storage', event => {
    const own = `${PREFIX}${tabId()}:`;
    if (event.key?.startsWith(own) && event.newValue === null) listener(event.key.slice(own.length));
  });
}
