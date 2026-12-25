import type { TestContext } from 'node:test';
import { mountRoot } from './mini-dom.js';

/** One request the page sent. */
export interface Asked { method: string; path: string; body?: any; signal?: AbortSignal | null; headers: Record<string, string> }
/** What the server answers when it refuses or fails a request. */
export const refused = (error: string, status = 500, more: object = {}) => ({ ok: false, status, headers: new Headers(), json: async () => ({ error, ...more }) }) as Response;
/** Time passes in steps, so a timer an answer sets is due within the same wait. */
const STEP_MS = 500;

/**
 * A page of real components whose server, clock and visibility the test holds: what is asked for and when, and what
 * the page then says. Like the mini DOM under it, it belongs in a test file of its own.
 */
export async function livePage() {
  const page = await mountRoot();
  const { act } = await import('react');
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const events = {
    addEventListener(name: string, listener: (event: Event) => void) { listeners.set(name, (listeners.get(name) ?? new Set()).add(listener)); },
    removeEventListener(name: string, listener: (event: Event) => void) { listeners.get(name)?.delete(listener); },
  };
  const dispatchEvent = (event: Event) => { for (const listener of [...listeners.get(event.type) ?? []]) listener(event); return true; };
  Object.assign(document, { hidden: false, querySelector: () => null, ...events });
  Object.assign(globalThis, { ...events, dispatchEvent });
  /** Lets every answer that is ready arrive, and the page draw it. */
  const settle = (first: () => void = () => {}) => act(async () => { first(); for (let round = 0; round < 3; round++) await new Promise(resolve => setImmediate(resolve)); });
  const see = (hidden: boolean) => settle(() => { Object.assign(document, { hidden }); dispatchEvent(new Event('visibilitychange')); });
  return {
    ...page,
    settle,
    hide: () => see(true),
    show: () => see(false),
    /** Starts a clock and a server that answers with `reply`: a value, `refused`, or a promise the test settles. */
    serve(t: TestContext, reply: (asked: Asked) => unknown) {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
      // The page goes while its own clock runs: a timer of it cleared on the next test's clock breaks that clock's queue.
      t.after(() => page.render(null));
      Object.assign(document, { hidden: false });
      const asked: Asked[] = [];
      t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit = {}) => {
        const request = { method: init.method ?? 'GET', path, signal: init.signal, headers: { ...init.headers } as Record<string, string>, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) };
        asked.push(request);
        const value = await reply(request);
        return typeof (value as Response | undefined)?.json === 'function' ? value : { ok: true, status: 200, headers: new Headers(), json: async () => value };
      });
      return {
        asked,
        /** How often `path` was asked for so far. */
        times: (path: string) => asked.filter(item => item.path.startsWith(path)).length,
        async pass(ms: number) { for (let left = ms; left > 0; left -= STEP_MS) await settle(() => t.mock.timers.tick(Math.min(STEP_MS, left))); },
      };
    },
  };
}

/** An answer the test gives when it wants to. */
export function later<T = unknown>() {
  let give!: (value: T) => void;
  const answer = new Promise<T>(resolve => { give = resolve; });
  return { answer, give };
}
