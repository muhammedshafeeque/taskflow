import { contractedValueSeries, monthRange, valueAt } from './contractedValue';

const months = monthRange('2027-01', '2027-06');

describe('contracted value over time (AUT-297)', () => {
  it('lists the months between two months', () => {
    expect(months).toEqual(['2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06']);
    expect(monthRange('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
  });

  it('counts a contract from when it went live, with its value changes applied when they happened', () => {
    const c = {
      _id: 1,
      customerKey: 'acme',
      currency: 'usd',
      status: 'active',
      value: 15000,
      createdAt: '2027-01-10',
      original: { value: 10000 },
      statusHistory: [{ at: '2027-02-05', from: 'draft', to: 'active' }],
      valueHistory: [{ at: '2027-04-15', changes: [{ field: 'value', from: 10000, to: 15000 }] }],
    };
    expect(valueAt(c, Date.parse('2027-03-31'))).toBe(10000);
    expect(contractedValueSeries([c], months)).toEqual([{ customerKey: 'acme', currency: 'USD', values: [0, 10000, 10000, 15000, 15000, 15000] }]);
  });

  it('stops counting a contract once cancelled, and keeps currencies apart', () => {
    const rows = contractedValueSeries(
      [
        { _id: 1, customerKey: 'acme', currency: 'USD', status: 'cancelled', value: 500, createdAt: '2027-01-01', statusHistory: [{ at: '2027-03-10', from: 'active', to: 'cancelled' }] },
        { _id: 2, customerKey: 'acme', currency: 'EUR', status: 'active', value: 200, createdAt: '2027-02-01' },
        { _id: 3, customerKey: 'acme', currency: 'USD', status: 'draft', value: 9999, createdAt: '2027-01-01' },
      ],
      months
    );
    expect(rows).toEqual([
      { customerKey: 'acme', currency: 'USD', values: [500, 500, 0, 0, 0, 0] },
      { customerKey: 'acme', currency: 'EUR', values: [0, 200, 200, 200, 200, 200] },
    ]);
  });
});
