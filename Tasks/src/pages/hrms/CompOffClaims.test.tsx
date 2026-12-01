import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HrCompOff, MyCompOff, TeamCompOff } from './CompOffClaims';

const claim = (over: Record<string, unknown>) => ({ _id: 'c1', employeeId: { _id: 'e1', name: 'Ana' }, workDate: '2026-11-28T00:00:00.000Z', dayLabel: 'Saturday', days: 1, status: 'pending', remaining: 0, createdAt: '2026-11-29', ...over });

const mockMine = jest.fn();
const mockClaimMine = jest.fn();
const mockCancelMine = jest.fn();
const mockList = jest.fn();
const mockDecide = jest.fn();
const mockDecideForTeam = jest.fn();

jest.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ token: 'tok', user: { id: 'u1', permissions: [] } }) }));
jest.mock('../../components/people', () => ({ PersonSelect: () => null, toPeople: () => [] }));
jest.mock('../../lib/api', () => ({
  compOffApi: {
    mine: () => mockMine(),
    claimMine: (d: unknown) => mockClaimMine(d),
    cancelMine: (id: string) => mockCancelMine(id),
    list: () => mockList(),
    decide: (id: string, s: string) => mockDecide(id, s),
    decideForTeam: (id: string, s: string) => mockDecideForTeam(id, s),
  },
}));

beforeEach(() => jest.clearAllMocks());

describe('comp-off claims (AUT-55)', () => {
  it('lets me claim a day worked and cancel a pending claim', async () => {
    mockMine.mockResolvedValue({ success: true, data: [claim({}), claim({ _id: 'c2', status: 'approved', remaining: 1, expiresOn: '2027-01-27T00:00:00.000Z' })] });
    mockClaimMine.mockResolvedValue({ success: true, data: {} });
    mockCancelMine.mockResolvedValue({ success: true, data: {} });
    const onChange = jest.fn();
    render(<MyCompOff onChange={onChange} />);
    expect(await screen.findByText(/1 left · use by/)).toBeInTheDocument();
    // Only the pending claim can be cancelled.
    const cancel = screen.getAllByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveLength(1);
    await userEvent.click(cancel[0]);
    expect(mockCancelMine).toHaveBeenCalledWith('c1');
    await waitFor(() => expect(onChange).toHaveBeenCalled());

    await userEvent.click(screen.getByRole('button', { name: 'Claim comp-off' }));
    await userEvent.type(screen.getByLabelText('Day worked'), '2026-11-29');
    await userEvent.click(screen.getByRole('button', { name: 'Submit claim' }));
    expect(mockClaimMine).toHaveBeenCalledWith(expect.objectContaining({ workDate: '2026-11-29', halfDay: false }));
  });

  it('shows why a claim was refused', async () => {
    mockMine.mockResolvedValue({ success: true, data: [] });
    mockClaimMine.mockResolvedValue({ success: false, message: '2026-11-25 is a working day.' });
    render(<MyCompOff onChange={jest.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Claim comp-off' }));
    await userEvent.click(screen.getByRole('button', { name: 'Submit claim' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('working day');
  });

  it('lets a manager approve or reject, and marks expired days', async () => {
    mockDecideForTeam.mockResolvedValue({ success: true });
    const reload = jest.fn();
    render(<TeamCompOff claims={[claim({}), claim({ _id: 'c3', status: 'approved', expired: true, expiredDays: 1 })] as never} reload={reload} />);
    expect(screen.getByText('expired')).toBeInTheDocument();
    expect(screen.getByText('1 day(s) expired unused')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(mockDecideForTeam).toHaveBeenCalledWith('c1', 'approved');
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it('HR without leave manage only views; with it, can cancel an unused approved claim', async () => {
    mockList.mockResolvedValue({ success: true, data: [claim({}), claim({ _id: 'c4', status: 'approved', remaining: 1 })] });
    const { unmount } = render(<HrCompOff employees={[]} canManage={false} />);
    const table = await screen.findByRole('table');
    expect(within(table).queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: '+ Claim for someone' })).not.toBeInTheDocument();
    unmount();

    jest.spyOn(window, 'confirm').mockReturnValue(true);
    mockDecide.mockResolvedValue({ success: true });
    render(<HrCompOff employees={[]} canManage />);
    const rows = within(await screen.findByRole('table')).getAllByRole('row');
    expect(within(rows[1]).getAllByRole('button').map((b) => b.textContent)).toEqual(['Approve', 'Reject']);
    await userEvent.click(within(rows[2]).getByRole('button', { name: 'Cancel' }));
    expect(mockDecide).toHaveBeenCalledWith('c4', 'cancelled');
  });
});
