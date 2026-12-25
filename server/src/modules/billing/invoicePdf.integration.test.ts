/**
 * AUT-155: invoice and credit note PDFs are made on the server from the workspace template; emails attach that PDF,
 * the portal opens it only for the customer's own invoices, and signed links open it without signing in until they
 * expire.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CreditNote } from '../ledger/ledger.models';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { sendCustomerEmail } from '../../services/email.service';
import * as billing from './billing.service';
import { buildCreditNotePdf, buildInvoicePdf, getInvoiceTemplate, saveInvoiceTemplate, signPdfLink, verifyPdfLink } from './pdf/invoicePdf';
import { portalInvoicePdf } from './customerInvoices.service';
import { pdfText } from './pdf/pdfText.testUtil';

jest.mock('../../services/email.service', () => {
  const fns: Record<string, unknown> = {};
  return new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : (fns[String(n)] ??= jest.fn().mockResolvedValue(undefined))) });
});
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let orgOid: mongoose.Types.ObjectId;
let accountId = '';
const userId = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  orgOid = (await Organization.create({ name: 'Northwind', slug: 'aut155', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  org = String(orgOid);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme Retail' }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Northwind', legalName: 'Northwind Labs Pvt Ltd', address: '12 MG Road', city: 'Kochi', country: 'India', taxId: '32ABCDE1234F1Z5' });
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

type Line = { description: string; quantity: number; unitPrice: number; taxRate?: number };
async function sentInvoice(lines: Line[] = [{ description: 'Design sprint', quantity: 2, unitPrice: 500, taxRate: 18 }]) {
  return (await billing.createInvoice(org, { accountId, lines, status: 'sent', notes: 'Thank you' }, userId))!;
}

describe('the invoice PDF', () => {
  it('uses the company profile until a template is saved', async () => {
    const t = await getInvoiceTemplate(orgOid);
    expect(t).toMatchObject({ title: 'INVOICE', legalName: 'Northwind Labs Pvt Ltd', taxIds: [{ label: 'Tax ID', value: '32ABCDE1234F1Z5' }], columns: ['quantity', 'unitPrice', 'tax'] });
    const inv = await sentInvoice();
    const { pdf, filename } = await buildInvoicePdf(orgOid, String(inv._id));
    expect(filename).toBe(`invoice-${inv.number}.pdf`);
    expect(pdf.subarray(0, 8).toString()).toBe('%PDF-1.4');
    const text = pdfText(pdf).join('\n');
    for (const s of ['Northwind Labs Pvt Ltd', '12 MG Road', 'Tax ID: 32ABCDE1234F1Z5', 'INVOICE', inv.number, 'Acme Retail', 'Design sprint', 'Thank you', 'Balance due']) expect(text).toContain(s);
  });

  it('follows the saved template: title, tax IDs, bank details, terms, footer and columns', async () => {
    await expect(saveInvoiceTemplate(orgOid, { accentColor: 'blue' })).rejects.toThrow(/colour/);
    await expect(saveInvoiceTemplate(orgOid, { logoUrl: 'https://evil.example/logo.png' })).rejects.toThrow(/Upload the logo/);
    await expect(saveInvoiceTemplate(orgOid, { columns: ['quantity', 'colour'] })).rejects.toThrow(/Unknown column/);
    await saveInvoiceTemplate(orgOid, {
      title: 'TAX INVOICE',
      taxIds: [{ label: 'GSTIN', value: '32ABCDE1234F1Z5' }, { label: 'PAN', value: 'ABCDE1234F' }],
      bankDetails: 'HDFC Bank, A/c 50100123, IFSC HDFC0000123',
      terms: 'Interest at 1.5% a month after the due date.',
      footer: 'Northwind Labs, Kochi',
      columns: ['period', 'quantity'],
    });
    const inv = await sentInvoice();
    const text = pdfText((await buildInvoicePdf(orgOid, String(inv._id))).pdf).join('\n');
    for (const s of ['TAX INVOICE', 'GSTIN: 32ABCDE1234F1Z5', 'PAN: ABCDE1234F', 'HDFC Bank', 'Interest at 1.5%', 'Northwind Labs, Kochi', 'Period', 'Qty']) expect(text).toContain(s);
    // Rate and tax columns are not chosen, so their headings are not drawn.
    expect(text).not.toMatch(/^Rate$/m);
    // Saving only the footer keeps the rest; sending a field empty goes back to the company profile.
    await saveInvoiceTemplate(orgOid, { footer: '' });
    const t = await getInvoiceTemplate(orgOid);
    expect(t).toMatchObject({ title: 'TAX INVOICE', footer: '' });
    expect(t.saved.footer).toBeUndefined();
  });

  it('puts a long invoice on several pages, each numbered', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => ({ description: `Line item ${i + 1} with a description long enough to wrap onto a second line in the table`, quantity: 1, unitPrice: 10 }));
    const inv = await sentInvoice(lines);
    const pages = pdfText((await buildInvoicePdf(orgOid, String(inv._id))).pdf);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[pages.length - 1]).toContain(`Page ${pages.length} of ${pages.length}`);
    expect(pages.join('\n')).toContain('Line item 60');
  });

  it('is attached to every invoice email', async () => {
    const draft = await billing.createInvoice(org, { accountId, lines: [{ description: 'Audit', unitPrice: 300 }] }, userId);
    await billing.emailInvoice(String(draft!._id), org, { toEmail: 'ap@acme.test' }, userId);
    const call = (sendCustomerEmail as jest.Mock).mock.calls.pop()!;
    expect(call[0]).toBe('ap@acme.test');
    const [att] = call[3];
    expect(att).toMatchObject({ filename: `invoice-${draft!.number}.pdf`, contentType: 'application/pdf', encoding: 'base64' });
    const text = pdfText(Buffer.from(att.content, 'base64')).join('\n');
    expect(text).toContain('Audit');
    // The copy that goes out is not marked as a draft.
    expect(text).not.toContain('Draft');
  });

  it('opens from a signed link until it expires, and only for that invoice', async () => {
    const inv = await sentInvoice();
    const url = signPdfLink('invoice', org, String(inv._id));
    const q = new URL(`https://x${url}`).searchParams;
    expect(verifyPdfLink('invoice', org, String(inv._id), q.get('e'), q.get('s'))).toBe(true);
    expect(verifyPdfLink('invoice', org, String(new mongoose.Types.ObjectId()), q.get('e'), q.get('s'))).toBe(false);
    expect(verifyPdfLink('credit_note', org, String(inv._id), q.get('e'), q.get('s'))).toBe(false);
    expect(verifyPdfLink('invoice', org, String(inv._id), q.get('e'), q.get('s'), Date.now() + 8 * 86_400_000)).toBe(false);
  });

  it('opens in the portal only for the customer\'s own invoices', async () => {
    const acmeOrg = await CustomerOrg.create({ name: 'Acme Retail', slug: 'acme-aut155', taskflowOrganizationId: org, contactEmail: 'ap@acme.test', createdBy: new mongoose.Types.ObjectId() });
    await CrmAccount.updateOne({ _id: accountId }, { $set: { customerOrgId: acmeOrg._id } });
    const otherOrg = await CustomerOrg.create({ name: 'Globex', slug: 'globex-aut155', taskflowOrganizationId: org, contactEmail: 'ap@globex.test', createdBy: new mongoose.Types.ObjectId() });
    const inv = await sentInvoice();
    const file = await portalInvoicePdf(String(inv._id), { id: String(new mongoose.Types.ObjectId()), orgId: String(acmeOrg._id) });
    expect(pdfText(file.pdf).join('\n')).toContain(inv.number);
    await expect(portalInvoicePdf(String(inv._id), { id: String(new mongoose.Types.ObjectId()), orgId: String(otherOrg._id) })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('the credit note PDF', () => {
  it('uses the same template', async () => {
    const inv = await sentInvoice();
    const cn = await CreditNote.create({ taskflowOrganizationId: org, number: 'CN-00001', invoiceId: inv._id, date: new Date(), amount: 118, taxAmount: 18, currency: 'USD', reason: 'Late delivery' });
    const { pdf, filename } = await buildCreditNotePdf(orgOid, String(cn._id));
    expect(filename).toBe('credit-note-CN-00001.pdf');
    const text = pdfText(pdf).join('\n');
    for (const s of ['CREDIT NOTE', 'CN-00001', inv.number, 'Late delivery', 'Total credited', 'GSTIN: 32ABCDE1234F1Z5']) expect(text).toContain(s);
  });
});
