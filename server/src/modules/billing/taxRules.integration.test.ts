/**
 * AUT-149: inclusive tax rules work the net out of the gross price; subscriptions and accounts use their chosen tax
 * rule, then the workspace default, never "whichever comes first"; a rule can have parts (CGST + SGST) that show on
 * the invoice and in the books; and an automatic invoice whose tax is unclear can't be sent until someone sets it.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { LedgerAccount, AccountsSettings, JournalEntry } from '../ledger/ledger.models';
import { BillingSubscription } from './models/billingSubscription.model';
import * as billing from './billing.service';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const userId = String(new mongoose.Types.ObjectId());

async function workspace(slug: string) {
  const org = String((await Organization.create({ name: slug, slug, createdBy: new mongoose.Types.ObjectId() }))._id);
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  return { org, accountId, oid: new mongoose.Types.ObjectId(org) };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('takes an inclusive 18% out of a price of 118 instead of adding it on top', async () => {
  const { org, accountId } = await workspace('aut149a');
  const rule = await billing.createTaxRule(org, { name: 'GST 18 incl', code: 'GST18I', rate: 18, inclusive: true });
  const inv = await billing.createInvoice(org, { accountId, lines: [{ description: 'Plan', unitPrice: 118, taxRuleId: String(rule._id) }] }, userId);
  expect(inv).toMatchObject({ subtotal: 100, taxTotal: 18, total: 118 });
  expect(inv!.lines[0]).toMatchObject({ amount: 100, tax: 18, taxInclusive: true });

  // The invoice's tax code applies the rule to lines at its rate, as the invoice form sends them.
  const byCode = await billing.createInvoice(org, { accountId, taxCode: 'GST18I', lines: [{ description: 'Plan', unitPrice: 118, taxRate: 18 }] }, userId);
  expect(byCode).toMatchObject({ subtotal: 100, taxTotal: 18, total: 118 });

  // Exclusive and plain-rate lines still add tax on top.
  const plain = await billing.createInvoice(org, { accountId, lines: [{ description: 'Plan', unitPrice: 100, taxRate: 18 }] }, userId);
  expect(plain).toMatchObject({ subtotal: 100, taxTotal: 18, total: 118 });
});

it('splits a rule into its parts on the invoice and in the books', async () => {
  const { org, accountId, oid } = await workspace('aut149b');
  await expect(billing.createTaxRule(org, { name: 'Bad', code: 'BAD', rate: 18, components: [{ name: 'CGST', rate: 9 }, { name: 'SGST', rate: 8 }] })).rejects.toThrow(/add up to 17%/);
  const rule = await billing.createTaxRule(org, { name: 'GST 18 intra-state', code: 'GST18', components: [{ name: 'CGST', rate: 9 }, { name: 'SGST', rate: 9 }] });
  expect(rule.rate).toBe(18);

  const [recv, rev, tax] = await Promise.all(
    [['1100', 'Receivable', 'asset'], ['4000', 'Revenue', 'income'], ['2100', 'Tax payable', 'liability']].map(([code, name, type]) =>
      LedgerAccount.create({ taskflowOrganizationId: oid, code, name, type })
    )
  );
  await AccountsSettings.create({ taskflowOrganizationId: oid, autoPost: true, accountMap: { receivable: recv._id, revenue: rev._id, taxPayable: tax._id } });

  const inv = await billing.createInvoice(org, { accountId, lines: [{ description: 'Build', unitPrice: 1000, taxRuleId: String(rule._id) }] }, userId);
  expect(inv).toMatchObject({ subtotal: 1000, taxTotal: 180, total: 1180 });
  expect(inv!.taxBreakdown).toEqual([{ name: 'CGST', rate: 9, amount: 90 }, { name: 'SGST', rate: 9, amount: 90 }]);

  await billing.updateInvoice(String(inv!._id), org, { status: 'sent' }, userId);
  let entry = null;
  for (let i = 0; i < 50 && !entry; i++) {
    entry = await JournalEntry.findOne({ sourceType: 'invoice', sourceId: String(inv!._id) }).lean();
    if (!entry) await new Promise((r) => setTimeout(r, 100));
  }
  const taxLines = ((entry as { lines?: { accountId: unknown; credit?: number; description?: string }[] })?.lines ?? []).filter((l) => String(l.accountId) === String(tax._id));
  expect(taxLines.map((l) => [l.description, l.credit])).toEqual([['CGST 9%', 90], ['SGST 9%', 90]]);
});

describe('subscription invoices', () => {
  it('use the subscription rule, then the account rule, then the default; and hold an unclear one back', async () => {
    const { org, accountId, oid } = await workspace('aut149c');
    const low = await billing.createTaxRule(org, { name: 'Low', code: 'LOW', rate: 5 });
    const mid = await billing.createTaxRule(org, { name: 'Mid', code: 'MID', rate: 12 });
    const high = await billing.createTaxRule(org, { name: 'High', code: 'HIGH', rate: 18 });
    const sub = await BillingSubscription.create({ taskflowOrganizationId: oid, accountId, name: 'Hosting', amount: 100, startDate: new Date(), nextBillingDate: new Date() });

    // Three rules and none chosen: no guess, and it can't be sent until a person sets the tax.
    const unclear = await billing.generateSubscriptionInvoice(String(sub._id), org, userId);
    expect(unclear).toMatchObject({ taxTotal: 0, taxNeedsReview: true });
    await expect(billing.updateInvoice(String(unclear!._id), org, { status: 'sent' }, userId)).rejects.toThrow(/Choose the tax/);
    await billing.updateInvoice(String(unclear!._id), org, { lines: [{ description: 'Hosting', unitPrice: 100, taxRuleId: String(mid._id) }] }, userId);
    await expect(billing.updateInvoice(String(unclear!._id), org, { status: 'sent' }, userId)).resolves.toMatchObject({ status: 'sent', taxTotal: 12 });

    await billing.setDefaultTaxRule(org, String(high._id), userId);
    expect((await billing.generateSubscriptionInvoice(String(sub._id), org, userId))!.taxTotal).toBe(18);

    await CrmAccount.updateOne({ _id: accountId }, { $set: { billingTaxRuleId: mid._id } });
    expect((await billing.generateSubscriptionInvoice(String(sub._id), org, userId))!.taxTotal).toBe(12);

    await billing.updateSubscription(String(sub._id), org, { taxRuleId: String(low._id) });
    expect((await billing.generateSubscriptionInvoice(String(sub._id), org, userId))!.taxTotal).toBe(5);
  });
});
