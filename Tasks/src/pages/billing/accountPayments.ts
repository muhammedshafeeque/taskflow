/** Helpers for the account page's payments (AUT-311). */
import type { BillingInvoice } from '../../lib/api';

const r2 = (n: number) => Math.round(n * 100) / 100;

/** What is still owed on an invoice: its total less payments and credit notes. */
export const openAmount = (i: Pick<BillingInvoice, 'total' | 'amountPaid' | 'amountCredited'>) => r2((i.total ?? 0) - (i.amountPaid ?? 0) - (i.amountCredited ?? 0));

/** Invoices that can take a payment: sent, overdue or part paid, with something still owed. Oldest due first. */
export function payableInvoices(invoices: BillingInvoice[], currency?: string): BillingInvoice[] {
  return invoices
    .filter((i) => i.status !== 'draft' && i.status !== 'void' && openAmount(i) > 0 && (!currency || i.currency === currency))
    .sort((a, b) => String(a.dueDate ?? a.issueDate ?? '').localeCompare(String(b.dueDate ?? b.issueDate ?? '')));
}

/** Spreads an amount over the invoices, the oldest due first, each up to what it still owes. */
export function fillOldestFirst(amount: number, invoices: BillingInvoice[]): Record<string, number> {
  const out: Record<string, number> = {};
  let left = r2(amount);
  for (const inv of invoices) {
    if (left <= 0) break;
    const take = r2(Math.min(left, openAmount(inv)));
    if (take > 0) out[inv._id] = take;
    left = r2(left - take);
  }
  return out;
}
