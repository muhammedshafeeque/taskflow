import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { BookmarksContext, type BookmarksContextValue } from '../contexts/useBookmarks';

const query = jest.fn();
jest.mock('../lib/api', () => ({ searchApi: { query: (...a: unknown[]) => query(...a) } }));
jest.mock('../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'jo', role: 'user', permissions: ['taskflow.self.leave.apply', 'taskflow.self.payslip.read'] } }) }));
jest.mock('./ask/useAsk', () => ({ useAsk: () => ({ enabled: false, ask: jest.fn(), asking: false, error: '' }) }));
jest.mock('../brand', () => ({ APP_NAME: 'Atrium' }));

import CommandPalette from './CommandPalette';

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

function setup() {
  render(
    <MemoryRouter initialEntries={['/']}>
      <BookmarksContext.Provider value={{ items: [], unpin: jest.fn() } as unknown as BookmarksContextValue}>
        <CommandPalette />
        <Routes><Route path="*" element={<Where />} /></Routes>
      </BookmarksContext.Provider>
    </MemoryRouter>
  );
  act(() => {
    window.dispatchEvent(new Event('atrium:open-command-palette'));
  });
}

describe('CommandPalette: My Workspace pages and actions (AUT-406)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('lists matching pages and actions above the records found, and opens one with the keyboard', async () => {
    query.mockResolvedValue({ success: true, data: { hits: [{ type: 'issue', id: 'i1', title: 'APP-3 Leave sync bug', link: '/projects/p/issues/APP-3' }] } });
    setup();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'leave' } });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    const group = screen.getByRole('group', { name: 'Pages & actions' });
    expect(group.textContent).toContain('Leave');
    expect(group.textContent).toContain('Apply for leave');
    // Issue search still works, under the pages.
    expect(screen.getByText('APP-3 Leave sync bug')).toBeTruthy();
    const order = [...document.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(order.findIndex((x) => x.includes('Apply for leave'))).toBeLessThan(order.findIndex((x) => x.includes('APP-3')));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(screen.getByTestId('where').textContent).toBe('/me/leave?apply=1');
  });

  it('finds Payslips by "salary", and hides pages without permission', async () => {
    query.mockResolvedValue({ success: true, data: { hits: [] } });
    setup();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'salary' } });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(screen.getByRole('group', { name: 'Pages & actions' }).textContent).toContain('Payslips');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'reimbursement' } });
    await act(async () => {
      jest.advanceTimersByTime(250);
    });
    expect(screen.queryByRole('group', { name: 'Pages & actions' })).toBeNull();
  });
});
