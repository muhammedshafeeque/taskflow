import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createInvoice,
  createSubscription,
  generateSubscriptionInvoice,
  getBillingSettings,
  updateBillingSettings,
} from './billing.service';
import { BillingSubscription } from './models/billingSubscription.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { generateDueSubscriptionInvoices } from '../reminders/reminders.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const orgOid = new mongoose.Types.ObjectId();
const org = String(orgOid);
const DAY = 86_400_000;
let mongo: MongoMemoryServer;
let accountId = '';
const env = process.env.BILLING_AUTO_INVOICE;

const days = (from: Date | string, to: Date | string | undefined) => Math.round((new Date(to!).getTime() - new Date(from).getTime()) / DAY);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  delete process.env.BILLING_AUTO_INVOICE;
  await CoreCompanySettings.create({ taskflowOrganizationId: orgOid, companyName: 'Acme', baseCurrencyCode: 'INR' });
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: orgOid, name: 'Northwind' }))._id);
});
afterAll(async () => {
  if (env === undefined) delete process.env.BILLING_AUTO_INVOICE;
  else process.env.BILLING_AUTO_INVOICE = env;
  await mongoose.disconnect();
  await mongo?.stop();
});

const line = [{ description: 'Work', quantity: 1, unitPrice: 100 }];

describe('billing uses workspace settings, not built-in defaults (AUT-151)', () => {
  it('currency: the one given, else the account, else the workspace base currency', async () => {
    expect((await createInvoice(org, { accountId, lines: line }))!.currency).toBe('INR');
    await CrmAccount.updateOne({ _id: accountId }, { $set: { billingCurrency: 'EUR' } });
    expect((await createInvoice(org, { accountId, lines: line }))!.currency).toBe('EUR');
    expect((await createInvoice(org, { accountId, lines: line, currency: 'gbp' }))!.currency).toBe('GBP');
    await expect(createInvoice(org, { accountId, lines: line, currency: 'dollars' })).rejects.toMatchObject({ statusCode: 400 });
    const sub = await createSubscription(org, { accountId, name: 'Support', startDate: new Date(), amount: 50 });
    expect(sub!.currency).toBe('EUR');
  });

  it('due date: from the terms given, else the workspace default terms', async () => {
    const issueDate = '2026-12-01';
    const plain = await createInvoice(org, { accountId, lines: line, issueDate });
    expect(plain!.paymentTerms).toBe('Net 30');
    expect(days(issueDate, plain!.dueDate)).toBe(30);
    const net15 = await createInvoice(org, { accountId, lines: line, issueDate, paymentTerms: 'Net 15' });
    expect(days(issueDate, net15!.dueDate)).toBe(15);
    const dated = await createInvoice(org, { accountId, lines: line, issueDate, dueDate: '2026-12-05' });
    expect(days(issueDate, dated!.dueDate)).toBe(4);

    await updateBillingSettings(org, { defaultPaymentTermsDays: 7 });
    expect(await getBillingSettings(org)).toMatchObject({ defaultPaymentTermsDays: 7 });
    const sub = await createSubscription(org, { accountId, name: 'Support', startDate: new Date(), amount: 50 });
    const inv = await generateSubscriptionInvoice(String(sub!._id), org);
    expect(inv!.paymentTerms).toBe('Net 7');
    expect(days(inv!.issueDate, inv!.dueDate)).toBe(7);
    for (const bad of [-1, 366, 1.5, 'x']) await expect(updateBillingSettings(org, { defaultPaymentTermsDays: bad })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('automatic subscription invoices are switched on per workspace', async () => {
    const sub = await createSubscription(org, { accountId, name: 'Support', startDate: new Date(Date.now() - DAY), amount: 50 });
    expect(await generateDueSubscriptionInvoices()).toBe(0);

    await updateBillingSettings(org, { autoInvoice: true });
    expect(await getBillingSettings(org)).toMatchObject({ autoInvoice: true, autoInvoiceMode: 'draft' });
    expect(await generateDueSubscriptionInvoices()).toBe(1);
    expect((await BillingSubscription.findById(sub!._id).lean())!.nextBillingDate!.getTime()).toBeGreaterThan(Date.now());

    // The server-wide off switch wins.
    await BillingSubscription.updateOne({ _id: sub!._id }, { $set: { nextBillingDate: new Date(Date.now() - 2 * DAY) } });
    process.env.BILLING_AUTO_INVOICE = 'false';
    expect(await generateDueSubscriptionInvoices()).toBe(0);
  });

  it('a workspace that chose "off" is skipped even when the old server switch is on', async () => {
    await createSubscription(org, { accountId, name: 'Support', startDate: new Date(Date.now() - DAY), amount: 50 });
    process.env.BILLING_AUTO_INVOICE = 'true';
    await updateBillingSettings(org, { autoInvoice: false });
    expect(await generateDueSubscriptionInvoices()).toBe(0);
  });
});
