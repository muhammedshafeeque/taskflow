import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

jest.mock('../../lib/api', () => ({ billingApi: { dashboard: jest.fn() } }));
jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't' }) }));

import { ContractInvoicesComing } from './BillingDashboard';

describe('contract invoices coming up (AUT-300)', () => {
  it('shows each month and currency, milestone payments and the next invoices', () => {
    render(
      <MemoryRouter>
        <ContractInvoicesComing
          data={{
            byMonth: [
              { month: '2027-02', currency: 'USD', amount: 4000, count: 2 },
              { month: '2027-02', currency: 'EUR', amount: 300, count: 1 },
            ],
            onMilestones: [{ currency: 'USD', amount: 1500, count: 1 }],
            next: [{ contractId: 'c1', title: 'Care plan', label: 'Instalment 2 of 6', dueDate: '2027-02-01T00:00:00.000Z', amount: 2000, currency: 'USD' }],
          }}
        />
      </MemoryRouter>
    );
    expect(screen.getAllByRole('row')).toHaveLength(4);
    expect(screen.getByText('When milestones are done')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Care plan' })).toHaveAttribute('href', '/contracts/c1');
  });

  it('says when nothing is scheduled', () => {
    render(<ContractInvoicesComing data={{ byMonth: [], onMilestones: [], next: [] }} />);
    expect(screen.getByText(/No contract invoices are scheduled/)).toBeInTheDocument();
  });
});
