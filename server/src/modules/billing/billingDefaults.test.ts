import { autoInvoiceOn, paymentTermsDays, paymentTermsLabel } from './billing.service';

describe('payment terms (AUT-151)', () => {
  it('reads days from the usual ways of writing terms', () => {
    expect(paymentTermsDays('Net 15')).toBe(15);
    expect(paymentTermsDays('net30')).toBe(30);
    expect(paymentTermsDays('45 days')).toBe(45);
    expect(paymentTermsDays(7)).toBe(7);
    expect(paymentTermsDays('Due on receipt')).toBe(0);
    expect(paymentTermsDays('Upon receipt')).toBe(0);
  });

  it('does not guess at terms it cannot read', () => {
    for (const t of ['', null, undefined, 'end of month', 'Net 400', -1, 2.5]) expect(paymentTermsDays(t)).toBeUndefined();
  });

  it('labels days the way they are read back', () => {
    expect(paymentTermsLabel(0)).toBe('Due on receipt');
    expect(paymentTermsLabel(30)).toBe('Net 30');
    expect(paymentTermsDays(paymentTermsLabel(21))).toBe(21);
  });
});

describe('automatic subscription invoicing switch (AUT-151)', () => {
  const env = process.env.BILLING_AUTO_INVOICE;
  afterEach(() => {
    if (env === undefined) delete process.env.BILLING_AUTO_INVOICE;
    else process.env.BILLING_AUTO_INVOICE = env;
  });

  it("follows the workspace's own choice", () => {
    delete process.env.BILLING_AUTO_INVOICE;
    expect(autoInvoiceOn(true)).toBe(true);
    expect(autoInvoiceOn(false)).toBe(false);
    expect(autoInvoiceOn(null)).toBe(false);
  });

  it('a workspace that never chose follows the old server switch', () => {
    process.env.BILLING_AUTO_INVOICE = 'true';
    expect(autoInvoiceOn(null)).toBe(true);
    expect(autoInvoiceOn(undefined)).toBe(true);
    expect(autoInvoiceOn(false)).toBe(false);
  });

  it('BILLING_AUTO_INVOICE=false switches it off everywhere', () => {
    process.env.BILLING_AUTO_INVOICE = 'false';
    expect(autoInvoiceOn(true)).toBe(false);
    expect(autoInvoiceOn(null)).toBe(false);
  });
});
