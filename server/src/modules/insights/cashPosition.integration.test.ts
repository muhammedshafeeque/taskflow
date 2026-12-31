/** AUT-353: the cash position converts every amount to the base currency, and lists currencies with no rate. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { VendorBill, BankAccount, JournalEntry } from '../ledger/ledger.models';
import { CurrencyExchangeRate } from '../core/models/currencyExchangeRate.model';
import { cashPosition } from './profitability';

jest.setTimeout(120_000);
const org = new mongoose.Types.ObjectId();
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const usdAcc = new mongoose.Types.ObjectId();
  const inrAcc = new mongoose.Types.ObjectId();
  const soon = new Date(Date.now() + 5 * 86_400_000);
  // Written straight to the collections: only the fields the cash position reads.
  await BankAccount.collection.insertMany([
    { taskflowOrganizationId: org, active: true, name: 'US bank', currency: 'USD', ledgerAccountId: usdAcc },
    { taskflowOrganizationId: org, active: true, name: 'India bank', currency: 'INR', ledgerAccountId: inrAcc },
  ]);
  await JournalEntry.collection.insertOne({ taskflowOrganizationId: org, status: 'posted', lines: [{ accountId: usdAcc, debit: 1000, credit: 0 }, { accountId: inrAcc, debit: 100_000, credit: 0 }] });
  await BillingInvoice.collection.insertMany([
    { taskflowOrganizationId: org, status: 'sent', total: 500, amountPaid: 0, currency: 'USD', dueDate: soon },
    { taskflowOrganizationId: org, status: 'sent', total: 50_000, amountPaid: 10_000, currency: 'INR', dueDate: soon },
  ]);
  await VendorBill.collection.insertMany([{ taskflowOrganizationId: org, status: 'approved', total: 20_000, amountPaid: 0, currency: 'INR', dueDate: soon }]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('leaves out and lists a currency with no rate, never adding it as base money', async () => {
  const c = await cashPosition(String(org));
  expect(c.currency).toBe('USD');
  expect(c.bankBalance).toBe(1000);
  expect(c.receivables).toBe(500);
  expect(c.payables).toBe(0);
  expect(c.currenciesWithoutRate).toEqual(['INR']);
  expect(c.receivablesByCurrency).toEqual([{ currency: 'USD', amount: 500 }, { currency: 'INR', amount: 40_000 }]);
  expect(c.payablesByCurrency).toEqual([{ currency: 'INR', amount: 20_000 }]);
});

it('converts every figure through the workspace rate once there is one', async () => {
  await CurrencyExchangeRate.create({ taskflowOrganizationId: org, currencyCode: 'INR', rateToUsd: 0.012 });
  const c = await cashPosition(String(org));
  expect(c.bankBalance).toBeCloseTo(1000 + 1200, 2);
  expect(c.receivables).toBeCloseTo(500 + 480, 2);
  expect(c.payables).toBeCloseTo(240, 2);
  expect(c.next30.expectedIn).toBeCloseTo(980, 2);
  expect(c.next30.expectedOut).toBeCloseTo(240, 2);
  expect(c.currenciesWithoutRate).toEqual([]);
});
