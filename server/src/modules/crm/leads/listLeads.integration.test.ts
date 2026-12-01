import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmLead } from '../models/crmLead.model';
import { listLeads } from './leads.service';

jest.setTimeout(120_000);

const id = () => new mongoose.Types.ObjectId();
const org = id();
const ws = String(org);
const rita = id();
let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await CrmLead.create([
    { taskflowOrganizationId: org, title: 'Acme linked', customerOrgId: id(), status: 'new' },
    { taskflowOrganizationId: org, title: 'Acme open', status: 'new', assigneeId: rita },
    { taskflowOrganizationId: org, title: 'Acme qualified', status: 'qualified' },
    { taskflowOrganizationId: org, title: 'Acme dropped', status: 'unqualified', disqualifyReason: 'x' },
    { taskflowOrganizationId: org, title: 'Other open', status: 'new' },
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const titles = async (opts: Parameters<typeof listLeads>[1]) => (await listLeads(ws, opts)).data.map((l) => l.title).sort();

describe('listLeads combines every filter (AUT-49)', () => {
  it('unlinked together with search keeps both conditions', async () => {
    expect(await titles({ unlinked: true, search: 'acme' })).toEqual(['Acme open', 'Acme qualified']);
    expect(await titles({ search: 'acme' })).toEqual(['Acme dropped', 'Acme linked', 'Acme open', 'Acme qualified']);
    expect(await titles({ unlinked: true })).toEqual(['Acme open', 'Acme qualified', 'Other open']);
  });
  it('a status filter does not undo the unlinked rules', async () => {
    expect(await titles({ unlinked: true, status: 'new' })).toEqual(['Acme open', 'Other open']);
    expect(await titles({ unlinked: true, status: 'unqualified' })).toEqual([]);
    expect(await titles({ status: 'unqualified' })).toEqual(['Acme dropped']);
  });
  it('the CRM scope still applies alongside search and unlinked', async () => {
    const scope = { assigneeId: { $in: [rita] } };
    expect(await titles({ unlinked: true, search: 'acme', scope })).toEqual(['Acme open']);
  });
});
