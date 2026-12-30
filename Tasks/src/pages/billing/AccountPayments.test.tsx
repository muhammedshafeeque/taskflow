import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AccountPayments from './AccountPayments';
import { fillOldestFirst, payableInvoices } from './accountPayments';
import { billingApi, type BillingInvoice } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  billingApi: {
    customerCredit: jest.fn(),
    listPayments: jest.fn(),
    listInvoices: jest.fn(),
    applyPaymentCredit: jest.fn(),
    createPayment: jest.fn(),
  },
}));

const api = billingApi as unknown as Record<string, jest.Mock>;

const inv = (id: string, due: string, total: number, paid = 0, extra: Partial<BillingInvoice> = {}) =>
  ({ _id: id, number: id.toUpperCase(), status: 'sent', issueDate: '2026-11-01', dueDate: due, currency: 'INR', subtotal: total, taxTotal: 0, total, amountPaid: paid, amountCredited: 0, ...extra }) as BillingInvoice;

const invoices = [inv('inv2', '2026-12-20', 500), inv('inv1', '2026-12-01', 1000, 400), inv('draft', '2026-12-01', 50, 0, { status: 'draft' }), inv('usd', '2026-12-01', 70, 0, { currency: 'USD' })];
const creditPayment = {
  _id: 'p1', accountId: 'a1', date: '2026-12-10T00:00:00.000Z', method: 'upi', reference: 'UPI-1', currency: 'INR', amount: 900, fees: 0, taxWithheld: 0,
  allocations: [], unappliedAmount: 900, refundedAmount: 0, refunds: [], status: 'recorded', source: 'manual', createdAt: '2026-12-10T00:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  api.customerCredit.mockResolvedValue({ success: true, data: [{ currency: 'INR', credit: 900, payments: 1 }] });
  api.listPayments.mockResolvedValue({ success: true, data: [creditPayment] });
  api.listInvoices.mockResolvedValue({ success: true, data: { data: invoices, total: 4, page: 1, totalPages: 1 } });
  api.applyPaymentCredit.mockResolvedValue({ success: true, data: creditPayment });
  api.createPayment.mockResolvedValue({ success: true, data: creditPayment });
});

const show = (canManage = true) =>
  render(
    <MemoryRouter>
      <AccountPayments accountId="a1" token="t" canManage={canManage} defaultCurrency="INR" />
    </MemoryRouter>
  );

describe('AccountPayments (AUT-311)', () => {
  it('fills open invoices of the currency, the oldest due first', () => {
    const open = payableInvoices(invoices, 'INR');
    expect(open.map((i) => i._id)).toEqual(['inv1', 'inv2']);
    expect(fillOldestFirst(900, open)).toEqual({ inv1: 600, inv2: 300 });
    expect(fillOldestFirst(2000, open)).toEqual({ inv1: 600, inv2: 500 });
  });

  it('shows unused credit by currency and applies a payment\'s credit to open invoices', async () => {
    show();
    expect(await screen.findByText(/from 1 payment/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to invoices' }));
    const form = screen.getByRole('form', { name: 'Apply credit' });
    expect(within(form).getByLabelText('Amount for INV1')).toHaveValue(600);
    expect(within(form).getByLabelText('Amount for INV2')).toHaveValue(300);
    expect(within(form).queryByLabelText('Amount for DRAFT')).toBeNull();
    fireEvent.click(within(form).getByRole('button', { name: 'Apply credit' }));
    await waitFor(() => expect(api.applyPaymentCredit).toHaveBeenCalledWith('p1', [{ invoiceId: 'inv1', amount: 600 }, { invoiceId: 'inv2', amount: 300 }], 't'));
    expect(await screen.findByText(/of credit put on invoices/)).toBeInTheDocument();
  });

  it('records one payment across several invoices and keeps the rest as credit', async () => {
    show();
    await screen.findByText(/from 1 payment/);
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const form = screen.getByRole('form', { name: 'Record payment' });
    fireEvent.change(within(form).getByLabelText('Amount'), { target: { value: '1500' } });
    expect(within(form).getByLabelText('Amount for INV1')).toHaveValue(600);
    expect(within(form).getByLabelText('Amount for INV2')).toHaveValue(500);
    expect(within(form).getByText(/kept as credit/)).toHaveTextContent('400');
    fireEvent.change(within(form).getByLabelText('Reference'), { target: { value: 'NEFT-77' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Record payment' }));
    await waitFor(() =>
      expect(api.createPayment).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: 'a1', amount: 1500, currency: 'INR', reference: 'NEFT-77', allocations: [{ invoiceId: 'inv1', amount: 600 }, { invoiceId: 'inv2', amount: 500 }] }),
        't'
      )
    );
  });

  it('refuses invoices that add up to more than the payment, and hides actions without the right', async () => {
    const { unmount } = show();
    await screen.findByText(/from 1 payment/);
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    const form = screen.getByRole('form', { name: 'Record payment' });
    fireEvent.change(within(form).getByLabelText('Amount'), { target: { value: '100' } });
    fireEvent.change(within(form).getByLabelText('Amount for INV2'), { target: { value: '400' } });
    expect(within(form).getByText('The invoices add up to more than the payment.')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Record payment' })).toBeDisabled();
    unmount();
    show(false);
    await screen.findByText(/from 1 payment/);
    expect(screen.queryByRole('button', { name: 'Record payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply to invoices' })).toBeNull();
  });
});
