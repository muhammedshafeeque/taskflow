import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ResourceProfile } from './models/resourceProfile.model';
import { ResourceDemand } from './models/resourceDemand.model';
import { canonicalSkill, joinSkills, loadSkillFile, refreshSkillIndex, skillDuplicates, skillFileCredits, StandardSkill, suggestSkills } from './skillsLibrary';
import { loadDataSet } from '../core/referenceData/registry';
import { logAudit } from '../auditLogs/logAudit';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn(), flushAuditLogs: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const admin = { id: String(new mongoose.Types.ObjectId()), role: 'admin', permissions: [] as string[] };
const member = { id: String(new mongoose.Types.ObjectId()), role: 'member', permissions: [] as string[] };

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await StandardSkill.init();
  await loadDataSet('skills', { id: '', permissions: [] }, undefined, undefined, { skipPermission: true });
});
afterAll(async () => {
  await refreshSkillIndex();
  await mongoose.disconnect();
  await mongo?.stop();
});

const profile = (skills: string[]) => ResourceProfile.create({ taskflowOrganizationId: org, userId: new mongoose.Types.ObjectId(), skills });
const demand = (skills: string[]) => ResourceDemand.create({ taskflowOrganizationId: org, title: 'Need', hoursNeeded: 40, skills, periodStart: new Date('2027-01-04'), periodEnd: new Date('2027-01-29') });

describe('skills list in a workspace (AUT-264)', () => {
  it('loads the starter list once and suggests the workspace’s own skills first', async () => {
    expect(await StandardSkill.countDocuments()).toBeGreaterThan(100);
    expect((await loadDataSet('skills', { id: '', permissions: [] }, undefined, undefined, { skipPermission: true })).added).toBe(0);
    await profile(['Reactive programming']);
    await profile(['React Router']);
    const out = await suggestSkills(org, 'reac');
    expect(out.slice(0, 2).map((s) => s.standard)).toEqual([false, false]);
    expect(out.find((s) => s.name === 'React')).toMatchObject({ standard: true });
    expect((await suggestSkills(org, 'k8')).map((s) => s.name)).toContain('Kubernetes');
  });

  it('finds skills written different ways and joins them on every person and request', async () => {
    const p1 = await profile(['ReactJS', 'Node']);
    const p2 = await profile(['React.js']);
    const d1 = await demand(['React', 'GraphQL']);
    await profile(['Selenium']);
    const dups = await skillDuplicates(org);
    expect(dups).toEqual([expect.objectContaining({ suggested: 'React', skills: expect.arrayContaining([expect.objectContaining({ text: 'ReactJS' }), expect.objectContaining({ text: 'React.js' }), expect.objectContaining({ text: 'React' })]) })]);

    expect(await joinSkills(org, { from: ['ReactJS', 'React.js'], into: 'React' }, admin.id)).toEqual({ people: 2, requests: 0 });
    expect((await ResourceProfile.findById(p1._id).lean())?.skills).toEqual(['React', 'Node']);
    expect((await ResourceProfile.findById(p2._id).lean())?.skills).toEqual(['React']);
    expect((await ResourceDemand.findById(d1._id).lean())?.skills).toEqual(['React', 'GraphQL']);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'resources.skills.join', meta: expect.objectContaining({ people: 2 }) }));
    expect(await skillDuplicates(org)).toEqual([]);
  });

  it('adds an O*NET file’s skills for platform administrators only, and credits it', async () => {
    const file = 'O*NET-SOC Code\tExample\tCommodity Code\tCommodity Title\tHot Technology\tIn Demand\n15-1252.00\tAtlassian Confluence\t43232201\tWeb platform development software\tY\tN\n15-1252.00\tFigma\t43232102\tGraphics software\tY\tN\n';
    await expect(loadSkillFile(file, 'Technology Skills.txt', '29.1', member)).rejects.toMatchObject({ statusCode: 403 });
    expect(await loadSkillFile(file, 'Technology Skills.txt', '29.1', admin)).toMatchObject({ source: 'onet', rows: 2, added: 1 });
    expect(canonicalSkill('atlassian confluence')).toBe('Atlassian Confluence');
    expect(await loadSkillFile(file, 'Technology Skills.txt', '29.1', admin)).toMatchObject({ added: 0 });
    // Reloading the starter list leaves the file's skills alone.
    expect((await loadDataSet('skills', { id: '', permissions: [] }, undefined, undefined, { skipPermission: true })).retired).toBe(0);
    expect(await StandardSkill.exists({ name: 'Atlassian Confluence', retired: { $ne: true } })).toBeTruthy();
    const credits = await skillFileCredits();
    expect(credits).toEqual([expect.objectContaining({ id: 'skills-onet', credit: expect.stringContaining('CC BY 4.0') })]);
  });
});
