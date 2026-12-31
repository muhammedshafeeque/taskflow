/** AUT-362: a customer company keeps the international form of its phone, so a WhatsApp sender matches it exactly. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { forgetCompanyCountries } from '../core/phoneFields.plugin';
import { resolveClientScope } from './paScope';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Gulf Co', countryCode: 'AE', country: 'United Arab Emirates' });
  forgetCompanyCountries();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('saves the international form and matches a short local number that the last digits alone would miss', async () => {
  // A Dubai landline typed the local way: 8 digits once the 0 goes, too short for the last-digits match.
  const client = await CustomerOrg.create({ name: 'Desert Labs', slug: 'desert-labs', contactEmail: 'it@desert.test', contactPhone: '04 123 4567', taskflowOrganizationId: org, createdBy: new mongoose.Types.ObjectId() });
  expect(client.contactPhoneE164).toBe('+97141234567');
  const scope = await resolveClientScope(String(org), '97141234567@c.us', '97141234567');
  expect(scope).toMatchObject({ customerOrgId: String(client._id), source: expect.any(String) });
  expect(scope.source).not.toBe('none');
});
