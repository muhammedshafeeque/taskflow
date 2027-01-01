import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import QuickAccess from './QuickAccess';
import { BookmarksContext, type BookmarksContextValue } from '../../contexts/useBookmarks';
import type { BookmarkItem } from '../../lib/api';

function atWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.matchMedia = ((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    return { matches: max ? width <= Number(max[1]) : false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
}

const lead: BookmarkItem = { id: 'l', kind: 'record', label: 'Acme renewal', title: 'Acme renewal', link: '/crm/leads/l', recordType: 'lead', recordId: 'l', position: 0, customLabel: false };
const many: BookmarkItem[] = [lead, ...Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, kind: 'screen' as const, label: `Page ${i}`, title: `Page ${i}`, link: `/crm/leads?p=${i}`, position: i + 1, customLabel: false }))];

function setup(url = '/', over: Partial<BookmarksContextValue> = {}) {
  const value: BookmarksContextValue = {
    items: many,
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
  return render(
    <MemoryRouter initialEntries={[url]}>
      <BookmarksContext.Provider value={value}>
        <QuickAccess />
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
}

describe('Quick access on phones, tablets and desktops (AUT-390)', () => {
  it.each([
    [375, 6],
    [768, 12],
    [1280, 12],
  ])('at %i px shows %i pins before Show all', (width, count) => {
    atWidth(width);
    setup();
    expect(screen.getAllByRole('link')).toHaveLength(count);
    expect(screen.getByRole('button', { name: `Show all (${many.length})` })).toBeTruthy();
    // One column on phones, two on tablets, three on wide screens.
    expect(screen.getByRole('list').className).toContain('grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3');
    expect(screen.getAllByRole('link')[0].className).toContain('min-h-[44px]');
  });

  it('names the list and each item’s type for screen readers', () => {
    atWidth(1280);
    setup();
    expect(screen.getByRole('list', { name: 'Quick access' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Lead: Acme renewal/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Manage' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps focus on the moved item and says where it went', async () => {
    atWidth(1280);
    const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    setup('/?manage=pins', { items: many.slice(0, 3) });
    const down = screen.getByRole('button', { name: 'Move Acme renewal down' });
    down.focus();
    await act(async () => {
      fireEvent.click(down);
    });
    expect(screen.getByText('Acme renewal moved to position 2 of 3')).toBeTruthy();
    expect(document.activeElement?.getAttribute('data-pin-move')).toBe('l:down');
    raf.mockRestore();
  });
});
