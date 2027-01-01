import { act, fireEvent, render, screen } from '@testing-library/react';
import { StartupLoader, STARTUP_SLOW_MS, STARTUP_STUCK_MS } from './StartupLoader';

describe('StartupLoader (AUT-381)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('shows the loader, then says it is slow, then offers a retry', () => {
    const onRetry = jest.fn();
    render(<StartupLoader label="Restoring your session…" onRetry={onRetry} />);
    expect(screen.getByText('Restoring your session…')).toBeTruthy();
    expect(screen.queryByText(/taking longer than usual/)).toBeNull();

    act(() => {
      jest.advanceTimersByTime(STARTUP_SLOW_MS);
    });
    expect(screen.getByText(/taking longer than usual/)).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(STARTUP_STUCK_MS - STARTUP_SLOW_MS);
    });
    expect(screen.getByText('Can’t reach the server')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });
});
