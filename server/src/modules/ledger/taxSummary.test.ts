/** AUT-439: the tax summary counts each line's own net and tax, so tax-inclusive prices aren't taxed twice. */
import { billLineTax, invoiceLineTax } from './ledger.service';

describe('tax summary lines (AUT-439)', () => {
  it('reads an inclusive line as 1,000 taxable and 180 tax, not 1,180 and 212.40', () => {
    // As applyTaxRules stores a line priced 1,180 under an inclusive 18% rule.
    expect(invoiceLineTax({ quantity: 1, unitPrice: 1180, taxRate: 18, amount: 1000, tax: 180 })).toEqual({ rate: 18, net: 1000, tax: 180 });
  });

  it('adds the rate on top for an exclusive line', () => {
    expect(invoiceLineTax({ quantity: 2, unitPrice: 500, taxRate: 18, amount: 1000, tax: 180 })).toEqual({ rate: 18, net: 1000, tax: 180 });
    // A line with no tax rule keeps no tax of its own: the rate goes on top of its net.
    expect(invoiceLineTax({ quantity: 2, unitPrice: 500, taxRate: 18, amount: 1000 })).toEqual({ rate: 18, net: 1000, tax: 180 });
  });

  it('uses the net after discount', () => {
    expect(invoiceLineTax({ quantity: 1, unitPrice: 1000, discountPercent: 10, taxRate: 18, amount: 900 })).toEqual({ rate: 18, net: 900, tax: 162 });
    // Old lines without an amount are priced from their parts.
    expect(invoiceLineTax({ quantity: 1, unitPrice: 1000, discountPercent: 10, taxRate: 18 })).toEqual({ rate: 18, net: 900, tax: 162 });
  });

  it('reads a bill line’s amount as tax included, as the ledger posts it', () => {
    const l = billLineTax({ quantity: 1, unitPrice: 1000, taxRate: 18, amount: 1180 });
    expect(l.rate).toBe(18);
    expect(l.net).toBeCloseTo(1000, 6);
    expect(l.tax).toBeCloseTo(180, 6);
  });
});
