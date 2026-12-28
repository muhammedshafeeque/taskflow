import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmLead } from '../models/crmLead.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmPipeline } from '../models/crmPipeline.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { createLead, listLeads, updateLead } from '../leads/leads.service';
import { createDeal, listDeals, updateDeal } from '../deals/deals.service';
import { saveAssignmentRules } from '../leads/leadAssignment';
import { assertDealInReach, assertLeadInReach, crmReachOf, leadScopeFilter } from '../crmScope';
import {
  CrmTerritory,
  createTerritory,
  deleteTerritory,
  listTerritories,
  pickTerritory,
  recalculateTerritories,
  reorderTerritories,
  territoriesOwnedBy,
  updateTerritory,
} from './territories.service';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);

const id = () => new mongoose.Types.ObjectId();
const org = id();
const ws = String(org);
const admin = String(id());
let mongo: MongoMemoryServer;
let gcc = '';
let india = '';
let rep = '';
let teamMember = '';
let outsider = '';

const person = async (name: string) => {
  const u = await User.create({ name, email: `${name.toLowerCase()}@x.test`, password: 'Secret123!' });
  await OrganizationMember.create({ organization: org, user: u._id, status: 'active' });
  return String(u._id);
};
const tid = (lead: unknown) => String((lead as { territoryId?: unknown }).territoryId ?? '');

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await CrmTerritory.init();
  rep = await person('Rita');
  teamMember = await person('Tom');
  outsider = await person('Otto');
  const team = await ResourceTeam.create({ taskflowOrganizationId: org, name: 'India desk', memberIds: [teamMember] });
  gcc = String((await createTerritory(ws, { name: 'GCC', match: { countries: ['UAE', 'Saudi Arabia'] }, ownerIds: [rep] }, admin))._id);
  india = String((await createTerritory(ws, { name: 'India south', match: { countries: ['India'], regions: ['Kerala', 'Karnataka'] }, teamIds: [String(team._id)] }, admin))._id);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('territory matching', () => {
  it('first active territory in order wins; empty lists match anything', () => {
    const ts = [
      { _id: 'a', active: false, match: {} },
      { _id: 'b', match: { countries: ['india'], industries: ['Retail'] } },
      { _id: 'c', match: {} },
    ];
    expect(pickTerritory(ts, { country: 'India', industry: 'retail' })?._id).toBe('b');
    expect(pickTerritory(ts, { country: 'India', industry: 'Banking' })?._id).toBe('c');
    expect(pickTerritory(ts.slice(0, 2), { country: 'UAE' })).toBeNull();
  });
  it('validates names, sizes and teams', async () => {
    await expect(createTerritory(ws, { name: 'gcc' }, admin)).rejects.toThrow('already exists');
    await expect(createTerritory(ws, { name: 'X', match: { companySizes: ['huge'] } }, admin)).rejects.toThrow('company size');
    await expect(createTerritory(ws, { name: 'Y', teamIds: [String(id())] }, admin)).rejects.toThrow('not in this workspace');
    await expect(createTerritory(ws, { name: ' ' }, admin)).rejects.toThrow('name');
  });
});

describe('leads and deals get their territory', () => {
  it('on create and when details change; region matters', async () => {
    const a = await createLead(ws, { title: 'A', country: 'uae' });
    expect(tid(a)).toBe(gcc);
    const b = await createLead(ws, { title: 'B', country: 'India', region: 'Delhi' });
    expect(tid(b)).toBe('');
    const moved = await updateLead(String((b as { _id: unknown })._id), ws, { region: 'Kerala' });
    expect(tid(moved)).toBe(india);
    const away = await updateLead(String((b as { _id: unknown })._id), ws, { country: 'Germany' });
    expect(tid(away)).toBe('');
  });
  it('countries and regions match on codes: UAE takes United Arab Emirates, Kerala takes KL (AUT-258, AUT-259)', async () => {
    const uae = await createLead(ws, { title: 'U', country: 'United Arab Emirates', region: 'Dubai' });
    expect(tid(uae)).toBe(gcc);
    expect(uae).toMatchObject({ country: 'United Arab Emirates', countryCode: 'AE', region: 'Dubai', regionCode: 'AE-DU' });
    const kl = await createLead(ws, { title: 'K', country: 'IN', region: 'KL' });
    expect(tid(kl)).toBe(india);
    expect(kl).toMatchObject({ country: 'IN', countryCode: 'IN', region: 'KL', regionCode: 'IN-KL' });
    // The text people typed is kept; a region that no longer belongs to the country loses its code.
    const moved = await updateLead(String((kl as { _id: unknown })._id), ws, { country: 'Germany' });
    expect(moved).toMatchObject({ country: 'Germany', countryCode: 'DE', region: 'KL' });
    expect((moved as { regionCode?: string }).regionCode).toBeUndefined();
    // A code given fills an empty text; a code that is not a country is refused.
    expect(await createLead(ws, { title: 'C', countryCode: 'sa' })).toMatchObject({ country: 'Saudi Arabia', countryCode: 'SA', territoryId: expect.anything() });
    await expect(createLead(ws, { title: 'X', countryCode: 'QQ' })).rejects.toThrow('Unknown country code');
  });
  it('a hand-set territory sticks until cleared', async () => {
    const lead = await createLead(ws, { title: 'Manual', country: 'UAE', territoryId: india });
    const leadId = String((lead as { _id: unknown })._id);
    expect(tid(lead)).toBe(india);
    expect(tid(await updateLead(leadId, ws, { country: 'Saudi Arabia' }))).toBe(india);
    await recalculateTerritories(ws);
    expect(tid(await CrmLead.findById(leadId).lean())).toBe(india);
    expect(tid(await updateLead(leadId, ws, { territoryId: '' }))).toBe(gcc);
    await expect(updateLead(leadId, ws, { territoryId: String(id()) })).rejects.toThrow('Territory not found');
  });
  it('changing rules, order or deleting re-matches existing records', async () => {
    const lead = await createLead(ws, { title: 'L', country: 'India', region: 'Kerala', industry: 'Retail' });
    const leadId = String((lead as { _id: unknown })._id);
    const retail = String((await createTerritory(ws, { name: 'Retail', match: { industries: ['retail'] } }, admin))._id);
    expect(tid(await CrmLead.findById(leadId).lean())).toBe(india); // India south comes first
    await reorderTerritories(ws, [retail, gcc, india]);
    expect(tid(await CrmLead.findById(leadId).lean())).toBe(retail);
    await updateTerritory(ws, retail, { active: false });
    expect(tid(await CrmLead.findById(leadId).lean())).toBe(india);
    await deleteTerritory(ws, india);
    expect(tid(await CrmLead.findById(leadId).lean())).toBe('');
    const list = await listTerritories(ws);
    expect(list.map((t) => t.name)).toEqual(['Retail', 'GCC']);
  });
  it('deals take the lead territory, else the account industry, else a hand-set one', async () => {
    const pipeline = await CrmPipeline.create({ taskflowOrganizationId: org, name: 'Sales', stages: [{ name: 'Qualified', order: 0, probability: 20 }] });
    const customer = await CustomerOrg.create({ taskflowOrganizationId: org, name: 'Acme', slug: 'acme', contactEmail: 'a@acme.test', createdBy: admin });
    const banking = String((await createTerritory(ws, { name: 'Banking', match: { industries: ['Banking'] } }, admin))._id);
    const account = await CrmAccount.create({ taskflowOrganizationId: org, name: 'Acme', industry: 'banking' });
    const base = { customerOrgId: String(customer._id), pipelineId: String(pipeline._id), stageId: String(pipeline.stages[0]._id), title: 'D' };
    const byAccount = await createDeal(ws, { ...base, accountId: String(account._id) });
    expect(tid(byAccount)).toBe(banking);
    const manual = await createDeal(ws, { ...base, territoryId: gcc });
    expect(tid(manual)).toBe(gcc);
    expect(tid(await updateDeal(String(manual._id), ws, { territoryId: '' }))).toBe('');

    const lead = await createLead(ws, { title: 'From lead', country: 'UAE' });
    const fromLead = await CrmDeal.create({ taskflowOrganizationId: org, ...base, leadId: (lead as { _id: unknown })._id, status: 'open' });
    await recalculateTerritories(ws);
    expect(tid(await CrmDeal.findById(fromLead._id).lean())).toBe(gcc);
    await CrmLead.updateOne({ _id: (lead as { _id: unknown })._id }, { $set: { dealId: fromLead._id } });
    await updateLead(String((lead as { _id: unknown })._id), ws, { territoryId: india });
    expect(tid(await CrmDeal.findById(fromLead._id).lean())).toBe(india);

    expect((await listDeals(ws, { territoryId: banking })).map((d) => d.title)).toEqual(['D']);
  });
  it('lists filter by territory, including "none"', async () => {
    await createLead(ws, { title: 'Gulf', country: 'UAE' });
    await createLead(ws, { title: 'Nowhere', country: 'Peru' });
    expect((await listLeads(ws, { territoryId: gcc })).data.map((l) => l.title)).toEqual(['Gulf']);
    expect((await listLeads(ws, { territoryId: 'none' })).data.map((l) => l.title)).toEqual(['Nowhere']);
  });
});

describe('territory CRM scope', () => {
  it('owners and team members reach territory records only with the territory scope', async () => {
    expect(await territoriesOwnedBy(org, rep)).toEqual([gcc]);
    expect(await territoriesOwnedBy(org, teamMember)).toEqual([india]);
    const gulf = await createLead(ws, { title: 'Gulf', country: 'UAE', assigneeId: outsider });
    const gulfId = String((gulf as { _id: unknown })._id);

    const without = await crmReachOf(org, { userId: rep, permissions: ['taskflow.crm.lead.read'] });
    await expect(assertLeadInReach(ws, without, gulfId)).rejects.toThrow('Lead not found');

    const withScope = await crmReachOf(org, { userId: rep, permissions: ['taskflow.crm.lead.read', 'taskflow.crm.scope.territory'] });
    await expect(assertLeadInReach(ws, withScope, gulfId)).resolves.toBeUndefined();
    const found = await CrmLead.find({ taskflowOrganizationId: org, ...leadScopeFilter(withScope), $or: [{ title: /gulf/i }] }).lean();
    expect(found.map((l) => l.title)).toEqual(['Gulf']);
    expect((await listLeads(ws, { scope: leadScopeFilter(withScope) })).data.map((l) => l.title)).toEqual(['Gulf']);

    const team = await crmReachOf(org, { userId: teamMember, permissions: ['taskflow.crm.scope.territory'] });
    await expect(assertLeadInReach(ws, team, gulfId)).rejects.toThrow('Lead not found');

    const deal = await CrmDeal.create({ taskflowOrganizationId: org, title: 'G', pipelineId: id(), stageId: id(), ownerId: outsider, territoryId: gcc, status: 'open' });
    await expect(assertDealInReach(ws, withScope, String(deal._id))).resolves.toBeUndefined();
    await expect(assertDealInReach(ws, without, String(deal._id))).rejects.toThrow('Deal not found');
  });
});

describe('territory as an assignment rule', () => {
  it('assigns leads of a territory to its team', async () => {
    const team = await ResourceTeam.create({ taskflowOrganizationId: org, name: 'Gulf reps', memberIds: [rep] });
    await saveAssignmentRules(ws, { rules: [{ name: 'GCC leads', teamId: String(team._id), match: { territories: [gcc] } }] }, admin);
    const lead = await createLead(ws, { title: 'Gulf', country: 'Saudi Arabia' });
    expect(String((lead as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(rep);
    expect((await createLead(ws, { title: 'Elsewhere', country: 'Peru' }) as { assigneeId?: unknown }).assigneeId).toBeFalsy();
    await expect(saveAssignmentRules(ws, { rules: [{ name: 'X', teamId: String(team._id), match: { territories: [String(id())] } }] }, admin)).rejects.toThrow('territory');
    await deleteTerritory(ws, gcc);
    const { CrmLeadAssignment } = await import('../leads/leadAssignment');
    const saved = (await CrmLeadAssignment.findOne({ taskflowOrganizationId: org }).lean()) as { rules: Array<{ match: { territories: string[] } }> } | null;
    expect(saved?.rules[0].match.territories).toEqual([]);
  });
});
