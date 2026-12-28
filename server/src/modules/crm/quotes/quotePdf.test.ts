import { cleanQuoteTemplate, drawQuote, resolveTemplate, QUOTE_TEMPLATE_DEFAULTS, type QuoteLook } from './quotePdf';
import { pdfText } from '../../billing/pdf/pdfText.testUtil';

const look = (over: Partial<QuoteLook> = {}, template = {}): QuoteLook => ({
  template: resolveTemplate(template),
  header: { legalName: 'Northwind Labs', address: '12 MG Road', taxIds: [], logoUrl: '', website: 'northwind.test' },
  dateFormat: 'DD/MM/YYYY',
  numberFormat: '1,234,567.89',
  ...over,
});

const quote = {
  _id: '65f0000000000000000abcde',
  taskflowOrganizationId: 'x',
  title: 'Website rebuild',
  status: 'sent',
  version: 2,
  issueDate: '2026-03-04T00:00:00.000Z',
  validUntil: '2026-04-03T00:00:00.000Z',
  currency: 'USD',
  lineItems: [
    { description: 'Build', quantity: 1, unitPrice: 1234567, billingType: 'milestone', taxRate: 0, discountPercent: 0, amount: 1234567 },
    { description: 'Support', quantity: 10, unitPrice: 50, billingType: 'hourly', taxRate: 0, discountPercent: 0, amount: 500 },
  ],
  subtotal: 1235067,
  total: 1235067,
  customerOrgId: { name: 'Acme Inc' },
};

const textOf = async (l: QuoteLook, q: Record<string, unknown> = {}) => pdfText(await drawQuote({ ...quote, ...q }, l, 'USD')).join('\n');

describe('quotation PDF (AUT-251)', () => {
  it('writes numbers and dates in the chosen format', async () => {
    const us = await textOf(look({ numberFormat: '1,234,567.89', dateFormat: 'MM/DD/YYYY' }));
    expect(us).toContain('USD 1,234,567.00');
    expect(us).toContain('03/04/2026');
    const india = await textOf(look({ numberFormat: '12,34,567.89' }));
    expect(india).toContain('USD 12,34,567.00');
    expect(india).toContain('04/03/2026');
  });

  it('uses the template’s title, wording and sections', async () => {
    const plain = await textOf(look());
    expect(plain).toContain('QUOTATION');
    expect(plain).toContain('This quotation is valid until 03/04/2026.');
    expect(plain).toContain('By signing below, the customer accepts the scope and pricing in this quotation.');
    expect(plain).toContain('Authorised signatory | Date');
    expect(plain).toContain('10 estimated hours');
    expect(plain).toContain('Q-000ABCDE');

    const custom = await textOf(look({}, { title: 'PROPOSAL', showAcceptance: false, showHours: false, validityText: 'Good until {date}', terms: 'Net 15' }));
    expect(custom).toContain('PROPOSAL');
    expect(custom).toContain('Good until 03/04/2026');
    expect(custom).toContain('Net 15');
    expect(custom).not.toContain('By signing below');
    expect(custom).not.toContain('estimated hours');
  });

  it('says nothing about price changes on a quote with no end date, unless the workspace chose a wording', async () => {
    expect(await textOf(look(), { validUntil: undefined })).not.toContain('subject to change');
    expect(await textOf(look({}, { noEndDateText: 'Prices are subject to change without notice.' }), { validUntil: undefined })).toContain('Prices are subject to change without notice.');
  });

  it('checks a template before saving', () => {
    expect(() => cleanQuoteTemplate({ accentColor: 'blue' })).toThrow(/colour/);
    expect(() => cleanQuoteTemplate({ validityText: 'Valid for a month' })).toThrow(/\{date\}/);
    expect(cleanQuoteTemplate({ title: '  Offer ', showSummary: false })).toEqual({ title: 'Offer', showSummary: false });
    expect(resolveTemplate({ title: '', accentColor: '#123456' })).toMatchObject({ title: QUOTE_TEMPLATE_DEFAULTS.title, accentColor: '#123456' });
  });
});
