import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { BillingTaxRule } from './models/billingTaxRule.model';
import { BillingInvoice } from './models/billingInvoice.model';
import * as billing from './billing.service';
import { addStandardTaxes, STANDARD_TAXES, standardTaxesFor } from './standardTaxes';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, n) => (n === '__esModule' ? true : n === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const userId = String(new mongoose.Types.ObjectId());

async function workspace(slug: string, countryCode: string) {
  const org = String((await Organization.create({ name: slug, slug, createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.collection.insertOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(org), countryCode });
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme' }))._id);
  return { org, accountId };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('standard taxes (AUT-267)', () => {
  it('every starter rate names its official page and the day it was checked', () => {
    expect(STANDARD_TAXES.length).toBeGreaterThan(5);
    for (const t of STANDARD_TAXES) {
      expect(t.source).toMatch(/^https:\/\//);
      expect(t.checkedOn).toMatch(/^\d{4}-\d\d-\d\d$/);
    }
  });

  it('offers a UAE company its 5% VAT, not 18%, and adds it in one step with its source', async () => {
    const { org } = await workspace('uae-co', 'AE');
    const offer = await standardTaxesFor(org);
    expect(offer.country).toBe('AE');
    expect(offer.rules.map((r) => r.rate)).toEqual([5]);
    expect(await addStandardTaxes(org, ['ae_vat_5'])).toEqual({ added: ['VAT5'], skipped: [] });
    const rule = await BillingTaxRule.findOne({ taskflowOrganizationId: org }).lean();
    expect(rule).toMatchObject({ code: 'VAT5', rate: 5, standardKey: 'ae_vat_5', checkedOn: expect.any(String), sourceUrl: expect.stringContaining('u.ae') });
    expect(rule?.validFrom?.toISOString().slice(0, 10)).toBe('2018-01-01');
    expect(rule?.notes).toContain('Check with your accountant');
    // Adding again changes nothing; another country's rule isn't offered.
    expect(await addStandardTaxes(org, ['ae_vat_5'])).toEqual({ added: [], skipped: ['VAT5'] });
    expect((await standardTaxesFor(org)).rules[0].added).toBe(true);
    await expect(addStandardTaxes(org, ['in_gst_18'])).rejects.toMatchObject({ statusCode: 400 });
  });

  it('adds Indian GST with its CGST and SGST parts', async () => {
    const { org } = await workspace('in-co', 'IN');
    await addStandardTaxes(org, ['in_gst_18', 'in_igst_18']);
    expect(await BillingTaxRule.findOne({ taskflowOrganizationId: org, code: 'GST18' }).lean()).toMatchObject({ rate: 18, components: [{ name: 'CGST', rate: 9 }, { name: 'SGST', rate: 9 }] });
  });

  it('keeps an invoice’s rate when the rule changes, and dates decide which rule a new invoice takes', async () => {
    const { org, accountId } = await workspace('dates-co', 'GB');
    await expect(billing.createTaxRule(org, { name: 'No rate', code: 'NONE', rate: '' })).rejects.toThrow(/Enter the tax rate/);
    const rule = await billing.createTaxRule(org, { name: 'VAT 20%', code: 'VAT20', rate: 20 });
    const inv = await billing.createInvoice(org, { accountId, lines: [{ description: 'Work', unitPrice: 100, taxRuleId: String(rule._id) }] }, userId);
    await billing.updateInvoice(String(inv!._id), org, { status: 'sent' }, userId);
    await billing.updateTaxRule(String(rule._id), org, { rate: 25 });
    const after = await BillingInvoice.findById(inv!._id).lean();
    expect(after).toMatchObject({ taxTotal: 20, total: 120 });
    expect(after!.lines[0]).toMatchObject({ taxRate: 20 });

    await expect(billing.updateTaxRule(String(rule._id), org, { validFrom: '2026-01-01', validTo: '2025-01-01' })).rejects.toThrow(/on or after/);
    // An ended rule isn't picked for a new invoice made without one.
    await billing.updateTaxRule(String(rule._id), org, { validTo: '2020-12-31' });
    expect((await billing.chooseTaxRule(new mongoose.Types.ObjectId(org), {})).rule).toBeNull();
    expect(billing.taxRuleAppliesOn({ validFrom: new Date('2025-01-01'), validTo: null }, new Date('2026-06-01'))).toBe(true);
    expect(billing.taxRuleAppliesOn({ validFrom: new Date('2027-01-01') }, new Date('2026-06-01'))).toBe(false);
  });
});
