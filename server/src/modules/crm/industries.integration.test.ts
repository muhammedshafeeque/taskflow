import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmLead } from './models/crmLead.model';
import { CrmAccount } from './models/crmAccount.model';
import { createLead, updateLead } from './leads/leads.service';
import { createAccount, updateAccount } from './accounts/accounts.service';
import { createVendor } from '../procurement/vendorProfile.service';
import { CrmLeadAssignment, ruleMatches } from './leads/leadAssignment';
import { CrmTerritory, createTerritory, pickTerritory } from './territories/territories.service';
import { mergePickOption, savePickList, pickListOptions } from '../core/pickLists';
import { joinIndustry, matchIndustryCodes, unmatchedIndustries, INDUSTRY_LIST } from './industries';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn(), flushAuditLogs: jest.fn() }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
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
  await CrmTerritory.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('one industry list (AUT-263)', () => {
  it('saves the industry’s name and key on leads, customers and vendors, and keeps other text as typed', async () => {
    const lead = (await createLead(ws, { title: 'Acme', industry: 'FinTech company' }, undefined, { autoAssign: false })) as { _id: unknown };
    expect(await CrmLead.findById(lead._id).lean()).toMatchObject({ industry: 'Fintech', industryCode: 'fintech' });
    await updateLead(String(lead._id), ws, { industry: 'Underwater basket weaving' }, user);
    const after = await CrmLead.findById(lead._id).lean();
    expect(after).toMatchObject({ industry: 'Underwater basket weaving' });
    expect(after?.industryCode).toBeUndefined();

    const acc = await createAccount(ws, { name: 'Bank Co', industry: 'banking' }, user);
    expect(acc).toMatchObject({ industry: 'Banking and financial services', industryCode: 'banking_financial' });
    await updateAccount(String(acc._id), ws, { industry: 'SaaS' }, user);
    expect(await CrmAccount.findById(acc._id).lean()).toMatchObject({ industry: 'Software and SaaS', industryCode: 'software_saas' });

    const vendor = await createVendor(ws, { name: 'Cloud Vendor', industry: 'IT consulting' });
    expect(vendor).toMatchObject({ industry: 'IT services and consulting', industryCode: 'it_services' });
  });

  it('routes a lead typed one way to a territory and rule written another way', async () => {
    const t = await createTerritory(ws, { name: 'Fintech desk', match: { industries: ['fintech'] } }, user);
    const facts = { industry: 'Financial technology', industryCode: 'fintech' };
    expect(pickTerritory([t as never], facts)).toBeTruthy();
    expect(ruleMatches({ industries: ['fintech'] }, facts)).toBe(true);
    expect(ruleMatches({ industries: ['fintech'] }, { industry: 'Banking', industryCode: 'banking_financial' })).toBe(false);
  });

  it('gives old text a key where the match is certain, lists the rest, and joins it without losing it', async () => {
    await CrmLead.collection.insertMany([
      { taskflowOrganizationId: org, title: 'A', status: 'new', currency: 'USD', industry: 'FinTech' },
      { taskflowOrganizationId: org, title: 'B', status: 'new', currency: 'USD', industry: 'Neo banks' },
      { taskflowOrganizationId: org, title: 'C', status: 'new', currency: 'USD', industry: 'neo banks' },
    ]);
    await CrmAccount.collection.insertOne({ taskflowOrganizationId: org, name: 'Old Co', type: 'client', industry: 'Healthcare' });
    await CrmLeadAssignment.collection.insertOne({ taskflowOrganizationId: org, rules: [{ name: 'Fin', enabled: true, match: { industries: ['Fintech company', 'Neo banks'] }, teamId: new mongoose.Types.ObjectId(), method: 'round_robin' }] });

    expect(await matchIndustryCodes(org)).toEqual({ leads: 1, accounts: 1, rules: 1 });
    expect(await CrmLead.findOne({ title: 'A' }).lean()).toMatchObject({ industry: 'FinTech', industryCode: 'fintech' });
    const rules = await CrmLeadAssignment.collection.findOne({ taskflowOrganizationId: org });
    expect(rules?.rules[0].match.industries).toEqual(['fintech', 'Neo banks']);

    const open = await unmatchedIndustries(org);
    expect(open.records).toEqual(expect.arrayContaining([expect.objectContaining({ leads: 2, accounts: 0 })]));
    expect(open.rules).toEqual([{ where: 'assignment rule', name: 'Fin', value: 'Neo banks' }]);

    expect(await joinIndustry(org, 'Neo banks', 'banking_financial', user)).toEqual({ leads: 2, accounts: 0, rules: 1 });
    const b = await CrmLead.findOne({ title: 'B' }).lean();
    expect(b).toMatchObject({ industry: 'Neo banks', industryCode: 'banking_financial' });
    expect((await unmatchedIndustries(org)).records).toEqual([]);
    await expect(joinIndustry(org, 'x', 'nope', user)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('lets a workspace add, rename and switch off industries, and merging moves every record', async () => {
    const opts = (await pickListOptions(ws, INDUSTRY_LIST)).map((o) => ({ key: o.key, label: o.label, active: o.active, props: o.props }));
    opts.find((o) => o.key === 'fintech')!.label = 'Financial technology';
    opts.find((o) => o.key === 'nonprofit')!.active = false;
    await savePickList(ws, INDUSTRY_LIST, user, CRM, { options: [...opts, { label: 'Space tech', props: { naics: '31-33', otherNames: 'Aerospace' } }] });
    const lead = (await createLead(ws, { title: 'Rocket', industry: 'aerospace' }, undefined, { autoAssign: false })) as { _id: unknown };
    expect(await CrmLead.findById(lead._id).lean()).toMatchObject({ industry: 'Space tech', industryCode: 'space_tech' });
    const fin = (await createLead(ws, { title: 'Pay', industry: 'fintech' }, undefined, { autoAssign: false })) as { _id: unknown };
    expect(await CrmLead.findById(fin._id).lean()).toMatchObject({ industry: 'Financial technology', industryCode: 'fintech' });

    await mergePickOption(ws, INDUSTRY_LIST, user, CRM, 'space_tech', 'naics_31_33');
    expect(await CrmLead.findById(lead._id).lean()).toMatchObject({ industry: 'Manufacturing', industryCode: 'naics_31_33' });
  });
});
