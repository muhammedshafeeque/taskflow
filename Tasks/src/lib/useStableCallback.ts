import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * A function whose identity never changes but that always runs the latest version (AUT-418). Use it for handlers
 * passed to memoized rows, so a row doesn't redraw just because its parent made a new function, and without the risk
 * of a useCallback reading old state.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableCallback<F extends (...args: any[]) => any>(fn: F): F {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  const stable = useCallback((...args: Parameters<F>): ReturnType<F> => ref.current(...args), []);
  return stable as unknown as F;
}
