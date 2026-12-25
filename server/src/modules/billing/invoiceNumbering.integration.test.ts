/**
 * AUT-148: invoice numbers come from an atomic per-workspace counter, compare as numbers (10000 follows 9999), are never
 * reused after a delete, and follow the workspace's prefix, digits and yearly or financial-year restart.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { AccountsSettings } from '../ledger/ledger.models';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const userId = String(new mongoose.Types.ObjectId());
const lines = [{ description: 'Work', unitPrice: 100 }];

async function workspace(slug: string) {
  const org = String((await Organization.create({ name: slug, slug, createdBy: new mongoose.Types.ObjectId() }))._id);
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  return { org, accountId, oid: new mongoose.Types.ObjectId(org) };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  await BillingInvoice.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('gives 20 invoices made at once 20 unique numbers in a row', async () => {
  const { org, accountId } = await workspace('aut148a');
  const made = await Promise.all(Array.from({ length: 20 }, () => billing.createInvoice(org, { accountId, lines }, userId)));
  const year = new Date().getUTCFullYear();
  const numbers = made.map((i) => i!.number).sort();
  expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => `INV-${year}-${String(i + 1).padStart(4, '0')}`));
});

it('continues after 9999 and never reuses a deleted number', async () => {
  const { org, accountId, oid } = await workspace('aut148b');
  const year = new Date().getUTCFullYear();
  await BillingInvoice.create({ taskflowOrganizationId: oid, accountId, number: `INV-${year}-9999`, status: 'sent', issueDate: new Date(), currency: 'USD', subtotal: 1, taxTotal: 0, total: 1, lines: [] });
  const a = await billing.createInvoice(org, { accountId, lines }, userId);
  expect(a!.number).toBe(`INV-${year}-10000`);
  const b = await billing.createInvoice(org, { accountId, lines }, userId);
  expect(b!.number).toBe(`INV-${year}-10001`);
  await billing.deleteInvoice(String(b!._id), org, userId);
  const c = await billing.createInvoice(org, { accountId, lines }, userId);
  expect(c!.number).toBe(`INV-${year}-10002`);
});

it('uses the prefix, digits and restart set in billing settings', async () => {
  const { org, accountId, oid } = await workspace('aut148c');
  await expect(billing.updateInvoiceNumbering(org, { invoiceNumberPrefix: 'bad prefix!' }, userId)).rejects.toThrow(/prefix/);
  const s = await billing.updateInvoiceNumbering(org, { invoiceNumberPrefix: 'NW/', invoiceNumberPadding: 3, invoiceNumberYear: 'none' }, userId);
  expect(s).toMatchObject({ invoiceNumberPrefix: 'NW/', invoiceNumberPadding: 3, invoiceNumberYear: 'none', invoiceNumberExample: 'NW/001' });
  expect((await billing.createInvoice(org, { accountId, lines }, userId))!.number).toBe('NW/001');

  // Financial year starting in April, in the workspace's time zone: 31 March 20:00 UTC is already 1 April in Kolkata.
  await AccountsSettings.create({ taskflowOrganizationId: oid, fiscalYearStartMonth: 4 });
  await CoreCompanySettings.create({ taskflowOrganizationId: oid, companyName: 'Northwind', timezone: 'Asia/Kolkata' });
  await billing.updateInvoiceNumbering(org, { invoiceNumberPrefix: 'INV-', invoiceNumberPadding: 4, invoiceNumberYear: 'financial' }, userId);
  expect(await billing.nextInvoiceNumber(oid, new Date('2027-03-31T20:00:00Z'))).toBe('INV-2027-28-0001');
  expect(await billing.nextInvoiceNumber(oid, new Date('2027-03-31T10:00:00Z'))).toBe('INV-2026-27-0001');
});
