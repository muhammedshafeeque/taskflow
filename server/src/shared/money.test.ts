/** AUT-257: money in each currency's own decimal places (0 for JPY, 2 for most, 3 for KWD). */
import { currencyDigits, formatMoney, roundMoney } from './money';
import { totalsFromLines } from '../modules/billing/billing.service';
import { pdfMoney } from '../modules/billing/pdf/invoicePdf';
import { computePayslip } from '../modules/hrms/payroll.service';
import { formatNumberAs } from '../modules/core/regional';
import type { IBillingInvoiceLine } from '../modules/billing/models/billingInvoice.model';

const line = (amount: number, taxRate: number) => ({ description: 'Work', quantity: 1, unitPrice: amount, amount, taxRate }) as unknown as IBillingInvoiceLine;

describe('currency decimal places', () => {
  it('follows ISO 4217', () => {
    expect([currencyDigits('KWD'), currencyDigits('bhd'), currencyDigits('JPY'), currencyDigits('INR'), currencyDigits('IDR'), currencyDigits('XYZ'), currencyDigits(undefined)]).toEqual([3, 3, 0, 2, 2, 2, 2]);
    expect(roundMoney(1.23456, 'KWD')).toBe(1.235);
    expect(roundMoney(1234.5, 'JPY')).toBe(1235);
    expect(roundMoney(10.125)).toBe(10.13);
    expect(formatMoney(1234.5, 'KWD')).toBe('1,234.500');
    expect(formatMoney(1234.5, 'JPY')).toBe('1,235');
    expect(formatMoney(1234.5, 'INR')).toBe('1,234.50');
  });

  it('invoice totals round to the currency: 3 for KWD, 0 for JPY, 2 for INR', () => {
    expect(totalsFromLines([line(10.123, 5)], 'KWD')).toEqual({ subtotal: 10.123, taxTotal: 0.506, total: 10.629 });
    expect(totalsFromLines([line(1001, 10)], 'JPY')).toEqual({ subtotal: 1001, taxTotal: 100, total: 1101 });
    expect(totalsFromLines([line(10.13, 18)], 'INR')).toEqual({ subtotal: 10.13, taxTotal: 1.82, total: 11.95 });
    // No currency given: 2 places, as before.
    expect(totalsFromLines([line(10.123, 5)])).toEqual({ subtotal: 10.12, taxTotal: 0.51, total: 10.63 });
  });

  it('invoice and quotation PDFs print the currency\'s decimal places', () => {
    expect(pdfMoney(1234.5, 'KWD')).toBe('KWD 1,234.500');
    expect(pdfMoney(1234.5, 'JPY')).toBe('¥1,235');
    expect(pdfMoney(-5, 'USD')).toBe('-$5.00');
    expect(pdfMoney(1200, 'INR')).toBe('₹1,200.00');
    expect(pdfMoney(10, 'CAD')).toBe('CA$10.00');
    expect(formatNumberAs(1234.5, '1.234.567,89', currencyDigits('KWD'))).toBe('1.234,500');
    expect(formatNumberAs(1234.5, '1,234,567.89', currencyDigits('JPY'))).toBe('1,235');
  });

  it('payslips round to the employee\'s currency', () => {
    expect(computePayslip({ monthlyCtc: 1000.4567, components: [], workingDays: 22, lopDays: 1, currency: 'KWD' }).net).toBe(954.981);
    expect(computePayslip({ monthlyCtc: 300_000, components: [], workingDays: 22, lopDays: 1, currency: 'JPY' }).net).toBe(286364);
    expect(computePayslip({ monthlyCtc: 1000.4567, components: [], workingDays: 22, lopDays: 1 }).net).toBe(954.98);
  });
});
