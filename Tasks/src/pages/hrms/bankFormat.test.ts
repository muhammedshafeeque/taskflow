import type { BankFileRecord } from '../../lib/api';
import { blankBankFormat, latestFilePerCurrency } from './bankFormat';

const file = (id: string, currency: string, createdAt: string) => ({ _id: id, currency, createdAt }) as BankFileRecord;

describe('bank file helpers (AUT-60)', () => {
  it('picks the newest file made for each currency', () => {
    expect(
      latestFilePerCurrency([file('b', 'INR', '2026-11-30T10:00:00Z'), file('a', 'INR', '2026-11-29T10:00:00Z'), file('c', 'USD', '2026-11-28T10:00:00Z')])
    ).toEqual({ INR: 'b', USD: 'c' });
    expect(latestFilePerCurrency([])).toEqual({});
  });

  it('starts a new format with an amount and an account number, as the server requires', () => {
    const fields = blankBankFormat().columns.map((c) => c.field);
    expect(fields).toContain('amount');
    expect(fields).toContain('accountNumber');
  });
});
