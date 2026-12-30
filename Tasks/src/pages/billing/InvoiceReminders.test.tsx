import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import InvoiceReminders from './InvoiceReminders';
import { billingApi, type BillingInvoice } from '../../lib/api';

jest.mock('../../lib/api', () => ({
  billingApi: { sendInvoiceReminder: jest.fn(), setInvoiceReminders: jest.fn() },
}));

const api = billingApi as unknown as Record<string, jest.Mock>;
const invoice = { _id: 'inv1', number: 'INV-1', status: 'overdue', remindersSent: [] } as unknown as BillingInvoice;

describe('InvoiceReminders: Send reminder now (AUT-312)', () => {
  it('sends a reminder by hand and shows who got it and the copies', async () => {
    const sent = [{ offsetDays: 7, sentAt: '2026-12-30T10:00:00.000Z', to: 'ap@acme.test', subject: 'x', cc: ['owner@us.test'], manual: true }];
    api.sendInvoiceReminder.mockResolvedValue({ success: true, data: { remindersPaused: null, remindersSent: sent } });
    const onChanged = jest.fn();
    render(<InvoiceReminders invoice={invoice} token="t" canManage onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send reminder now' }));
    await waitFor(() => expect(api.sendInvoiceReminder).toHaveBeenCalledWith('inv1', 't'));
    expect(await screen.findByText('Reminder sent to ap@acme.test, with a copy to owner@us.test.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledWith({ remindersPaused: null, remindersSent: sent });
  });

  it('shows why a reminder was refused, and offers no button without the right or while paused', async () => {
    api.sendInvoiceReminder.mockResolvedValue({ success: false, message: 'A reminder went out for this invoice in the last 5 minutes' });
    const { unmount } = render(<InvoiceReminders invoice={invoice} token="t" canManage onChanged={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send reminder now' }));
    expect(await screen.findByText(/last 5 minutes/)).toBeInTheDocument();
    unmount();
    const paused = { ...invoice, remindersPaused: { at: '2026-12-01', reason: 'Dispute' } } as unknown as BillingInvoice;
    const { unmount: u2 } = render(<InvoiceReminders invoice={paused} token="t" canManage onChanged={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Send reminder now' })).toBeNull();
    u2();
    render(<InvoiceReminders invoice={{ ...invoice, remindersSent: [{ offsetDays: 1, sentAt: '2026-12-30', to: 'a@b.test', subject: 's' }] } as unknown as BillingInvoice} token="t" canManage={false} onChanged={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Send reminder now' })).toBeNull();
  });
});
