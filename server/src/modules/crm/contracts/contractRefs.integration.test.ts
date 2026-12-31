/**
 * AUT-132: a contract may only point at an account, customer, project, deal and SLA from its own workspace that
 * belong to the same customer, and its burn-down never reads another workspace's time.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Issue } from '../../issues/issue.model';
import { Organization } from '../../organizations/organization.model';
import { Project } from '../../projects/project.model';
import { SlaPolicy } from '../../service-desk/models/slaPolicy.model';
import { WorkLog } from '../../workLogs/workLog.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { CrmDeal } from '../models/crmDeal.model';
import { createContract, getContractBurnDown, updateContract } from './contracts.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
let userId: mongoose.Types.ObjectId;
let orgA: string;
let orgB: string;
const ref: Record<string, string> = {};

async function project(org: string, key: string, crmAccountId?: string) {
  const p = await Project.create({ name: key, key, lead: userId, taskflowOrganizationId: org, crmAccountId: crmAccountId ?? null });
  return String(p._id);
}

async function deal(org: string, accountId?: string) {
  const d = await CrmDeal.create({ taskflowOrganizationId: org, title: 'Deal', pipelineId: oid(), stageId: oid(), accountId });
  return String(d._id);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  userId = (await User.create({ email: 'sara@example.test', name: 'Sara', password: 'not-used-123' }))._id as mongoose.Types.ObjectId;
  orgA = String((await Organization.create({ name: 'A', slug: 'aut132-a', createdBy: userId }))._id);
  orgB = String((await Organization.create({ name: 'B', slug: 'aut132-b', createdBy: userId }))._id);

  ref.northwind = String((await CrmAccount.create({ taskflowOrganizationId: orgA, name: 'Northwind' }))._id);
  ref.contoso = String((await CrmAccount.create({ taskflowOrganizationId: orgA, name: 'Contoso' }))._id);
  ref.foreignAccount = String((await CrmAccount.create({ taskflowOrganizationId: orgB, name: 'Other tenant' }))._id);

  ref.nwProject = await project(orgA, 'NW', ref.northwind);
  ref.contosoProject = await project(orgA, 'CON', ref.contoso);
  ref.foreignProject = await project(orgB, 'SECRET');
  ref.nwDeal = await deal(orgA, ref.northwind);
  ref.contosoDeal = await deal(orgA, ref.contoso);
  ref.foreignDeal = await deal(orgB);
  ref.foreignSla = String((await SlaPolicy.create({ taskflowOrganizationId: orgB, name: 'Theirs' }))._id);

  // Time logged in the other workspace's project.
  const issue = await Issue.create({ title: 'Secret work', reporter: userId, project: ref.foreignProject });
  await WorkLog.create({ issue: issue._id, author: userId, minutesSpent: 600, date: new Date() });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const base = () => ({ title: 'Retainer', kind: 'retainer', startDate: '2027-01-01', accountId: ref.northwind, hoursIncluded: 40 });

async function expectError(p: Promise<unknown>, status: number, message: RegExp) {
  await expect(p).rejects.toMatchObject({ statusCode: status, message: expect.stringMatching(message) });
}

describe('creating a contract', () => {
  it('accepts references from its own workspace and customer', async () => {
    const c = await createContract(orgA, { ...base(), projectId: ref.nwProject, dealId: ref.nwDeal });
    expect(String(c.projectId)).toBe(ref.nwProject);
  });

  it('refuses references from another workspace', async () => {
    await expectError(createContract(orgA, { ...base(), projectId: ref.foreignProject }), 404, /Project not found/);
    await expectError(createContract(orgA, { ...base(), dealId: ref.foreignDeal }), 404, /Deal not found/);
    await expectError(createContract(orgA, { ...base(), slaPolicyId: ref.foreignSla }), 404, /SLA policy not found/);
  });

  it("refuses another customer's project or deal, and malformed ids", async () => {
    await expectError(createContract(orgA, { ...base(), projectId: ref.contosoProject }), 400, /different account/);
    await expectError(createContract(orgA, { ...base(), dealId: ref.contosoDeal }), 400, /different account/);
    await expectError(createContract(orgA, { ...base(), projectId: ' ' }), 400, /not valid/);
  });
});

describe('editing a contract', () => {
  it('refuses to point it at another workspace, and the burn-down never reads that workspace', async () => {
    const c = await createContract(orgA, { ...base(), projectId: ref.nwProject });
    const id = String(c._id);
    await expectError(updateContract(id, orgA, { projectId: ref.foreignProject }), 404, /Project not found/);
    await expectError(updateContract(id, orgA, { accountId: ref.foreignAccount }), 400, /not in this workspace/);
    await expectError(updateContract(id, orgA, { dealId: ref.foreignDeal }), 404, /Deal not found/);
    await expectError(updateContract(id, orgA, { accountId: ref.contoso }), 400, /different account/);
    await expectError(updateContract(id, orgA, { accountId: null }), 400, /Account or customer/);

    // Even a contract that already points elsewhere (old data) reports no foreign time.
    const raw = await CrmContract.collection.updateOne({ _id: c._id }, { $set: { projectId: new mongoose.Types.ObjectId(ref.foreignProject) } });
    expect(raw.modifiedCount).toBe(1);
    const burn = await getContractBurnDown(id, orgA);
    expect(burn.hoursUsed).toBe(0);
  });

  it('allows a matching change and clearing the project', async () => {
    const c = await createContract(orgA, { ...base(), projectId: ref.nwProject });
    const moved = await updateContract(String(c._id), orgA, { accountId: ref.contoso, projectId: ref.contosoProject, dealId: ref.contosoDeal });
    expect(String(moved.accountId)).toBe(ref.contoso);
    const cleared = await updateContract(String(c._id), orgA, { projectId: null, title: 'Renamed' });
    expect(cleared.projectId ?? null).toBeNull();
  });
});
