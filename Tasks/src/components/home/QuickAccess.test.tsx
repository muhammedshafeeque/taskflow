import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QuickAccess from './QuickAccess';
import { BookmarksContext, type BookmarksContextValue } from '../../contexts/useBookmarks';
import type { BookmarkItem } from '../../lib/api';

const lead: BookmarkItem = { id: 'b1', kind: 'record', label: 'Bakery website', title: 'Bakery website', subtitle: 'Sweet Crumbs', status: 'new', link: '/crm/leads/l1', recordType: 'lead', recordId: 'l1', position: 0, customLabel: false };
const screenPin: BookmarkItem = { id: 'b2', kind: 'screen', label: 'New leads', title: 'New leads', link: '/crm/leads?status=new', moduleId: 'crm', position: 1, customLabel: true };

function setup(over: Partial<BookmarksContextValue>) {
  const value: BookmarksContextValue = {
    items: [],
    hiddenCount: 0,
    limit: 50,
    loaded: true,
    error: false,
    findRecord: () => undefined,
    findScreen: () => undefined,
    pin: jest.fn(),
    unpin: jest.fn(),
    rename: jest.fn(),
    reorder: jest.fn(),
    removeUnavailable: jest.fn(async () => ({ ok: true })),
    refresh: jest.fn(async () => undefined),
    ...over,
  };
  render(
    <MemoryRouter>
      <BookmarksContext.Provider value={value}>
        <QuickAccess />
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  return value;
}

describe('QuickAccess on Home (AUT-388)', () => {
  it('lists pins in order as links, with subtitle and status', () => {
    setup({ items: [lead, screenPin] });
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/crm/leads/l1', '/crm/leads?status=new']);
    expect(screen.getByText('Sweet Crumbs')).toBeTruthy();
    expect(screen.getByText('new')).toBeTruthy();
  });

  it('explains the pin button when there are none', () => {
    setup({});
    expect(screen.getByText(/with the pin button/)).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('shows the first 12, then all', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ ...screenPin, id: `s${i}`, label: `Page ${i}`, link: `/crm/leads?page=${i}` }));
    setup({ items: many });
    expect(screen.getAllByRole('link')).toHaveLength(12);
    fireEvent.click(screen.getByRole('button', { name: 'Show all (15)' }));
    expect(screen.getAllByRole('link')).toHaveLength(15);
  });

  it('counts pins that are no longer available and removes them', async () => {
    const ctx = setup({ items: [lead], hiddenCount: 2 });
    expect(screen.getByText(/2 pinned items are no longer available/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove them' }));
    });
    expect(ctx.removeUnavailable).toHaveBeenCalled();
  });

  it('offers a retry when the list could not load', () => {
    const ctx = setup({ error: true });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(ctx.refresh).toHaveBeenCalled();
  });
});
