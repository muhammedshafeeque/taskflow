import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ContractBillingPanel } from './ContractBillingPanel';
import { contractsApi, type ContractBilling, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  contractsApi: { generateBillingSchedule: jest.fn(), setBillingSchedule: jest.fn(), setOverageRate: jest.fn(), setHoursSources: jest.fn() },
  milestonesApi: { list: jest.fn().mockResolvedValue({ success: true, data: [] }) },
  projectsApi: { list: jest.fn().mockResolvedValue({ success: true, data: { data: [{ _id: 'p2', name: 'Globex app', key: 'GLA' }] } }) },
}));

const billing: ContractBilling = {
  mode: 'cycle',
  overageRate: null,
  currency: 'USD',
  billedByCurrency: [{ currency: 'USD', value: 1000 }],
  paidByCurrency: [{ currency: 'USD', value: 0 }],
  billedThisTerm: 1000,
  remaining: 2000,
  upcoming: 2000,
  rows: [
    { _id: 'r1', kind: 'instalment', label: 'Instalment 1 of 3', amount: 1000, dueDate: '2027-01-01T00:00:00.000Z', status: 'invoiced', billedAmount: 1000, invoice: { _id: 'i1', number: 'INV-2027-0001', status: 'draft', total: 1000 }, milestone: null },
    { _id: 'r2', kind: 'milestone', label: 'Launch', percent: 50, milestoneId: 'm1', status: 'scheduled', billedAmount: 2000, invoice: null, milestone: { _id: 'm1', name: 'Go live', status: 'open', done: false } },
  ],
};

const contract: CrmContract = { _id: 'c1', title: 'Care plan', kind: 'retainer', status: 'active', value: 3000, currency: 'USD', billing };

describe('contract billing panel (AUT-140)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows each payment with its invoice, and billed against remaining', () => {
    render(
      <MemoryRouter>
        <ContractBillingPanel contract={contract} token="t" canManage={false} />
      </MemoryRouter>
    );
    const table = screen.getByRole('table', { name: 'Payment schedule' });
    expect(table).toHaveTextContent('Instalment 1 of 3');
    expect(table).toHaveTextContent('When "Go live" is done');
    expect(table).toHaveTextContent('(50%)');
    expect(screen.getByRole('link', { name: 'INV-2027-0001' })).toHaveAttribute('href', '/billing/invoices/i1');
    expect(screen.getByLabelText('Billed and remaining')).toHaveTextContent('$2,000.00');
    expect(screen.queryByRole('button', { name: 'Make from billing cycle' })).not.toBeInTheDocument();
  });

  it('makes the schedule from the billing cycle', async () => {
    (contractsApi.generateBillingSchedule as jest.Mock).mockResolvedValue({ success: true, data: { ...billing, rows: [] } });
    render(
      <MemoryRouter>
        <ContractBillingPanel contract={contract} token="t" canManage />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Make from billing cycle' }));
    await waitFor(() => expect(contractsApi.generateBillingSchedule).toHaveBeenCalledWith('c1', 't'));
    expect(await screen.findByText('No billing schedule yet.')).toBeInTheDocument();
  });

  it('saves payments typed in by hand', async () => {
    (contractsApi.setBillingSchedule as jest.Mock).mockResolvedValue({ success: true, data: billing });
    render(
      <MemoryRouter>
        <ContractBillingPanel contract={{ ...contract, billing: { ...billing, rows: [] } }} token="t" canManage />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Set payments by hand' }));
    fireEvent.change(screen.getByLabelText('Payment 1 name'), { target: { value: 'Kick-off' } });
    fireEvent.change(screen.getByLabelText('Payment 1 value'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('Payment 1 date'), { target: { value: '2027-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() =>
      expect(contractsApi.setBillingSchedule).toHaveBeenCalledWith('c1', [{ label: 'Kick-off', amount: 500, dueDate: '2027-02-01' }], 't')
    );
  });

  it('counts hours from another project or from the contract tickets (AUT-300)', async () => {
    const api = contractsApi as unknown as Record<string, jest.Mock>;
    api.setHoursSources.mockResolvedValue({ success: true, data: { ...billing, hoursSources: { projectIds: ['p2'], fromTickets: false } } });
    render(
      <MemoryRouter>
        <ContractBillingPanel contract={contract} token="t" canManage />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByLabelText(/GLA · Globex app/));
    await waitFor(() => expect(api.setHoursSources).toHaveBeenCalledWith('c1', { projectIds: ['p2'] }, 't'));
    fireEvent.click(screen.getByLabelText(/issues linked from this contract’s support tickets/));
    await waitFor(() => expect(api.setHoursSources).toHaveBeenCalledWith('c1', { fromTickets: true }, 't'));
  });
});
