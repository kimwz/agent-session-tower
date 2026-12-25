import { lazy, type ComponentProps, type ComponentType, type LazyExoticComponent, type ReactElement } from 'react';
import { APP_VERSION } from '../../../shared/app-identity';

/** A part of the page whose file could not be loaded. */
export class PartLoadError extends Error {
  /** `again` lets the part be loaded anew the next time it is shown. */
  constructor(cause: unknown, readonly again: () => void) { super(cause instanceof Error ? cause.message : String(cause), { cause }); this.name = 'PartLoadError'; }
}

/**
 * `lazy` that can be tried again. React keeps a failed load for good, so without this a part opened while the network was
 * briefly gone would stay unusable until the page reloads.
 */
export function lazyPart<Part extends ComponentType<any>>(load: () => Promise<{ default: Part }>): (props: ComponentProps<Part>) => ReactElement {
  const attempt = (): LazyExoticComponent<Part> => {
    const made = lazy(() => load().catch((error: unknown) => {
      // Several places can show one part; only the first to try again starts a new load.
      throw new PartLoadError(error, () => { if (part === made) part = attempt(); });
    }));
    return made;
  };
  let part = attempt();
  return props => { const Current: ComponentType<any> = part; return <Current {...props} />; };
}

/** Whether this Tower now runs another version than the page: the page's own files are gone with the old one. */
export async function towerReplaced(): Promise<boolean> {
  try {
    const { version } = await (await fetch('/api/health', { cache: 'no-store' })).json() as { version?: unknown };
    return typeof version === 'string' && version !== APP_VERSION;
  } catch { return false; } // best-effort: no answer means the connection is what failed, which the page says.
}
