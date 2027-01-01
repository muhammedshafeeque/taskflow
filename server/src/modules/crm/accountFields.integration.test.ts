/**
 * AUT-308: editing an account stores every field it accepts, or refuses the field by name. Domain and phone are kept,
 * address is the billing address, the account type can change, and status and crmAccountId are refused.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmAccount } from './models/crmAccount.model';
import { createAccount, updateAccount } from './accounts/accounts.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const ws = String(new mongoose.Types.ObjectId());
const userId = String(new mongoose.Types.ObjectId());
let id = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  id = String((await createAccount(ws, { name: 'Acme', type: 'prospect' }, userId))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const stored = async () => (await CrmAccount.findById(id).lean())!;

it('stores domain, phone and the address sent as address', async () => {
  await updateAccount(id, ws, { phone: '+91 98470 00000', domain: 'https://www.Acme.test/about', address: '12 MG Road, Kochi' }, userId);
  expect(await stored()).toMatchObject({ phone: '+91 98470 00000', domain: 'acme.test', billingAddress: '12 MG Road, Kochi' });
});

it('changes the account type, as the edit form sends it', async () => {
  await updateAccount(id, ws, { name: 'Acme', type: 'client' }, userId);
  expect((await stored()).type).toBe('client');
  await expect(updateAccount(id, ws, { type: 'friend' }, userId)).rejects.toThrow(/Type must be one of/);
});

it('clears domain and phone when sent empty', async () => {
  await updateAccount(id, ws, { phone: '', domain: '' }, userId);
  const a = await stored();
  expect(a.phone ?? null).toBeNull();
  expect(a.domain ?? null).toBeNull();
});

it('refuses fields an account does not have, by name, and bad values', async () => {
  await expect(updateAccount(id, ws, { status: 'active' }, userId)).rejects.toThrow(/no status field/);
  await expect(updateAccount(id, ws, { crmAccountId: id }, userId)).rejects.toThrow(/crmAccountId/);
  await expect(updateAccount(id, ws, { address: 'A', billingAddress: 'B' }, userId)).rejects.toThrow(/not both/);
  await expect(updateAccount(id, ws, { domain: 'not a domain' }, userId)).rejects.toThrow(/Domain must be/);
  await expect(updateAccount(id, ws, { phone: 'call me' }, userId)).rejects.toThrow(/Phone must be/);
});

it('takes domain and phone when the account is made', async () => {
  const a = await createAccount(ws, { name: 'Globex', domain: 'globex.test', phone: '0484 222 3333', address: 'Kakkanad' }, userId);
  expect(a).toMatchObject({ domain: 'globex.test', phone: '0484 222 3333', billingAddress: 'Kakkanad' });
});

it('keeps the postal code, city, state and country beside the address, and clears one sent empty (AUT-363)', async () => {
  await updateAccount(id, ws, { billingPostalCode: '679328', billingCity: 'Perinthalmanna', billingState: 'Kerala', billingCountry: 'in' }, userId);
  expect(await CrmAccount.findById(id).lean()).toMatchObject({ billingPostalCode: '679328', billingCity: 'Perinthalmanna', billingState: 'Kerala', billingCountry: 'IN' });
  await updateAccount(id, ws, { billingCity: '' }, userId);
  expect((await CrmAccount.findById(id).lean())?.billingCity ?? null).toBeNull();
  await expect(updateAccount(id, ws, { billingCountry: 'India' }, userId)).rejects.toThrow(/two-letter code/);
  const made = await createAccount(ws, { name: 'Beta', billingPostalCode: '10001', billingCountry: 'US' }, userId);
  expect(made).toMatchObject({ billingPostalCode: '10001', billingCountry: 'US' });
});
