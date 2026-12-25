import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { root } from './source-scan.js';

/** The part of the browser's Storage the client uses. `room` limits the characters it holds, as a real quota does. */
export class FakeStorage {
  room = Infinity;
  constructor(readonly entries = new Map<string, string>()) {}
  get length() { return this.entries.size; }
  key(index: number) { return [...this.entries.keys()][index] ?? null; }
  getItem(key: string) { return this.entries.get(key) ?? null; }
  setItem(key: string, value: string) {
    const others = [...this.entries].reduce((sum, [name, text]) => sum + (name === key ? 0 : name.length + text.length), 0);
    if (others + key.length + value.length > this.room) throw new Error('QuotaExceededError');
    this.entries.set(key, value);
  }
  removeItem(key: string) { this.entries.delete(key); }
}

/**
 * One browser: its tabs share a localStorage and each has a sessionStorage of its own. Every `load` runs the client
 * modules anew, so whatever they hold only in memory is gone, as after a reload. React stays the test's own, so a
 * component of a loaded page can be mounted.
 */
export function fakeBrowser<Modules>(entry: string) {
  const code = buildSync({ stdin: { contents: entry, resolveDir: join(root, 'client/src'), loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', external: ['react', 'react-dom'], logLevel: 'silent' }).outputFiles[0].text;
  const local = new FakeStorage();
  const tab = (session: FakeStorage) => ({
    session,
    load(): Modules {
      const window = { navigator: { language: 'ko' }, localStorage: local, sessionStorage: session, addEventListener() {}, removeEventListener() {} };
      const module = { exports: {} as Modules };
      // Over plain http (a LAN address) a page has no crypto.randomUUID.
      const plain = { getRandomValues: crypto.getRandomValues.bind(crypto) };
      new Function('module', 'exports', 'require', 'window', 'crypto', code)(module, module.exports, createRequire(import.meta.url), window, plain);
      return module.exports;
    },
  });
  return {
    local,
    tab: () => tab(new FakeStorage()),
    /** The browser's "duplicate tab", which copies the tab's sessionStorage. */
    duplicate: (other: { session: FakeStorage }) => tab(new FakeStorage(new Map(other.session.entries))),
  };
}
