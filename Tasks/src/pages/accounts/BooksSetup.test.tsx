import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, crmApi } from '../../lib/api';
import { OpeningBalances, RecurringJournals } from './BooksSetup';

jest.mock('../../contexts/useAuth', () => ({
  useAuth: () => ({ token: 't', user: { role: 'user', permissions: ['taskflow.accounts.chart.manage', 'taskflow.accounts.journal.manage'] } }),
}));
jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn() }, crmApi: { listAccounts: jest.fn() } }));
const m = api as jest.Mocked<typeof api>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;
const chart = [
  { _id: 'bank', code: '1000', name: 'Bank', type: 'asset' },
  { _id: 'eq', code: '3000', name: 'Owner equity', type: 'equity' },
  { _id: 'rent', code: '5100', name: 'General expenses', type: 'expense' },
];

beforeEach(() => {
  jest.clearAllMocks();
  (crmApi.listAccounts as jest.Mock).mockImplementation(() => ok({ data: [], total: 0 }));
});

describe('opening balances and repeating journals (AUT-168)', () => {
  it('imports a CSV into the lines and posts them on the go-live date', async () => {
    m.get.mockImplementation((path: string) => (path.endsWith('/chart') ? ok(chart) : ok({ date: null, entry: null, customers: [], vendors: [] })));
    m.post.mockImplementation(() => ok({ lines: [{ accountId: 'bank', debit: 500, credit: 0 }, { accountId: 'eq', debit: 0, credit: 500 }], errors: ['Row 4: no account with code 9'], balanced: true }));
    m.put.mockImplementation(() => ok({ date: '2026-04-01', entry: { number: 'JE-00001', lines: [] }, customers: [], vendors: [] }));
    render(<OpeningBalances />);
    fireEvent.change(screen.getByLabelText('Go-live date'), { target: { value: '2026-04-01' } });
    const file = new File(['code,debit,credit\n1000,500,\n3000,,500\n9,1,'], 'opening.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: () => Promise.resolve('code,debit,credit\n1000,500,\n3000,,500\n9,1,') });
    fireEvent.change(screen.getByLabelText('Import CSV'), { target: { files: [file] } });
    expect(await screen.findByText('Row 4: no account with code 9')).toBeTruthy();
    await waitFor(() => expect((screen.getByLabelText('Debit on line 1') as HTMLInputElement).value).toBe('500'));
    expect(screen.getByText('balanced')).toBeTruthy();
    fireEvent.click(screen.getByText('Post opening balances'));
    await waitFor(() =>
      expect(m.put).toHaveBeenCalledWith(
        '/accounts/books/opening-balances',
        { date: '2026-04-01', lines: [{ accountId: 'bank', debit: 500, credit: 0 }, { accountId: 'eq', debit: 0, credit: 500 }], customers: [], vendors: [] },
        't'
      )
    );
    expect(await screen.findByText('Posted as JE-00001.')).toBeTruthy();
  });

  it('creates a repeating journal and posts an entry waiting as a draft', async () => {
    const saved = {
      _id: 'r1',
      name: 'Office rent',
      memo: 'Rent',
      frequency: 'monthly',
      startDate: '2026-05-01T00:00:00.000Z',
      nextRunDate: '2026-07-01T00:00:00.000Z',
      mode: 'draft',
      reverseNextMonth: false,
      active: true,
      lines: [],
      pending: [{ date: '2026-06-01T00:00:00.000Z' }],
      runs: [{ date: '2026-05-01T00:00:00.000Z', status: 'posted', number: 'JE-00007' }],
    };
    m.get.mockImplementation((path: string) => (path.endsWith('/chart') ? ok(chart) : ok([saved])));
    m.post.mockImplementation(() => ok(saved));
    render(<RecurringJournals />);
    expect(await screen.findByText('Entry for 2026-06-01')).toBeTruthy();
    expect(screen.getByText('JE-00007')).toBeTruthy();
    fireEvent.click(screen.getByText('Post'));
    await waitFor(() => expect(m.post).toHaveBeenCalledWith('/accounts/books/recurring-journals/r1/pending/2026-06-01/post', {}, 't'));

    fireEvent.click(screen.getByText('New repeating journal'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Depreciation' } });
    fireEvent.change(screen.getByLabelText('Memo'), { target: { value: 'Laptop depreciation' } });
    fireEvent.change(screen.getByLabelText('First entry'), { target: { value: '2026-07-31' } });
    fireEvent.change(screen.getByLabelText('Account on line 1'), { target: { value: 'rent' } });
    fireEvent.change(screen.getByLabelText('Debit on line 1'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('Account on line 2'), { target: { value: 'bank' } });
    fireEvent.change(screen.getByLabelText('Credit on line 2'), { target: { value: '100' } });
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() =>
      expect(m.post).toHaveBeenCalledWith(
        '/accounts/books/recurring-journals',
        expect.objectContaining({ name: 'Depreciation', frequency: 'monthly', startDate: '2026-07-31', endDate: null, mode: 'posted', lines: [{ accountId: 'rent', debit: 100, credit: 0 }, { accountId: 'bank', debit: 0, credit: 100 }] }),
        't'
      )
    );
  });
});
