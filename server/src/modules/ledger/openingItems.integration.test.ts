/** AUT-317: opening customer and vendor balances become open items that ageing, statements and payments see. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount, VendorBill } from './ledger.models';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import * as ledger from './ledger.service';
import * as setup from './ledgerSetup.service';
import { receivablesAgeing } from '../billing/invoiceList.service';
import { payablesAgeing } from './payablesExtra.service';
import { recordPayment, updateInvoice } from '../billing/billing.service';
import { payBill } from './payables.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const userId = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;

const balanceOf = async (code: string) => {
  const a = (await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!;
  const entries = await JournalEntry.find({ taskflowOrganizationId: org, status: 'posted', 'lines.accountId': a._id }).lean();
  let dr = 0;
  for (const e of entries) for (const l of e.lines) if (String(l.accountId) === String(a._id)) dr += (l.debit ?? 0) - (l.credit ?? 0);
  return Math.round(dr * 100) / 100;
};
const arTotal = async () => {
  const r = (await receivablesAgeing(ws)) as unknown as { totals: Array<{ total: number }> };
  return r.totals.reduce((t, x) => t + x.total, 0);
};
const apTotal = async () => {
  const r = (await payablesAgeing(ws)) as unknown as { rows: Array<{ total: number }> };
  return r.rows.reduce((t, x) => t + x.total, 0);
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await Promise.all([JournalEntry.syncIndexes(), BillingInvoice.syncIndexes(), VendorBill.syncIndexes()]);
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const lines = [
  { code: '1000', debit: 8000 },
  { code: '1100', debit: 3000 },
  { code: '2000', credit: 1000 },
  { code: '3000', credit: 10000 },
];

it('makes open items that match the receivable and payable, can be paid, and only change in Opening balances', async () => {
  const acme = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', type: 'client' });
  const beta = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Beta', type: 'client' });
  const paper = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Paper Co', type: 'vendor' });
  const input = {
    date: '2026-04-01',
    lines,
    customers: [
      { crmAccountId: String(acme._id), amount: 2000, reference: 'OLD-7', dueDate: '2026-04-15' },
      { crmAccountId: String(beta._id), amount: 1000 },
    ],
    vendors: [{ crmAccountId: String(paper._id), amount: 1000, reference: 'P-9' }],
  };
  await setup.saveOpeningBalances(ws, input, userId);

  const invoices = await BillingInvoice.find({ taskflowOrganizationId: org }).sort({ number: 1 }).lean();
  expect(invoices.map((i) => [i.number, i.status, i.total, i.poNumber, i.openingBalance])).toEqual([
    ['OB-20260401-001', 'sent', 2000, 'OLD-7', true],
    ['OB-20260401-002', 'sent', 1000, undefined, true],
  ]);
  expect(invoices[0].dueDate!.toISOString().slice(0, 10)).toBe('2026-04-15');
  const bills = await VendorBill.find({ taskflowOrganizationId: org }).lean();
  expect(bills.map((b) => [b.status, b.total, b.vendorBillRef, b.openingBalance])).toEqual([['approved', 1000, 'P-9', true]]);
  // Nothing posted twice: only the opening entry is in the books.
  expect(await JournalEntry.countDocuments({ taskflowOrganizationId: org, sourceType: { $in: ['invoice', 'bill'] } })).toBe(0);
  expect(await arTotal()).toBe(await balanceOf('1100'));
  expect(await apTotal()).toBe(-(await balanceOf('2000')));

  // Paid like any invoice and bill; ageing still matches the accounts.
  await recordPayment(String(invoices[0]._id), ws, { amount: 500 } as never, undefined, userId);
  await payBill(ws, String(bills[0]._id), { amount: 400 } as never, undefined, { userId, awaitPosting: true });
  expect(await balanceOf('1100')).toBe(2500);
  expect(await arTotal()).toBe(2500);
  expect(await apTotal()).toBe(600);
  expect(-(await balanceOf('2000'))).toBe(600);

  // The amount is changed in Opening balances, not on the invoice.
  await expect(updateInvoice(String(invoices[1]._id), ws, { lines: [{ description: 'x', quantity: 1, unitPrice: 5 }] }, userId)).rejects.toThrow(/opening balance/);
  await updateInvoice(String(invoices[1]._id), ws, { dueDate: '2026-05-01' }, userId);

  // A paid item can't be changed or dropped; unpaid ones are replaced.
  await expect(setup.saveOpeningBalances(ws, { ...input, customers: [{ crmAccountId: String(acme._id), amount: 3000, reference: 'OLD-7' }] }, userId)).rejects.toThrow(/OB-20260401-001.*Acme/);
  await setup.saveOpeningBalances(
    ws,
    { ...input, lines: [{ code: '1000', debit: 8500 }, { code: '1100', debit: 2500 }, { code: '2000', credit: 1000 }, { code: '3000', credit: 10000 }], customers: [input.customers[0], { crmAccountId: String(beta._id), amount: 500 }] },
    userId
  );
  const after = await BillingInvoice.find({ taskflowOrganizationId: org }).sort({ number: 1 }).lean();
  expect(after.map((i) => [i.number, i.total, i.amountPaid])).toEqual([
    ['OB-20260401-001', 2000, 500],
    ['OB-20260401-002', 500, 0],
  ]);
  expect(await arTotal()).toBe(await balanceOf('1100'));
});
