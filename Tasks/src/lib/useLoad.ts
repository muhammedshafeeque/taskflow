import { useCallback, useEffect, useState } from 'react';

/**
 * Load data when `key` changes, or when `reload()` is called, without setting state inside the effect
 * itself (react-hooks/set-state-in-effect, AUT-52). `loading` is worked out from whether the run for the
 * current key has finished, so screens still show their loading state on every load and reload.
 *
 * `run` gets `active()`: check it before setting state, so a slow, older response can't overwrite a newer
 * one. Pass `null` as the key to wait (for example until there is a token).
 */
export function useLoad(key: string | null, run: (active: () => boolean) => Promise<unknown> | void): { loading: boolean; reload: () => void } {
  const [tick, setTick] = useState(0);
  const [doneKey, setDoneKey] = useState<string | null>(null);
  const current = key === null ? null : `${key}#${tick}`;

  useEffect(() => {
    if (current === null) return;
    let alive = true;
    const active = () => alive;
    Promise.resolve()
      .then(() => run(active))
      .catch((err) => console.error('[load]', err))
      .finally(() => {
        if (alive) setDoneKey(current);
      });
    return () => {
      alive = false;
    };
    // Runs when the key (or reload tick) changes; `run` is the render's latest closure for that key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { loading: current !== null && doneKey !== current, reload };
}
