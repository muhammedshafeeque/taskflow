/**
 * AUT-167: cash flow statement, profit and loss by project, comparisons, budget vs actual, and CSV and PDF export.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import { LedgerBudget } from './ledgerBudget.model';
import * as ledger from './ledger.service';
import * as reports from './ledgerReports.service';
import { pdfText } from '../billing/pdf/pdfText.testUtil';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
const userId = String(new mongoose.Types.ObjectId());
const project = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);
const post = async (date: string, dr: string, cr: string, amount: number, onProject?: 'dr' | 'cr') =>
  ledger.createJournal(
    ws,
    {
      date,
      memo: `${dr}/${cr}`,
      lines: [
        { accountId: await acct(dr), debit: amount, ...(onProject === 'dr' ? { projectId: project } : {}) },
        { accountId: await acct(cr), credit: amount, ...(onProject === 'cr' ? { projectId: project } : {}) },
      ],
    },
    userId
  );

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await Promise.all([JournalEntry.syncIndexes(), LedgerBudget.syncIndexes()]);
  await ledger.applyStarterChart(ws);
  await ledger.saveAccount(ws, { code: '1500', name: 'Equipment', type: 'asset', cashFlowGroup: 'investing' });
  await post('2026-01-05', '1000', '3000', 10000); // owner puts money in
  await post('2026-02-01', '1100', '4000', 5000, 'cr'); // sale on credit, for the project
  await post('2026-02-10', '1000', '1100', 3000); // the customer pays part
  await post('2026-02-15', '1500', '1000', 2000); // equipment bought
  await post('2026-02-20', '5100', '2000', 1200, 'dr'); // a cost for the project, not yet paid
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('cash flow statement (indirect method)', () => {
  it('turns the profit and balance sheet changes into cash, and matches the bank', async () => {
    const r = await reports.cashFlowStatement(ws, '2026-02-01', '2026-02-28');
    expect(r.netProfit).toBe(3800);
    expect(r.operating.adjustments.map((a) => [a.code, a.amount])).toEqual([
      ['1100', -2000], // more receivables: cash not yet in
      ['2000', 1200], // more payables: cash not yet out
    ]);
    expect(r.operating.total).toBe(3000);
    expect(r.investing).toEqual({ rows: [expect.objectContaining({ code: '1500', amount: -2000 })], total: -2000 });
    expect(r.financing.total).toBe(0);
    expect(r).toMatchObject({ netChange: 1000, cashOpening: 10000, cashClosing: 11000, actualChange: 1000, reconciles: true });

    // January: the owner's money is financing.
    const jan = await reports.cashFlowStatement(ws, '2026-01-01', '2026-01-31');
    expect(jan.financing).toEqual({ rows: [expect.objectContaining({ code: '3000', amount: 10000 })], total: 10000 });
    expect(jan.reconciles).toBe(true);
  });

  it('only takes a known cash flow group', async () => {
    await expect(ledger.saveAccount(ws, { code: '1600', name: 'Odd', type: 'asset', cashFlowGroup: 'elsewhere' })).rejects.toThrow(/Cash flow group/);
  });
});

describe('profit and loss by project', () => {
  it('shows the project on its own, and every project with what is on none', async () => {
    const one = await reports.profitAndLossForProject(ws, project, '2026-01-01', '2026-12-31');
    expect(one).toMatchObject({ totalIncome: 5000, totalExpense: 1200, netProfit: 3800 });
    const all = await reports.profitAndLossByProject(ws, '2026-01-01', '2026-12-31');
    expect(all.rows).toEqual([expect.objectContaining({ projectId: project, income: 5000, expense: 1200, netProfit: 3800 })]);
    expect(all.noProject).toEqual({ income: 0, expense: 0, netProfit: 0 });
    await expect(reports.profitAndLossForProject(ws, 'nope')).rejects.toThrow(/Invalid project/);
  });
});

describe('comparisons', () => {
  it('compares a period with the one before and with the year before', () => {
    const feb = { start: new Date('2026-02-01T00:00:00Z'), end: new Date('2026-02-28T23:59:59.999Z') };
    const before = reports.comparisonRange(feb.start, feb.end, 'previous_period');
    expect([before.start.toISOString().slice(0, 10), before.end.toISOString().slice(0, 10)]).toEqual(['2026-01-04', '2026-01-31']);
    const lastYear = reports.comparisonRange(new Date('2028-02-29T00:00:00Z'), new Date('2028-02-29T23:59:59.999Z'), 'previous_year');
    expect(lastYear.start.toISOString().slice(0, 10)).toBe('2027-02-28');
  });

  it('puts each account next to the earlier figure with the change', async () => {
    const r = await reports.compareReport(ws, 'profit-loss', { from: '2026-02-01', to: '2026-02-28', compare: 'previous_period' });
    expect(r.rows.find((x) => x.code === '4000')).toMatchObject({ current: 5000, previous: 0, change: 5000, changePercent: null });
    expect(r.totals.find((t) => t.key === 'netProfit')).toMatchObject({ current: 3800, previous: 0 });

    const bs = await reports.compareReport(ws, 'balance-sheet', { to: '2026-02-28' });
    expect(bs.previous.to).toBe('2026-01-31');
    expect(bs.rows.find((x) => x.code === '1000')).toMatchObject({ current: 11000, previous: 10000, change: 1000, changePercent: 10 });
    await expect(reports.compareReport(ws, 'tax', {})).rejects.toThrow(/Compare/);
  });
});

describe('budgets', () => {
  it('saves budgets by month, removes an emptied one, and compares them with the books', async () => {
    const revenue = await acct('4000');
    const costs = await acct('5100');
    await reports.saveBudgets(ws, [
      { accountId: revenue, month: '2026-02', amount: 6000 },
      { accountId: costs, month: '2026-02', amount: 1000 },
      { accountId: costs, month: '2026-03', amount: 500 },
    ], userId);
    await reports.saveBudgets(ws, [{ accountId: costs, month: '2026-03', amount: '' }]);
    expect((await reports.listBudgets(ws, { from: '2026-01', to: '2026-03' })).rows).toHaveLength(2);

    const r = await reports.budgetVsActual(ws, { from: '2026-02', to: '2026-02' });
    expect(r.rows.find((x) => x.code === '4000')).toMatchObject({ budget: 6000, actual: 5000, variance: -1000, favourable: false });
    expect(r.rows.find((x) => x.code === '5100')).toMatchObject({ budget: 1000, actual: 1200, variance: 200, variancePercent: 20, favourable: false });
    expect(r.totals.netProfit).toEqual({ budget: 5000, actual: 3800 });

    await expect(reports.saveBudgets(ws, [{ accountId: costs, month: '2026-13', amount: 1 }])).rejects.toThrow(/YYYY-MM/);
    await expect(reports.saveBudgets(ws, [{ accountId: costs, month: '2026-02', amount: -5 }])).rejects.toThrow(/0 or more/);
    await expect(reports.saveBudgets(ws, [{ accountId: String(new mongoose.Types.ObjectId()), month: '2026-02', amount: 5 }])).rejects.toThrow(/Unknown account/);
    await expect(reports.budgetVsActual(ws, { from: '2026-01', to: '2029-12' })).rejects.toThrow(/36 months/);
  });
});

describe('export', () => {
  it('exports any report as CSV and as a PDF', async () => {
    const csv = await reports.exportReport(ws, 'cash-flow', { from: '2026-02-01', to: '2026-02-28', format: 'csv' }, userId);
    expect(csv.contentType).toMatch(/text\/csv/);
    const text = csv.body.toString('utf8');
    expect(text).toContain('Cash flow statement');
    expect(text).toContain('Net change in cash,1000');

    const pdf = await reports.exportReport(ws, 'profit-loss-by-project', { from: '2026-01-01', to: '2026-12-31', format: 'pdf' }, userId);
    expect(pdf.contentType).toBe('application/pdf');
    const pages = pdfText(pdf.body);
    expect(pages[0]).toContain('Profit and loss by project');
    expect(pages[0]).toContain('3,800.00');
    expect(pages[0]).toContain('Page 1 of 1');

    for (const report of ['profit-loss', 'balance-sheet', 'trial-balance', 'budget-vs-actual', 'compare-profit-loss']) {
      const q = report === 'budget-vs-actual' ? { from: '2026-02', to: '2026-02' } : { from: '2026-02-01', to: '2026-02-28' };
      expect((await reports.exportReport(ws, report, { ...q, format: 'pdf' })).body.length).toBeGreaterThan(500);
    }
    expect((await reports.exportReport(ws, 'profit-loss', { projectId: project, format: 'csv' })).body.toString()).toContain('Net profit');
    await expect(reports.exportReport(ws, 'nope', {})).rejects.toThrow(/Unknown report/);
  });

  it('keeps formula-looking text from running in a spreadsheet', () => {
    const csv = reports.tableToCsv({ title: 'T', period: 'P', currency: '', columns: ['a', 'b'], numeric: [false, true], rows: [['=HYPERLINK("x")', -5]] });
    expect(csv).toContain(`"'=HYPERLINK(""x"")",-5`);
  });
});
