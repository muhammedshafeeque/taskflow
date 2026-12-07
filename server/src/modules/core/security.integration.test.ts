/** Core → Security: workspace 2FA switch and who has set it up. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { PlatformSettings } from '../platformSettings/platformSettings.model';
import { getPlatformSettings, updatePlatformSettings } from '../platformSettings/platformSettings.service';
import { securityOverview } from './security.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const otherOrg = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const mk = (name: string, extra: Record<string, unknown> = {}) => User.create({ name, email: `${name}@example.test`, ...extra });
  const users = await Promise.all([
    mk('ann', { twoFactorEnabled: true }),
    mk('bob'),
    mk('cat', { enabled: false }),
    mk('bot', { isServiceAccount: true }),
    mk('cus', { userType: 'customer' }),
    mk('dan'),
  ]);
  const [ann, bob, cat, bot, cus, dan] = users;
  await OrganizationMember.create([ann, bob, cat, bot, cus].map((u) => ({ organization: org, user: u._id, status: 'active' })));
  await OrganizationMember.create({ organization: otherOrg, user: dan._id, status: 'active' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('core security overview', () => {
  it('counts active staff of this workspace only, people without 2FA first', async () => {
    const o = await securityOverview(String(org));
    expect(o.people.map((p) => p.name)).toEqual(['bob', 'ann']);
    expect({ total: o.total, enabled: o.enabled, without: o.without }).toEqual({ total: 2, enabled: 1, without: 1 });
  });

  it('returns no people without a workspace', async () => {
    expect((await securityOverview(undefined)).total).toBe(0);
  });

  it('reflects the workspace switch right away', async () => {
    await PlatformSettings.deleteMany({});
    const actor = { id: String(new mongoose.Types.ObjectId()), permissions: [] } as unknown as Parameters<typeof updatePlatformSettings>[1];
    await updatePlatformSettings({ requireTwoFactor: true }, actor);
    expect((await getPlatformSettings()).requireTwoFactor).toBe(true);
    expect((await securityOverview(String(org))).requireTwoFactor).toBe(true);
    await updatePlatformSettings({ requireTwoFactor: false }, actor);
    expect((await securityOverview(String(org))).requireTwoFactor).toBe(false);
  });
});
