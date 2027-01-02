import { lazy, type ComponentType } from 'react';

/**
 * A screen or component that loads only when it is first shown (AUT-418), in its own chunk.
 *
 * After a deploy, an open tab may ask for a chunk that no longer exists. The first such failure reloads the page
 * once to pick up the new build; a second failure within a minute is shown as an error instead of reloading again.
 */
const RELOAD_KEY = 'atrium.chunkReloadAt';

export function retryImport<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((err: unknown) => {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
    if (Date.now() - last > 60_000) {
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      window.location.reload();
      return new Promise<T>(() => undefined);
    }
    throw err;
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;

/** lazy() for a default export. */
export function lazyPage<C extends AnyComponent>(load: () => Promise<{ default: C }>) {
  return lazy(() => retryImport(load));
}

/** lazy() for a named export: lazyNamed(() => import('./x'), 'Thing'). */
export function lazyNamed<M extends Record<string, unknown>, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() => retryImport(load).then((m) => ({ default: m[name] as unknown as AnyComponent })));
}
