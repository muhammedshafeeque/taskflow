import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import ExcelJS from 'exceljs';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { checkHsnSac, hsnSacEnabled, loadHsnSacFile, readHsnSacFile, searchHsnSac, HsnSacCode } from './hsnSac';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn(), flushAuditLogs: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const india = new mongoose.Types.ObjectId();
const uae = new mongoose.Types.ObjectId();
const admin = { id: String(new mongoose.Types.ObjectId()), role: 'admin', permissions: [] as string[] };
const member = { id: String(new mongoose.Types.ObjectId()), role: 'member', permissions: [] as string[] };

/** A workbook shaped like the GST portal's file: an HSN sheet and a SAC sheet. Sample rows for the test. */
async function portalFile(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const hsn = wb.addWorksheet('HSN_MSTR');
  hsn.addRow(['HSN_CD', 'HSN_Description']);
  hsn.addRow(['84', 'Machinery and mechanical appliances']);
  hsn.addRow(['8471', 'Automatic data processing machines (computers)']);
  hsn.addRow([85234920, 'Software on media']);
  const sac = wb.addWorksheet('SAC_MSTR');
  sac.addRow(['SAC_CD', 'SAC_Description']);
  sac.addRow(['9983', 'Other professional, technical and business services']);
  sac.addRow(['998314', 'Information technology design and development services, including software development']);
  sac.addRow(['998313', 'Information technology consulting and support services']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await HsnSacCode.init();
  await CoreCompanySettings.collection.insertMany([
    { taskflowOrganizationId: india, country: 'India', countryCode: 'IN' },
    { taskflowOrganizationId: uae, country: 'United Arab Emirates', countryCode: 'AE' },
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('HSN and SAC codes (AUT-266)', () => {
  it('reads the GST portal’s Excel and a CSV', async () => {
    const rows = await readHsnSacFile(await portalFile(), 'HSN_SAC.xlsx');
    expect(rows).toHaveLength(6);
    expect(rows.find((r) => r.code === '85234920')).toMatchObject({ type: 'goods', description: 'Software on media' });
    expect(rows.find((r) => r.code === '998314')).toMatchObject({ type: 'services' });
    const csv = await readHsnSacFile(Buffer.from('Code,Description\n998313,IT consulting\n'), 'codes.csv');
    expect(csv).toEqual([{ code: '998313', description: 'IT consulting', type: 'services' }]);
    await expect(readHsnSacFile(Buffer.from('a,b\n1,2\n'), 'x.csv')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('loads for platform administrators only, adds and updates codes, and never removes one', async () => {
    const file = await portalFile();
    await expect(loadHsnSacFile(file, 'HSN_SAC.xlsx', '2026-12', member)).rejects.toMatchObject({ statusCode: 403 });
    expect(await loadHsnSacFile(file, 'HSN_SAC.xlsx', '2026-12', admin)).toMatchObject({ rows: 6, added: 6, updated: 0, services: 3 });
    expect(await HsnSacCode.findOne({ code: '998314' }).lean()).toMatchObject({ parent: '9983' });
    await HsnSacCode.create({ code: '997212', description: 'Old code kept', type: 'services' });
    expect(await loadHsnSacFile(file, 'HSN_SAC.xlsx', '2026-12', admin)).toMatchObject({ added: 0, updated: 0 });
    expect(await HsnSacCode.exists({ code: '997212' })).toBeTruthy();
  });

  it('finds service codes first when searching words or digits', async () => {
    await loadHsnSacFile(await portalFile(), 'HSN_SAC.xlsx', '2026-12', admin);
    const software = await searchHsnSac('software');
    expect(software.map((r) => r.code)).toEqual(['998314', '85234920']);
    expect((await searchHsnSac('9983')).map((r) => r.code)).toEqual(['9983', '998313', '998314']);
    expect((await searchHsnSac('information technology', 'services')).map((r) => r.code)).toEqual(['998313', '998314']);
  });

  it('warns about a code that isn’t in the list, and only for companies in India', async () => {
    expect(await checkHsnSac(india, '998314')).toMatchObject({ known: null }); // nothing loaded yet: no warning
    await loadHsnSacFile(await portalFile(), 'HSN_SAC.xlsx', '2026-12', admin);
    expect(await checkHsnSac(india, '9983 14')).toMatchObject({ known: true, code: '998314' });
    expect(await checkHsnSac(india, '123456')).toMatchObject({ known: false, warning: expect.stringContaining('can still be saved') });
    expect(await hsnSacEnabled(india)).toBe(true);
    expect(await hsnSacEnabled(uae)).toBe(false);
    expect(await checkHsnSac(uae, '123456')).toMatchObject({ known: null });
  });
});
