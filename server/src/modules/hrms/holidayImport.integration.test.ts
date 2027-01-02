import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { importHolidays, previewCsvHolidays, previewPublicHolidays } from './holidayImport';
import { updateHoliday, workingDaysFor } from './policy.service';
import { HrmsHoliday } from './models/hrmsPolicy.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsLeaveRequest } from './models/hrmsLeaveRequest.model';
import { fillPublicHolidaysFromRules } from '../core/referenceData/publicHolidayData';
import { PublicHoliday } from '../core/models/publicHoliday.model';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org: mongoose.Types.ObjectId;
let ws = '';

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
  org = new mongoose.Types.ObjectId();
  ws = String(org);
  // Public holidays are data since AUT-417: start the list from the built-in rules, as an administrator would.
  for (const state of ['KL', 'DL']) await fillPublicHolidaysFromRules('IN', state, 2027);
});

const ticked = <T extends { suggested: boolean }>(rows: T[]) => rows.filter((r) => r.suggested);

describe('import holidays (AUT-262)', () => {
  it('adds a year of one state’s holidays after review, and importing again adds nothing and keeps HR’s changes', async () => {
    const first = await previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2027, location: 'Kochi' });
    expect(first.rows.length).toBeGreaterThan(3);
    expect(first.rows.every((r) => !r.alreadyAdded)).toBe(true);
    expect(await HrmsHoliday.countDocuments({})).toBe(0); // nothing is saved by the preview

    const rows = ticked(first.rows);
    const done = await importHolidays(ws, { rows, location: 'Kochi' });
    expect(done).toEqual({ added: rows.length, skipped: 0 });
    const republic = await HrmsHoliday.findOne({ name: 'Republic Day' }).lean();
    expect(republic).toMatchObject({ location: 'Kochi', source: 'holidays', type: 'public', optional: false });
    expect(republic!.date.toISOString().slice(0, 10)).toBe('2027-01-26');

    // HR renames one; importing again finds it by its source and leaves the new name.
    await updateHoliday(ws, String(republic!._id), { name: 'Republic Day (office closed)' });
    const again = await previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2027, location: 'Kochi' });
    expect(again.rows.filter((r) => rows.some((x) => x.sourceKey === r.sourceKey)).every((r) => r.alreadyAdded && !r.suggested)).toBe(true);
    expect(await importHolidays(ws, { rows, location: 'Kochi' })).toEqual({ added: 0, skipped: rows.length });
    expect(await HrmsHoliday.countDocuments({ name: 'Republic Day (office closed)' })).toBe(1);
    expect(await HrmsHoliday.countDocuments({ name: 'Republic Day' })).toBe(0);
  });

  it('keeps holidays of different locations apart, and leave counts use them', async () => {
    const kerala = ticked((await previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2027, location: 'Kochi' })).rows);
    await importHolidays(ws, { rows: kerala, location: 'Kochi' });
    // The same national holidays for another office are new there.
    const delhi = await previewPublicHolidays(ws, { country: 'IN', state: 'DL', year: 2027, location: 'Delhi' });
    expect(delhi.rows.find((r) => r.name === 'Republic Day')).toMatchObject({ alreadyAdded: false, suggested: true });
    expect(delhi.rows.find((r) => r.name === 'Kerala Formation Day')).toBeUndefined();

    // Kerala Formation Day, 1 Nov 2027, is a Monday: a working day in Delhi, a holiday in Kochi.
    const day = new Date('2027-11-01T00:00:00Z');
    expect(await workingDaysFor(org, day, day, 'Kochi')).toBe(0);
    expect(await workingDaysFor(org, day, day, 'Delhi')).toBe(1);
  });

  it('says when approved leave already covers a day', async () => {
    const emp = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E1', name: 'Ana', email: 'ana@x.test', joinedDate: new Date('2020-01-01'), currency: 'INR', location: 'Kochi' });
    await HrmsLeaveRequest.create({ taskflowOrganizationId: org, employeeId: emp._id, status: 'approved', startDate: new Date('2027-01-25'), endDate: new Date('2027-01-27'), days: 3 });
    const { rows } = await previewPublicHolidays(ws, { country: 'IN', year: 2027, location: 'Kochi' });
    expect(rows.find((r) => r.name === 'Republic Day')!.usedBy).toEqual(['1 approved leave request covers this day']);
  });

  it('reads a CSV file, lists bad lines, and marks dates to be confirmed', async () => {
    const csv = 'Date,Name,Optional,Location,To be confirmed\n2027-03-10,Eid al-Fitr,no,,yes\n14/04/2027,Vishu,yes,Kochi,\nnot a date,Onam,,,\n';
    const out = await previewCsvHolidays(ws, { csv, location: 'Head office' });
    expect(out.errors).toEqual([{ line: 4, message: expect.stringContaining('not a date') }]);
    expect(out.rows).toEqual([
      expect.objectContaining({ date: '2027-03-10', name: 'Eid al-Fitr', optional: false, location: 'Head office', toBeConfirmed: true, suggested: true }),
      expect.objectContaining({ date: '2027-04-14', name: 'Vishu', optional: true, location: 'Kochi', toBeConfirmed: false }),
    ]);
    await importHolidays(ws, { rows: out.rows, source: 'csv' });
    const eid = await HrmsHoliday.findOne({ name: 'Eid al-Fitr' }).lean();
    expect(eid).toMatchObject({ toBeConfirmed: true, source: 'csv', location: 'Head office' });
    // Moving a date that was to be confirmed confirms it.
    const moved = await updateHoliday(ws, String(eid!._id), { date: '2027-03-11' });
    expect(moved).toMatchObject({ toBeConfirmed: false });
    expect((await previewCsvHolidays(ws, { csv, location: 'Head office' })).rows.every((r) => r.alreadyAdded)).toBe(true);
  });

  it('reads the saved list, not the rules file, and keeps finding what was imported before (AUT-417)', async () => {
    const before = ticked((await previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2027, location: 'Kochi' })).rows);
    await importHolidays(ws, { rows: before, location: 'Kochi' });
    // An administrator corrects the Kerala list: Onam is added and a date is moved.
    const onam = new PublicHoliday({ country: 'IN', state: 'KL', year: 2027, date: '2027-09-14', name: 'Thiruvonam', type: 'public', origin: 'manual' });
    onam.sourceKey = `data:${String(onam._id)}`;
    await onam.save();
    await PublicHoliday.updateOne({ country: 'IN', state: 'KL', name: 'Kerala Formation Day' }, { $set: { date: '2027-11-02' } });
    const after = await previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2027, location: 'Kochi' });
    expect(after.rows.find((r) => r.name === 'Thiruvonam')).toMatchObject({ date: '2027-09-14', alreadyAdded: false, suggested: true });
    // The moved holiday keeps its id, so it still counts as imported.
    expect(after.rows.find((r) => r.name === 'Kerala Formation Day')).toMatchObject({ date: '2027-11-02', alreadyAdded: true });
    expect(after.rows.filter((r) => before.some((b) => b.sourceKey === r.sourceKey)).every((r) => r.alreadyAdded)).toBe(true);
    // A year nobody saved has nothing to import.
    await expect(previewPublicHolidays(ws, { country: 'IN', state: 'KL', year: 2031, location: 'Kochi' })).rejects.toThrow('No public holidays are saved');
  });
});
