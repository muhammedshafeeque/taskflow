import { emptyInvoiceLine, invoiceTotals } from './billingLineUtils';

// AUT-149: the invoice form previews totals the way the server works them out.
describe('invoiceTotals', () => {
  const line = (unitPrice: number, taxRate: number) => ({ ...emptyInvoiceLine(taxRate), description: 'Plan', billingType: 'fixed' as const, quantity: 1, unitPrice });

  it('adds tax on top without an inclusive rule', () => {
    expect(invoiceTotals([line(100, 18)])).toMatchObject({ subtotal: 100, taxTotal: 18, total: 118 });
  });

  it('takes an inclusive rule out of the price', () => {
    expect(invoiceTotals([line(118, 18)], { rate: 18, inclusive: true })).toMatchObject({ subtotal: 100, taxTotal: 18, total: 118 });
  });

  it('shows the rule parts', () => {
    expect(invoiceTotals([line(1000, 18)], { rate: 18, components: [{ name: 'CGST', rate: 9 }, { name: 'SGST', rate: 9 }] }).parts).toEqual([
      { name: 'CGST', rate: 9, amount: 90 },
      { name: 'SGST', rate: 9, amount: 90 },
    ]);
  });
});
