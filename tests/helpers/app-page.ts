import type { TestContext } from 'node:test';
import { createElement } from 'react';
import { APP_VERSION } from '../../shared/app-identity.js';
import type { MasterScreenCommand } from '../../shared/master.js';
import type { SlackStatusSummary } from '../../shared/slack.js';
import type { Session, Snapshot } from '../../shared/types.js';
import { FakeStorage } from './browser-tabs.js';
import { livePage, type Asked } from './live-page.js';
import type { ElementProps } from './mini-dom.js';

/** Whether an element is what one selector without its ancestors names: a tag, `#id`, `.class`, `[name]`, `[name="value"]`, `:not(…)`. */
function named(node: any, selector: string): boolean {
  const parts = selector.match(/:not\((?:[^()]|\([^)]*\))*\)|\[[^\]]*\]|[.#]?[\w-]+/g) ?? [];
  return node.nodeType === 1 && parts.every(part => {
    if (part.startsWith(':not(')) return !named(node, part.slice(5, -1));
    if (part.startsWith('.')) return !!node.attributes.get('class')?.split(/\s+/).includes(part.slice(1));
    if (part.startsWith('#')) return node.attributes.get('id') === part.slice(1);
    if (!part.startsWith('[')) return node.nodeName.toLowerCase() === part;
    const [, name, value] = /^\[([\w-]+)(?:="?([^"\]]*)"?)?\]$/.exec(part) ?? [];
    return node.attributes.has(name) && (value === undefined || node.attributes.get(name) === value);
  });
}
/** Selectors as far as the page uses them: lists, and names one inside another. */
const matches = (node: any, selector: string): boolean => selector.split(/,(?![^(]*\))/).some(one => {
  const names = one.trim().split(/\s+(?![^([]*[)\]])/);
  if (!named(node, names.pop()!)) return false;
  for (let at = node.parentNode; names.length && at; at = at.parentNode) if (named(at, names.at(-1)!)) names.pop();
  return !names.length;
});

/** One live connection the page opened; the test speaks for the server. */
export class Stream {
  static readonly all: Stream[] = [];
  readyState = 1;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  private readonly listeners = new Map<string, (event: { data: string; lastEventId: string }) => void>();
  constructor(readonly url: string) { Stream.all.push(this); }
  addEventListener(name: string, listener: (event: { data: string; lastEventId: string }) => void) { this.listeners.set(name, listener); }
  close() { this.readyState = 2; }
  tell(name: string, value: unknown, id = 0) { this.listeners.get(name)!({ data: JSON.stringify(value), lastEventId: String(id) }); }
}

export const session = (id: string, patch: Partial<Session> = {}): Session => {
  const at = new Date().toISOString();
  return { id: `claude:${id}`, nativeId: id, provider: 'claude', title: `Title ${id}`, cwd: '/work/app', project: 'app', status: 'completed', statusReason: '', createdAt: at, updatedAt: at, lastRequestAt: at,
    lastMessage: '', messageCount: 2, isSubagent: false, resumable: true, ...patch };
};
export const MASTER = 'claude:master', TAB = 'tab-1';

/**
 * The whole page (`App`) in one browser tab: its address and history, its width, and a Tower that answers what every
 * page asks for. For a test file of its own, as the live page under it.
 */
export async function appPage() {
  const page = await livePage();
  const Element = HTMLElement as unknown as { prototype: Record<string, unknown> };
  const inside = (node: any, selector: string): any => { for (const child of node.childNodes) { const found = matches(child, selector) ? child : inside(child, selector); if (found) return found; } return null; };
  const within = (node: any): any[] => node.childNodes.flatMap((child: any) => [child, ...within(child)]);
  Object.assign(Element.prototype, {
    matches(this: any, selector: string) { return matches(this, selector); },
    closest(this: any, selector: string) { for (let at = this; at; at = at.parentNode) if (matches(at, selector)) return at; return null; },
    hasAttribute(this: any, name: string) { return this.attributes.has(name); },
    getAttribute(this: any, name: string) { return this.attributes.get(name) ?? null; },
    querySelector(this: any, selector: string) { return inside(this, selector); },
    focus(this: any) { Object.assign(document, { activeElement: this }); },
    showModal(this: any) { this.setAttribute('open', ''); },
    close(this: any) { this.removeAttribute('open'); },
    getClientRects(this: any) { return this.closest('[hidden]') ? [] : [{}]; },
    getContext: () => ({ measureText: (text: string) => ({ width: text.length * 8 }) }),
    getRootNode: () => document,
    select() {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  });
  Object.defineProperty(document, 'visibilityState', { get: () => document.hidden ? 'hidden' : 'visible' });
  Object.assign(document, { defaultView: globalThis, querySelector: (selector: string) => inside(document, selector), getElementById: (id: string) => inside(document, `#${id}`) });

  let width = 1440;
  const media = new Set<() => void>();
  let visits: string[] = [], at = 0;
  const go = (address: string) => Object.assign(globalThis, { location: new URL(address, 'http://tower.test/') });
  const worker = new Set<(event: object) => void>();
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { addEventListener: (_: string, listener: () => void) => worker.add(listener), removeEventListener: (_: string, listener: () => void) => worker.delete(listener) } });
  const still = class { observe() {} unobserve() {} disconnect() {} };
  Object.assign(globalThis, {
    Element, SVGElement: Element, EventSource: Stream, ResizeObserver: still, MutationObserver: still, DOMMatrixReadOnly: class { m22 = 1; }, CSS: { escape: String }, innerWidth: width, innerHeight: 900,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: (timer: number) => clearTimeout(timer),
    matchMedia: (query: string) => ({ get matches() { return width <= Number(/max-width: (\d+)px/.exec(query)?.[1] ?? 0); }, addEventListener: (_: string, changed: () => void) => media.add(changed), removeEventListener: (_: string, changed: () => void) => media.delete(changed) }),
    history: {
      state: null,
      pushState(_: unknown, __: string, address: string) { visits = [...visits.slice(0, at + 1), address]; at++; go(address); },
      replaceState(_: unknown, __: string, address: string) { visits[at] = address; go(address); },
    },
  });
  go('/');
  Object.assign(globalThis, { localStorage: new FakeStorage(), sessionStorage: new FakeStorage() });
  const [{ App }, { setLanguage }] = await Promise.all([import('../../client/src/app/App.js'), import('../../client/src/i18n/i18n.js')]);
  // The parts it loads when they are first shown, so a test never waits for a file.
  await Promise.all([import('../../client/src/chat/ChatPanel.js'), import('../../client/src/todo/TodoPage.js'), import('../../client/src/master/MasterDock.js')]);
  const settle = async (first?: () => void) => { await page.settle(first); await page.settle(); };

  return {
    ...page, settle,
    /** Opens the page at `address`. `answer` says what a request gets; undefined leaves it to the usual Tower. */
    async open(t: TestContext, { address = '/', wide = 1440, sessions = [], slack = {}, master = false, state = {}, answer = () => undefined }: {
      address?: string; wide?: number; sessions?: Session[]; slack?: Partial<SlackStatusSummary>; master?: boolean; state?: Partial<Snapshot>; answer?: (asked: Asked) => unknown;
    } = {}) {
      Stream.all.length = 0; visits = [address]; at = 0; go(address); width = wide;
      Object.assign(document, { activeElement: document.body });
      Object.assign(globalThis, { innerWidth: wide, localStorage: new FakeStorage(), sessionStorage: new FakeStorage(new Map([['tower.master.tab', TAB]])) });
      setLanguage('ko');
      const known = new Map<string, Session>();
      const usual = ({ path }: Asked): unknown => {
        const name = path.split('?')[0];
        if (name === '/api/auth/status') return { local: true };
        if (name === '/api/bootstrap') return { token: 'token' };
        if (name === '/api/slack/summary') return { connected: false, events: [], ...slack };
        if (name === '/api/slack/event') return slack.events?.[0];
        if (name === '/api/master') return { ok: master, status: master ? 200 : 404, headers: new Headers(), json: async () => ({}) };
        if (name === '/api/master/state') return { epoch: 'e', seq: 0, overview: { available: true, version: APP_VERSION, settings: { voice: {} }, session: { id: MASTER, provider: 'claude', status: 'idle' }, voiceConfigured: false, activeTasks: 0 } };
        if (name === '/api/snapshot') return new Promise(() => {});
        if (name === '/api/skills/summary') return { proposals: 0, projects: [] };
        const opened = /^\/api(?:\/nodes\/\w+)?\/sessions\/([^/]+)$/.exec(name)?.[1];
        if (opened) return { session: known.get(decodeURIComponent(opened)), messages: [], hasMore: false };
        return {};
      };
      const now = Date.now();
      const { asked, pass } = page.serve(t, request => answer(request) ?? usual(request));
      t.mock.timers.setTime(now);
      t.after(() => page.render(null));
      await page.render(createElement(App)); await settle();
      const streams = () => Stream.all.filter(stream => stream.url.startsWith('/api/events'));
      let frame = 0;
      const whole = (list: Session[], patch: Partial<Snapshot> = {}): Snapshot => { for (const item of list) known.set(item.id, item); return { sessions: list, providers: [{ provider: 'claude', available: true, sessionCount: 1, models: [], efforts: [] }], runs: [], scanning: false, updatedAt: '', hostname: 'mac', version: APP_VERSION, groups: [], ...state, ...patch }; };
      /** The server's word on the open stream: which one it is, and every session. */
      const show = (list: Session[], patch?: Partial<Snapshot>) => settle(() => streams().at(-1)!.tell('snapshot', whole(list, patch), ++frame));
      await settle(() => { streams()[0]!.onopen!(); streams()[0]!.tell('stream', { id: 'stream-1' }); });
      await show(sessions); await settle();
      let directives = 0;
      return {
        asked, pass, show, streams,
        /** What a joined computer (listed in `state.nodes`) shares, on the same stream. */
        share: (node: string, list: Session[], patch?: Partial<Snapshot>) => settle(() => streams().at(-1)!.tell('node', { node, sequence: ++frame, snapshot: whole(list, { hostname: 'studio', nodes: undefined, ...patch }) })),
        /** What the page told the open stream it needs. */
        scopes: () => asked.filter(item => item.path === '/api/events/scope').map(item => item.body),
        /** A key pressed where the focus is; whether the page took it. */
        async key(key: string, more: { shiftKey?: boolean } = {}) {
          const event = { type: 'keydown', key, code: /\d/.test(key) ? `Digit${key}` : /^[A-Z]$/.test(key) ? `Key${key}` : key, target: document.activeElement, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, ...more };
          await settle(() => { dispatchEvent(event as unknown as Event); }); await pass(1);
          return event.defaultPrevented;
        },
        async back() { await settle(() => { go(visits[--at]!); dispatchEvent(new Event('popstate')); }); },
        async resize(to: number) { width = to; await settle(() => { for (const changed of [...media]) changed(); }); },
        /** A message to the open page from its service worker (a clicked notification). */
        async notified(url: string) { await settle(() => { for (const listener of worker) listener({ data: { type: 'tower:open', url } }); }); },
        /** The master does something on this tab's screen; its answer. */
        async command(command: MasterScreenCommand) {
          const id = `d${++directives}`;
          await settle(() => Stream.all.findLast(stream => stream.url.startsWith('/api/master/events'))!.onmessage!({ data: JSON.stringify({ type: 'directive', seq: directives, directive: { ...command, id, tabId: TAB, expiresAt: Date.now() + 60_000 } }) }));
          return asked.find(item => item.path === `/api/master/directives/${id}`)?.body.result;
        },
      };
    },
    /** The elements a selector names, with what they say and what React gave them. */
    all: (selector: string) => within(document).filter(node => matches(node, selector)).map(node => ({ text: node.textContent as string, props: Object.entries(node).find(([name]) => name.startsWith('__reactProps$'))?.[1] as ElementProps })),
    /** Where the page is: its address after the host. */
    address: () => `${location.pathname}${location.search}`,
  };
}
