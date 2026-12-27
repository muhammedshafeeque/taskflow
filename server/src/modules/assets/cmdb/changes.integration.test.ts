import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

import { Organization } from '../../organizations/organization.model';
import { User } from '../../auth/user.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { createCi, listTypes, getCi } from './cmdb.service';
import { closeChange, createChange, decideChange, getChange, saveTemplate, startChange, submitChange, updateSettings } from './changes.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let alma = '';
let boss = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  ws = String(org._id);
  alma = String((await User.create({ email: 'alma@example.com', name: 'Alma', password: 'Passw0rd!x', mustChangePassword: false }))._id);
  boss = String((await User.create({ email: 'boss@example.com', name: 'Boss', password: 'Passw0rd!x', mustChangePassword: false }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const at = (iso: string) => new Date(iso).toISOString();

async function db01() {
  const types = (await listTypes(ws)) as Array<{ _id: unknown; key: string }>;
  return createCi(ws, { name: 'db-01', typeId: String(types.find((t) => t.key === 'database')!._id) }, alma);
}

describe('change management on configuration items (AUT-209)', () => {
  it('runs a normal change on db-01 through approval, refuses a freeze, and links an incident right after', async () => {
    const db = await db01();
    await updateSettings(ws, { freezePeriods: [{ name: 'Year end', start: '2027-12-20T00:00:00Z', end: '2028-01-02T00:00:00Z' }], incidentWindowHours: 24 }, boss);

    const frozen = await createChange(ws, { title: 'Upgrade Postgres', ciIds: [String(db._id)], plannedStart: at('2027-12-24T22:00:00Z'), plannedEnd: at('2027-12-25T01:00:00Z'), rollbackPlan: 'Restore snapshot' }, alma);
    await expect(submitChange(ws, String(frozen._id), { userId: alma })).rejects.toThrow('freeze period');

    const c = await createChange(ws, { title: 'Upgrade Postgres', ciIds: [String(db._id)], risk: 'high', plannedStart: at('2027-11-10T22:00:00Z'), plannedEnd: at('2027-11-11T01:00:00Z'), rollbackPlan: 'Restore snapshot' }, alma);
    expect(c.changeKey).toBe('CHG-0002');
    await submitChange(ws, String(c._id), { userId: alma });
    await expect(decideChange(ws, String(c._id), 'approve', '', { userId: alma })).rejects.toThrow('someone else');
    const approved = await decideChange(ws, String(c._id), 'approve', 'OK by CAB', { userId: boss });
    expect(approved.status).toBe('approved');

    await startChange(ws, String(c._id), { userId: alma });
    await ServiceTicket.create({ taskflowOrganizationId: ws, subject: 'DB errors', status: 'open', priority: 'high', isIncident: true, affectedCiIds: [db._id] });
    await closeChange(ws, String(c._id), { result: 'rolled_back', note: 'Replication broke' }, { userId: alma });
    const closed = await getChange(ws, String(c._id));
    expect(closed.result).toBe('rolled_back');
    expect((closed.possiblyCaused as Array<{ subject: string }>).map((t) => t.subject)).toEqual(['DB errors']);

    const history = (await getCi(ws, String(db._id))).history as Array<{ kind: string; summary: string }>;
    expect(history.filter((h) => h.kind === 'change').map((h) => h.summary)).toEqual(expect.arrayContaining([expect.stringContaining('closed (rolled back)')]));
  });

  it('approves a standard change from a template at once and warns about overlapping changes', async () => {
    const db = await db01();
    const tpl = await saveTemplate(ws, null, { name: 'Renew certificate', rollbackPlan: 'Put the old certificate back' }, boss);
    const win = { plannedStart: at('2027-06-01T10:00:00Z'), plannedEnd: at('2027-06-01T11:00:00Z') };
    const a = await createChange(ws, { title: 'Renew cert', type: 'standard', templateId: String(tpl._id), ciIds: [String(db._id)], ...win }, alma);
    expect((await submitChange(ws, String(a._id), { userId: alma })).status).toBe('approved');
    const b = await createChange(ws, { title: 'Patch OS', ciIds: [String(db._id)], rollbackPlan: 'Snapshot', ...win }, alma);
    expect(((await getChange(ws, String(b._id))).conflicts as Array<{ title: string }>).map((x) => x.title)).toEqual(['Renew cert']);
  });
});
