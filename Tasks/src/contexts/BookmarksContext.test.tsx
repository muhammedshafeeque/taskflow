import { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';

const list = jest.fn();
jest.mock('../lib/api', () => ({
  bookmarksApi: { list: (...a: unknown[]) => list(...a), pin: jest.fn(), unpin: jest.fn(), rename: jest.fn(), reorder: jest.fn(), removeUnavailable: jest.fn() },
}));

let auth: { token: string | null; user: { id: string; userType: string; activeOrganizationId?: string } | null } = { token: 't', user: { id: 'u1', userType: 'taskflow', activeOrganizationId: 'ws1' } };
jest.mock('./useAuth', () => ({ useAuth: () => auth }));

import { BookmarksProvider } from './BookmarksContext';
import { useBookmarks } from './useBookmarks';

function Titles() {
  const { items } = useBookmarks();
  return <ul>{items.map((i) => <li key={i.id}>{i.title}</li>)}</ul>;
}

const entry = (id: string, title: string) => ({ id, kind: 'screen', label: title, title, link: '/profile', position: 0, customLabel: false });

describe('BookmarksProvider (AUT-386)', () => {
  it('keeps each workspace’s pins apart', async () => {
    list.mockImplementation(async () => ({ success: true, data: { items: [entry('a', auth.user?.activeOrganizationId === 'ws1' ? 'One' : 'Two')], hiddenCount: 0, limit: 50 } }));
    const view = render(
      <BookmarksProvider>
        <Titles />
      </BookmarksProvider>
    );
    await waitFor(() => expect(screen.getByText('One')).toBeTruthy());

    auth = { token: 't', user: { id: 'u1', userType: 'taskflow', activeOrganizationId: 'ws2' } };
    await act(async () => {
      view.rerender(
        <BookmarksProvider>
          <Titles />
        </BookmarksProvider>
      );
    });
    await waitFor(() => expect(screen.getByText('Two')).toBeTruthy());
    expect(screen.queryByText('One')).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe('BookmarksProvider reorder (AUT-389)', () => {
  it('puts the old order back when the server refuses it', async () => {
    const api = jest.requireMock('../lib/api') as { bookmarksApi: { reorder: jest.Mock } };
    auth = { token: 't', user: { id: 'u1', userType: 'taskflow', activeOrganizationId: 'ws3' } };
    list.mockImplementation(async () => ({ success: true, data: { items: [entry('a', 'A'), entry('b', 'B')], hiddenCount: 0, limit: 50 } }));
    api.bookmarksApi.reorder.mockResolvedValue({ success: false, message: 'no' });
    const grabbed: Array<ReturnType<typeof useBookmarks>> = [];
    function Grab() {
      const value = useBookmarks();
      useEffect(() => {
        grabbed.push(value);
      });
      return <Titles />;
    }
    render(
      <BookmarksProvider>
        <Grab />
      </BookmarksProvider>
    );
    await waitFor(() => expect(screen.getByText('A')).toBeTruthy());
    let res: { ok: boolean } = { ok: true };
    await act(async () => {
      res = await grabbed[grabbed.length - 1].reorder(['b', 'a']);
    });
    expect(res.ok).toBe(false);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['A', 'B']);
  });
});

describe('BookmarksProvider star import (AUT-391)', () => {
  it('moves old project stars into pins once the list has loaded, and shows them', async () => {
    const api = jest.requireMock('../lib/api') as { bookmarksApi: { pin: jest.Mock } };
    const star = 'd'.repeat(24);
    localStorage.setItem('atrium.projects.starred', JSON.stringify([star]));
    auth = { token: 't', user: { id: 'u1', userType: 'taskflow', activeOrganizationId: 'ws4' } };
    list.mockImplementation(async () => ({ success: true, data: { items: [], hiddenCount: 0, limit: 50 } }));
    api.bookmarksApi.pin.mockResolvedValue({ success: true, data: { created: true, item: { ...entry('p', 'Apollo'), kind: 'record', recordType: 'project', recordId: star } } });
    render(
      <BookmarksProvider>
        <Titles />
      </BookmarksProvider>
    );
    await waitFor(() => expect(screen.getByText('Apollo')).toBeTruthy());
    expect(api.bookmarksApi.pin).toHaveBeenCalledWith({ kind: 'record', recordType: 'project', recordId: star }, 't');
    expect(localStorage.getItem('atrium.projects.starred')).toBeNull();
  });
});
