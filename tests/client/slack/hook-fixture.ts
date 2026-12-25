import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

/** Runs a file's real hooks against a small stand-in for React and the given imports, without a browser. */
export function hookFixture<Exports>(file: string, imports: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  let cursor = 0;
  let draws = 0;
  const slots: Array<{ value?: unknown; deps?: unknown[]; cleanup?: () => void }> = [];
  let effects: Array<() => void> = [];
  const same = (slot: { deps?: unknown[] }, deps: unknown[]) => !!slot.deps && deps.every((value, index) => Object.is(value, slot.deps![index]));
  const react = {
    useState(initial: unknown) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, (next: unknown) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value; draws++;
      }];
    },
    useRef(initial: unknown) { const slot = slots[cursor++] ??= { value: { current: initial } }; return slot.value; },
    useMemo(create: () => unknown, deps: unknown[]) {
      const slot = slots[cursor++] ??= {};
      if (!same(slot, deps)) { slot.value = create(); slot.deps = deps; }
      return slot.value;
    },
    useCallback(callback: unknown, deps: unknown[]) { return react.useMemo(() => callback, deps); },
    useEffect(effect: () => (() => void) | void, deps: unknown[]) {
      const slot = slots[cursor++] ??= {};
      if (same(slot, deps)) return;
      effects.push(() => { slot.cleanup?.(); slot.cleanup = effect() || undefined; });
      slot.deps = deps;
    },
  };
  const module = { exports: {} as Exports };
  const code = transformSync(readFileSync(new URL(file, new URL('../../../client/src/slack/', import.meta.url)), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  runInNewContext(code, { module, exports: module.exports, Error, ...globals, require(name: string) {
    if (name === 'react') return react;
    if (name in imports) return imports[name];
    throw new Error(`Unexpected import ${name}`);
  } });
  return {
    exports: module.exports,
    /** How often a state changed, which is what makes React draw again. */
    draws: () => draws,
    render<T>(hook: () => T): T {
      cursor = 0;
      const result = hook();
      const next = effects; effects = []; next.forEach(effect => effect());
      return result;
    },
    dispose() { slots.forEach(slot => slot.cleanup?.()); },
  };
}
