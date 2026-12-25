import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { translate as t } from '../i18n/i18n';
import { apiFailure } from './lib';
import { Reading, type Page, type Reader, type ReadState } from './reading';

/**
 * Reads one address again and again. While the server says its content is the same (304), the very object of the last
 * answer comes back, so a page that follows it has nothing to draw again.
 */
export function conditionalRead<T>(path: string): (signal?: AbortSignal) => Promise<T> {
  let held: { etag: string; value: T } | undefined;
  return async signal => {
    // A 304 speaks of the tag this request sent; another read may replace what is held meanwhile.
    const sent = held;
    const response = await fetch(path, { signal, headers: sent ? { 'If-None-Match': sent.etag } : {} });
    if (response.status === 304 && sent) return sent.value;
    if (!response.ok) throw await apiFailure(path, response);
    const value = await response.json() as T;
    const etag = response.headers.get('ETag');
    held = etag ? { etag, value } : undefined;
    return value;
  };
}

const page: Page = { hidden: () => document.hidden, now: () => Date.now(), setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  late: () => t('답을 기다리는 시간이 초과되었습니다. 다시 시도해 주세요.') };
/** Everything shown on the page now, by its key. What nothing shows any more is forgotten. */
const readings = new Map<string, Reading<unknown>>();
let watching = false;
function watchPage(): void {
  if (watching) return;
  watching = true;
  document.addEventListener('visibilitychange', () => { for (const reading of readings.values()) reading.look(); });
}
const nothing: ReadState<never> = { loading: false }, coming: ReadState<never> = { loading: true };

export interface Read<T> extends ReadState<T>, Pick<Reading<T>, 'refresh' | 'renew' | 'during'> {}
/**
 * Follows what `key` names, which has to be everything the answer depends on: another key never shows this one's
 * answer. Without a `read` of its own the key is the address. Undefined reads nothing. `when` is what else the page
 * knows to have changed: another value reads again.
 */
export function useRead<T>(key: string | undefined, reader: Reader<T> & { when?: unknown } = {}): Read<T> {
  const latest = useRef(reader);
  latest.current = reader;
  const { subscribe, current, ...actions } = useMemo(() => {
    const find = () => key === undefined ? undefined : readings.get(key) as Reading<T> | undefined;
    return {
      subscribe(changed: () => void) {
        if (key === undefined) return () => {};
        watchPage();
        const reading = find() ?? new Reading<T>(page, conditionalRead<T>(key));
        readings.set(key, reading as Reading<unknown>);
        const detach = reading.attach(changed, () => latest.current);
        return () => { detach(); if (reading.unseen && find() === reading) readings.delete(key); };
      },
      current: () => find()?.state ?? (key === undefined ? nothing : coming),
      refresh: async () => find()?.refresh(),
      renew: async () => find()?.renew(),
      during: async <R,>(change: () => Promise<R>, answer?: (result: R) => T | undefined) => { const reading = find(); return reading ? reading.during(change, answer) : change(); },
    };
  }, [key]);
  const state = useSyncExternalStore(subscribe, current, current);
  const seen = useRef({ key, when: reader.when });
  useEffect(() => {
    const asked = seen.current;
    seen.current = { key, when: reader.when };
    if (asked.key === key && asked.when !== reader.when) void actions.renew();
    // What else the reader says (`on`, `every`) may have changed with anything drawn.
    if (key !== undefined) readings.get(key)?.look();
  });
  return { ...state, ...actions };
}
/** Reads again what is shown under keys that start with `prefix`, after a change made elsewhere on the page. */
export function renewReads(prefix: string): void { for (const [key, reading] of readings) if (key.startsWith(prefix)) void reading.renew(); }
