import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmLead } from '../models/crmLead.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { createLead, getLead } from './leads.service';
import { assignUnassignedLeads, getAssignmentRules, normalizeRules, ruleMatches, saveAssignmentRules } from './leadAssignment';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);

const id = () => new mongoose.Types.ObjectId();
const org = id();
const ws = String(org);
const admin = String(id());
let mongo: MongoMemoryServer;
let gulf = '';
let cloud = '';
let people: Record<string, string> = {};

const person = async (name: string, opts: { active?: boolean; enabled?: boolean } = {}) => {
  const u = await User.create({ name, email: `${name.toLowerCase()}@x.test`, password: 'Secret123!', enabled: opts.enabled !== false });
  await OrganizationMember.create({ organization: org, user: u._id, status: opts.active === false ? 'invited' : 'active' });
  return String(u._id);
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  people = {
    ana: await person('Ana'),
    ben: await person('Ben'),
    cy: await person('Cy'),
    invited: await person('Ivy', { active: false }),
    disabled: await person('Dan', { enabled: false }),
  };
  const [g, c] = await ResourceTeam.create([
    { taskflowOrganizationId: org, name: 'Gulf sales', memberIds: [people.ana, people.invited, people.ben, people.disabled] },
    { taskflowOrganizationId: org, name: 'Cloud sales', memberIds: [people.cy] },
  ]);
  gulf = String(g._id);
  cloud = String(c._id);
  await saveAssignmentRules(ws, {
    rules: [
      { name: 'Cloud work', teamId: cloud, match: { serviceInterests: ['cloud'] } },
      { name: 'Gulf', teamId: gulf, match: { countries: ['UAE', 'Saudi Arabia'] } },
    ],
  }, admin);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('rule matching and validation', () => {
  it('matches on every condition set, ignoring case; empty lists match anything', () => {
    expect(ruleMatches({}, { source: 'website' })).toBe(true);
    expect(ruleMatches({ sources: ['WhatsApp'], countries: ['uae'] }, { source: 'whatsapp', country: 'UAE' })).toBe(true);
    expect(ruleMatches({ sources: ['whatsapp'], countries: ['uae'] }, { source: 'whatsapp', country: 'India' })).toBe(false);
    expect(ruleMatches({ serviceInterests: ['cloud', 'consulting'] }, { serviceInterest: ['custom_dev', 'Cloud'] })).toBe(true);
    expect(ruleMatches({ serviceInterests: ['cloud'] }, { serviceInterest: [] })).toBe(false);
    expect(ruleMatches({ industries: ['Retail'], companySizes: ['smb'] }, { industry: 'retail', companySize: 'smb' })).toBe(true);
  });
  it('needs a team and a known company size', () => {
    expect(() => normalizeRules([{ name: 'X' }])).toThrow('choose the team');
    expect(() => normalizeRules([{ name: 'X', teamId: gulf, match: { companySizes: ['huge'] } }])).toThrow('unknown company size');
  });
  it('refuses a team from another workspace and reports who is available', async () => {
    const other = await ResourceTeam.create({ taskflowOrganizationId: id(), name: 'Other' });
    await expect(saveAssignmentRules(ws, { rules: [{ name: 'X', teamId: String(other._id) }] }, admin)).rejects.toThrow('not in this workspace');
    const { rules } = await getAssignmentRules(ws);
    expect(rules.map((r) => [r.name, r.teamName, r.availablePeople])).toEqual([['Cloud work', 'Cloud sales', 1], ['Gulf', 'Gulf sales', 2]]);
  });
});

describe('assignment on create', () => {
  it('round robin within the team, only active people with enabled accounts, logged on the lead', async () => {
    const got: string[] = [];
    for (let i = 0; i < 4; i++) {
      const lead = await createLead(ws, { title: `Lead ${i}`, country: 'UAE' }); // automated capture: no user
      got.push(String((lead as { assigneeId: { _id: unknown } }).assigneeId._id));
    }
    expect(got).toEqual([people.ana, people.ben, people.ana, people.ben]);
    const lead = await CrmLead.findOne({ title: 'Lead 0' }).lean();
    expect(lead?.assignmentLog).toHaveLength(1);
    expect(lead?.assignmentLog[0]).toMatchObject({ ruleName: 'Gulf', method: 'round_robin' });
    expect(String(lead?.assignmentLog[0].teamId)).toBe(gulf);
    const detail = (await getLead(String(lead!._id), ws)) as unknown as { assignmentLog: Array<{ assigneeId: { name: string } }> };
    expect(detail.assignmentLog[0].assigneeId.name).toBe('Ana');
  });
  it('first matching rule wins; least open picks the lightest load', async () => {
    await saveAssignmentRules(ws, { rules: [{ name: 'Gulf', teamId: gulf, method: 'least_open', match: { countries: ['UAE'] } }] }, admin);
    await CrmLead.create({ taskflowOrganizationId: org, title: 'busy', assigneeId: people.ana, status: 'new' });
    const lead = await createLead(ws, { title: 'L', country: 'uae' }, admin);
    expect(String((lead as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(people.ben);
    const cloudLead = await createLead(ws, { title: 'C', country: 'UAE', serviceInterest: ['cloud'] }, admin);
    // Only the Gulf rule is left; Ana and Ben now have one open lead each, so the first team member gets it.
    expect(String((cloudLead as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(people.ana);
  });
  it('a chosen assignee wins, disabled rules and unmatched leads are skipped', async () => {
    const chosen = await createLead(ws, { title: 'Mine', country: 'UAE', assigneeId: people.cy }, admin);
    expect(String((chosen as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(people.cy);
    expect((await CrmLead.findById((chosen as { _id: unknown })._id).lean())?.assignmentLog).toHaveLength(0);
    const none = await createLead(ws, { title: 'Nowhere', country: 'India' });
    expect((none as { assigneeId?: unknown }).assigneeId).toBeFalsy();
    await saveAssignmentRules(ws, { rules: [{ name: 'Off', teamId: cloud, enabled: false }] }, admin);
    expect((await createLead(ws, { title: 'Off' }) as { assigneeId?: unknown }).assigneeId).toBeFalsy();
  });
  it('a creator with a limited reach only gets people within it, else keeps the lead', async () => {
    const reachOnlyBen = (u: string) => u === people.ben;
    const a = await createLead(ws, { title: 'A', country: 'UAE' }, people.cy, { acceptAssignee: reachOnlyBen, fallbackAssignee: people.cy });
    expect(String((a as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(people.ben);
    const b = await createLead(ws, { title: 'B', serviceInterest: ['cloud'], country: 'India' }, people.cy, { acceptAssignee: () => false, fallbackAssignee: people.cy });
    expect(String((b as { assigneeId: { _id: unknown } }).assigneeId._id)).toBe(people.cy);
    expect((await CrmLead.findById((b as { _id: unknown })._id).lean())?.assignmentLog).toHaveLength(0);
  });
});

describe('assigning leads already unassigned', () => {
  it('assigns open unassigned leads that match and leaves the rest', async () => {
    await CrmLead.create([
      { taskflowOrganizationId: org, title: 'old gulf', country: 'UAE', status: 'new' },
      { taskflowOrganizationId: org, title: 'old other', country: 'India', status: 'new' },
      { taskflowOrganizationId: org, title: 'closed', country: 'UAE', status: 'unqualified', disqualifyReason: 'x' },
    ]);
    expect(await assignUnassignedLeads(ws, admin)).toEqual({ assigned: 1, unmatched: 1 });
    const old = await CrmLead.findOne({ title: 'old gulf' }).lean();
    expect(String(old?.assigneeId)).toBe(people.ana);
    expect(String(old?.assignmentLog[0].byId)).toBe(admin);
    expect((await CrmLead.findOne({ title: 'closed' }).lean())?.assigneeId).toBeFalsy();
  });
});
