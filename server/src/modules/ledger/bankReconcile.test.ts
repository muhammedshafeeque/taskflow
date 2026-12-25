import { bankAmountOf } from './payables.service';

describe('bankAmountOf (AUT-163)', () => {
  const bank = 'bank';
  it('counts money in as positive and money out as negative on the bank account only', () => {
    expect(bankAmountOf([{ lines: [{ accountId: bank, debit: 5000 }, { accountId: 'ar', credit: 5000 }] }], bank)).toBe(5000);
    expect(bankAmountOf([{ lines: [{ accountId: 'ap', debit: 50 }, { accountId: bank, credit: 50 }] }], bank)).toBe(-50);
  });
  it('is zero for an entry that does not touch the bank', () => {
    expect(bankAmountOf([{ lines: [{ accountId: 'salary', debit: 50 }, { accountId: 'cash', credit: 50 }] }], bank)).toBe(0);
  });
  it('adds several entries together', () => {
    const e = (n: number) => ({ lines: [{ accountId: bank, debit: n }, { accountId: 'ar', credit: n }] });
    expect(bankAmountOf([e(1200.1), e(799.9)], bank)).toBe(2000);
  });
});
