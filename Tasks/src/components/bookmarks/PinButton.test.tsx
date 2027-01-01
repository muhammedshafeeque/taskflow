import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PinButton from './PinButton';
import { BookmarksContext, type BookmarksContextValue } from '../../contexts/useBookmarks';
import type { BookmarkItem } from '../../lib/api';

const item: BookmarkItem = { id: 'b1', kind: 'record', label: 'Bakery', title: 'Bakery', link: '/crm/leads/l1', recordType: 'lead', recordId: 'l1', position: 0, customLabel: false };

function setup(over: Partial<BookmarksContextValue> = {}, pinned = false) {
  const value: BookmarksContextValue = {
    items: pinned ? [item] : [],
    hiddenCount: 0,
    limit: 50,
    loaded: true,
    error: false,
    findRecord: (type, id) => (pinned && type === 'lead' && id === 'l1' ? item : undefined),
    findScreen: () => undefined,
    pin: jest.fn(async () => ({ ok: true as const, item })),
    unpin: jest.fn(async () => ({ ok: true })),
    rename: jest.fn(),
    reorder: jest.fn(),
    removeUnavailable: jest.fn(),
    refresh: jest.fn(),
    ...over,
  };
  render(
    <MemoryRouter>
      <BookmarksContext.Provider value={value}>
        <PinButton type="lead" id="l1" />
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  return value;
}

describe('PinButton (AUT-386)', () => {
  it('pins a record and offers Undo', async () => {
    const ctx = setup();
    const btn = screen.getByRole('button', { name: 'Pin to Home' });
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(ctx.pin).toHaveBeenCalledWith({ kind: 'record', recordType: 'lead', recordId: 'l1' });
    expect(screen.getByText('Pinned to Home')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    });
    expect(ctx.unpin).toHaveBeenCalledWith('b1');
  });

  it('shows a pinned record as pressed and unpins it', async () => {
    const ctx = setup({}, true);
    const btn = screen.getByRole('button', { name: 'Unpin from Home' });
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(ctx.unpin).toHaveBeenCalledWith('b1');
    expect(screen.getByText('Unpinned from Home')).toBeTruthy();
  });

  it('puts the button back and shows the error when pinning fails', async () => {
    let resolve: (v: { ok: false; error: string }) => void = () => undefined;
    setup({ pin: jest.fn(() => new Promise((r) => (resolve = r))) as BookmarksContextValue['pin'] });
    fireEvent.click(screen.getByRole('button', { name: 'Pin to Home' }));
    // Pressed at once, before the server answers.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unpin from Home' }).getAttribute('aria-pressed')).toBe('true'));
    await act(async () => resolve({ ok: false, error: 'Network down' }));
    expect(screen.getByRole('button', { name: 'Pin to Home' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('alert').textContent).toContain('Network down');
  });

  it('shows the limit message with a link to manage pins', async () => {
    setup({ pin: jest.fn(async () => ({ ok: false as const, error: 'You can pin up to 50 items in this workspace. Unpin something first.', atLimit: true })) });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pin to Home' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('up to 50');
    expect(screen.getByRole('link', { name: 'Manage pins' }).getAttribute('href')).toBe('/?manage=pins');
  });
});
