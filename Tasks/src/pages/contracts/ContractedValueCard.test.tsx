import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ContractedValueCard } from './ContractedValueCard';
import { contractsApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({ contractsApi: { contractedValue: jest.fn() } }));

describe('contracted value by customer (AUT-297)', () => {
  it('shows each customer and currency by month, with totals per currency', async () => {
    (contractsApi.contractedValue as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        months: ['2027-01', '2027-02'],
        rows: [
          { customer: { type: 'account', id: 'a1', name: 'Acme' }, currency: 'USD', values: [1000, 1500] },
          { customer: { type: 'account', id: 'a2', name: 'Globex' }, currency: 'EUR', values: [0, 200] },
        ],
        totals: [
          { currency: 'EUR', values: [0, 200] },
          { currency: 'USD', values: [1000, 1500] },
        ],
      },
    });
    render(
      <MemoryRouter>
        <ContractedValueCard token="t" />
      </MemoryRouter>
    );
    expect(await screen.findByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/crm/accounts/a1');
    expect(screen.getAllByText('1,500').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Total')).toHaveLength(2);
    expect(contractsApi.contractedValue).toHaveBeenCalledWith('t', expect.objectContaining({ from: expect.stringMatching(/^\d{4}-\d{2}$/) }));
  });
});
