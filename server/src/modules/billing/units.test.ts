import { cleanUnit, quantityWithUnit, UNIT_DEFAULTS } from './units';
import { drawQuote, resolveTemplate, type QuoteLook } from '../crm/quotes/quotePdf';
import { pdfText } from './pdf/pdfText.testUtil';

describe('units of measure (AUT-269)', () => {
  it('starts with about 15 common units on, each with its codes', () => {
    const on = UNIT_DEFAULTS.filter((u) => u.active);
    expect(on.length).toBeGreaterThanOrEqual(12);
    expect(on.length).toBeLessThanOrEqual(18);
    expect(on.map((u) => u.key)).toEqual(expect.arrayContaining(['hour', 'day', 'month', 'year', 'each', 'licence', 'user', 'set', 'kg', 'metre', 'litre', 'box']));
    expect(UNIT_DEFAULTS.find((u) => u.key === 'hour')?.props).toMatchObject({ unece: 'HUR', time: true, plural: 'hours' });
    expect(UNIT_DEFAULTS.find((u) => u.key === 'bottle')?.props).toMatchObject({ uqc: 'BTL' });
    expect(new Set(UNIT_DEFAULTS.map((u) => u.key)).size).toBe(UNIT_DEFAULTS.length);
  });

  it('reads a quantity with its unit, and leaves lines without one alone', () => {
    expect(quantityWithUnit(10, 'hour')).toBe('10 hours');
    expect(quantityWithUnit(1, 'licence')).toBe('1 licence');
    expect(quantityWithUnit(5, 'licence')).toBe('5 licences');
    expect(quantityWithUnit(5, undefined)).toBeNull();
    expect(cleanUnit(' Hour ')).toBe('hour');
    expect(cleanUnit('')).toBeUndefined();
    expect(cleanUnit('no spaces allowed')).toBeUndefined();
  });

  it('shows the unit on the quotation PDF, and old lines read as before', async () => {
    const look: QuoteLook = {
      template: resolveTemplate({}),
      header: { legalName: 'Northwind Labs', address: '', taxIds: [], logoUrl: '', website: '' },
      dateFormat: 'DD/MM/YYYY',
      numberFormat: '1,234,567.89',
    };
    const quote = {
      _id: '65f0000000000000000abcde',
      title: 'Licences',
      status: 'sent',
      issueDate: '2026-03-04T00:00:00.000Z',
      currency: 'USD',
      lineItems: [
        { description: 'Seats', quantity: 5, unit: 'licence', unitPrice: 20, billingType: 'fixed', amount: 100 },
        { description: 'Support', quantity: 10, unitPrice: 50, billingType: 'hourly', amount: 500 },
      ],
      subtotal: 600,
      total: 600,
      customerOrgId: { name: 'Acme Inc' },
    };
    const text = pdfText(await drawQuote(quote as unknown as Parameters<typeof drawQuote>[0], look, 'USD')).join('\n');
    expect(text).toContain('5 licences');
    expect(text).toContain('10 h');
  });
});
