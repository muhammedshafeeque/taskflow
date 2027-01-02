import { render, screen } from '@testing-library/react';
import { LazyIssueCreateEditModal } from './LazyIssueCreateEditModal';
import type { IssueCreateEditModalProps } from './IssueCreateEditModal';

const loaded = jest.fn();
jest.mock('./IssueCreateEditModal', () => ({
  IssueCreateEditModal: ({ modal }: { modal: string }) => {
    loaded();
    return <div role="dialog">{modal}</div>;
  },
}));

it('loads the issue dialog only when it opens (AUT-418)', async () => {
  const props = { modal: null } as unknown as IssueCreateEditModalProps;
  const { rerender } = render(<LazyIssueCreateEditModal {...props} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(loaded).not.toHaveBeenCalled();
  rerender(<LazyIssueCreateEditModal {...({ ...props, modal: 'create' } as IssueCreateEditModalProps)} />);
  expect((await screen.findByRole('dialog')).textContent).toBe('create');
});
