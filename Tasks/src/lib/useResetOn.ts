import { useState } from 'react';

/**
 * Run `reset` while rendering whenever `key` changes to a new non-null value: React's "adjust state when a prop
 * changes" pattern, used instead of an effect that sets state (react-hooks/set-state-in-effect, AUT-69). Typical keys:
 * `open ? id : null` for a modal that resets its form each time it opens, or a record id for an editor.
 *
 * `reset` may only set this component's own state. Returns how many times it has reset, so a load can be keyed on it
 * (for example `useLoad(open ? \`${id}#${n}\` : null, …)` refetches on every open).
 */
export function useResetOn(key: string | null, reset: () => void): number {
  const [seen, setSeen] = useState<{ key: string | null; n: number }>({ key: null, n: 0 });
  if (seen.key !== key) {
    setSeen({ key, n: key === null ? seen.n : seen.n + 1 });
    if (key !== null) reset();
  }
  return seen.n;
}
