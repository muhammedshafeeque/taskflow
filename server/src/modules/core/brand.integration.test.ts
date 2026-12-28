import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { brandOf, brandOfCustomerOrg, PRODUCT_BRAND } from './brand';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';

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

describe('company brand (AUT-247)', () => {
  it("is the workspace's name, logo, colour and footer, and the product's when it set none", async () => {
    const org = new mongoose.Types.ObjectId();
    expect(await brandOf(org)).toEqual(PRODUCT_BRAND);
    await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Acme', logoUrl: 'https://cdn.test/acme.png', brandColor: '#0f766e', emailFooter: 'Acme Ltd', supportEmail: 'help@acme.test' });
    expect(await brandOf(org)).toEqual({ name: 'Acme', logoUrl: 'https://cdn.test/acme.png', color: '#0f766e', footer: 'Acme Ltd', supportEmail: 'help@acme.test' });
    const customer = await CustomerOrg.collection.insertOne({ name: 'Client', taskflowOrganizationId: org, status: 'active' });
    expect((await brandOfCustomerOrg(customer.insertedId)).name).toBe('Acme');
  });
});
