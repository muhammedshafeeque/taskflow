import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ContractObligationsPanel } from './ContractObligationsPanel';
import { contractsApi, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  contractsApi: {
    obligations: jest.fn(),
    setObligations: jest.fn(),
    obligationDone: jest.fn(),
    setSlaCreditRules: jest.fn(),
    slaReport: jest.fn(),
    recordSlaCredit: jest.fn(),
    applySlaCredit: jest.fn(),
    waiveSlaCredit: jest.fn(),
  },
}));

const contract = { _id: 'c1', title: 'Acme retainer', currency: 'USD', billing: { rows: [] } } as unknown as CrmContract;

const base = {
  obligations: [
    { _id: 'o1', title: 'Monthly status report', party: 'us', kind: 'status_report', recurrence: 'monthly', dueDate: '2027-02-05T00:00:00.000Z', ownerId: null, evidenceUrl: null, status: 'open', state: 'due_soon', history: [] },
    { _id: 'o2', title: 'Test data', party: 'customer', kind: 'other', recurrence: 'once', dueDate: '2027-01-20T00:00:00.000Z', ownerId: null, evidenceUrl: null, status: 'open', state: 'missed', history: [] },
  ],
  slaCreditRules: [{ priority: 'urgent', breach: 'resolution', percent: 5 }],
  slaCreditCapPercent: 8,
  slaMonthlyFee: null,
  monthlyFee: 1000,
  currency: 'USD',
  slaCredits: [],
};

const report = {
  month: '2027-01',
  ended: true,
  tickets: 4,
  breaches: [
    { ticketId: 't1', subject: 'Checkout down', priority: 'urgent', breach: 'resolution', dueAt: '2027-01-10T10:00:00.000Z', metAt: '2027-01-11T10:00:00.000Z', percent: 5 },
    { ticketId: 't2', subject: 'API errors', priority: 'urgent', breach: 'resolution', dueAt: '2027-01-20T10:00:00.000Z', metAt: null, percent: 5 },
  ],
  percent: 10,
  cap: 8,
  cappedPercent: 8,
  monthlyFee: 1000,
  amount: 80,
  currency: 'USD',
  credit: null,
};

describe('contract obligations and SLA credits (AUT-143)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (contractsApi.obligations as jest.Mock).mockResolvedValue({ success: true, data: base });
    (contractsApi.slaReport as jest.Mock).mockResolvedValue({ success: true, data: report });
  });

  it('shows each obligation with its state, and marks one done', async () => {
    (contractsApi.obligationDone as jest.Mock).mockResolvedValue({ success: true, data: { ...base, obligations: [{ ...base.obligations[0] }, { ...base.obligations[1], status: 'done', state: 'done' }] } });
    render(<ContractObligationsPanel contract={contract} token="t" canManage />);
    expect(await screen.findByText('Monthly status report')).toBeInTheDocument();
    expect(screen.getByText('Missed')).toBeInTheDocument();
    expect(screen.getByText('Due soon')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark done' })[1]);
    await waitFor(() => expect(contractsApi.obligationDone).toHaveBeenCalledWith('c1', 'o2', {}, 't'));
    expect(await screen.findByText('Done')).toBeInTheDocument();
  });

  it('shows the month’s breaches and capped credit, and records it', async () => {
    (contractsApi.recordSlaCredit as jest.Mock).mockResolvedValue({
      success: true,
      data: { ...base, slaCredits: [{ _id: 'cr1', month: '2027-01', breaches: 2, percent: 8, amount: 80, currency: 'USD', status: 'owed', appliedAs: null, invoiceId: null, reason: null }] },
    });
    render(<ContractObligationsPanel contract={contract} token="t" canManage />);
    expect(await screen.findByText(/capped from 10%/)).toBeInTheDocument();
    expect(screen.getByText(/API errors/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Record the credit' }));
    await waitFor(() => expect(contractsApi.recordSlaCredit).toHaveBeenCalledWith('c1', '2027-01', 't'));
  });

  it('adds an obligation with what is already there', async () => {
    (contractsApi.setObligations as jest.Mock).mockResolvedValue({ success: true, data: base });
    render(<ContractObligationsPanel contract={contract} token="t" canManage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add obligation' }));
    fireEvent.change(screen.getByLabelText('Obligation title'), { target: { value: 'Quarterly review' } });
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2027-03-31' } });
    fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'quarterly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(contractsApi.setObligations).toHaveBeenCalled());
    const list = (contractsApi.setObligations as jest.Mock).mock.calls[0][1];
    expect(list).toHaveLength(3);
    expect(list[2]).toEqual({ title: 'Quarterly review', party: 'us', recurrence: 'quarterly', dueDate: '2027-03-31', kind: 'other' });
  });

  it('offers no changes without edit rights', async () => {
    render(<ContractObligationsPanel contract={contract} token="t" canManage={false} />);
    expect(await screen.findByText('Test data')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark done' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record the credit' })).not.toBeInTheDocument();
  });

  it('offers a credit note on any sent invoice of the contract (AUT-303)', async () => {
    (contractsApi.obligations as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        ...base,
        slaCredits: [{ _id: 'cr1', month: '2027-01', breaches: 2, percent: 8, amount: 80, currency: 'USD', status: 'owed', appliedAs: null, invoiceId: null, reason: null }],
        invoices: [{ _id: 'i9', number: 'INV-MANUAL-9', status: 'sent', total: 500, currency: 'USD', issueDate: '2027-01-15T00:00:00.000Z' }],
      },
    });
    (contractsApi.slaReport as jest.Mock).mockResolvedValue({ success: true, data: { ...report, credit: { _id: 'cr1', month: '2027-01', breaches: 2, percent: 8, amount: 80, currency: 'USD', status: 'owed', appliedAs: null, invoiceId: null, reason: null } } });
    render(<ContractObligationsPanel contract={contract} token="t" canManage />);
    expect(await screen.findByRole('option', { name: 'INV-MANUAL-9' })).toBeInTheDocument();
  });
});
