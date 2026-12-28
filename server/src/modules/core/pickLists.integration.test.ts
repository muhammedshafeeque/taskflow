import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { checkPickValue, mergePickOption, pickListOptions, savePickList } from './pickLists';
import '../crm/crmPickLists';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmLeadAssignment } from '../crm/leads/leadAssignment';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const user = String(new mongoose.Types.ObjectId());
const CRM = ['taskflow.crm.settings.manage'];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const editorList = async (list: string) => (await pickListOptions(ws, list)).map((o) => ({ key: o.key, label: o.label, active: o.active }));

describe('editable pick lists (AUT-245)', () => {
  it('adds, renames and switches off options, keeping the keys', async () => {
    const opts = await editorList('crm.lead_source');
    opts.find((o) => o.key === 'linkedin')!.label = 'LinkedIn ads';
    opts.find((o) => o.key === 'rfp')!.active = false;
    await savePickList(ws, 'crm.lead_source', user, CRM, { options: [...opts, { label: 'Instagram' }] });
    const after = await pickListOptions(ws, 'crm.lead_source');
    expect(after.find((o) => o.key === 'linkedin')?.label).toBe('LinkedIn ads');
    expect(after.find((o) => o.key === 'instagram')).toMatchObject({ label: 'Instagram', active: true, custom: true });
    expect(await checkPickValue(ws, 'crm.lead_source', 'Instagram')).toBe('instagram');
    await expect(checkPickValue(ws, 'crm.lead_source', 'rfp')).rejects.toMatchObject({ statusCode: 400 });
    // A record that already has the switched-off option keeps it.
    expect(await checkPickValue(ws, 'crm.lead_source', 'rfp', 'rfp')).toBe('rfp');
  });

  it('refuses to drop a standard option or one in use, and to switch off a system one', async () => {
    const opts = await editorList('crm.lead_source');
    await expect(savePickList(ws, 'crm.lead_source', user, CRM, { options: opts.filter((o) => o.key !== 'linkedin') })).rejects.toMatchObject({ statusCode: 400 });
    await expect(savePickList(ws, 'crm.lead_source', user, CRM, { options: opts.map((o) => (o.key === 'website' ? { ...o, active: false } : o)) })).rejects.toMatchObject({ statusCode: 400 });
    await savePickList(ws, 'crm.lead_source', user, CRM, { options: [...opts, { label: 'Instagram' }] });
    await CrmLead.collection.insertOne({ taskflowOrganizationId: org, title: 'From Insta', source: 'instagram', status: 'new', currency: 'USD' });
    await expect(savePickList(ws, 'crm.lead_source', user, CRM, { options: opts })).rejects.toMatchObject({ statusCode: 409 });
    await expect(savePickList(ws, 'crm.lead_source', user, [], { options: opts })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('merges an option in use into another, records and assignment rules included', async () => {
    const opts = await editorList('crm.company_size');
    await savePickList(ws, 'crm.company_size', user, CRM, { options: [...opts, { label: 'Scale-up' }] });
    await CrmLead.collection.insertOne({ taskflowOrganizationId: org, title: 'Grower', source: 'website', status: 'new', companySize: 'scale_up', currency: 'USD' });
    await CrmLeadAssignment.collection.insertOne({ taskflowOrganizationId: org, rules: [{ name: 'Growth', enabled: true, match: { companySizes: ['scale_up', 'smb'] }, teamId: new mongoose.Types.ObjectId(), method: 'round_robin' }] });
    const after = await mergePickOption(ws, 'crm.company_size', user, CRM, 'scale_up', 'mid_market');
    expect(after.some((o) => o.key === 'scale_up')).toBe(false);
    expect((await CrmLead.findOne({ title: 'Grower' }).lean())?.companySize).toBe('mid_market');
    const rules = await CrmLeadAssignment.collection.findOne({ taskflowOrganizationId: org });
    expect(rules?.rules[0].match.companySizes).toEqual(['mid_market', 'smb']);
  });
});
