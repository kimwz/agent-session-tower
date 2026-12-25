import type { TowerPage } from '../todo/PageSwitch';

/**
 * Whether the session list is what the page starts with. A phone shows one thing at a time, so there the list is the
 * first screen, and what closing or going back leads to: whenever no conversation, monitor or Todo page is open. A wider
 * page has the canvas beside its list and starts with the canvas.
 */
export function listFirst({ phone, conversation, monitor, page }: { phone: boolean; conversation: boolean; monitor: boolean; page: TowerPage }): boolean {
  return phone && page === 'canvas' && !conversation && !monitor;
}

/** The page in view, which the header marks; none while a phone's open list covers the canvas. */
export function pageInView({ phone, listOpen, page }: { phone: boolean; listOpen: boolean; page: TowerPage }): TowerPage | null {
  return phone && listOpen && page === 'canvas' ? null : page;
}

/** The list as the owner left it (unset: `listFirst`), after a page is chosen: choosing the canvas uncovers it on a phone. */
export function listAfterPage(next: TowerPage, phone: boolean, list: boolean | undefined): boolean | undefined {
  return phone && next === 'canvas' ? false : list;
}
