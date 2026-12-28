/**
 * AUT-249: each workspace takes payments into its own account. A webhook is checked with that account's secret,
 * only touches that workspace's invoices, and a payment in another currency is refused and reported.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../../organizations/organization.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { BillingInvoice } from '../models/billingInvoice.model';
import * as billing from '../billing.service';
import { createPaymentLink, handleAccountWebhook, paymentsStatus } from '../payments.service';
import { describePaymentAccount, savePaymentAccount } from './paymentAccounts.service';
import { PaymentAccount } from './paymentAccount.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';

jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../auth/usersWithPermission', () => ({ usersWithPermission: jest.fn().mockResolvedValue(['finance-user']) }));
jest.setTimeout(120_000);

const MANAGE = ['taskflow.billing.payments.manage'];
const userId = String(new mongoose.Types.ObjectId());
let mongo: MongoMemoryServer;
let orgA = '';
let orgB = '';
let invA = '';
let invB = '';
const fetchMock = jest.fn();

async function sentInvoice(org: string, currency: string, amount: number) {
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: `Customer ${currency}` }))._id);
  const inv = await billing.createInvoice(org, { accountId, currency, lines: [{ description: 'Work', unitPrice: amount }] }, userId);
  await BillingInvoice.updateOne({ _id: inv!._id }, { $set: { status: 'sent' } });
  return String(inv!._id);
}

const rzpBody = (invoiceId: string, workspaceId: string, currency: string | undefined, id = 'pay_1') =>
  Buffer.from(JSON.stringify({ event: 'payment_link.paid', payload: { payment_link: { entity: { notes: { invoiceId, workspaceId } } }, payment: { entity: { id, amount: 50000, ...(currency ? { currency } : {}) } } } }));
const rzpSig = (secret: string, body: Buffer) => (name: string) => (name === 'x-razorpay-signature' ? crypto.createHmac('sha256', secret).update(body).digest('hex') : undefined);
const webhookIdOf = async (org: string) => (await PaymentAccount.findOne({ taskflowOrganizationId: org, active: true }).lean())!.webhookId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  orgA = String((await Organization.create({ name: 'Alpha', slug: 'aut249a', createdBy: new mongoose.Types.ObjectId() }))._id);
  orgB = String((await Organization.create({ name: 'Beta', slug: 'aut249b', createdBy: new mongoose.Types.ObjectId() }))._id);
  invA = await sentInvoice(orgA, 'INR', 500);
  invB = await sentInvoice(orgB, 'EUR', 80);
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('saves each workspace its own account and never shows a secret back', async () => {
  await expect(savePaymentAccount(orgA, userId, [], { provider: 'razorpay', publicKey: 'rzp_test_a', secret: 'secret-a' })).rejects.toThrow(/can't change/);
  const a = await savePaymentAccount(orgA, userId, MANAGE, { provider: 'razorpay', mode: 'test', publicKey: 'rzp_test_a', secret: 'secret-a', webhookSecret: 'hook-a' });
  await savePaymentAccount(orgB, userId, MANAGE, { provider: 'stripe', mode: 'test', secret: 'sk_test_b', webhookSecret: 'whsec_b' });
  expect(a.account).toMatchObject({ provider: 'razorpay', hasSecret: true, hasWebhookSecret: true });
  const shown = JSON.stringify(await describePaymentAccount(orgA, MANAGE));
  expect(shown).not.toMatch(/secret-a|hook-a/);
  expect(await paymentsStatus(orgA)).toMatchObject({ enabled: true, provider: 'razorpay' });
  expect(await paymentsStatus(orgB)).toMatchObject({ enabled: true, provider: 'stripe' });
  // A live Stripe key in test mode is refused, so test and live keys aren't mixed up.
  await expect(savePaymentAccount(orgB, userId, MANAGE, { provider: 'stripe', mode: 'test', secret: 'sk_live_x' })).rejects.toThrow(/live key/);
});

it('makes the link with the workspace’s own keys, in the invoice’s currency', async () => {
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'plink_1', short_url: 'https://rzp.io/x' }) });
  const link = await createPaymentLink(invA, orgA);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.razorpay.com/v1/payment_links');
  expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('rzp_test_a:secret-a').toString('base64')}`);
  expect(JSON.parse(init.body)).toMatchObject({ amount: 50000, currency: 'INR' });
  expect(link).toMatchObject({ provider: 'razorpay', currency: 'INR' });
  expect(String((await BillingInvoice.findById(invA).lean())?.paymentLink?.accountId)).toBe(String((await PaymentAccount.findOne({ taskflowOrganizationId: orgA }).lean())?._id));
});

it('checks webhooks with the account’s own secret and keeps them in its workspace', async () => {
  const hookA = await webhookIdOf(orgA);
  const good = rzpBody(invA, orgA, 'INR');
  // Signed with another workspace's secret.
  await expect(handleAccountWebhook(hookA, good, rzpSig('whsec_b', good))).rejects.toThrow('Invalid signature');
  // Signed by A, but naming B's invoice.
  const cross = rzpBody(invB, orgB, 'EUR');
  expect(await handleAccountWebhook(hookA, cross, rzpSig('hook-a', cross))).toEqual({ applied: false, reason: 'other_workspace' });
  expect((await BillingInvoice.findById(invB).lean())?.amountPaid ?? 0).toBe(0);
  await expect(handleAccountWebhook('0'.repeat(32), good, rzpSig('hook-a', good))).rejects.toThrow('Unknown payment webhook');
});

it('refuses a payment in another currency or with none, and tells finance', async () => {
  const hookA = await webhookIdOf(orgA);
  for (const currency of ['USD', undefined]) {
    const body = rzpBody(invA, orgA, currency, `pay_${currency ?? 'none'}`);
    expect(await handleAccountWebhook(hookA, body, rzpSig('hook-a', body))).toEqual({ applied: false, reason: 'currency' });
  }
  expect((await BillingInvoice.findById(invA).lean())?.amountPaid ?? 0).toBe(0);
  expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: 'finance-user', eventKey: 'payment_problem' }));
});

it('applies a good payment once', async () => {
  const hookA = await webhookIdOf(orgA);
  const body = rzpBody(invA, orgA, 'INR', 'pay_ok');
  expect(await handleAccountWebhook(hookA, body, rzpSig('hook-a', body))).toEqual({ applied: true });
  expect(await handleAccountWebhook(hookA, body, rzpSig('hook-a', body))).toEqual({ applied: false, reason: 'already_applied' });
  expect((await BillingInvoice.findById(invA).lean())?.amountPaid).toBe(500);
});

it('keeps an old account’s links working after switching provider, and can be turned off', async () => {
  const oldHook = await webhookIdOf(orgA);
  await savePaymentAccount(orgA, userId, MANAGE, { provider: 'stripe', mode: 'test', secret: 'sk_test_a2', webhookSecret: 'whsec_a2' });
  expect(await webhookIdOf(orgA)).not.toBe(oldHook);
  expect(await PaymentAccount.countDocuments({ taskflowOrganizationId: orgA })).toBe(2);
  const body = rzpBody(invA, orgA, 'INR', 'pay_late');
  // The old address still verifies with the old secret (the invoice is paid, so nothing more is recorded).
  await expect(handleAccountWebhook(oldHook, body, rzpSig('hook-a', body))).resolves.toHaveProperty('applied');
  await savePaymentAccount(orgA, userId, MANAGE, { active: false });
  expect(await paymentsStatus(orgA)).toEqual({ enabled: false, provider: null });
  await expect(createPaymentLink(invA, orgA)).rejects.toThrow(/not set up/);
});
