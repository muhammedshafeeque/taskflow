import { fireEvent, render, screen } from '@testing-library/react';
import TaskActivityComments from './TaskActivityComments';
import type { Comment, Issue } from '../../lib/api';

jest.mock('./TaskCommentBox', () => ({
  __esModule: true,
  default: ({ placeholder }: { placeholder?: string }) => <div data-testid="comment-box">{placeholder}</div>,
}));
jest.mock('./TaskCommentItem', () => ({
  __esModule: true,
  default: ({ comment }: { comment: Comment }) => <div>{comment.body}</div>,
}));
jest.mock('./TaskHistoryStack', () => ({ __esModule: true, default: () => null }));
jest.mock('./WorkLogInput', () => ({ __esModule: true, default: () => null }));
jest.mock('./WorkLogList', () => ({ __esModule: true, default: () => null }));

const comment = (id: string, body: string) =>
  ({ _id: id, body, issue: 'i1', author: { _id: 'u1', name: 'Ann', email: 'a@x.io' }, createdAt: '2026-12-05T10:00:00Z' }) as unknown as Comment;

function setup(props: Partial<React.ComponentProps<typeof TaskActivityComments>> = {}) {
  const onShowOlderComments = jest.fn();
  render(
    <TaskActivityComments
      issue={{ _id: 'i1' } as Issue}
      comments={[comment('c2', 'newest'), comment('c1', 'older')]}
      onAddComment={jest.fn()}
      submittingComment={false}
      workLogs={[]}
      canViewTime={false}
      canLogTime={false}
      onAddWorkLog={jest.fn()}
      onDeleteWorkLog={jest.fn()}
      submittingWorkLog={false}
      onShowOlderComments={onShowOlderComments}
      {...props}
    />
  );
  return { onShowOlderComments };
}

describe('TaskActivityComments (AUT-70)', () => {
  it('shows why a comment was not saved right under the comment box', () => {
    setup({ commentsError: 'Your comment wasn’t saved: Can’t reach the server. Your text is still in the box.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Your comment wasn’t saved');
    expect(screen.getByTestId('comment-box').nextElementSibling).toBe(screen.getByRole('alert'));
  });

  it('counts every comment on the issue and offers the older ones', () => {
    const { onShowOlderComments } = setup({ commentsTotal: 57 });
    expect(screen.getByRole('button', { name: /Comments/ })).toHaveTextContent('57');
    expect(screen.getByText('newest')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show older comments (55 more)' }));
    expect(onShowOlderComments).toHaveBeenCalled();
  });

  it('has nothing more to show once every comment is loaded', () => {
    setup({ commentsTotal: 2 });
    expect(screen.queryByRole('button', { name: /Show older comments/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
