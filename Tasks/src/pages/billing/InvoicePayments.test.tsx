import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import InvoicePayments from './InvoicePayments';
import { billingApi } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  billingApi: {
    invoicePayments: jest.fn(),
    reversePayment: jest.fn(),
    refundPayment: jest.fn(),
  },
}));

const api = billingApi as unknown as Record<string, jest.Mock>;

const payment = {
  _id: 'p1',
  accountId: 'a1',
  date: '2026-12-20T00:00:00.000Z',
  method: 'cheque',
  reference: 'CHQ-9',
  currency: 'USD',
  amount: 1200,
  fees: 20,
  taxWithheld: 100,
  allocations: [
    { invoiceId: { _id: 'inv1', number: 'INV-1' }, amount: 1000, returned: 0, appliedAt: '2026-12-20T00:00:00.000Z' },
    { invoiceId: { _id: 'inv2', number: 'INV-2' }, amount: 100, returned: 0, appliedAt: '2026-12-20T00:00:00.000Z' },
  ],
  unappliedAmount: 100,
  refundedAmount: 0,
  refunds: [],
  status: 'recorded',
  source: 'manual',
  createdAt: '2026-12-20T00:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  api.invoicePayments.mockResolvedValue({ success: true, data: [payment] });
});

it('lists the payment with its method, reference, fees, tax withheld, other invoices and credit', async () => {
  render(<InvoicePayments invoiceId="inv1" currency="USD" token="t" canManage={false} onChanged={jest.fn()} />);
  expect(await screen.findByText(/Cheque · CHQ-9/)).toBeInTheDocument();
  expect(screen.getByText(/Also paid INV-2/)).toBeInTheDocument();
  expect(screen.getByText(/kept as customer credit/)).toBeInTheDocument();
  expect(screen.getByText(/Tax withheld/)).toBeInTheDocument();
  // Only people who manage invoices can reverse or refund.
  expect(screen.queryByRole('button', { name: 'Reverse' })).not.toBeInTheDocument();
});

it('reverses a payment with a reason and tells the invoice page', async () => {
  const onChanged = jest.fn();
  api.reversePayment.mockResolvedValue({ success: true, data: { ...payment, status: 'reversed' } });
  render(<InvoicePayments invoiceId="inv1" currency="USD" token="t" canManage onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reverse' }));
  const submit = screen.getByRole('button', { name: 'Reverse payment' });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByPlaceholderText(/cheque bounced/), { target: { value: 'Cheque bounced' } });
  fireEvent.click(submit);
  await waitFor(() => expect(api.reversePayment).toHaveBeenCalledWith('p1', { reason: 'Cheque bounced' }, 't'));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it('refunds up to what is left of the payment', async () => {
  api.refundPayment.mockResolvedValue({ success: false, message: 'Only 1200 USD of this payment can be refunded' });
  render(<InvoicePayments invoiceId="inv1" currency="USD" token="t" canManage onChanged={jest.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  fireEvent.change(screen.getByLabelText('Amount to refund'), { target: { value: '50' } });
  fireEvent.change(screen.getByPlaceholderText(/paid twice/), { target: { value: 'Paid twice' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Refund' }).pop()!);
  await waitFor(() => expect(api.refundPayment).toHaveBeenCalledWith('p1', { amount: 50, reason: 'Paid twice' }, 't'));
  expect(await screen.findByText(/Only 1200 USD/)).toBeInTheDocument();
});
