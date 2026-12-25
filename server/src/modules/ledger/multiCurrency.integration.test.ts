/**
 * AUT-157: the books are in the base currency. Entries keep their own currency and a base amount at the rate on their
 * day; reports add base amounts only and show entries with no rate apart; payments post realised exchange differences
 * and a revaluation posts unrealised ones (reversed the next day).
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import * as ledger from './ledger.service';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CurrencyExchangeRate } from '../core/models/currencyExchangeRate.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);
// INR base; 1 USD = 80 INR in January, 82 INR from February.
const rate = (currencyCode: string, rateToUsd: number, effectiveFrom: string) => CurrencyExchangeRate.create({ taskflowOrganizationId: org, currencyCode, rateToUsd, effectiveFrom: new Date(effectiveFrom) });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Infa', baseCurrencyCode: 'INR' });
  await ledger.applyStarterChart(ws);
  await rate('INR', 1 / 80, '2026-01-01');
  await rate('INR', 1 / 82, '2026-02-01');
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function usdInvoice(total: number, issueDate: string) {
  return BillingInvoice.create({ taskflowOrganizationId: org, accountId: new mongoose.Types.ObjectId(), number: `INV-${total}`, issueDate: new Date(issueDate), currency: 'USD', status: 'sent', total, subtotal: total, lines: [{ description: 'Work', quantity: 1, unitPrice: total }] });
}

it('reports in the base currency and keeps entries with no rate apart', async () => {
  const inv = await usdInvoice(1000, '2026-01-15');
  await ledger.postInvoice(ws, String(inv._id));
  await ledger.createJournal(ws, { date: '2026-01-20', memo: 'Local sale', lines: [{ accountId: await acct('1100'), debit: 1000 }, { accountId: await acct('4000'), credit: 1000 }] });
  await ledger.createJournal(ws, { date: '2026-01-21', memo: 'Euro sale', currency: 'EUR', lines: [{ accountId: await acct('1100'), debit: 500 }, { accountId: await acct('4000'), credit: 500 }] });

  const je = await JournalEntry.findOne({ sourceType: 'invoice' }).lean();
  expect(je).toMatchObject({ currency: 'USD', baseCurrency: 'INR', exchangeRate: 80 });
  expect(je!.lines[0]).toMatchObject({ debit: 1000, baseDebit: 80_000 });

  const tb = await ledger.trialBalance(ws, '2026-01-31');
  expect(tb.baseCurrency).toBe('INR');
  expect(tb.rows.find((r) => r.code === '1100')?.debit).toBe(81_000); // never 1,000 + 1,000 + 500
  expect(tb.unconverted).toEqual([{ currency: 'EUR', entries: 1, rows: expect.arrayContaining([expect.objectContaining({ code: '1100', debit: 500 })]) }]);
  expect(tb.warnings[0]).toMatch(/no exchange rate to INR/);

  // Once a EUR rate exists the entry is converted and joins the totals.
  await rate('EUR', 1.1, '2026-01-01');
  const after = await ledger.trialBalance(ws, '2026-01-31');
  expect(after.unconverted).toEqual([]);
  expect(after.rows.find((r) => r.code === '1100')?.debit).toBe(81_000 + 44_000);
});

it('posts the realised exchange difference when a foreign invoice is paid', async () => {
  const inv = await usdInvoice(1000, '2026-01-15');
  await ledger.postInvoice(ws, String(inv._id));
  await ledger.postPayment(ws, String(inv._id), 1000, `${inv._id}:1`, { date: new Date('2026-02-10') });
  const fx = await JournalEntry.findOne({ sourceType: 'fx_realised' }).lean();
  expect(fx).toMatchObject({ currency: 'INR' });
  const bs = await ledger.balanceSheet(ws, '2026-02-28');
  expect(bs.assets.find((r) => r.code === '1100')).toBeUndefined(); // receivable cleared in INR too
  expect(bs.assets.find((r) => r.code === '1000')?.balance).toBe(82_000);
  const pl = await ledger.profitAndLoss(ws, '2026-01-01', '2026-02-28');
  expect(pl.income.find((r) => r.code === '4900')?.balance).toBe(2000); // exchange gain
});

it('revalues what is still owed and reverses it the next day', async () => {
  const inv = await usdInvoice(1000, '2026-01-15');
  await ledger.postInvoice(ws, String(inv._id));
  const res = await ledger.revalueForeignBalances(ws, { asOf: '2026-02-28' });
  expect(res).toMatchObject({ net: 2000, baseCurrency: 'INR' });
  expect(res.items[0]).toMatchObject({ kind: 'invoice', open: 1000, booked: 80_000, now: 82_000 });
  expect((await ledger.balanceSheet(ws, '2026-02-28')).assets.find((r) => r.code === '1100')?.balance).toBe(82_000);
  expect((await ledger.balanceSheet(ws, '2026-03-01')).assets.find((r) => r.code === '1100')?.balance).toBe(80_000);
  await expect(ledger.revalueForeignBalances(ws, { asOf: '2026-02-28' })).rejects.toThrow(/already revalued/);
});
