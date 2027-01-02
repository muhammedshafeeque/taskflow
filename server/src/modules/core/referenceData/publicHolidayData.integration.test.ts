/**
 * AUT-417: public holidays are data a platform administrator keeps (add, edit, delete, upload a CSV or Excel file, or
 * start from the built-in rules), shared by the whole server, instead of a file in the code.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import ExcelJS from 'exceljs';
import { flushAuditLogs } from '../../auditLogs/logAudit';
import { PublicHoliday } from '../models/publicHoliday.model';
import { Country } from '../models/country.model';
import {
  addPublicHoliday,
  deletePublicHoliday,
  fillPublicHolidaysFromRulesAs,
  listPublicHolidays,
  storedHolidayPlaces,
  storedPublicHolidays,
  updatePublicHoliday,
  uploadPublicHolidays,
} from './publicHolidayData';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const admin = { id: 'admin-1', role: 'admin', permissions: [] as string[] };
const hr = { id: 'hr-1', role: 'user', permissions: ['taskflow.platform.settings.manage'] };
const csv = (text: string) => ({ buffer: Buffer.from(text), filename: 'holidays.csv' });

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
  await mongoose.connection.dropDatabase();
});

it('lets only a platform administrator change the list', async () => {
  await expect(addPublicHoliday(hr, { country: 'IN', date: '2027-01-26', name: 'Republic Day' })).rejects.toThrow('only a platform administrator');
  await expect(uploadPublicHolidays(hr, csv('date,name\n2027-01-26,Republic Day\n'), { country: 'IN' })).rejects.toThrow('only a platform administrator');
  await expect(fillPublicHolidaysFromRulesAs(hr, { country: 'IN', year: 2027 })).rejects.toThrow('only a platform administrator');
  await expect(listPublicHolidays(hr, { country: 'IN', year: 2027 })).rejects.toThrow('only a platform administrator');
});

it('adds, edits and deletes a holiday, keeping its id through an edit', async () => {
  const { id } = await addPublicHoliday(admin, { country: 'in', state: 'IN-KL', date: '2027-09-14', name: ' Thiruvonam ', type: 'public' });
  const saved = await PublicHoliday.findById(id).lean();
  expect(saved).toMatchObject({ country: 'IN', state: 'KL', year: 2027, date: '2027-09-14', name: 'Thiruvonam', origin: 'manual', sourceKey: `data:${id}` });

  await updatePublicHoliday(admin, id, { date: '15/09/2027', name: 'Thiruvonam (Onam)' });
  expect(await PublicHoliday.findById(id).lean()).toMatchObject({ date: '2027-09-15', name: 'Thiruvonam (Onam)', sourceKey: `data:${id}` });
  await expect(updatePublicHoliday(admin, id, { date: 'someday' })).rejects.toThrow('YYYY-MM-DD');
  await expect(addPublicHoliday(admin, { country: 'IN', date: '2027-01-26', name: 'x', type: 'weird' })).rejects.toThrow('not a holiday type');

  expect((await listPublicHolidays(admin, { country: 'IN', state: 'KL', year: 2027 })).map((r) => r.name)).toEqual(['Thiruvonam (Onam)']);
  await deletePublicHoliday(admin, id);
  expect(await PublicHoliday.countDocuments({})).toBe(0);
  await expect(deletePublicHoliday(admin, id)).rejects.toThrow('not found');
});

it('uploads a CSV file, lists bad lines without saving anything, and a second upload adds nothing', async () => {
  const bad = await uploadPublicHolidays(admin, csv('Date,Name,Type\n2027-01-26,Republic Day,\nsoon,Onam,\n'), { country: 'IN', state: 'KL' });
  expect(bad).toMatchObject({ added: 0, errors: [{ line: 3, message: expect.stringContaining('not a date') }] });
  expect(await PublicHoliday.countDocuments({})).toBe(0);

  const file = csv('Date,Name,Type,State\n2027-01-26,Republic Day,,\n14/04/2027,Vishu,optional,KL\n2027-08-15,Independence Day,public,\n');
  expect(await uploadPublicHolidays(admin, file, { country: 'IN' })).toEqual({ added: 3, updated: 0, errors: [] });
  expect(await uploadPublicHolidays(admin, file, { country: 'IN' })).toEqual({ added: 0, updated: 0, errors: [] });
  expect(await PublicHoliday.findOne({ name: 'Vishu' }).lean()).toMatchObject({ state: 'KL', type: 'optional', origin: 'file' });

  // Kerala gets the country's holidays and its own; another state only the country's.
  expect((await storedPublicHolidays('IN', 'KL', 2027)).map((h) => [h.date, h.name, h.place])).toEqual([
    ['2027-01-26', 'Republic Day', 'IN'],
    ['2027-04-14', 'Vishu', 'IN-KL'],
    ['2027-08-15', 'Independence Day', 'IN'],
  ]);
  expect((await storedPublicHolidays('IN', 'DL', 2027)).map((h) => h.name)).toEqual(['Republic Day', 'Independence Day']);
  await expect(storedPublicHolidays('IN', 'KL', 2028)).rejects.toThrow('No public holidays are saved');
});

it('reads an Excel file too', async () => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('2027');
  sheet.addRow(['Date', 'Name']);
  sheet.addRow([new Date('2027-10-02T00:00:00Z'), 'Gandhi Jayanti']);
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  expect(await uploadPublicHolidays(admin, { buffer, filename: 'list.xlsx' }, { country: 'IN' })).toEqual({ added: 1, updated: 0, errors: [] });
  expect(await PublicHoliday.findOne({ name: 'Gandhi Jayanti' }).lean()).toMatchObject({ date: '2027-10-02', state: '' });
  await expect(uploadPublicHolidays(admin, { buffer, filename: 'list.pdf' }, { country: 'IN' })).rejects.toThrow('.csv or .xlsx');
});

it('starts a year from the built-in rules with the ids earlier imports used, and never overwrites a saved row', async () => {
  const first = await fillPublicHolidaysFromRulesAs(admin, { country: 'IN', state: 'KL', year: 2027 });
  expect(first.added).toBeGreaterThan(3);
  const republic = await PublicHoliday.findOne({ name: 'Republic Day', year: 2027 }).lean();
  expect(republic).toMatchObject({ state: '', origin: 'rules' });
  expect(republic!.sourceKey).toMatch(/^holidays:IN:/);
  expect(await PublicHoliday.findOne({ name: 'Kerala Formation Day' }).lean()).toMatchObject({ state: 'KL' });

  await PublicHoliday.updateOne({ _id: republic!._id }, { $set: { name: 'Republic Day (fixed by admin)' } });
  expect(await fillPublicHolidaysFromRulesAs(admin, { country: 'IN', state: 'KL', year: 2027 })).toEqual({ added: 0, kept: first.added });
  expect(await PublicHoliday.countDocuments({ name: 'Republic Day (fixed by admin)' })).toBe(1);

  await Country.create({ iso2: 'IN', iso3: 'IND', numeric: '356', name: 'India' }).catch(() => undefined);
  const places = await storedHolidayPlaces();
  expect(places).toEqual([expect.objectContaining({ code: 'IN', years: [2027], states: [expect.objectContaining({ code: 'KL', years: [2027] })] })]);
});
