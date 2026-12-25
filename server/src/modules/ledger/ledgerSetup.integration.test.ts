/**
 * AUT-168: opening balances posted as one entry on the go-live date, with CSV import and customer and vendor
 * balances; journals that repeat monthly or quarterly, as posted entries or drafts, with accruals reversed the next month.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import { RecurringJournal } from './ledgerSetup.models';
import { CrmAccount } from '../crm/models/crmAccount.model';
import * as ledger from './ledger.service';
import * as setup from './ledgerSetup.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const userId = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);
const day = (d: Date) => d.toISOString().slice(0, 10);
const posted = (sourceType: string) => JournalEntry.find({ taskflowOrganizationId: org, sourceType, status: 'posted' }).sort({ date: 1 }).lean();

beforeAll(async () => {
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

describe('opening balances', () => {
  const lines = [
    { code: '1000', debit: 8000 },
    { code: '1100', debit: 3000 },
    { code: '2000', credit: 1000 },
    { code: '3000', credit: 10000 },
  ];

  it('reads a CSV, posts one entry on the go-live date, and replaces it when saved again', async () => {
    const csv = '\uFEFFCode,Account,Debit,Credit\n1000,Bank,"8,000.00",\n1100,Receivable,3000,\n2000,Payable,,1000\n3000,Equity,,10000\n9999,Nothing,5,\n';
    const preview = await setup.importOpeningCsv(ws, csv);
    expect(preview).toMatchObject({ totalDebit: 11000, totalCredit: 11000, balanced: true });
    expect(preview.lines.map((l) => l.code)).toEqual(['1000', '1100', '2000', '3000']);
    expect(preview.errors).toEqual(['Row 6: no account with code 9999']);
    // A balance column, negative for credits.
    const signed = await setup.importOpeningCsv(ws, 'code,balance\n1000,500\n3000,(500)');
    expect(signed.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([['1000', 500, 0], ['3000', 0, 500]]);

    const saved = await setup.saveOpeningBalances(ws, { date: '2026-04-01', lines: preview.lines }, userId);
    expect(saved.date).toBe('2026-04-01');
    const [entry] = await posted('opening_balance');
    expect(day(entry.date)).toBe('2026-04-01');
    expect(entry.lines).toHaveLength(4);
    const bs = await ledger.balanceSheet(ws, '2026-04-30');
    expect(bs.totalAssets).toBe(11000);

    // Only the opening screen changes it.
    await expect(ledger.voidJournal(ws, String(entry._id), { reason: 'Wrong' }, userId)).rejects.toThrow(/opening balances/);

    await setup.saveOpeningBalances(ws, { date: '2026-04-01', lines: [{ code: '1000', debit: 9000 }, { code: '3000', credit: 9000 }] }, userId);
    const now = await posted('opening_balance');
    expect(now).toHaveLength(1);
    expect((await ledger.balanceSheet(ws, '2026-04-30')).totalAssets).toBe(9000);
  });

  it('checks the entry balances, comes before everything else, and stays out of a closed period', async () => {
    await expect(setup.saveOpeningBalances(ws, { date: '2026-04-01', lines: [{ code: '1000', debit: 10 }, { code: '3000', credit: 9 }] })).rejects.toThrow(/must equal credits/);
    await expect(setup.saveOpeningBalances(ws, { lines })).rejects.toThrow(/go-live date/);
    await ledger.createJournal(ws, { date: '2026-03-15', memo: 'Earlier', lines: [{ accountId: await acct('5100'), debit: 5 }, { accountId: await acct('1000'), credit: 5 }] }, userId);
    await expect(setup.saveOpeningBalances(ws, { date: '2026-04-01', lines })).rejects.toThrow(/before the go-live date/);
    await ledger.setPeriodLock(ws, { closedThrough: '2026-03-31' }, userId);
    await expect(setup.saveOpeningBalances(ws, { date: '2026-03-01', lines })).rejects.toThrow(/closed through/);
  });

  it('lists who owes the opening receivable and payable, and their totals must match', async () => {
    const customer = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', type: 'client' });
    const vendor = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Paper Co', type: 'vendor' });
    await expect(
      setup.saveOpeningBalances(ws, { date: '2026-04-01', lines, customers: [{ crmAccountId: String(customer._id), amount: 2500 }] })
    ).rejects.toThrow(/add up to 2500, but the receivable account's opening balance is 3000/);
    const saved = await setup.saveOpeningBalances(ws, {
      date: '2026-04-01',
      lines,
      customers: [{ crmAccountId: String(customer._id), amount: 3000, reference: 'INV-OLD-7' }],
      vendors: [{ crmAccountId: String(vendor._id), amount: 1000 }],
    });
    expect(saved.customers).toEqual([expect.objectContaining({ amount: 3000, reference: 'INV-OLD-7' })]);
    expect(saved.vendors).toHaveLength(1);
    await expect(setup.saveOpeningBalances(ws, { date: '2026-04-01', lines, vendors: [{ crmAccountId: String(new mongoose.Types.ObjectId()), amount: 1000 }] })).rejects.toThrow(/Unknown account/);
  });
});

describe('repeating journals', () => {
  const rent = async (extra: Record<string, unknown> = {}) =>
    setup.saveRecurring(
      ws,
      {
        name: 'Office rent',
        memo: 'Monthly rent',
        frequency: 'monthly',
        startDate: '2026-01-31',
        lines: [{ code: '5100', debit: 1000 }, { code: '1000', credit: 1000 }],
        ...extra,
      },
      userId
    );

  it('posts each month on its day (or the month end), catches up, and stops after the end date', async () => {
    const r = await rent({ endDate: '2026-04-30' });
    expect(r!.dayOfMonth).toBe(31);
    expect(setup.addMonths(new Date('2026-01-31T00:00:00Z'), 1, 31).toISOString().slice(0, 10)).toBe('2026-02-28');

    expect(await setup.runRecurringJournals(new Date('2026-03-05T00:00:00Z'))).toBe(2);
    expect((await posted('recurring_journal')).map((e) => day(e.date))).toEqual(['2026-01-31', '2026-02-28']);
    // Running again at the same moment posts nothing twice.
    expect(await setup.runRecurringJournals(new Date('2026-03-05T00:00:00Z'))).toBe(0);

    expect(await setup.runRecurringJournals(new Date('2026-12-01T00:00:00Z'))).toBe(2);
    expect((await posted('recurring_journal')).map((e) => day(e.date))).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
    const done = await RecurringJournal.findById(r!._id).lean();
    expect(done).toMatchObject({ active: false, nextRunDate: null });
    expect(done!.runs.map((x) => x.status)).toEqual(['posted', 'posted', 'posted', 'posted']);
  });

  it('reverses an accrual on the first of the next month, and voids both with a reason', async () => {
    const r = await rent({ name: 'Accrued audit fee', memo: 'Audit fee accrual', startDate: '2026-03-31', frequency: 'quarterly', reverseNextMonth: true, lines: [{ code: '5100', debit: 600 }, { code: '2000', credit: 600 }] });
    await setup.runRecurringJournals(new Date('2026-07-01T00:00:00Z'));
    expect((await posted('recurring_journal')).map((e) => day(e.date))).toEqual(['2026-03-31', '2026-06-30']);
    const reversals = await posted('accrual_reversal');
    expect(reversals.map((e) => day(e.date))).toEqual(['2026-04-01', '2026-07-01']);
    expect(reversals[0].lines.find((l) => l.debit)).toMatchObject({ debit: 600 });
    // March's profit shows the accrual; by the end of April it is gone again.
    expect((await ledger.profitAndLoss(ws, '2026-03-01', '2026-03-31')).totalExpense).toBe(600);
    expect((await ledger.profitAndLoss(ws, '2026-03-01', '2026-04-30')).totalExpense).toBe(0);

    await expect(setup.voidRun(ws, String(r!._id), '2026-06-30', '')).rejects.toThrow(/reason/);
    await setup.voidRun(ws, String(r!._id), '2026-06-30', 'Fee was not charged');
    expect((await posted('recurring_journal')).map((e) => day(e.date))).toEqual(['2026-03-31']);
    expect((await posted('accrual_reversal')).map((e) => day(e.date))).toEqual(['2026-04-01']);
    expect((await RecurringJournal.findById(r!._id).lean())!.runs.map((x) => x.status)).toEqual(['posted', 'voided']);
  });

  it('leaves due entries waiting as drafts until someone posts them', async () => {
    const r = await rent({ mode: 'draft', startDate: '2026-05-01' });
    expect(await setup.runRecurringJournals(new Date('2026-06-10T00:00:00Z'))).toBe(2);
    expect(await posted('recurring_journal')).toHaveLength(0);
    let doc = await RecurringJournal.findById(r!._id).lean();
    expect(doc!.pending.map((p) => day(p.date))).toEqual(['2026-05-01', '2026-06-01']);
    await setup.postPending(ws, String(r!._id), '2026-05-01', userId);
    doc = await RecurringJournal.findById(r!._id).lean();
    expect(doc!.pending.map((p) => day(p.date))).toEqual(['2026-06-01']);
    expect((await posted('recurring_journal')).map((e) => day(e.date))).toEqual(['2026-05-01']);
    await expect(setup.postPending(ws, String(r!._id), '2026-05-01', userId)).rejects.toThrow(/No entry is waiting/);
  });

  it('checks what it is given', async () => {
    await expect(rent({ frequency: 'weekly' })).rejects.toThrow(/monthly or quarterly/);
    await expect(rent({ lines: [{ code: '5100', debit: 10 }, { code: '1000', credit: 5 }] })).rejects.toThrow(/must equal credits/);
    await expect(rent({ endDate: '2025-12-31' })).rejects.toThrow(/before the first entry/);
    await expect(rent({ lines: [{ code: '0000', debit: 10 }, { code: '1000', credit: 10 }] })).rejects.toThrow(/unknown account/);
    const r = await rent();
    const off = await setup.saveRecurring(ws, { active: false }, userId, String(r!._id));
    expect(off!.active).toBe(false);
    expect(await setup.runRecurringJournals(new Date('2026-12-01T00:00:00Z'))).toBe(0);
  });
});
