/** AUT-366: customer, vendor and legal entity tax IDs get the company profile's format check and "Save anyway". */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createAccount, updateAccount } from './accounts/accounts.service';
import { createVendor, getVendor, updateVendor } from '../procurement/vendorProfile.service';
import { createLegalEntity, updateLegalEntity } from '../core/legalEntity.service';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const ws = String(new mongoose.Types.ObjectId());
const userId = String(new mongoose.Types.ObjectId());
const GOOD = '27AAPFU0939F1ZV'; // Maharashtra (27)
const TYPO = '27AAPFU0939F1ZX'; // wrong check character

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('customers: refuses a typo or the wrong state unless saved anyway, and keeps an old one sent back', async () => {
  const where = { billingCountry: 'IN', billingState: 'Maharashtra' };
  await expect(createAccount(ws, { name: 'A', ...where, taxId: TYPO }, userId)).rejects.toMatchObject({ details: { reason: 'tax_id_format', field: 'taxId' } });
  const a = await createAccount(ws, { name: 'A', ...where, taxId: GOOD }, userId);
  expect(a.taxId).toBe(GOOD);
  const id = String(a._id);
  // The same GSTIN for a new customer in Kerala (32) is the wrong state.
  await expect(createAccount(ws, { name: 'B', billingCountry: 'IN', billingState: 'Kerala', taxId: GOOD }, userId)).rejects.toThrow(/state's GST number is 32/);
  await updateAccount(id, ws, { taxId: TYPO, taxIdConfirmed: true }, userId);
  // Saved with "Save anyway": sending it back unchanged is fine.
  await expect(updateAccount(id, ws, { taxId: TYPO, name: 'A2' }, userId)).resolves.toBeTruthy();
});

it('vendors: the same check on tax registrations, with the warnings shown on the vendor', async () => {
  const reg = (number: string) => [{ kind: 'gstin', number }];
  await expect(createVendor(ws, { name: 'V', billingCountry: 'IN', billingState: 'Maharashtra', taxRegistrations: reg(TYPO) }, userId)).rejects.toMatchObject({ details: { reason: 'tax_id_format' } });
  const v = await createVendor(ws, { name: 'V', billingCountry: 'IN', billingState: 'Maharashtra', taxRegistrations: reg(TYPO), taxIdConfirmed: true }, userId);
  const id = String(v._id);
  expect((await getVendor(ws, id)).taxWarnings).toEqual([expect.objectContaining({ number: TYPO, label: 'GSTIN' })]);
  await expect(updateVendor(ws, id, { taxRegistrations: reg(TYPO), notes: 'x' }, { userId } as never)).resolves.toBeTruthy();
  await updateVendor(ws, id, { taxRegistrations: reg(GOOD) }, { userId } as never);
  expect((await getVendor(ws, id)).taxWarnings).toEqual([]);
  // A UK VAT number with a bad check is caught too, by the registration's own country.
  await expect(updateVendor(ws, id, { taxRegistrations: [{ kind: 'vat', number: 'GB980780685', country: 'United Kingdom' }] }, { userId } as never)).rejects.toMatchObject({ details: { reason: 'tax_id_format' } });
});

it('legal entities: the same check and warnings', async () => {
  const address = { line1: '1 Road', city: 'Mumbai', state: 'Maharashtra', country: 'India', postalCode: '400001' };
  await expect(createLegalEntity(ws, { name: 'E', address, taxRegistrations: [{ type: 'GSTIN', number: TYPO }] }, userId)).rejects.toMatchObject({ details: { reason: 'tax_id_format' } });
  const e = await createLegalEntity(ws, { name: 'E', address, taxRegistrations: [{ type: 'GSTIN', number: TYPO }], taxIdConfirmed: true }, userId);
  expect(e.taxWarnings).toEqual([expect.objectContaining({ number: TYPO })]);
  await expect(updateLegalEntity(ws, String(e._id), { taxRegistrations: [{ type: 'GSTIN', number: TYPO }] }, userId)).resolves.toBeTruthy();
});
