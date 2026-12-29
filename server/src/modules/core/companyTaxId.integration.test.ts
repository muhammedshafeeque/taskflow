import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { updateCompanySettings } from './core.service';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { Organization } from '../organizations/organization.model';
import { gstinCheckChar } from '../../shared/taxIds';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn(), flushAuditLogs: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = String(new mongoose.Types.ObjectId());
const newOrg = async (id: string, name: string) => Organization.create({ _id: id, name, slug: name.toLowerCase().replace(/\W+/g, '-'), createdBy: new mongoose.Types.ObjectId() });
const kerala = (body: string) => `32${body}${gstinCheckChar(`32${body}`)}`;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('the company tax ID (AUT-268)', () => {
  it('refuses a GSTIN with a typing mistake or another state, unless saved anyway', async () => {
    await newOrg(org, 'Infaz');
    await updateCompanySettings(org, { companyName: 'Infaz', country: 'India', state: 'Kerala' });
    const good = kerala('AAPFU0939F1Z');
    const typo = `${good.slice(0, 14)}${good[14] === 'A' ? 'B' : 'A'}`;
    await expect(updateCompanySettings(org, { taxId: typo })).rejects.toMatchObject({ statusCode: 400, details: { field: 'taxId', label: 'GSTIN' } });
    await expect(updateCompanySettings(org, { taxId: '27AAPFU0939F1ZV' })).rejects.toThrow(/your state's GST number is 32/);
    await updateCompanySettings(org, { taxId: good.toLowerCase() });
    expect((await CoreCompanySettings.findOne({ taskflowOrganizationId: org }).lean())?.taxId).toBe(good.toLowerCase());
    await updateCompanySettings(org, { taxId: typo, taxIdConfirmed: true });
    expect((await CoreCompanySettings.findOne({ taskflowOrganizationId: org }).lean())?.taxId).toBe(typo);
    // Sent back unchanged with the rest of the profile, a saved ID is kept without asking again.
    await updateCompanySettings(org, { companyName: 'Infaz Labs', taxId: typo });
  });

  it('accepts any text in a country without a rule', async () => {
    const other = String(new mongoose.Types.ObjectId());
    await newOrg(other, 'Tokyo Co');
    await updateCompanySettings(other, { companyName: 'Tokyo Co', country: 'Japan' });
    await updateCompanySettings(other, { taxId: 'T-1234 anything' });
    expect((await CoreCompanySettings.findOne({ taskflowOrganizationId: other }).lean())?.taxId).toBe('T-1234 anything');
  });
});
