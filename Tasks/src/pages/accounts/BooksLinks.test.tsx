import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { api } from '../../lib/api';
import { Journals, VendorBills } from './Books';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'u1', role: 'user', permissions: [] } }) }));
jest.mock('../../lib/api', () => ({ api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn() }, financeCaptureApi: {} }));
const m = api as jest.Mocked<typeof api>;
const ok = <T,>(data: T) => Promise.resolve({ success: true, data }) as never;

const journal = (id: string, number: string) => ({ _id: id, number, date: '2026-12-01', memo: `Memo ${number}`, sourceType: 'manual', currency: 'INR', lines: [] });
const bill = (id: string, number: string) => ({ _id: id, number, status: 'approved', total: 100, amountPaid: 0, currency: 'INR', vendorAccountId: { name: 'Hosting Co' }, billDate: '2026-12-01', lines: [] });

beforeEach(() => {
  jest.clearAllMocks();
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
});

describe('links from bank match suggestions (AUT-314)', () => {
  it('opens the journal entry a link points at and scrolls to it', async () => {
    m.get.mockImplementation((path: string) => (path.startsWith('/accounts/books/journals') ? ok({ data: [journal('j1', 'JE-1'), journal('j2', 'JE-2')], total: 2 }) : ok(path.endsWith('/settings') ? {} : [])));
    render(
      <MemoryRouter initialEntries={['/accounts/journals?entry=j2']}>
        <Journals />
      </MemoryRouter>
    );
    await screen.findByText('Memo JE-2');
    const target = document.getElementById('entry-j2') as HTMLDetailsElement;
    expect(target.open).toBe(true);
    expect((document.getElementById('entry-j1') as HTMLDetailsElement).open).toBe(false);
    await waitFor(() => expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it('marks the bill a link points at', async () => {
    m.get.mockImplementation((path: string) =>
      path.startsWith('/accounts/books/bills') ? ok([bill('b1', 'BILL-00001'), bill('b2', 'BILL-00002')]) : path.includes('payables-ageing') ? ok({ asOf: '2026-12-30', buckets: [], rows: [], totals: [] }) : ok([])
    );
    render(
      <MemoryRouter initialEntries={['/accounts/bills?bill=b2']}>
        <VendorBills />
      </MemoryRouter>
    );
    await screen.findByText('BILL-00002');
    expect(document.getElementById('bill-b2')!.className).toContain('outline-2');
    expect(document.getElementById('bill-b1')!.className).not.toContain('outline-2');
  });
});
