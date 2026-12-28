/**
 * AUT-251: the quotation PDF is made on the server from the workspace's quote template; the customer's number and
 * date formats apply; the copy that was sent keeps its look; existing workspaces keep the old "no end date" wording.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../../organizations/organization.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmQuote } from '../models/crmQuote.model';
import { CrmLead } from '../models/crmLead.model';
import { BillingSettings } from '../../billing/models/billingSettings.model';
import { sendCustomerEmail } from '../../../services/email.service';
import { createQuote, sendQuote } from './quotes.service';
import { buildQuotePdf, getQuoteTemplate, LEGACY_NO_END_DATE_TEXT, previewQuotePdf, saveQuoteTemplate } from './quotePdf';
import { updateAccount } from '../accounts/accounts.service';
import { migrateQuoteTemplateIfNeeded } from '../../../migrations/migrateQuoteTemplate';
import { pdfText } from '../../billing/pdf/pdfText.testUtil';

jest.mock('../../../services/email.service', () => {
  const fns: Record<string, unknown> = {};
  return new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : (fns[String(n)] ??= jest.fn().mockResolvedValue(undefined))) });
});
jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined), notifyUsers: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';
let orgOid: mongoose.Types.ObjectId;
let accountId = '';
let leadId = '';
const user = String(new mongoose.Types.ObjectId());
const text = async (id: string) => pdfText((await buildQuotePdf(orgOid, id)).pdf).join('\n');

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  orgOid = (await Organization.create({ name: 'Northwind', slug: 'aut251', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  org = String(orgOid);
  accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme US' }))._id);
  leadId = String((await CrmLead.create({ taskflowOrganizationId: org, title: 'Website' }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const newQuote = async (extra: Record<string, unknown> = {}) =>
  String(
    ((await createQuote(org, { title: 'Rebuild', leadId, accountId, currency: 'USD', issueDate: '2026-03-04', lineItems: [{ description: 'Build', quantity: 1, unitPrice: 1234567, billingType: 'fixed' }], ...extra }, user)) as { _id: unknown })._id
  );

it('keeps the old wording for workspaces that had quotations, and none for new ones', async () => {
  const id = await newQuote();
  const fresh = new mongoose.Types.ObjectId();
  await migrateQuoteTemplateIfNeeded();
  expect((await getQuoteTemplate(orgOid)).noEndDateText).toBe(LEGACY_NO_END_DATE_TEXT);
  expect((await getQuoteTemplate(fresh)).noEndDateText).toBe('');
  expect(await text(id)).toContain(LEGACY_NO_END_DATE_TEXT);
  // Runs once: a workspace that clears it later is not given it back.
  await saveQuoteTemplate(orgOid, { noEndDateText: '' });
  await migrateQuoteTemplateIfNeeded();
  expect((await getQuoteTemplate(orgOid)).noEndDateText).toBe('');
});

it('writes numbers in the customer’s format, else the workspace’s', async () => {
  const id = await newQuote();
  expect(await text(id)).toContain('USD 1,234,567.00');
  await updateAccount(accountId, org, { documentNumberFormat: '12,34,567.89', documentDateFormat: 'YYYY-MM-DD' }, user);
  const t = await text(id);
  expect(t).toContain('USD 12,34,567.00');
  expect(t).toContain('2026-03-04');
  await expect(updateAccount(accountId, org, { documentNumberFormat: '1,23' }, user)).rejects.toThrow(/Number format/);
  await updateAccount(accountId, org, { documentNumberFormat: null, documentDateFormat: null }, user);
});

it('attaches the server PDF when sending and keeps the look it was sent with', async () => {
  await saveQuoteTemplate(orgOid, { title: 'PROPOSAL', acceptanceText: 'Sign to go ahead.' });
  const id = await newQuote({ validUntil: '2026-04-03' });
  await sendQuote(id, org, 'buyer@acme.test', { userId: user });
  const call = (sendCustomerEmail as jest.Mock).mock.calls.at(-1)!;
  const attachment = call[3][0];
  expect(attachment).toMatchObject({ contentType: 'application/pdf', encoding: 'base64' });
  expect(pdfText(Buffer.from(attachment.content, 'base64')).join('\n')).toContain('PROPOSAL');
  expect((await CrmQuote.findById(id).lean())?.sentLook).toBeTruthy();

  // The template changes later: the sent quote keeps its look, a draft takes the new one.
  await saveQuoteTemplate(orgOid, { title: 'OFFER', acceptanceText: 'Changed wording.' });
  const sent = await text(id);
  expect(sent).toContain('PROPOSAL');
  expect(sent).toContain('Sign to go ahead.');
  expect(sent).not.toContain('OFFER');
  expect(await text(await newQuote())).toContain('OFFER');
});

it('previews a template that is not saved yet, without saving it', async () => {
  const before = (await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).lean())?.quoteTemplate;
  const { pdf } = await previewQuotePdf(orgOid, { title: 'DRAFT LOOK', showAcceptance: false });
  const t = pdfText(pdf).join('\n');
  expect(t).toContain('DRAFT LOOK');
  expect(t).not.toContain('Changed wording.');
  expect((await BillingSettings.findOne({ taskflowOrganizationId: orgOid }).lean())?.quoteTemplate).toEqual(before);
});

it('opens a quote only inside its own workspace', async () => {
  const id = await newQuote();
  await expect(buildQuotePdf(new mongoose.Types.ObjectId(), id)).rejects.toThrow(/not found/);
});
