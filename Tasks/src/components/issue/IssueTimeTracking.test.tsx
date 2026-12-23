import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IssueTimeTracking } from './IssueTimeTracking';
import WorkLogInput from './WorkLogInput';
import { issuesApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({ issuesApi: { getTime: jest.fn() } }));

describe('remaining estimate (AUT-127)', () => {
  it('shows original, logged and remaining, warns when over, and sets the remaining time', async () => {
    (issuesApi.getTime as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        originalMinutes: 120,
        loggedMinutes: 90,
        remainingMinutes: 60,
        remainingSet: true,
        overEstimate: true,
        overByMinutes: 30,
        rollup: { originalMinutes: 300, loggedMinutes: 90, remainingMinutes: 240, issueCount: 3, unestimated: 1, overEstimate: true, overByMinutes: 30 },
      },
    });
    const onSet = jest.fn();
    render(<IssueTimeTracking issueId="i" token="t" refreshKey="1" canEdit onSetRemaining={onSet} />);
    expect((await screen.findByRole('status')).textContent).toMatch(/30m over the original estimate/);
    expect(screen.getByText('2h')).toBeTruthy();
    expect(screen.getByText(/With 2 issues under it/)).toBeTruthy();
    expect(screen.getByText(/1 without an estimate/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '1h' }));
    fireEvent.change(screen.getByLabelText('Remaining time'), { target: { value: '0' } });
    fireEvent.keyDown(screen.getByLabelText('Remaining time'), { key: 'Enter' });
    await waitFor(() => expect(onSet).toHaveBeenCalledWith(0));
  });

  it('logs work that sets or keeps the remaining time', () => {
    const onAdd = jest.fn();
    render(<WorkLogInput onAdd={onAdd} submitting={false} />);
    fireEvent.change(screen.getByPlaceholderText(/2h 30m/), { target: { value: '1h' } });
    fireEvent.click(screen.getByLabelText('Set to'));
    fireEvent.change(screen.getByLabelText('New remaining time'), { target: { value: '3h' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add work log' }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ minutesSpent: 60, remaining: { mode: 'set', minutes: 180 } }));
    fireEvent.click(screen.getByLabelText('Leave as it is'));
    fireEvent.click(screen.getByRole('button', { name: 'Add work log' }));
    expect(onAdd).toHaveBeenLastCalledWith(expect.objectContaining({ remaining: { mode: 'leave' } }));
  });
});
