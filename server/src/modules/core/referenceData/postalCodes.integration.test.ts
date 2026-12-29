/** AUT-260: one country's postal codes loaded from an uploaded GeoNames file, and city and state suggested from a code. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { PostalCode } from '../models/postalCode.model';
import { loadedPostalCountries, loadPostalCodes, lookupPostalCode, searchPostalPlaces } from './postalCodes';
import { INDIA_SAMPLE, makeZip } from './postalCodes.testData';

jest.setTimeout(120_000);
const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;
const admin = { id: new mongoose.Types.ObjectId().toString(), role: 'admin', permissions: [C.COMPANY.UPDATE] };
const member = { id: new mongoose.Types.ObjectId().toString(), role: 'user', permissions: [C.COMPANY.UPDATE] };
const zip = makeZip([{ name: 'IN.txt', text: INDIA_SAMPLE }, { name: 'readme.txt', text: 'Creative Commons Attribution 3.0 License\n' }]);

let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
});

describe('postal codes', () => {
  it('suggests the city and state of a PIN once India is loaded', async () => {
    expect(await lookupPostalCode('IN', '679329')).toEqual({ loaded: false, places: [] });
    const r = await loadPostalCodes(admin, { buffer: zip, filename: 'IN.zip' });
    expect(r).toMatchObject({ country: 'IN', places: 4, codes: 3 });
    const started = Date.now();
    const found = await lookupPostalCode('India', ' 679 329 ');
    const ms = Date.now() - started;
    expect(found.loaded).toBe(true);
    expect(found.places.map((p) => p.place)).toEqual(['Chandakkunnu', 'Nilambur']);
    expect(found.places[1]).toMatchObject({ district: 'Malappuram', region: 'Kerala', regionCode: 'IN-KL' });
    expect(ms).toBeLessThan(2000);
    expect((await lookupPostalCode('IN', '110001')).places[0]).toMatchObject({ place: 'Connaught Place', regionCode: 'IN-DL' });
    expect((await searchPostalPlaces('IN', 'nila')).map((p) => p.code)).toEqual(['679329']);
  });

  it('gives no suggestion, and no error, for a code or country that is not loaded', async () => {
    await loadPostalCodes(admin, { buffer: zip, filename: 'IN.zip' });
    expect(await lookupPostalCode('IN', '999999')).toEqual({ loaded: true, places: [] });
    expect(await lookupPostalCode('AE', '00000')).toEqual({ loaded: false, places: [] });
    expect(await lookupPostalCode('IN', '')).toEqual({ loaded: false, places: [] });
  });

  it('replaces a country when it is loaded again, and only platform administrators load', async () => {
    await loadPostalCodes(admin, { buffer: zip, filename: 'IN.zip' });
    await loadPostalCodes(admin, { buffer: Buffer.from(INDIA_SAMPLE.split('\n')[0]), filename: 'IN.txt' });
    expect(await PostalCode.countDocuments({ countryCode: 'IN' })).toBe(1);
    await expect(loadPostalCodes(member, { buffer: zip, filename: 'IN.zip' })).rejects.toThrow(/platform administrator/);
    const two = Buffer.from(`${INDIA_SAMPLE}\nGB\tSW1A\tLondon\tEngland\tENG\tGreater London\t\t\t\t51.5\t-0.14\t4`);
    await expect(loadPostalCodes(admin, { buffer: two, filename: 'all.txt' })).rejects.toThrow(/Choose the one country/);
    expect(await loadPostalCodes(admin, { buffer: two, filename: 'all.txt' }, 'United Kingdom')).toMatchObject({ country: 'GB', places: 1 });
    // The UK file has outward codes only: a full postcode finds its first part.
    expect((await lookupPostalCode('GB', 'SW1A 1AA')).places.map((p) => p.place)).toEqual(['London']);
    const listed = await loadedPostalCountries(admin);
    expect(listed.canLoad).toBe(true);
    expect(listed.countries.map((c) => c.country)).toEqual(['GB', 'IN']);
    expect((await loadedPostalCountries(member)).canLoad).toBe(false);
  });
});
