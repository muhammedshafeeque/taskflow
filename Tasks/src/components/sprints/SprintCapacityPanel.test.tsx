import { render, screen } from '@testing-library/react';
import { SprintCapacityPanel } from './SprintCapacityPanel';
import { sprintsApi, type SprintCapacity } from '../../lib/api';

jest.mock('../../lib/api', () => ({ sprintsApi: { capacity: jest.fn() } }));

const member = (over: Partial<SprintCapacity['members'][number]>): SprintCapacity['members'][number] => ({
  userId: 'u',
  name: 'Someone',
  weeklyCapacityHours: 40,
  workingDays: 10,
  leaveDays: 0,
  pendingLeaveDays: 0,
  holidayDays: 0,
  sharePct: 100,
  shareSource: 'none',
  availableHours: 80,
  availablePoints: 20,
  committedIssues: 1,
  committedPoints: 2,
  committedHours: 8,
  unestimatedIssues: 0,
  overHours: false,
  overPoints: false,
  loadPct: 10,
  ...over,
});

const capacity = (over: Partial<SprintCapacity> = {}): SprintCapacity => ({
  sprint: { id: 's', name: 'S1', status: 'planned', startDate: '2027-01-04', endDate: '2027-01-15', datesAssumed: false },
  hoursPerStoryPoint: 4,
  members: [],
  unassigned: { issues: 0, points: 0, hours: 0 },
  totals: { availableHours: 0, availablePoints: 0, committedHours: 0, committedPoints: 0, overHours: false, overPoints: false, loadPct: null },
  recentVelocity: null,
  warnings: [],
  ...over,
});

const show = (data: SprintCapacity) => {
  (sprintsApi.capacity as jest.Mock).mockResolvedValue({ success: true, data });
  return render(<SprintCapacityPanel sprintId="s" token="t" />);
};

describe('SprintCapacityPanel (AUT-123)', () => {
  it('shows each person’s available hours next to what is assigned, and the warnings', async () => {
    show(
      capacity({
        members: [
          member({ userId: 'a', name: 'Ana', availableHours: 36, availablePoints: 9, committedHours: 42, committedPoints: 3, committedIssues: 2, overHours: true, loadPct: 117, holidayDays: 1, workingDays: 9 }),
          member({ userId: 'b', name: 'Ben', leaveDays: 2, pendingLeaveDays: 1, workingDays: 7, availableHours: 21 }),
          member({ userId: 'c', name: 'Idle', availableHours: 0, committedIssues: 0 }),
        ],
        totals: { availableHours: 57, availablePoints: 14.3, committedHours: 50, committedPoints: 10, overHours: false, overPoints: false, loadPct: 88 },
        warnings: ['Ana has 42 h assigned for 36 h available.'],
      })
    );
    expect(await screen.findByText('50 h committed of 57 h available (88%)')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Ana has 42 h assigned for 36 h available.');
    expect(screen.getByText('Ana')).toBeTruthy();
    expect(screen.getByText('7 · 2 leave · 1 pending')).toBeTruthy();
    expect(screen.getByText('117%')).toBeTruthy();
    // People with no capacity and no work are left out.
    expect(screen.queryByText('Idle')).toBeNull();
  });

  it('falls back to recent velocity when points have no hour value, and says when dates are assumed', async () => {
    show(
      capacity({
        hoursPerStoryPoint: null,
        recentVelocity: 12,
        sprint: { id: 's', name: 'S1', status: 'planned', startDate: '2027-01-04', endDate: '2027-01-17', datesAssumed: true },
        members: [member({ name: 'Ana', availablePoints: null })],
        totals: { availableHours: 80, availablePoints: null, committedHours: 8, committedPoints: 2, overHours: false, overPoints: false, loadPct: 10 },
      })
    );
    expect(await screen.findByText('2 pts · recent velocity 12 pts')).toBeTruthy();
    expect(screen.getByText(/assumed: set the sprint dates/)).toBeTruthy();
    expect(screen.getByText('Everyone is within capacity.')).toBeTruthy();
  });
});
