import { renderHook } from '@testing-library/react';
import { useStableCallback } from './useStableCallback';

it('keeps one function across renders and runs the latest code (AUT-418)', () => {
  const { result, rerender } = renderHook(({ n }) => useStableCallback(() => n * 2), { initialProps: { n: 1 } });
  const first = result.current;
  expect(first()).toBe(2);
  rerender({ n: 5 });
  expect(result.current).toBe(first);
  expect(first()).toBe(10);
});
