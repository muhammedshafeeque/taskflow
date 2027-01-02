/**
 * AUT-439: the tax summary uses each invoice line's stored net and tax, for inclusive and exclusive rules, and its
 * output tax agrees with the invoices and with the tax payable account in the ledger.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, VendorBill } from './ledger.models';
import * as ledger from './ledger.service';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await JournalEntry.syncIndexes();
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Infa', baseCurrencyCode: 'INR' });
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const invoice = (number: string, line: Record<string, unknown>, totals: { subtotal: number; taxTotal: number; total: number }) =>
  BillingInvoice.create({ taskflowOrganizationId: org, accountId: new mongoose.Types.ObjectId(), number, issueDate: new Date('2026-11-10'), currency: 'INR', status: 'sent', ...totals, lines: [{ description: 'Work', quantity: 1, ...line }] });

it('counts inclusive, exclusive and discounted lines once, and agrees with the ledger', async () => {
  // 1,180 including 18% (as applyTaxRules stores it): 1,000 taxable, 180 tax.
  const inclusive = await invoice('INV-1', { unitPrice: 1180, taxRate: 18, taxInclusive: true, amount: 1000, tax: 180 }, { subtotal: 1000, taxTotal: 180, total: 1180 });
  // 1,000 plus 18% with no rule: 1,000 taxable, 180 tax.
  const exclusive = await invoice('INV-2', { unitPrice: 1000, taxRate: 18, amount: 1000 }, { subtotal: 1000, taxTotal: 180, total: 1180 });
  // 2,000 less 10%, plus 18%: 1,800 taxable, 324 tax.
  const discounted = await invoice('INV-3', { unitPrice: 2000, discountPercent: 10, taxRate: 18, amount: 1800 }, { subtotal: 1800, taxTotal: 324, total: 2124 });
  for (const inv of [inclusive, exclusive, discounted]) await ledger.postInvoice(ws, String(inv._id));
  await VendorBill.create({ taskflowOrganizationId: org, number: 'BILL-1', vendorAccountId: new mongoose.Types.ObjectId(), billDate: new Date('2026-11-12'), currency: 'INR', status: 'approved', subtotal: 500, taxTotal: 90, total: 590, lines: [{ description: 'Hosting', quantity: 1, unitPrice: 500, taxRate: 18, amount: 590 }] });

  const s = await ledger.taxSummary(ws, '2026-11-01', '2026-11-30T23:59:59Z');
  expect(s.rows).toEqual([{ rate: 18, taxableSales: 3800, outputTax: 684, taxablePurchases: 500, inputTax: 90 }]);
  expect(s.outputTax).toBe(684);
  expect(s.netPayable).toBe(594);
  expect(s.unconverted).toEqual([]);

  // The same as the invoices' own tax totals and the credit to tax payable in the ledger.
  const invoices = await BillingInvoice.find({ taskflowOrganizationId: org }).lean();
  expect(invoices.reduce((t, i) => t + i.taxTotal, 0)).toBe(684);
  const tb = await ledger.trialBalance(ws, '2026-11-30');
  expect(tb.rows.find((r) => r.code === '2100')?.credit).toBe(684);
});
