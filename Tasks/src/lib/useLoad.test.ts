import { act, renderHook, waitFor } from '@testing-library/react';
import { useLoad } from './useLoad';

/** A promise the test resolves by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('useLoad (AUT-52)', () => {
  it('is loading until the run for the current key finishes, and again on reload', async () => {
    const calls: string[] = [];
    const gates = [deferred<void>(), deferred<void>()];
    const { result } = renderHook(() =>
      useLoad('a', async () => {
        calls.push('run');
        await gates[calls.length - 1].promise;
      })
    );
    expect(result.current.loading).toBe(true);
    await act(async () => gates[0].resolve());
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.reload());
    expect(result.current.loading).toBe(true);
    await act(async () => gates[1].resolve());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(calls).toEqual(['run', 'run']);
  });

  it('waits while the key is null', () => {
    const run = jest.fn();
    const { result } = renderHook(() => useLoad(null, run));
    expect(result.current.loading).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('tells an older run it is no longer active, so a slow response cannot overwrite a newer one', async () => {
    const shown: string[] = [];
    const slow = deferred<void>();
    const { rerender, result } = renderHook(({ k }: { k: string }) =>
      useLoad(k, async (active) => {
        if (k === 'old') await slow.promise;
        if (active()) shown.push(k);
      }),
      { initialProps: { k: 'old' } }
    );
    rerender({ k: 'new' });
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => slow.resolve());
    expect(shown).toEqual(['new']);
  });
});
