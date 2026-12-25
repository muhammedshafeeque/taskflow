/**
 * AUT-166: bill payments on their own day from a chosen bank with fees, payment runs approved by someone else, vendor
 * credits applied to bills, and the payables ageing report.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { BankAccount, JournalEntry, LedgerAccount, PaymentRun, VendorBankAccount, VendorBill } from './ledger.models';
import * as ledger from './ledger.service';
import * as payables from './payables.service';
import * as extra from './payablesExtra.service';
import { CrmAccount } from '../crm/models/crmAccount.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const maker = String(new mongoose.Types.ObjectId());
const approver = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);

beforeAll(async () => {
  process.env.SECRET_ENCRYPTION_KEY = process.env.SECRET_ENCRYPTION_KEY || 'a'.repeat(64);
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function setup() {
  const vendor = (await CrmAccount.create([{ taskflowOrganizationId: org, name: 'Acme Hosting' }] as never))[0] as unknown as { _id: mongoose.Types.ObjectId };
  const bank = await BankAccount.create({ taskflowOrganizationId: org, name: 'Ops', ledgerAccountId: await acct('1000'), currency: 'USD' });
  const bill = async (number: string, total: number, due: string) =>
    VendorBill.create({ taskflowOrganizationId: org, number, vendorAccountId: vendor._id, billDate: new Date('2026-09-01'), dueDate: new Date(due), currency: 'USD', total, lines: [{ description: 'Hosting', amount: total }], status: 'approved' });
  return { vendor, bank, bill };
}

it('records a payment on its own day from the chosen bank, with fees', async () => {
  const { bank, bill } = await setup();
  const b = await bill('BILL-1', 1000, '2026-09-30');
  await ledger.postBill(ws, String(b._id));
  await expect(payables.payBill(ws, String(b._id), { amount: 1200 }, undefined, { userId: maker })).rejects.toThrow(/Only 1000 is still owed/);
  const paid = await payables.payBill(ws, String(b._id), { amount: 1000, date: '2026-10-02', method: 'cheque', bankAccountId: String(bank._id), reference: 'CHQ 4411', fees: 5 }, undefined, { userId: maker, awaitPosting: true });
  expect(paid).toMatchObject({ status: 'paid', amountPaid: 1000 });
  expect(paid.payments[0]).toMatchObject({ method: 'cheque', reference: 'CHQ 4411', fees: 5 });
  const je = await JournalEntry.findOne({ sourceType: 'bill_payment' }).lean();
  expect(je!.date.toISOString().slice(0, 10)).toBe('2026-10-02');
  const bankLine = je!.lines.find((l) => String(l.accountId) === String(bank.ledgerAccountId));
  expect(bankLine?.credit).toBe(1005);
});

it('runs due bills: approved by someone else, a bank file, then each bill paid', async () => {
  const { vendor, bank, bill } = await setup();
  await bill('BILL-2', 300, '2026-10-01');
  await bill('BILL-3', 200, '2026-12-31');
  const run = await extra.createPaymentRun(ws, { bankAccountId: String(bank._id), payDate: '2026-10-05' }, { userId: maker });
  expect(run.items.map((i) => i.number)).toEqual(['BILL-2']); // BILL-3 is not due yet
  await extra.movePaymentRun(ws, String(run._id), 'pending_approval', { userId: maker });
  await expect(extra.movePaymentRun(ws, String(run._id), 'approved', { userId: maker })).rejects.toThrow(/Someone other/);
  await extra.movePaymentRun(ws, String(run._id), 'approved', { userId: approver });
  await expect(extra.paymentRunFile(ws, String(run._id), {}, { userId: maker })).rejects.toThrow(/Add bank details for Acme Hosting/);
  await extra.setVendorBank(ws, String(vendor._id), { accountName: 'Acme Hosting LLC', accountNumber: '12345678', routingType: 'other' }, maker);
  const file = await extra.paymentRunFile(ws, String(run._id), {}, { userId: maker });
  expect(file.content).toContain('12345678');
  expect(file.content).toContain('300.00');
  const done = await extra.markPaymentRunPaid(ws, String(run._id), {}, { userId: maker });
  expect(done.status).toBe('paid');
  expect(await VendorBill.findOne({ number: 'BILL-2' }).lean()).toMatchObject({ status: 'paid' });
  expect(await VendorBankAccount.countDocuments()).toBe(1);
  expect((await PaymentRun.findById(run._id).lean())!.results[0]).toMatchObject({ ok: true });
});

it('applies a vendor credit to a bill and ages what is left', async () => {
  const { vendor, bill } = await setup();
  const b = await bill('BILL-4', 500, '2026-10-01');
  const credit = await extra.createVendorCredit(ws, { vendorAccountId: String(vendor._id), amount: 120, currency: 'USD', date: '2026-10-03', reason: 'Outage refund' }, maker);
  const { bill: after } = await extra.applyVendorCredit(ws, String(credit._id), { billId: String(b._id) }, maker);
  expect(after).toMatchObject({ amountCredited: 120, status: 'approved' });
  await expect(payables.payBill(ws, String(b._id), { amount: 500 }, undefined, { userId: maker })).rejects.toThrow(/Only 380 is still owed/);
  const ageing = await extra.payablesAgeing(ws, { asOf: '2026-11-15' });
  expect(ageing.rows[0]).toMatchObject({ vendor: 'Acme Hosting', currency: 'USD', total: 380, '31-60': 380 });
  // Before the credit was applied, all of it was owed.
  expect((await extra.payablesAgeing(ws, { asOf: '2026-10-02' })).rows[0].total).toBe(500);
});
