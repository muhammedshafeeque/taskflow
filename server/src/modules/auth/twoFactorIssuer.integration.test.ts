/** AUT-192: the authenticator app shows the person's own company, never another workspace's. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from './user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { beginSetup, issuerName } from './twoFactor.service';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('uses the company of the workspace the person belongs to', async () => {
  const by = new mongoose.Types.ObjectId();
  const [a, b] = await Organization.create([{ name: 'A', slug: 'a', createdBy: by }, { name: 'B', slug: 'b', createdBy: by }]);
  // Workspace A's company is the first record the database would return.
  await CoreCompanySettings.create({ taskflowOrganizationId: a._id, companyName: 'Acme Corp' });
  await CoreCompanySettings.create({ taskflowOrganizationId: b._id, companyName: 'Bolt Ltd' });
  const bea = await User.create({ email: 'bea@bolt.test', name: 'Bea', password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
  await OrganizationMember.create({ organization: b._id, user: bea._id, role: 'org_member', status: 'active' });

  const { otpauthUrl } = await beginSetup(String(bea._id));
  expect(decodeURIComponent(otpauthUrl)).toContain('Bolt Ltd');
  expect(decodeURIComponent(otpauthUrl)).not.toContain('Acme');

  // Someone in no workspace gets the product name, and so does a workspace with no company name.
  const loner = await User.create({ email: 'lo@x.test', name: 'Lo', password: 'Passw0rd!x', mustChangePassword: false, role: 'user' });
  expect(await issuerName(String(loner._id))).toBe('Atrium');

  // A portal user gets the company of the workspace that serves their customer.
  const co = await CustomerOrg.create({ name: 'Client', slug: 'client', contactEmail: 'c@client.test', taskflowOrganizationId: b._id, createdBy: by });
  const cu = await CustomerUser.create({ customerOrgId: co._id, name: 'Cleo', email: 'cleo@client.test', password: 'x'.repeat(60), roleId: new mongoose.Types.ObjectId(), status: 'active' });
  expect(await issuerName(String(cu._id), 'customer')).toBe('Bolt Ltd');
});
