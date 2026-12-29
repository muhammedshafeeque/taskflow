/** AUT-256 to AUT-259: standard lists load, update and credit the same way, and keep what people changed. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { errorHandler } from '../../../middleware/errorHandler';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { createToken } from '../../apiTokens/apiToken.service';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Role } from '../../roles/role.model';
import { CrmLead } from '../../crm/models/crmLead.model';
import { CrmTerritory } from '../../crm/territories/territories.service';
import { coreRoutes } from '../core.routes';
import { listCurrencies, loadStandardCurrencies, updateCompanySettings, getCompanySettings } from '../core.service';
import { Currency } from '../models/currency.model';
import { Country } from '../models/country.model';
import { Region } from '../models/region.model';
import { CoreCompanySettings } from '../models/coreCompanySettings.model';
import { loadDataSet, manifestOf, ReferenceDataState, settleJobs } from './registry';
import { ensureStandardReferenceData } from './bootstrap';
import { matchPlaceCodes, unmatchedPlaces } from './placeCodes';
import './dataSets';

jest.setTimeout(180_000);
const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;
const system = { id: '', permissions: [] };
const load = (id: string) => loadDataSet(id, system, undefined, undefined, { skipPermission: true });

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
const token: Record<string, string> = {};

async function user(name: string, permissions: string[], role: 'user' | 'admin' = 'user') {
  const r = await Role.create({ name, permissions });
  const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: r._id, role });
  await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  token[name] = (await createToken(String(u._id), org, { name: 't' })).token;
}
const call = async (who: string, method: string, path: string, body: unknown = {}) => {
  const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token[who]}`, 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { data: any; message?: string } };
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/', coreRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await settleJobs();
  await flushAuditLogs();
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await settleJobs();
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await Promise.all([Currency.init(), Country.init(), Region.init()]);
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
});

describe('loading a list', () => {
  it('adds every row the first time, and changes nothing the second time', async () => {
    for (const id of ['currencies', 'countries', 'regions']) {
      const first = await load(id);
      expect(first.added).toBe(manifestOf(id).rows);
      const again = await load(id);
      expect(again).toMatchObject({ added: 0, updated: 0, retired: 0, restored: 0 });
      expect(again.unchanged).toBe(manifestOf(id).rows);
      expect(await ReferenceDataState.findById(`${id}:server`).lean()).toMatchObject({ version: manifestOf(id).version, rows: manifestOf(id).rows });
    }
    // Every current ISO 4217 currency, with its own decimal places (AUT-257).
    for (const [code, digits] of [['KWD', 3], ['BHD', 3], ['OMR', 3], ['JPY', 0], ['VND', 0], ['INR', 2], ['QAR', 2], ['PKR', 2], ['LKR', 2], ['EGP', 2], ['NGN', 2]] as const) {
      expect(await Currency.findOne({ code }).lean()).toMatchObject({ decimalDigits: digits, origin: 'standard' });
    }
    expect(await Currency.exists({ code: 'XAU' })).toBeNull();
    expect(await Currency.findOne({ code: 'HRK' }).lean()).toMatchObject({ retired: true });
    // Countries with codes and other names (AUT-258), regions with types and GST numbers (AUT-259).
    expect(await Country.findOne({ iso2: 'AE' }).lean()).toMatchObject({ iso3: 'ARE', name: 'United Arab Emirates', otherNames: expect.arrayContaining(['UAE']), currencyCode: 'AED' });
    expect(await Region.countDocuments({ countryCode: 'IN' })).toBe(36);
    expect(await Region.findOne({ code: 'IN-KL' }).lean()).toMatchObject({ name: 'Kerala', type: 'state', gstStateCode: '32' });
    expect(await Region.findOne({ code: 'IN-LA' }).lean()).toMatchObject({ type: 'union territory', gstStateCode: '38' });
    expect((await Region.find({ countryCode: 'AE' }).lean()).map((r) => r.type)).toEqual(Array(7).fill('emirate'));
  });

  it('keeps rows and fields people changed, retires rows the source dropped and never switches a row on', async () => {
    await load('currencies');
    await load('regions');
    await Currency.updateOne({ code: 'KWD' }, { $set: { name: 'Dinar', customized: ['name'] } });
    await Currency.updateOne({ code: 'EUR' }, { $set: { isActive: false, symbol: 'E' } });
    await Currency.create({ code: 'ZZZ', name: 'Our points', symbol: 'P', decimalDigits: 0, origin: 'custom', isActive: true });
    await Region.create({ countryCode: 'IN', code: 'IN-ZZ', name: 'Old state', origin: 'standard' });
    await Region.updateOne({ code: 'IN-KL' }, { $set: { retired: true } });

    const currencies = await load('currencies');
    expect(currencies.updated).toBe(1);
    expect(currencies.examples.updated).toEqual([{ key: 'EUR', fields: ['symbol'] }]);
    expect(currencies.kept).toBe(2);
    expect(await Currency.findOne({ code: 'KWD' }).lean()).toMatchObject({ name: 'Dinar', decimalDigits: 3 });
    expect(await Currency.findOne({ code: 'EUR' }).lean()).toMatchObject({ symbol: '€', isActive: false });
    expect(await Currency.findOne({ code: 'ZZZ' }).lean()).toMatchObject({ name: 'Our points', isActive: true });
    expect((await Currency.findOne({ code: 'ZZZ' }).lean())?.retired).toBeUndefined();

    const regions = await load('regions');
    expect(regions).toMatchObject({ retired: 1, restored: 1, added: 0 });
    expect(await Region.findOne({ code: 'IN-ZZ' }).lean()).toMatchObject({ retired: true, name: 'Old state' });
    expect(await Region.findOne({ code: 'IN-KL' }).lean()).toMatchObject({ retired: false });
    // A retired region is no longer offered, and is still there for old records.
    expect(await Region.countDocuments({ code: 'IN-ZZ' })).toBe(1);
  });

  it('works out which fields of rows saved before the shipped lists people changed', async () => {
    // As the old seed list had them: AED is unchanged, EUR was renamed by someone, ABC was added by someone.
    await Currency.create([
      { code: 'AED', name: 'UAE Dirham', symbol: 'د.إ', decimalDigits: 2, isActive: true },
      { code: 'EUR', name: 'My euro', symbol: 'E', decimalDigits: 2, isActive: false },
      { code: 'ABC', name: 'Something', symbol: 'A', decimalDigits: 2, isActive: true },
    ]);
    const r = await load('currencies');
    expect(r.added).toBe(manifestOf('currencies').rows - 2);
    expect(await Currency.findOne({ code: 'AED' }).lean()).toMatchObject({ name: 'United Arab Emirates Dirham', origin: 'standard', isActive: true });
    expect(await Currency.findOne({ code: 'EUR' }).lean()).toMatchObject({ name: 'My euro', symbol: 'E', origin: 'standard', customized: ['name', 'symbol'], isActive: false, countryCodes: expect.arrayContaining(['DE']) });
    expect(await Currency.findOne({ code: 'ABC' }).lean()).toMatchObject({ name: 'Something', origin: 'custom' });
    expect((await load('currencies')).updated).toBe(0);
  });

  it('starts new currencies switched off, except base currencies; the old button only adds missing ones', async () => {
    await updateCompanySettings(org, { companyName: 'Co' });
    await CoreCompanySettings.updateOne({}, { $set: { baseCurrencyCode: 'KWD' } });
    await Currency.create({ code: 'INR', name: 'Indian Rupee', symbol: '₹', decimalDigits: 2, isActive: true });
    expect((await loadStandardCurrencies()).added).toBe(manifestOf('currencies').rows - 1);
    const on = (await listCurrencies({ activeOnly: true }, org)).map((c) => c.code).sort();
    expect(on).toEqual(['INR', 'KWD', 'USD']);
    // Adding missing rows does not count as loading the list, and leaves rows saved before alone.
    expect(await ReferenceDataState.exists({ _id: 'currencies:server' })).toBeNull();
    expect((await Currency.findOne({ code: 'INR' }).lean())?.origin).toBeUndefined();
    // Choosing a switched-off currency as the base turns it on for the workspace.
    await updateCompanySettings(org, { baseCurrencyCode: 'OMR' });
    expect((await listCurrencies({ activeOnly: true }, org)).map((c) => c.code)).toContain('OMR');
    await expect(updateCompanySettings(org, { baseCurrencyCode: 'HRK' })).rejects.toThrow('withdrawn');
  });

  it('loads every list on a new server at start-up, and leaves a server that has rows alone', async () => {
    await Country.create({ iso2: 'IN', name: 'India', currencyCodes: [] });
    await ensureStandardReferenceData();
    expect(await Currency.countDocuments()).toBe(manifestOf('currencies').rows);
    expect(await Region.countDocuments()).toBe(manifestOf('regions').rows);
    expect(await Country.countDocuments()).toBe(1);
  });
});

describe('the Standard lists page', () => {
  beforeEach(async () => {
    await user('admin', [C.CURRENCY.MANAGE, C.COMPANY.UPDATE], 'admin');
    await user('cara', [C.CURRENCY.MANAGE]);
    await user('sam', []);
  });

  it('shows source, version and licence; only platform administrators load server lists', async () => {
    const list = await call('cara', 'GET', '/reference-data');
    expect(list.status).toBe(200);
    expect(list.body.data.map((d: { id: string }) => d.id)).toEqual(expect.arrayContaining(['countries', 'currencies', 'regions']));
    expect(list.body.data.find((d: { id: string }) => d.id === 'currencies')).toMatchObject({ source: { name: 'Unicode CLDR', licence: 'Unicode-3.0' }, canLoad: false, loaded: null });
    expect((await call('cara', 'POST', '/reference-data/currencies/load')).status).toBe(403);
    expect((await call('cara', 'GET', '/reference-data/currencies/preview')).status).toBe(403);
    expect((await call('sam', 'GET', '/reference-data')).status).toBe(403);

    const preview = await call('admin', 'GET', '/reference-data/countries/preview');
    expect(preview.body.data).toMatchObject({ added: manifestOf('countries').rows, updated: 0 });
    expect(await Country.countDocuments()).toBe(0);
    const started = await call('admin', 'POST', '/reference-data/regions/load');
    expect(started.status).toBe(202);
    await settleJobs();
    const job = await call('admin', 'GET', `/reference-data/jobs/${started.body.data.id}`);
    expect(job.body.data).toMatchObject({ status: 'done', result: { added: manifestOf('regions').rows } });
    expect((await call('cara', 'GET', `/reference-data/jobs/${started.body.data.id}`)).status).toBe(404);
    const after = (await call('admin', 'GET', '/reference-data')).body.data.find((d: { id: string }) => d.id === 'regions');
    expect(after).toMatchObject({ rows: manifestOf('regions').rows, loaded: { version: manifestOf('regions').version }, updateAvailable: false });
  });

  it('lets anyone signed in read the credits, the countries and a country\'s regions', async () => {
    await load('countries');
    await load('regions');
    const credits = await call('sam', 'GET', '/reference-data/credits');
    expect(credits.status).toBe(200);
    expect(credits.body.data.some((c: { credit: string }) => c.credit.includes('Unicode'))).toBe(true);
    const countries = await call('sam', 'GET', '/countries');
    expect(countries.status).toBe(200);
    expect(countries.body.data.length).toBe(manifestOf('countries').rows);
    const kerala = await call('sam', 'GET', '/regions?country=IN&q=ker');
    expect(kerala.body.data.map((r: { code: string }) => r.code)).toEqual(['IN-KL']);
    expect((await call('sam', 'GET', '/regions?country=IN&q=KL')).body.data.map((r: { code: string }) => r.code)).toContain('IN-KL');
    expect((await call('sam', 'GET', '/regions?country=AE')).body.data).toHaveLength(7);
    expect((await call('sam', 'GET', '/regions')).status).toBe(400);
    // Phone numbering plans (AUT-261): credited, and any member can check a number.
    expect(credits.body.data.find((d: { id: string }) => d.id === 'phonePlans')).toMatchObject({ source: { licence: 'Apache-2.0' } });
    const phone = await call('sam', 'GET', '/phone/check?number=098765%2043210&country=IN');
    expect(phone.body.data).toMatchObject({ e164: '+919876543210', valid: true });
    expect((await call('sam', 'GET', '/phone/codes')).body.data.find((c: { iso2: string }) => c.iso2 === 'AE')).toMatchObject({ callingCode: '971' });
  });
});

describe('codes for places saved as text', () => {
  it('fills codes where the match is certain and lists the rest', async () => {
    const orgOid = new mongoose.Types.ObjectId(org);
    await CrmLead.create([
      { taskflowOrganizationId: orgOid, title: 'A', currency: 'USD', country: 'UAE', region: 'Sharjah' },
      { taskflowOrganizationId: orgOid, title: 'B', currency: 'USD', country: 'india', region: 'kerala state' },
      { taskflowOrganizationId: orgOid, title: 'C', currency: 'USD', country: 'Atlantis' },
    ]);
    await getCompanySettings(org);
    await CoreCompanySettings.updateOne({}, { $set: { country: 'U.S.A.', state: 'NY' } });
    await CrmTerritory.create({ taskflowOrganizationId: orgOid, name: 'T', match: { countries: ['UAE', 'Narnia'], regions: [], industries: [], companySizes: [] } });

    expect(await matchPlaceCodes(orgOid)).toEqual({ leads: 2, companies: 1 });
    expect(await CrmLead.findOne({ title: 'A' }).lean()).toMatchObject({ country: 'UAE', countryCode: 'AE', regionCode: 'AE-SH' });
    expect(await CrmLead.findOne({ title: 'B' }).lean()).toMatchObject({ country: 'india', countryCode: 'IN', region: 'kerala state' });
    expect(await CoreCompanySettings.findOne({}).lean()).toMatchObject({ country: 'U.S.A.', countryCode: 'US', state: 'NY', stateCode: 'US-NY' });
    const unmatched = await unmatchedPlaces(orgOid);
    expect(unmatched).toEqual(
      expect.arrayContaining([
        { where: 'lead', field: 'country', value: 'Atlantis', count: 1 },
        { where: 'lead', field: 'region', value: 'kerala state', count: 1 },
        { where: 'territory', field: 'country', value: 'Narnia', name: 'T' },
      ])
    );
    expect(unmatched).toHaveLength(3);
    expect(await matchPlaceCodes(orgOid)).toEqual({ leads: 0, companies: 0 });
  });

  it('saves the company state and country codes, and drops a state that is not in the new country', async () => {
    const saved = await updateCompanySettings(org, { country: 'India', state: 'Kerala' });
    expect(saved).toMatchObject({ countryCode: 'IN', state: 'Kerala', stateCode: 'IN-KL' });
    const moved = await updateCompanySettings(org, { country: 'United Arab Emirates' });
    expect(moved).toMatchObject({ countryCode: 'AE', state: 'Kerala' });
    expect((moved as { stateCode?: string }).stateCode).toBeUndefined();
    await expect(updateCompanySettings(org, { stateCode: 'IN-KL' })).rejects.toThrow('not in the chosen country');
  });
});

describe('adding to and renaming entries in a standard list (AUT-361)', () => {
  it('lets a platform administrator add and rename entries, and loading again keeps them', async () => {
    await load('currencies');
    await load('countries');
    await load('regions');
    await user('admin', [C.CURRENCY.MANAGE, C.COMPANY.UPDATE], 'admin');
    await user('cara', [C.CURRENCY.MANAGE]);

    // Added entries are the company's own.
    const added = await call('admin', 'POST', '/reference-data/currencies/entries', { code: 'zzp', name: 'Our points', symbol: 'P', decimalDigits: 0 });
    expect(added.status).toBe(200);
    expect(added.body.data).toMatchObject({ code: 'ZZP', name: 'Our points', symbol: 'P', decimalDigits: 0, origin: 'custom', isActive: true });
    expect((await call('admin', 'POST', '/reference-data/countries/entries', { iso2: 'QZ', iso3: 'QZQ', name: 'Our test land', currencyCode: 'EUR' })).body.data).toMatchObject({ iso2: 'QZ', origin: 'custom', currencyCodes: ['EUR'] });
    expect((await call('admin', 'POST', '/reference-data/regions/entries', { countryCode: 'QZ', code: 'PR', name: 'North province', type: 'district' })).body.data).toMatchObject({ code: 'QZ-PR', countryCode: 'QZ', origin: 'custom' });

    // Renaming a standard entry keeps the field as people wrote it.
    const renamed = await call('admin', 'PATCH', '/reference-data/currencies/entries/kwd', { name: 'Kuwaiti dinar (KD)', symbol: 'KD' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ code: 'KWD', name: 'Kuwaiti dinar (KD)', symbol: 'KD', origin: 'standard', customized: expect.arrayContaining(['name', 'symbol']) });
    expect((await call('admin', 'PATCH', '/reference-data/regions/entries/IN-KL', { name: 'Keralam' })).body.data).toMatchObject({ name: 'Keralam', customized: ['name'] });
    expect((await call('admin', 'PATCH', '/reference-data/countries/entries/QZ', { name: 'Our test country' })).body.data).toMatchObject({ name: 'Our test country', origin: 'custom' });

    for (const id of ['currencies', 'countries', 'regions']) await load(id);
    expect(await Currency.findOne({ code: 'ZZP' }).lean()).toMatchObject({ name: 'Our points', decimalDigits: 0, origin: 'custom' });
    expect(await Currency.findOne({ code: 'KWD' }).lean()).toMatchObject({ name: 'Kuwaiti dinar (KD)', symbol: 'KD', decimalDigits: 3 });
    expect(await Country.findOne({ iso2: 'QZ' }).lean()).toMatchObject({ name: 'Our test country', origin: 'custom' });
    expect(await Region.findOne({ code: 'IN-KL' }).lean()).toMatchObject({ name: 'Keralam', gstStateCode: '32' });
    expect(await Region.findOne({ code: 'QZ-PR' }).lean()).toMatchObject({ name: 'North province' });

    // Only a platform administrator, a code that is free, and a region in a known country.
    expect((await call('cara', 'POST', '/reference-data/currencies/entries', { code: 'ZZQ', name: 'More points' })).status).toBe(403);
    expect((await call('cara', 'PATCH', '/reference-data/currencies/entries/KWD', { name: 'Dinar' })).status).toBe(403);
    expect((await call('admin', 'POST', '/reference-data/currencies/entries', { code: 'KWD', name: 'Again' })).status).toBe(409);
    expect((await call('admin', 'POST', '/reference-data/countries/entries', { iso2: 'XK', name: 'Again' })).status).toBe(409);
    expect((await call('admin', 'POST', '/reference-data/currencies/entries', { code: 'K1', name: 'Bad' })).status).toBe(400);
    expect((await call('admin', 'POST', '/reference-data/regions/entries', { countryCode: 'QQ', code: 'AB', name: 'Nowhere' })).status).toBe(400);
    expect((await call('admin', 'PATCH', '/reference-data/currencies/entries/QQQ', { name: 'Nothing' })).status).toBe(404);
    expect((await call('admin', 'PATCH', '/reference-data/currencies/entries/KWD', {})).status).toBe(400);
    expect((await call('admin', 'POST', '/reference-data/holidays/entries', { name: 'x' })).status).toBe(404);
  });
});
