import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { BookmarkItem } from '../lib/api';
import { BookmarksContext, type BookmarksContextValue } from '../contexts/useBookmarks';

const query = jest.fn();
jest.mock('../lib/api', () => ({ searchApi: { query: (...a: unknown[]) => query(...a) } }));
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));
jest.mock('./ask/useAsk', () => ({ useAsk: () => ({ enabled: false, ask: jest.fn(), asking: false, error: '' }) }));
jest.mock('../brand', () => ({ APP_NAME: 'Atrium' }));

import CommandPalette from './CommandPalette';

const lead: BookmarkItem = { id: 'b1', kind: 'record', label: 'Acme renewal', title: 'Acme renewal', subtitle: 'Acme', link: '/crm/leads/l1', recordType: 'lead', recordId: 'l1', position: 0, customLabel: false };
const board: BookmarkItem = { id: 'b2', kind: 'screen', label: 'Sprint board', title: 'Sprint board', link: '/projects/p/board', position: 1, customLabel: true };

function setup(unpin = jest.fn(async () => ({ ok: true }))) {
  const value = { items: [lead, board], unpin } as unknown as BookmarksContextValue;
  render(
    <MemoryRouter>
      <BookmarksContext.Provider value={value}>
        <CommandPalette />
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  act(() => {
    window.dispatchEvent(new Event('atrium:open-command-palette'));
  });
  return unpin;
}

describe('CommandPalette pins (AUT-392)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('shows pins first when the box is empty, and unpins from there', async () => {
    const unpin = setup();
    expect(screen.getByRole('group', { name: 'Pinned' })).toBeTruthy();
    expect(screen.getByText('Acme renewal')).toBeTruthy();
    expect(screen.getByText('Sprint board')).toBeTruthy();
    expect(screen.queryByText(/Type at least 2 characters/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Unpin Sprint board' }));
    });
    expect(unpin).toHaveBeenCalledWith('b2');
  });

  it('ranks matching pins above search results, without showing a record twice', async () => {
    query.mockResolvedValue({ success: true, data: { hits: [
      { type: 'lead', id: 'l1', title: 'Acme renewal', link: '/crm/leads/l1' },
      { type: 'deal', id: 'd1', title: 'Acme expansion', link: '/crm/deals/d1' },
    ] } });
    setup();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'acme' } });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    const names = screen.getAllByText(/Acme (renewal|expansion)/).map((n) => n.textContent);
    expect(names).toEqual(['Acme renewal', 'Acme expansion']);
    expect(screen.queryByText('Sprint board')).toBeNull();
  });
});
