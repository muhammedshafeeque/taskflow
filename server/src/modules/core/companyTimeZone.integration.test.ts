/** AUT-253: the company time zone can be any zone the server knows; an unknown one is refused with a clear message. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { getCompanySettings, updateCompanySettings } from './core.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Karachi Co', slug: 'aut253', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Karachi Co', timezone: 'Asia/Kolkata' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('saves zones that were not in the old list of 16', async () => {
  for (const tz of ['Asia/Karachi', 'Africa/Johannesburg', 'America/Toronto', 'Asia/Riyadh']) {
    await updateCompanySettings(org, { timezone: tz });
    expect((await getCompanySettings(org) as { timezone?: string }).timezone).toBe(tz);
  }
});

it('refuses an unknown zone and keeps the saved one', async () => {
  await expect(updateCompanySettings(org, { timezone: 'Asia/Atlantis' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Unknown time zone') });
  await expect(updateCompanySettings(org, { timezone: '+05:00' })).rejects.toMatchObject({ statusCode: 400 });
  expect((await getCompanySettings(org) as { timezone?: string }).timezone).toBe('Asia/Riyadh');
});
