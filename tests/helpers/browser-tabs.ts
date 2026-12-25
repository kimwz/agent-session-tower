import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { root } from './source-scan.js';

/** The part of the browser's Storage the client uses. `room` limits the characters it holds, as a real quota does. */
export class FakeStorage {
  readonly entries = new Map<string, string>();
  room = Infinity;
  constructor(private readonly changed: (key: string, value: string | null) => void = () => {}) {}
  get length() { return this.entries.size; }
  key(index: number) { return [...this.entries.keys()][index] ?? null; }
  getItem(key: string) { return this.entries.get(key) ?? null; }
  setItem(key: string, value: string) {
    const others = [...this.entries].reduce((sum, [name, text]) => sum + (name === key ? 0 : name.length + text.length), 0);
    if (others + key.length + value.length > this.room) throw new Error('QuotaExceededError');
    this.entries.set(key, value); this.changed(key, value);
  }
  removeItem(key: string) { if (this.entries.delete(key)) this.changed(key, null); }
}

/**
 * One browser: tabs that share a localStorage and tell each other of its changes. Every `load` runs the client modules
 * anew, so whatever they hold only in memory is gone, as after a reload.
 */
export function fakeBrowser<Modules>(entry: string) {
  const code = buildSync({ stdin: { contents: entry, resolveDir: join(root, 'client/src'), loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent' }).outputFiles[0].text;
  let writing: object | undefined;
  const pages = new Map<object, (event: { key: string; newValue: string | null }) => void>();
  const local = new FakeStorage((key, newValue) => {
    // A tab hears of the others' changes, never of its own.
    const writer = writing;
    for (const [page, hear] of [...pages]) if (page !== writer) { writing = page; try { hear({ key, newValue }); } finally { writing = writer; } }
  });
  return {
    local,
    tab() {
      const session = new FakeStorage(), page = {};
      return {
        load(): Modules {
          const heard: Array<(event: { key: string; newValue: string | null }) => void> = [];
          pages.set(page, event => heard.forEach(listener => listener(event)));
          const own = new Proxy(local, { get: (target, name) => {
            const value = Reflect.get(target, name) as unknown;
            return typeof value !== 'function' ? value : (...args: unknown[]) => { const before = writing; writing = page; try { return value.apply(target, args); } finally { writing = before; } };
          } });
          const window = { navigator: { language: 'ko' }, localStorage: own, sessionStorage: session, addEventListener: (type: string, listener: (event: { key: string; newValue: string | null }) => void) => { if (type === 'storage') heard.push(listener); } };
          const module = { exports: {} as Modules };
          new Function('module', 'exports', 'window', code)(module, module.exports, window);
          return module.exports;
        },
        close() { pages.delete(page); },
      };
    },
  };
}
