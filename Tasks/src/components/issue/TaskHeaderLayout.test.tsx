import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TaskHeader from './TaskHeader';
import type { Issue } from '../../lib/api';

jest.mock('../../lib/api', () => ({ getIssueKey: (i: { key: string }) => i.key }));
jest.mock('../bookmarks/PinButton', () => ({ __esModule: true, default: () => <button type="button" aria-label="Pin to Quick Access" /> }));

const issue = { _id: 'i1', key: 'SKAMP-1234', title: 'Login fails', type: 'Bug', priority: 'High', status: 'Todo' } as unknown as Issue;
const longName = 'A very long project name that would not fit in a narrow column at all';

function mount(handlers: Partial<Record<'onDelete' | 'onClone' | 'onMove' | 'onOpenLinkModal', jest.Mock>> = {}) {
  render(
    <MemoryRouter>
      <TaskHeader issue={issue} issueId="i1" projectId="p1" projectName={longName} pinnable {...handlers} />
    </MemoryRouter>,
  );
}

describe('TaskHeader top row (AUT-415)', () => {
  it('keeps the whole key and the project name in the breadcrumb, apart from the actions', () => {
    mount();
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).getByTestId('issue-key').textContent).toBe('SKAMP-1234');
    expect(within(crumb).getByRole('link', { name: longName }).getAttribute('title')).toBe(longName);
    // The key never shrinks, the project name has a floor, and the row wraps instead of overlapping.
    expect(screen.getByTestId('issue-key').className).toContain('shrink-0');
    expect(within(crumb).getByRole('link', { name: longName }).className).toContain('min-w-[3rem]');
    expect(crumb.parentElement?.className).toContain('flex-wrap');
    expect(crumb.parentElement?.parentElement?.className).toContain('@container');
  });

  it('gives every action a name, including when only its icon shows', () => {
    mount({ onDelete: jest.fn(), onClone: jest.fn(), onMove: jest.fn() });
    for (const b of screen.getAllByRole('button')) expect(b.getAttribute('aria-label') || b.textContent?.trim()).toBeTruthy();
    for (const name of ['New issue', 'Add sub-item', 'Attach a file', 'More actions']) expect(screen.getAllByRole(name === 'New issue' || name === 'Add sub-item' ? 'link' : 'button', { name }).length).toBeGreaterThan(0);
  });

  it('puts relation, link, clone, move and delete in a More menu that works from the keyboard', () => {
    const onDelete = jest.fn();
    const onClone = jest.fn();
    mount({ onDelete, onClone, onMove: jest.fn(), onOpenLinkModal: jest.fn() });
    const more = screen.getByRole('button', { name: 'More actions' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Add relation', 'Add link', 'Clone issue', 'Move to another project', 'Delete issue']);
    expect(document.activeElement?.textContent).toBe('Add relation');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Add link');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('Delete issue');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(more);

    fireEvent.click(more);
    fireEvent.click(within(screen.getByRole('menu')).getByText('Clone issue'));
    expect(onClone).toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(more);
    fireEvent.click(within(screen.getByRole('menu')).getByText('Delete issue'));
    expect(onDelete).toHaveBeenCalled();
  });
});
