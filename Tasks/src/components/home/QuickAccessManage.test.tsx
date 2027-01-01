import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QuickAccess from './QuickAccess';
import { BookmarksContext, type BookmarksContextValue } from '../../contexts/useBookmarks';
import { moveTo } from '../../lib/moveTo';
import type { BookmarkItem } from '../../lib/api';

const pin = (id: string, label: string, custom = false): BookmarkItem => ({ id, kind: 'screen', label, title: `${label} title`, link: `/crm/leads?x=${id}`, position: 0, customLabel: custom });
const items = [pin('a', 'Alpha'), pin('b', 'Beta', true), pin('c', 'Gamma')];

function setup(over: Partial<BookmarksContextValue> = {}) {
  const value: BookmarksContextValue = {
    items,
    hiddenCount: 0,
    limit: 50,
    loaded: true,
    error: false,
    findRecord: () => undefined,
    findScreen: () => undefined,
    pin: jest.fn(),
    unpin: jest.fn(async () => ({ ok: true })),
    rename: jest.fn(async () => ({ ok: true })),
    reorder: jest.fn(async () => ({ ok: true })),
    removeUnavailable: jest.fn(),
    refresh: jest.fn(),
    ...over,
  };
  render(
    <MemoryRouter initialEntries={['/?manage=pins']}>
      <BookmarksContext.Provider value={value}>
        <QuickAccess />
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  return value;
}

describe('Manage Quick access (AUT-389)', () => {
  it('moves items with the buttons', async () => {
    const ctx = setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move Gamma up' }));
    });
    expect(ctx.reorder).toHaveBeenCalledWith(['a', 'c', 'b']);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move Alpha down' }));
    });
    expect(ctx.reorder).toHaveBeenLastCalledWith(['b', 'a', 'c']);
    expect((screen.getByRole('button', { name: 'Move Alpha up' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('drops a dragged item where another one is', () => {
    expect(moveTo(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a']);
    expect(moveTo(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveTo(['a', 'b'], 'a', 'a')).toEqual(['a', 'b']);
    expect(screen.queryByRole('list')).toBeNull();
    setup();
    expect(screen.getByRole('button', { name: 'Drag Alpha to reorder' })).toBeTruthy();
  });

  it('renames, and an empty name goes back to the title', async () => {
    const ctx = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Rename Alpha' }));
    const input = screen.getByLabelText('Name on Home') as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'My alpha' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });
    expect(ctx.rename).toHaveBeenCalledWith('a', 'My alpha');

    fireEvent.click(screen.getByRole('button', { name: 'Rename Beta' }));
    const beta = screen.getByLabelText('Name on Home') as HTMLInputElement;
    expect(beta.value).toBe('Beta');
    fireEvent.change(beta, { target: { value: '   ' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });
    expect(ctx.rename).toHaveBeenLastCalledWith('b', '');
  });

  it('unpins', async () => {
    const ctx = setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Unpin Beta' }));
    });
    expect(ctx.unpin).toHaveBeenCalledWith('b');
  });

  it('says so when the new order could not be saved', async () => {
    setup({ reorder: jest.fn(async () => ({ ok: false, error: 'Server is down' })) });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Move Beta up' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('Server is down');
  });

  it('turns manage mode on and off', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('button', { name: 'Unpin Alpha' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    expect(screen.getByRole('button', { name: 'Unpin Alpha' })).toBeTruthy();
  });
});
