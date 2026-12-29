/** AUT-261: records keep the typed phone number and save its international form beside it. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import '../../auth/user.model';
import { CrmLead } from '../../crm/models/crmLead.model';
import { CrmContact } from '../../crm/models/crmContact.model';
import { CoreCompanySettings } from '../models/coreCompanySettings.model';
import { findLeadDuplicates } from '../../crm/leads/leadDuplicates';
import { forgetCompanyCountries } from '../phoneFields.plugin';
import { convertPhoneNumbers, unconvertedPhones } from './phoneNumbers';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  forgetCompanyCountries();
  org = new mongoose.Types.ObjectId();
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', country: 'India', countryCode: 'IN' });
});

const lead = (fields: Record<string, unknown>) => CrmLead.create({ taskflowOrganizationId: org, title: 'Lead', currency: 'INR', ...fields });

describe('saving the international form', () => {
  it('reads a number without a country code with the lead’s country, else the company’s, and keeps the typed text', async () => {
    const india = await lead({ contactPhone: '098765 43210' });
    expect(india.toObject()).toMatchObject({ contactPhone: '098765 43210', contactPhoneE164: '+919876543210' });
    const uae = await lead({ contactPhone: '050 123 4567', country: 'United Arab Emirates', countryCode: 'AE' });
    expect(uae.toObject()).toMatchObject({ contactPhoneE164: '+971501234567' });
    const extra = await lead({ additionalContacts: [{ name: 'Ana', phone: '+44 20 7946 0958' }, { name: 'Bo', phone: '98765 43210' }] });
    expect(extra.toObject().additionalContacts.map((c) => c.phoneE164)).toEqual(['+442079460958', '+919876543210']);
  });

  it('updates it on findOneAndUpdate and updateOne, and saves an unreadable number without one', async () => {
    const l = await lead({ contactPhone: '098765 43210' });
    const updated = await CrmLead.findOneAndUpdate({ _id: l._id, taskflowOrganizationId: org }, { $set: { contactPhone: '+1 415 555 2671' } }, { new: true }).lean();
    expect(updated).toMatchObject({ contactPhone: '+1 415 555 2671', contactPhoneE164: '+14155552671' });
    await CrmLead.updateOne({ _id: l._id }, { $set: { contactPhone: 'call reception' } });
    const after = await CrmLead.findById(l._id).lean();
    expect(after?.contactPhone).toBe('call reception');
    expect(after?.contactPhoneE164).toBeUndefined();

    // A new country reads the saved number again.
    const moved = await lead({ contactPhone: '050 123 4567' });
    expect(moved.contactPhoneE164).toBeUndefined();
    await CrmLead.updateOne({ _id: moved._id }, { $set: { country: 'UAE', countryCode: 'AE' } });
    expect((await CrmLead.findById(moved._id).lean())?.contactPhoneE164).toBe('+971501234567');

    const c = await CrmContact.create({ taskflowOrganizationId: org, name: 'Omar', phone: '050 123 4567' });
    expect(c.phoneE164).toBeUndefined(); // the company is in India, so this isn't an Indian number
    await CrmContact.updateOne({ _id: c._id }, { $set: { phone: '+971 50 123 4567' } });
    expect((await CrmContact.findById(c._id).lean())?.phoneE164).toBe('+971501234567');
  });

  it('finds the same number typed two ways as a duplicate', async () => {
    await lead({ contactPhone: '+91 98765-43210' });
    const found = await findLeadDuplicates(String(org), { contactPhone: '098765 43210' });
    expect(found.map((f) => f.reasons)).toEqual([['phone']]);
  });
});

describe('numbers saved before', () => {
  it('are converted where the country is known and counted where it is not', async () => {
    const other = new mongoose.Types.ObjectId();
    await CrmLead.collection.insertMany([
      { taskflowOrganizationId: org, title: 'Old', currency: 'INR', contactPhone: '98765 43210', additionalContacts: [{ phone: '098765 43211' }] },
      { taskflowOrganizationId: other, title: 'No country', currency: 'INR', contactPhone: '98765 43210' },
      { taskflowOrganizationId: other, title: 'Own country', currency: 'AED', contactPhone: '050 123 4567', countryCode: 'AE' },
    ]);
    const result = await convertPhoneNumbers();
    expect(result.lead).toEqual({ converted: 2, left: 1 });
    expect(await CrmLead.findOne({ title: 'Old' }).lean()).toMatchObject({ contactPhone: '98765 43210', contactPhoneE164: '+919876543210', additionalContacts: [{ phoneE164: '+919876543211' }] });
    expect((await CrmLead.findOne({ title: 'Own country' }).lean())?.contactPhoneE164).toBe('+971501234567');
    expect((await unconvertedPhones(other)).lead).toBe(1);
    expect((await unconvertedPhones(org)).lead).toBe(0);
  });
});
