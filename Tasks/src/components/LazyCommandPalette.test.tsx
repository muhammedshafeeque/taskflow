import { act, fireEvent, render, screen } from '@testing-library/react';
import LazyCommandPalette from './LazyCommandPalette';

jest.mock('./CommandPalette', () => ({ __esModule: true, default: ({ startOpen }: { startOpen?: boolean }) => <div role="dialog">palette {String(startOpen)}</div> }));

describe('Ctrl+K palette loads on first use (AUT-418)', () => {
  it('renders nothing until Ctrl+K, then opens the palette', async () => {
    render(<LazyCommandPalette />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect((await screen.findByRole('dialog')).textContent).toBe('palette true');
  });

  it('opens from the search button event too', async () => {
    render(<LazyCommandPalette />);
    act(() => {
      window.dispatchEvent(new CustomEvent('atrium:open-command-palette'));
    });
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});
