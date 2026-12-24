import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ContractAmendmentsPanel, ContractStructurePanel } from './ContractChangesPanels';
import { contractsApi, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  contractsApi: { list: jest.fn(), get: jest.fn(), update: jest.fn(), createAmendment: jest.fn(), approveAmendment: jest.fn(), cancelAmendment: jest.fn() },
}));

const sow: CrmContract = {
  _id: 's1',
  title: 'SOW 1',
  kind: 'retainer',
  status: 'active',
  value: 10000,
  currency: 'USD',
  hoursIncluded: 60,
  accountId: { _id: 'a1', name: 'Acme' },
  original: { value: 10000, endDate: null, hoursIncluded: 40, hourlyRate: null, recordedAt: '2027-02-01T00:00:00.000Z' },
  amendments: [
    { _id: 'm1', number: 1, status: 'approved', reason: 'Extra workshops', effectiveDate: '2027-03-01T00:00:00.000Z', changes: { hoursDelta: 20 }, source: 'manual', createdAt: '2027-02-01T00:00:00.000Z' },
    { _id: 'm2', number: 2, status: 'draft', reason: 'Change request CR-3: Add SSO', effectiveDate: '2027-04-01T00:00:00.000Z', changes: { valueDelta: 1800, scope: 'Single sign-on' }, source: 'change_request', changeRequestKey: 'CR-3', createdAt: '2027-04-01T00:00:00.000Z' },
  ],
  valueHistory: [{ at: '2027-03-01T00:00:00.000Z', source: 'amendment', amendmentNumber: 1, changes: [{ field: 'hoursIncluded', from: 40, to: 60 }] }],
};

describe('contract amendments panel (AUT-138)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows the original next to the current terms, and approves a draft amendment', async () => {
    (contractsApi.approveAmendment as jest.Mock).mockResolvedValue({ success: true, data: { ...sow, value: 11800 } });
    const onChange = jest.fn();
    render(<ContractAmendmentsPanel contract={sow} token="t" canManage onChange={onChange} />);
    const table = screen.getByRole('table', { name: 'Original and current terms' });
    expect(table).toHaveTextContent('40h');
    expect(table).toHaveTextContent('60h');
    expect(screen.getByText(/from CR-3/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }));
    await waitFor(() => expect(contractsApi.approveAmendment).toHaveBeenCalledWith('s1', 'm2', 't'));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ value: 11800 }));
  });

  it('saves a new amendment as a draft with only the changes typed in', async () => {
    (contractsApi.createAmendment as jest.Mock).mockResolvedValue({ success: true, data: sow });
    render(<ContractAmendmentsPanel contract={sow} token="t" canManage onChange={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'New amendment' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'More hours' } });
    fireEvent.change(screen.getByLabelText('Hours change'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as draft' }));
    await waitFor(() =>
      expect(contractsApi.createAmendment).toHaveBeenCalledWith('s1', expect.objectContaining({ reason: 'More hours', changes: { hoursDelta: 20 } }), 't')
    );
  });
});

describe('MSA panel (AUT-138)', () => {
  it('lists the statements of work and the committed value per currency', () => {
    const msa: CrmContract = {
      _id: 'm',
      title: 'Acme MSA',
      kind: 'msa',
      status: 'active',
      value: 0,
      currency: 'USD',
      sows: [
        { _id: 's1', title: 'SOW 1', status: 'active', value: 10000, currency: 'USD' },
        { _id: 's2', title: 'SOW 2', status: 'draft', value: 3000, currency: 'EUR' },
      ],
      committedByCurrency: [
        { currency: 'USD', value: 10000 },
        { currency: 'EUR', value: 3000 },
      ],
    };
    render(
      <MemoryRouter>
        <ContractStructurePanel contract={msa} token="t" canManage={false} onChange={jest.fn()} />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: 'SOW 1' })).toHaveAttribute('href', '/contracts/s1');
    expect(screen.getByLabelText('Committed value')).toHaveTextContent(/10,000/);
    expect(screen.getByLabelText('Committed value')).toHaveTextContent(/3,000/);
  });
});
