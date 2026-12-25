const TAB_KEY = 'tower.master.tab';

/** One id per browser tab, kept across its reloads: which tab the owner talks to the master in, and whose draft is whose. */
export function tabId(): string {
  try {
    const known = window.sessionStorage.getItem(TAB_KEY);
    if (known) return known;
    const id = crypto.randomUUID();
    window.sessionStorage.setItem(TAB_KEY, id);
    return id;
  } catch { return 'tab'; } // best-effort: without storage (private browsing) the tabs share one name.
}
