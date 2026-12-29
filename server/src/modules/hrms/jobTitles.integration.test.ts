import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsJobChange } from './models/hrmsJobChange.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { HrmsJobOpening } from './models/hrmsPeople.model';
import { jobTitlesInUse, joinJobTitles, suggestJobTitles } from './jobTitles';
import { logAudit } from '../auditLogs/logAudit';

jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn(), flushAuditLogs: jest.fn() }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const hr = new mongoose.Types.ObjectId();
let n = 0;
const employee = (designation: string) =>
  HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: `E${++n}`, name: `P${n}`, joinedDate: new Date('2024-01-01'), currency: 'INR', designation });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('job titles (AUT-265)', () => {
  it('suggests the company’s own titles first, then the standard list', async () => {
    await employee('Software Engineer II');
    await employee('Software Engineer II');
    await employee('Software Engg');
    const out = await suggestJobTitles(org, 'soft eng');
    expect(out[0]).toEqual({ title: 'Software Engineer II', own: true });
    expect(out.find((t) => t.title === 'Software Engineer')).toEqual({ title: 'Software Engineer', own: false });
    expect(out.findIndex((t) => !t.own)).toBeGreaterThan(out.findIndex((t) => t.title === 'Software Engg'));
    expect(await suggestJobTitles(org, '')).toEqual([]);
  });

  it('lists titles in use and joins them on employees, their job history, open openings and live offers', async () => {
    const a = await employee('Sr. Software Engg');
    const b = await employee('Senior Software Engineer');
    const change = await HrmsJobChange.create({ taskflowOrganizationId: org, employeeId: a._id, kind: 'promotion', from: { designation: 'Software Engg' }, to: { designation: 'Sr. Software Engg' }, effectiveDate: new Date('2025-04-01'), status: 'applied', requestedBy: hr });
    const opening = await HrmsJobOpening.create({ taskflowOrganizationId: org, title: 'Sr. Software Engg' });
    const offer = await HrmsOffer.create({ taskflowOrganizationId: org, candidateId: new mongoose.Types.ObjectId(), jobId: opening._id, designation: 'Sr. Software Engg', annualCtc: 1, currency: 'INR', createdBy: hr });

    const inUse = await jobTitlesInUse(org);
    expect(inUse.map((t) => t.title)).toEqual(expect.arrayContaining(['Sr. Software Engg', 'Senior Software Engineer']));
    expect(inUse.find((t) => t.title === 'Senior Software Engineer')).toMatchObject({ standard: true, employees: 1 });

    expect(await joinJobTitles(org, { from: ['Sr. Software Engg'], into: 'Senior Software Engineer' }, String(hr))).toEqual({ employees: 1, history: 1, openings: 1, offers: 1 });
    expect((await HrmsEmployee.findById(a._id).lean())?.designation).toBe('Senior Software Engineer');
    expect((await HrmsEmployee.findById(b._id).lean())?.designation).toBe('Senior Software Engineer');
    const history = await HrmsJobChange.findById(change._id).lean();
    expect(history?.to).toMatchObject({ designation: 'Senior Software Engineer' });
    expect(history?.from).toMatchObject({ designation: 'Software Engg' });
    expect(await HrmsJobChange.countDocuments()).toBe(1); // no new job change is recorded
    expect((await HrmsOffer.findById(offer._id).lean())?.designation).toBe('Senior Software Engineer');
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'hr.job_titles.join' }));
    await expect(joinJobTitles(org, { from: [], into: 'X' })).rejects.toMatchObject({ statusCode: 400 });
  });
});
