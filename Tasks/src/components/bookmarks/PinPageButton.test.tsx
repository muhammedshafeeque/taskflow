import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import PinPageButton from './PinPageButton';
import { BookmarksContext, type BookmarksContextValue } from '../../contexts/useBookmarks';
import { usePageTitle } from '../../lib/pageTitle';

function Titled({ title, children }: { title: string; children: React.ReactNode }) {
  usePageTitle(title);
  return <>{children}</>;
}

function setup(url: string, over: Partial<BookmarksContextValue> = {}, title = 'New leads') {
  const value: BookmarksContextValue = {
    items: [],
    hiddenCount: 0,
    limit: 50,
    loaded: true,
    error: false,
    findRecord: () => undefined,
    findScreen: () => undefined,
    pin: jest.fn(async () => ({ ok: true as const, item: { id: 'b1', kind: 'screen' as const, label: 'x', title: 'x', link: '/', position: 0, customLabel: true } })),
    unpin: jest.fn(async () => ({ ok: true })),
    rename: jest.fn(),
    reorder: jest.fn(),
    removeUnavailable: jest.fn(),
    refresh: jest.fn(),
    ...over,
  };
  render(
    <MemoryRouter initialEntries={[url]}>
      <BookmarksContext.Provider value={value}>
        <Titled title={title}>
          <PinPageButton />
        </Titled>
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  return value;
}

describe('PinPageButton (AUT-387)', () => {
  it('pins a filtered list with its query, under the page title or a new name', async () => {
    const ctx = setup('/crm/leads?status=new&drawer=1');
    fireEvent.click(screen.getByRole('button', { name: 'Pin this page' }));
    const input = screen.getByLabelText('Name on Home') as HTMLInputElement;
    expect(input.value).toBe('New leads');
    fireEvent.change(input, { target: { value: 'My new leads' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pin to Home' }));
    });
    expect(ctx.pin).toHaveBeenCalledWith({ kind: 'screen', path: '/crm/leads?status=new', label: 'My new leads' });
  });

  it('shows a pinned screen as pressed', () => {
    setup('/crm/leads?status=new', { findScreen: (p) => (p === '/crm/leads?status=new' ? { id: 'b1', kind: 'screen', label: 'x', title: 'x', link: p, position: 0, customLabel: true } : undefined) });
    expect(screen.getByRole('button', { name: 'Unpin this page' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('pins the record on a record page', () => {
    setup(`/crm/leads/${'b'.repeat(24)}`);
    expect(screen.getByRole('button', { name: 'Pin to Home' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pin this page' })).toBeNull();
  });
});
