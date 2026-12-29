import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const notifyUser = jest.fn().mockResolvedValue(undefined);
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: (...a: unknown[]) => notifyUser(...a) }));

import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Asset } from './models/asset.model';
import { createAsset, getAssetsDashboard, listAssets, updateAsset } from './assets.service';
import { setSoftwareSoonDays, softwareProduct } from './software';
import { remindSoftwareSupport } from '../reminders/reminders.service';

jest.setTimeout(120_000);

const DAY = 86_400_000;
let mongo: MongoMemoryServer;
let ws = '';
let orgOid: mongoose.Types.ObjectId;
let adminId = '';

const ubuntu = softwareProduct('ubuntu')!;
const eol = (cycle: string) => ubuntu.cycles.find((c) => c.cycle === cycle)!.eol as string;
// A cycle whose support ended, and one still supported for years.
const ENDED = ubuntu.cycles.find((c) => typeof c.eol === 'string' && c.eol < new Date().toISOString().slice(0, 10))!.cycle;
const LATER = ubuntu.cycles.find((c) => typeof c.eol === 'string' && new Date(c.eol).getTime() > Date.now() + 800 * DAY)!.cycle;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  notifyUser.mockClear();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  ws = String(orgOid);
  const u = await User.create({ email: 'boss@example.com', name: 'Boss', password: 'Passw0rd!x', mustChangePassword: false, role: 'admin' });
  adminId = String(u._id);
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_admin', status: 'active' });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('installed software on assets (AUT-272)', () => {
  it('marks a server running an unsupported version, and filters and counts it', async () => {
    const old = (await createAsset(ws, { name: 'web-01', category: 'server', installedSoftware: [{ product: 'ubuntu', version: `${ENDED}.1` }] }, adminId)) as { _id: unknown };
    await createAsset(ws, { name: 'web-02', category: 'server', installedSoftware: [{ product: 'ubuntu', version: LATER }, { name: 'In-house ERP', version: '3' }] }, adminId);
    await createAsset(ws, { name: 'laptop', category: 'laptop' }, adminId);

    const ended = await listAssets(ws, { software: 'ended' });
    expect(ended.map((a) => a.name)).toEqual(['web-01']);
    expect((ended[0] as unknown as { installedSoftware: Array<{ support: { state: string; endsOn: string } }> }).installedSoftware[0].support).toMatchObject({ state: 'ended', endsOn: eol(ENDED) });
    expect((await listAssets(ws, { software: 'ending' })).map((a) => a.name)).toEqual([]);
    const all = await listAssets(ws, {});
    const web02 = all.find((a) => a.name === 'web-02') as unknown as { installedSoftware: Array<{ name: string; support: { state: string } }> };
    expect(web02.installedSoftware.map((s) => `${s.name}: ${s.support.state}`)).toEqual(['Ubuntu: supported', 'In-house ERP: unknown']);

    const dash = await getAssetsDashboard(ws);
    expect(dash.counts).toMatchObject({ softwareEnded: 1, softwareEnding: 0 });

    // Upgraded: no longer listed.
    await updateAsset(String(old._id), ws, { installedSoftware: [{ product: 'ubuntu', version: LATER }] }, adminId);
    expect((await listAssets(ws, { software: 'ended' })).map((a) => a.name)).toEqual([]);
  });

  it('uses the workspace warning window for ending soon', async () => {
    await createAsset(ws, { name: 'db-01', category: 'server', installedSoftware: [{ name: 'Legacy DB', eolOn: new Date(Date.now() + 60 * DAY).toISOString().slice(0, 10) }] }, adminId);
    expect((await listAssets(ws, { software: 'ending' })).map((a) => a.name)).toEqual(['db-01']);
    await setSoftwareSoonDays(ws, 30);
    expect((await listAssets(ws, { software: 'ending' })).map((a) => a.name)).toEqual([]);
    await expect(setSoftwareSoonDays(ws, 0)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('reminds the owner team once before the date, not every day', async () => {
    const lead = await User.create({ email: 'lead@example.com', name: 'Lead', password: 'Passw0rd!x', mustChangePassword: false });
    const team = await ResourceTeam.create({ taskflowOrganizationId: orgOid, name: 'Infra', leadId: lead._id, memberIds: [] });
    const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
    await Asset.create([
      { taskflowOrganizationId: orgOid, assetTag: 'S1', name: 'db-01', currency: 'USD', ownerTeamId: team._id, installedSoftware: [{ name: 'Legacy DB', version: '9', eolOn: day(45) }], softwareEndsOn: day(45) },
      { taskflowOrganizationId: orgOid, assetTag: 'S2', name: 'far', currency: 'USD', ownerTeamId: team._id, installedSoftware: [{ name: 'Other', eolOn: day(300) }], softwareEndsOn: day(300) },
      { taskflowOrganizationId: orgOid, assetTag: 'S3', name: 'gone', currency: 'USD', status: 'retired', installedSoftware: [{ name: 'Legacy DB', eolOn: day(45) }], softwareEndsOn: day(45) },
    ]);
    expect(await remindSoftwareSupport()).toBe(1);
    expect(notifyUser.mock.calls.map((c) => `${(c[0] as { title: string }).title} -> ${(c[0] as { userId: string }).userId}`)).toEqual([`Support ends soon: Legacy DB 9 on db-01 -> ${lead._id}`]);
    notifyUser.mockClear();
    expect(await remindSoftwareSupport()).toBe(0);
    expect(await remindSoftwareSupport(new Date(Date.now() + DAY))).toBe(0);
    expect(notifyUser).not.toHaveBeenCalled();
  });
});
