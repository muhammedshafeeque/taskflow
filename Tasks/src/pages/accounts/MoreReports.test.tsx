import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, downloadProtectedFile } from '../../lib/api';
import { BudgetReport, CashFlowReport, CompareReport } from './MoreReports';
import { monthsOf } from './reportMonths';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { role: 'user', permissions: ['taskflow.accounts.chart.manage'] } }) }));
jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), put: jest.fn() }, downloadProtectedFile: jest.fn() }));
const m = api as jest.Mocked<typeof api>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

beforeEach(() => jest.clearAllMocks());

describe('more financial reports (AUT-167)', () => {
  it('shows the cash flow statement and says when it does not match the bank', async () => {
    m.get.mockImplementation(() =>
      ok({
        netProfit: 3800,
        operating: { adjustments: [{ accountId: 'a', code: '1100', name: 'Accounts receivable', amount: -2000 }], total: 1800 },
        investing: { rows: [], total: 0 },
        financing: { rows: [], total: 0 },
        netChange: 1800,
        cashOpening: 0,
        cashClosing: 1000,
        actualChange: 1000,
        reconciles: false,
      })
    );
    render(<CashFlowReport from="2026-02-01" to="2026-02-28" />);
    expect(await screen.findByText('Accounts receivable')).toBeTruthy();
    expect(screen.getByText(/not in the right cash flow|right cash flow group/)).toBeTruthy();
    expect(m.get).toHaveBeenCalledWith('/accounts/books/reports/cash-flow?from=2026-02-01&to=2026-02-28', 't');
  });

  it('compares with the year before and exports the comparison', async () => {
    m.get.mockImplementation(() => ok({ current: { from: '2026-02-01', to: '2026-02-28' }, previous: { from: '2025-02-01', to: '2025-02-28' }, rows: [{ accountId: 'r', code: '4000', name: 'Revenue', current: 5000, previous: 4000, change: 1000, changePercent: 25 }] }));
    (downloadProtectedFile as jest.Mock).mockResolvedValue({ success: true });
    render(<CompareReport from="2026-02-01" to="2026-02-28" />);
    fireEvent.change(screen.getByLabelText('Compare with'), { target: { value: 'previous_year' } });
    expect(await screen.findByText('25%')).toBeTruthy();
    await waitFor(() => expect(m.get).toHaveBeenLastCalledWith('/accounts/books/reports/compare/profit-loss?from=2026-02-01&to=2026-02-28&compare=previous_year', 't'));
    fireEvent.click(screen.getByText('Export PDF'));
    await waitFor(() =>
      expect(downloadProtectedFile).toHaveBeenCalledWith('/accounts/books/reports/compare-profit-loss/export?from=2026-02-01&to=2026-02-28&compare=previous_year&format=pdf', 't', 'compare-profit-loss.pdf')
    );
  });

  it('edits budgets by month and saves only the cells that changed', async () => {
    expect(monthsOf('2026-11-15', '2027-02-01')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    m.get.mockImplementation((path: string) => {
      if (path.startsWith('/accounts/books/reports/budget-vs-actual')) return ok({ months: ['2026-02'], rows: [], totals: { income: { budget: 0, actual: 0 }, expense: { budget: 0, actual: 0 }, netProfit: { budget: 0, actual: 0 } } });
      if (path.startsWith('/accounts/books/chart')) return ok([{ _id: 'x', code: '5100', name: 'General expenses', type: 'expense' }, { _id: 'b', code: '1000', name: 'Bank', type: 'asset' }]);
      return ok({ rows: [{ accountId: 'x', month: '2026-02', amount: 1000 }] });
    });
    m.put.mockImplementation(() => ok({ saved: 1 }));
    render(<BudgetReport from="2026-02-01" to="2026-02-28" canEdit />);
    fireEvent.click(await screen.findByText('Edit budgets'));
    const cell = (await screen.findByLabelText('General expenses 2026-02')) as HTMLInputElement;
    await waitFor(() => expect(cell.value).toBe('1000'));
    expect(screen.queryByText('Bank')).toBeNull();
    fireEvent.change(cell, { target: { value: '1500' } });
    fireEvent.click(screen.getByText('Save budgets'));
    await waitFor(() => expect(m.put).toHaveBeenCalledWith('/accounts/books/budgets', { items: [{ accountId: 'x', month: '2026-02', amount: '1500' }] }, 't'));
    expect(await screen.findByText('Edit budgets')).toBeTruthy();
  });
});
