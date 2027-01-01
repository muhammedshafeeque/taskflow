import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ContractRenewalPanel } from './ContractRenewalPanel';
import { renewalHistoryText } from './renewalText';
import { contractsApi, type CrmContract } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  contractsApi: { get: jest.fn(), update: jest.fn(), signatoryCandidates: jest.fn(), settings: jest.fn(), updateSettings: jest.fn() },
  crmApi: { listPipelines: jest.fn() },
}));

const contract: CrmContract = {
  _id: 'c1',
  title: 'Support plan',
  kind: 'retainer',
  status: 'active',
  value: 1200,
  currency: 'USD',
  endDate: '2027-12-31T00:00:00.000Z',
  noticePeriodDays: 90,
  upliftPercent: 5,
  keyDates: {
    noticeDeadline: '2027-10-02T00:00:00.000Z',
    renewalDate: '2027-12-31T00:00:00.000Z',
    endDate: '2027-12-31T00:00:00.000Z',
    daysToNotice: 10,
    daysToRenewal: 100,
  },
  renewalDeal: { _id: 'd1', title: 'Renewal: Support plan', status: 'open', value: 1260, currency: 'USD', ownerId: { _id: 'u1', name: 'Cody' } },
};

describe('contract renewal panel (AUT-139)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows the key dates, the renewal terms and the open renewal deal', () => {
    render(
      <MemoryRouter>
        <ContractRenewalPanel contract={contract} token="t" canManage={false} onChange={jest.fn()} />
      </MemoryRouter>
    );
    const dates = screen.getByLabelText('Key dates');
    expect(dates).toHaveTextContent('in 10 days');
    expect(dates).toHaveTextContent('in 100 days');
    expect(screen.getByText(/90 days' notice/)).toHaveTextContent('+5% on renewal');
    expect(screen.getByRole('link', { name: 'Renewal: Support plan' })).toHaveAttribute('href', '/crm/deals/d1');
    expect(screen.getByText(/Cody/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit renewal terms' })).not.toBeInTheDocument();
  });

  it('saves the renewal terms and reloads the contract', async () => {
    (contractsApi.signatoryCandidates as jest.Mock).mockResolvedValue({ success: true, data: { company: [{ userId: 'u1', name: 'Cody', email: 'c@x.test' }], customer: [], hasCustomerOrg: false } });
    (contractsApi.update as jest.Mock).mockResolvedValue({ success: true, data: contract });
    (contractsApi.get as jest.Mock).mockResolvedValue({ success: true, data: { ...contract, noticePeriodDays: 60 } });
    const onChange = jest.fn();
    render(
      <MemoryRouter>
        <ContractRenewalPanel contract={contract} token="t" canManage onChange={onChange} />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit renewal terms' }));
    fireEvent.change(screen.getByLabelText('Notice period (days)'), { target: { value: '60' } });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Cody' })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Renewal owner'), { target: { value: 'u1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save renewal terms' }));
    await waitFor(() =>
      expect(contractsApi.update).toHaveBeenCalledWith('c1', { noticePeriodDays: 60, renewalTermMonths: null, upliftPercent: 5, renewalOwnerId: 'u1' }, 't')
    );
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ noticePeriodDays: 60 })));
  });

  it('describes each kind of renewal history entry', () => {
    expect(renewalHistoryText({ at: '', action: 'renewal_lost', reason: 'Moving in-house', previousEndDate: '2027-12-31T00:00:00.000Z' })).toMatch(/^Renewal lost: Moving in-house\. Expires after/);
    expect(renewalHistoryText({ at: '', action: 'renewed', newValue: 1260, previousValue: 1200, currency: 'USD', newEndDate: '2028-12-31T00:00:00.000Z' })).toMatch(/^Renewed to .* at \$1,260\.00 \(was \$1,200\.00\)$/);
    expect(renewalHistoryText({ at: '', action: 'auto_renewed', terms: 2, newEndDate: '2028-12-31T00:00:00.000Z' })).toMatch(/\(2 terms\)$/);
    // AUT-298: who won the deal, and an undone renewal.
    expect(renewalHistoryText({ at: '', action: 'renewed', newValue: 1260, currency: 'USD', newEndDate: '2028-12-31T00:00:00.000Z', approvedBy: { _id: 'u1', name: 'Ada' }, undoneAt: '2027-01-01' })).toMatch(/ · by Ada \(undone\)$/);
    expect(renewalHistoryText({ at: '', action: 'renewal_undone', reason: 'Renewal deal reopened: renewal undone' })).toBe('Renewal deal reopened: renewal undone');
  });
});
